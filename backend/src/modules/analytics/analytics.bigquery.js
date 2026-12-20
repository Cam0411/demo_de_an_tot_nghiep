'use strict';

// Read-only analytics queries against the BigQuery copy of the warehouse
// (written by data-engine: python -m scripts.sync_bigquery). Same interface and JSON shapes as
// analytics.service.js (MySQL): DATE -> 'YYYY-MM-DD', TIMESTAMP -> ISO UTC, NUMERIC -> string.
//
// Configuration needs nothing in .env: by default the service-account key
// data-engine/config/ga4-service-account.json is used and its project_id is the project.
// Optional overrides (same names as the Python side): BQ_PROJECT_ID, BQ_DATASET (data_flow),
// BQ_LOCATION (asia-southeast1), BQ_CREDENTIALS (key path), BQ_API_ENDPOINT (emulator only).

const fs = require('fs');
const { createOrderQueries } = require('./orders');
const { createCommerceQueries } = require('./commerce');
const { createInventoryQueries } = require('./inventory');
const path = require('path');

const DEFAULT_KEY = path.resolve(__dirname, '../../../../data-engine/config/ga4-service-account.json');
const IDENT_RE = /^[A-Za-z0-9_-]+$/;

function resolveConfig(env = process.env) {
  // ANALYTICS_BQ_CREDENTIALS: a read-only key for the API (BigQuery Data Viewer + Job User) - recommended
  const keyFilename =
    env.ANALYTICS_BQ_CREDENTIALS || env.BQ_CREDENTIALS || (fs.existsSync(DEFAULT_KEY) ? DEFAULT_KEY : undefined);
  let projectId = env.BQ_PROJECT_ID;
  if (!projectId && keyFilename && fs.existsSync(keyFilename)) {
    try {
      projectId = JSON.parse(fs.readFileSync(keyFilename, 'utf8')).project_id;
    } catch (err) {
      throw new Error(`cannot read BigQuery key ${keyFilename}: ${err.message}`);
    }
  }
  if (!projectId) throw new Error('BigQuery project unknown: add data-engine/config/ga4-service-account.json or set BQ_PROJECT_ID');
  const dataset = env.BQ_DATASET || 'data_flow';
  if (!IDENT_RE.test(projectId.replace(/\./g, '')) || !IDENT_RE.test(dataset)) throw new Error('invalid BigQuery project/dataset name');
  return {
    projectId,
    dataset,
    location: env.BQ_LOCATION || 'asia-southeast1',
    keyFilename: env.BQ_API_ENDPOINT ? undefined : keyFilename,
    // cost and time guard for every dashboard query (default 2 GB scanned, 30 s)
    maximumBytesBilled: String(Number(env.ANALYTICS_BQ_MAX_BYTES || 2 * 1024 ** 3)),
    jobTimeoutMs: Number(env.ANALYTICS_BQ_TIMEOUT_MS || 30000),
    apiEndpoint: env.BQ_API_ENDPOINT || undefined,
  };
}

function createBigQueryClient(config) {
  const { BigQuery } = require('@google-cloud/bigquery'); // eslint-disable-line global-require
  const opts = { projectId: config.projectId, location: config.location };
  if (config.keyFilename) opts.keyFilename = config.keyFilename;
  if (config.apiEndpoint) {
    opts.apiEndpoint = config.apiEndpoint;
    opts.authClient = { getRequestHeaders: async () => ({}), request: undefined }; // emulator: no auth
  }
  return new BigQuery(opts);
}

// ---- value normalisation (BigQuery client objects -> plain JSON like the MySQL service) ----

function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (typeof v !== 'object') return v;
  if (v instanceof Date) return v.toISOString();
  const ctor = v.constructor && v.constructor.name;
  if (ctor === 'BigQueryTimestamp') {
    const d = new Date(v.value);
    return Number.isNaN(d.getTime()) ? String(v.value) : d.toISOString();
  }
  if (ctor === 'BigQueryDate' || ctor === 'BigQueryDatetime' || ctor === 'BigQueryTime') return String(v.value);
  if (ctor === 'Big') return v.toString(); // NUMERIC: keep exact, as string (mysql2 does the same)
  if (ctor === 'BigQueryInt') return Number(v.value);
  if (typeof v.value === 'string' && Object.keys(v).length === 1) return v.value;
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = normalizeValue(val);
  return out;
}

function parseJson(v) {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch (_err) {
    return v;
  }
}

function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
  return out;
}

/** Shared by the analytics and admin services: typed, parameterised queries returning plain JSON rows. */
function createQueryRunner({ client, config } = {}) {
  const cfg = config || resolveConfig();
  const bq = client || createBigQueryClient(cfg);
  const t = (name) => `\`${cfg.projectId}.${cfg.dataset}.${name}\``;

  // Integer params are sent as typed strings (the REST API's QueryParameterValue.value is a string).
  const q = async (query, params = {}) => {
    const types = {};
    const values = {};
    for (const [k, v] of Object.entries(params)) {
      if (typeof v === 'number') {
        values[k] = String(Math.trunc(v));
        types[k] = 'INT64';
      } else {
        values[k] = v;
        types[k] = 'STRING';
      }
    }
    const opts = { query, params: values, types, location: cfg.location, jobTimeoutMs: cfg.jobTimeoutMs };
    if (!cfg.apiEndpoint) opts.maximumBytesBilled = cfg.maximumBytesBilled; // the emulator does not bill
    const [rows] = await bq.query(opts);
    return rows.map(normalizeRow);
  };
  return { q, t, cfg };
}

function createBigQueryAnalyticsService(opts = {}) {
  const { q, t, cfg } = createQueryRunner(opts);
  const range = 'BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)';
  const orderQueries = createOrderQueries('bigquery', q, t);
  const commerceQueries = createCommerceQueries('bigquery', q, t);

  return {
    ...orderQueries,
    ...commerceQueries,
    ...createInventoryQueries('bigquery', q, t),
    config: cfg,

    dailyBusiness: (tenant, { from, to }) =>
      q(
        `SELECT business_date, orders_count, revenue_orders_count, order_revenue, payments_in_count,
                payments_in_amount, matched_payments, unmatched_payments, sessions, engaged_sessions,
                ga4_purchases, ga4_purchase_revenue, order_conversion_rate, built_at
           FROM ${t('mart_daily_business')}
          WHERE tenant_id = @tenant AND business_date ${range}
          ORDER BY business_date`,
        { tenant, from, to },
      ),

    marketingChannels: (tenant, { from, to }) =>
      q(
        `SELECT session_source, session_medium, SUM(sessions) AS sessions,
                SUM(engaged_sessions) AS engaged_sessions, SUM(new_users) AS new_users,
                SUM(add_to_carts) AS add_to_carts, SUM(checkouts) AS checkouts,
                SUM(purchases) AS purchases, SUM(purchase_revenue) AS purchase_revenue
           FROM ${t('mart_marketing_channel_daily')}
          WHERE tenant_id = @tenant AND business_date ${range}
          GROUP BY session_source, session_medium
          ORDER BY 3 DESC
          LIMIT 200`,
        { tenant, from, to },
      ),

    payments: (tenant, { from, to }) =>
      q(
        `SELECT business_date, account_number, transfer_type, match_status, tx_count, amount
           FROM ${t('mart_payment_daily')}
          WHERE tenant_id = @tenant AND business_date ${range}
          ORDER BY business_date, account_number, transfer_type, match_status`,
        { tenant, from, to },
      ),

    topProducts: (tenant, { from, to }, limit = 10) =>
      q(
        `SELECT i.product_id, ANY_VALUE(i.product_name) AS product_name,
                SUM(i.quantity) AS quantity, SUM(i.price * i.quantity) AS revenue,
                COUNT(DISTINCT i.order_id) AS orders
           FROM ${t('stg_firebase_order_items')} i
           JOIN ${t('fact_orders')} o ON o.tenant_id = i.tenant_id AND o.order_id = i.order_id
          WHERE o.tenant_id = @tenant AND o.is_revenue AND o.order_date ${range}
          GROUP BY i.product_id
          ORDER BY revenue DESC
          LIMIT @limit`,
        { tenant, from, to, limit },
      ),

    ordersBreakdown: (tenant, { from, to }) =>
      q(
        `SELECT COALESCE(status, '(trống)') AS status, COALESCE(payment_method, '(trống)') AS payment_method,
                COUNT(*) AS orders, SUM(total_amount) AS amount
           FROM ${t('fact_orders')}
          WHERE tenant_id = @tenant AND NOT is_deleted AND order_date ${range}
          GROUP BY status, payment_method
          ORDER BY orders DESC`,
        { tenant, from, to },
      ),

    pipelineRuns: (limit) =>
      q(
        `SELECT run_id, source, entity, mode, status, start_date, end_date, records_extracted,
                records_loaded, error_message, started_at, finished_at
           FROM ${t('ops_pipeline_runs')} ORDER BY started_at DESC LIMIT @limit`,
        { limit },
      ),

    latestQuality: () =>
      q(
        `SELECT rule_name, source, severity, passed, observed, threshold, checked_at
           FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY rule_name ORDER BY checked_at DESC) AS rn
                   FROM ${t('ops_data_quality_results')} r) x
          WHERE rn = 1
          ORDER BY rule_name`,
      ),

    reconciliation: (tenant, { from, to }) =>
      q(
        `SELECT check_name, business_date, expected, actual, difference, status, details, checked_at
           FROM (SELECT r.*,
                        ROW_NUMBER() OVER (PARTITION BY check_name, business_date ORDER BY checked_at DESC) AS rn
                   FROM ${t('ops_reconciliation_results')} r
                  WHERE tenant_id = @tenant AND business_date ${range}) x
          WHERE rn = 1
          ORDER BY check_name, business_date`,
        { tenant, from, to },
      ).then((rows) => rows.map((r) => ({ ...r, details: parseJson(r.details) }))),

    syncStatus: () =>
      q(
        `SELECT MAX(_synced_at) AS last_synced_at FROM ${t('mart_daily_business')}`,
      ).then((rows) => rows[0] || { last_synced_at: null }),
  };
}

module.exports = { createBigQueryAnalyticsService, createQueryRunner, resolveConfig, normalizeValue, normalizeRow };
