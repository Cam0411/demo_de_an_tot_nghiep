'use strict';

// Read-only queries against the mart_* / ops_* tables (MySQL 8). Every query is parameterised.

const MAX_RANGE_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function parseRange(query) {
  const { from, to } = query;
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) {
    throw new ValidationError('from and to are required (YYYY-MM-DD)');
  }
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new ValidationError('invalid date');
  if (end < start) throw new ValidationError('to must be on or after from');
  if ((end - start) / 86400000 > MAX_RANGE_DAYS) throw new ValidationError(`range is limited to ${MAX_RANGE_DAYS} days`);
  return { from, to };
}

// The warehouse stores every DATETIME in UTC. mysql2 would read them as server-local time and
// build JS Dates at local midnight for DATE columns, shifting values in JSON. So:
//   DATE      -> 'YYYY-MM-DD'
//   DATETIME  -> ISO 8601 UTC, e.g. '2026-11-20T02:00:00.000000Z'
// DECIMAL values stay strings (mysql2 default) so money never loses precision.
function typeCast(field, next) {
  if (field.type === 'DATE') return field.string();
  if (field.type === 'DATETIME' || field.type === 'TIMESTAMP') {
    const v = field.string();
    return v === null ? null : `${v.replace(' ', 'T')}Z`;
  }
  return next();
}

const { createOrderQueries } = require('./orders');
const { createCommerceQueries } = require('./commerce');
const { createInventoryQueries } = require('./inventory');

function createAnalyticsService(pool) {
  const q = async (sql, values) => {
    const [rows] = await pool.query({ sql, values, typeCast });
    return rows;
  };

  const orderQueries = createOrderQueries('mysql', q, (name) => `\`${name}\``);
  const commerceQueries = createCommerceQueries('mysql', q, (name) => `\`${name}\``);
  return {
    ...orderQueries,
    ...commerceQueries,
    ...createInventoryQueries('mysql', q, (name) => `\`${name}\``),
    dailyBusiness: (tenant, { from, to }) =>
      q(
        `SELECT business_date, orders_count, revenue_orders_count, order_revenue, payments_in_count,
                payments_in_amount, matched_payments, unmatched_payments, sessions, engaged_sessions,
                ga4_purchases, ga4_purchase_revenue, order_conversion_rate, built_at
           FROM mart_daily_business
          WHERE tenant_id = ? AND business_date BETWEEN ? AND ?
          ORDER BY business_date`,
        [tenant, from, to],
      ),

    marketingChannels: (tenant, { from, to }) =>
      q(
        `SELECT session_source, session_medium, SUM(sessions) AS sessions,
                SUM(engaged_sessions) AS engaged_sessions, SUM(new_users) AS new_users,
                SUM(add_to_carts) AS add_to_carts, SUM(checkouts) AS checkouts,
                SUM(purchases) AS purchases, SUM(purchase_revenue) AS purchase_revenue
           FROM mart_marketing_channel_daily
          WHERE tenant_id = ? AND business_date BETWEEN ? AND ?
          GROUP BY session_source, session_medium
          ORDER BY SUM(sessions) DESC
          LIMIT 200`,
        [tenant, from, to],
      ),

    payments: (tenant, { from, to }) =>
      q(
        `SELECT business_date, account_number, transfer_type, match_status, tx_count, amount
           FROM mart_payment_daily
          WHERE tenant_id = ? AND business_date BETWEEN ? AND ?
          ORDER BY business_date, account_number, transfer_type, match_status`,
        [tenant, from, to],
      ),

    topProducts: (tenant, { from, to }, limit = 10) =>
      q(
        `SELECT i.product_id, ANY_VALUE(i.product_name) AS product_name,
                SUM(i.quantity) AS quantity, SUM(i.price * i.quantity) AS revenue,
                COUNT(DISTINCT i.order_id) AS orders
           FROM stg_firebase_order_items i
           JOIN fact_orders o ON o.tenant_id = i.tenant_id AND o.order_id = i.order_id
          WHERE o.tenant_id = ? AND o.is_revenue = 1 AND o.order_date BETWEEN ? AND ?
          GROUP BY i.product_id
          ORDER BY revenue DESC
          LIMIT ?`,
        [tenant, from, to, limit],
      ),

    ordersBreakdown: (tenant, { from, to }) =>
      q(
        `SELECT COALESCE(status, '(trống)') AS status, COALESCE(payment_method, '(trống)') AS payment_method,
                COUNT(*) AS orders, SUM(total_amount) AS amount
           FROM fact_orders
          WHERE tenant_id = ? AND is_deleted = 0 AND order_date BETWEEN ? AND ?
          GROUP BY status, payment_method
          ORDER BY orders DESC`,
        [tenant, from, to],
      ),

    syncStatus: async () => ({ last_synced_at: null, source: 'mysql' }),

    pipelineRuns: (limit) =>
      q(
        `SELECT run_id, source, entity, mode, status, start_date, end_date, records_extracted,
                records_loaded, error_message, started_at, finished_at
           FROM ops_pipeline_runs ORDER BY started_at DESC LIMIT ?`,
        [limit],
      ),

    latestQuality: () =>
      q(
        `SELECT rule_name, source, severity, passed, observed, threshold, checked_at
           FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY rule_name ORDER BY checked_at DESC) AS rn
                   FROM ops_data_quality_results r) x
          WHERE rn = 1
          ORDER BY rule_name`,
        [],
      ),

    reconciliation: (tenant, { from, to }) =>
      q(
        `SELECT check_name, business_date, expected, actual, difference, status, details, checked_at
           FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY check_name, business_date ORDER BY checked_at DESC) AS rn
                   FROM ops_reconciliation_results r
                  WHERE tenant_id = ? AND business_date BETWEEN ? AND ?) x
          WHERE rn = 1
          ORDER BY check_name, business_date`,
        [tenant, from, to],
      ),
  };
}

module.exports = { createAnalyticsService, parseRange, ValidationError, typeCast };
