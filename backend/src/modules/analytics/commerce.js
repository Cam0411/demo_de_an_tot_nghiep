'use strict';

// E-commerce metrics for the "Chỉ số TMĐT" page: GMV, net revenue, cancellations, returns, basket,
// order timing, categories, Firebase payment transactions and SePay money flow.
// Read live from stg_firebase_* (like orders.js) and from fact_payments for SePay.
// One SQL set per dialect (MySQL / BigQuery); every optional table is queried on its own, so a table
// that is not synced yet empties its own chart instead of failing the whole page.
//
// Every order in the range falls in exactly ONE bucket, so the three add up to GMV:
//   returned  : status in ORDER_RETURNED_STATUSES
//   cancelled : status in ORDER_CANCELLED_STATUSES or ORDER_EXCLUDED_STATUSES (and not returned)
//   net       : everything else (= "Doanh thu thuần", the revenue the rest of the dashboard uses)

const { EXCLUDED } = require('./orders');

const csv = (v, d) =>
  (v || d)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
// Read when a query is built (not at require time): server.example.js loads ../.env after the modules.
function statusSets() {
  const returned = csv(process.env.ORDER_RETURNED_STATUSES, 'returned,refunded,return_requested,returning,partially_refunded');
  const excluded = process.env.ORDER_EXCLUDED_STATUSES ? csv(process.env.ORDER_EXCLUDED_STATUSES, '') : EXCLUDED;
  const cancelled = [...new Set([...csv(process.env.ORDER_CANCELLED_STATUSES, 'cancelled,canceled,failed'), ...excluded])].filter((x) => !returned.includes(x));
  const delivered = csv(process.env.ORDER_DELIVERED_STATUSES, 'delivered,completed');
  return { returned, cancelled, delivered };
}
const PAID = ['paid', 'completed', 'success'];
const REFUND_KINDS = ['refund', 'return', 'chargeback'];
// order value bands (VND) for the basket-size histogram
const BANDS = [0, 500000, 1000000, 2000000, 5000000];

const list = (xs) => xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(', '); // constants only, never user input

function dialect(kind, t) {
  const { returned: RETURNED, cancelled: CANCELLED, delivered: DELIVERED } = statusSets();
  const my = kind === 'mysql';
  const local = (c) => (my ? `CONVERT_TZ(${c}, '+00:00', '+07:00')` : `DATETIME(${c}, 'Asia/Ho_Chi_Minh')`);
  const day = (c) => (my ? `DATE(${local(c)})` : `DATE(${c}, 'Asia/Ho_Chi_Minh')`);
  const fmt = (dateExpr) => (my ? `DATE_FORMAT(${dateExpr}, '%Y-%m-%d')` : `FORMAT_DATE('%Y-%m-%d', ${dateExpr})`);
  const range = my ? 'BETWEEN ? AND ?' : 'BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)';
  const tenant = my ? '?' : '@tenant';
  const alive = (a) => (my ? `${a}.is_deleted = 0` : `NOT ${a}.is_deleted`);
  const st = `LOWER(COALESCE(o.status, ''))`;
  const isReturned = `${st} IN (${list(RETURNED)})`;
  const isCancelled = `${st} IN (${list(CANCELLED)})`;
  const isNet = `NOT (${isReturned}) AND NOT (${isCancelled})`;
  const isDelivered = `${st} IN (${list([...DELIVERED, ...RETURNED])})`;
  const isPaid = `LOWER(COALESCE(o.payment_status, '')) IN (${list(PAID)})`;
  const amt = 'COALESCE(o.total_amount, 0)';
  const disc = 'COALESCE(o.discount_amount, 0) + COALESCE(o.combo_discount, 0)';
  const where = `o.tenant_id = ${tenant} AND ${alive('o')} AND ${day('o.created_at')} ${range}`;
  const orders = t('stg_firebase_orders');
  const sumIf = (cond, v = amt) => `SUM(CASE WHEN ${cond} THEN ${v} ELSE 0 END)`;
  const cntIf = (cond) => `SUM(CASE WHEN ${cond} THEN 1 ELSE 0 END)`;
  const minutes = (a, b) => (my ? `TIMESTAMPDIFF(SECOND, ${a}, ${b}) / 60` : `TIMESTAMP_DIFF(${b}, ${a}, SECOND) / 60`);
  const band = `CASE ${BANDS.slice(1)
    .map((b, i) => `WHEN ${amt} < ${b} THEN ${i}`)
    .join(' ')} ELSE ${BANDS.length - 1} END`;

  return {
    params: (tenantId, from, to) => (my ? [tenantId, from, to] : { tenant: tenantId, from, to }),

    totals: `
      SELECT COUNT(*) AS orders, COUNT(DISTINCT o.customer_id) AS customers,
             SUM(${amt}) AS gmv, SUM(${disc}) AS discount, SUM(COALESCE(o.subtotal, 0)) AS subtotal,
             ${cntIf(isNet)} AS net_orders, ${sumIf(isNet)} AS net_revenue,
             ${cntIf(isCancelled)} AS cancelled_orders, ${sumIf(isCancelled)} AS cancelled_amount,
             ${cntIf(isReturned)} AS returned_orders, ${sumIf(isReturned)} AS returned_amount,
             ${cntIf(isDelivered)} AS delivered_orders,
             ${cntIf(`${isPaid} AND ${isNet}`)} AS paid_orders, ${sumIf(`${isPaid} AND ${isNet}`)} AS paid_amount,
             ${cntIf(`COALESCE(o.coupon_code, '') <> ''`)} AS coupon_orders
        FROM ${orders} o
       WHERE ${where}`,

    daily: `
      SELECT ${fmt(day('o.created_at'))} AS day, COUNT(*) AS orders, SUM(${amt}) AS gmv,
             ${sumIf(isNet)} AS net, ${sumIf(isCancelled)} AS cancelled, ${sumIf(isReturned)} AS returned,
             ${cntIf(isNet)} AS net_orders, ${cntIf(isReturned)} AS returned_orders, ${cntIf(isCancelled)} AS cancelled_orders
        FROM ${orders} o
       WHERE ${where}
       GROUP BY 1
       ORDER BY 1`,

    // weekday (1 = Monday) x hour, Vietnam time
    heat: `
      SELECT ${my ? `WEEKDAY(${local('o.created_at')}) + 1` : `MOD(EXTRACT(DAYOFWEEK FROM ${local('o.created_at')}) + 5, 7) + 1`} AS dow,
             ${my ? `HOUR(${local('o.created_at')})` : `EXTRACT(HOUR FROM ${local('o.created_at')})`} AS hour,
             COUNT(*) AS orders, ${sumIf(isNet)} AS net
        FROM ${orders} o
       WHERE ${where}
       GROUP BY 1, 2`,

    bands: `
      SELECT ${band} AS band, COUNT(*) AS orders, SUM(${amt}) AS gmv
        FROM ${orders} o
       WHERE ${where} AND ${isNet}
       GROUP BY 1
       ORDER BY 1`,

    methods: `
      SELECT COALESCE(NULLIF(LOWER(o.payment_method), ''), '(trống)') AS payment_method, COUNT(*) AS orders, SUM(${amt}) AS gmv,
             ${cntIf(isCancelled)} AS cancelled_orders, ${cntIf(isReturned)} AS returned_orders,
             ${cntIf(isDelivered)} AS delivered_orders, ${cntIf(`${isPaid} AND ${isNet}`)} AS paid_orders, ${cntIf(isNet)} AS net_orders
        FROM ${orders} o
       WHERE ${where}
       GROUP BY 1
       ORDER BY 2 DESC`,

    // basket: lines of orders that count as revenue (no cancelled / returned)
    basket: `
      SELECT COUNT(DISTINCT i.order_id) AS orders_with_items, SUM(COALESCE(i.quantity, 0)) AS units,
             SUM(COALESCE(i.price, 0) * COALESCE(i.quantity, 0)) AS items_value, COUNT(DISTINCT i.product_id) AS products
        FROM ${orders} o
        JOIN ${t('stg_firebase_order_items')} i ON i.tenant_id = o.tenant_id AND i.order_id = o.order_id
       WHERE ${where} AND ${isNet}`,

    categories: `
      SELECT COALESCE(NULLIF(p.category, ''), 'Chưa phân loại') AS category,
             SUM(COALESCE(i.price, 0) * COALESCE(i.quantity, 0)) AS revenue, SUM(COALESCE(i.quantity, 0)) AS units,
             COUNT(DISTINCT i.order_id) AS orders
        FROM ${orders} o
        JOIN ${t('stg_firebase_order_items')} i ON i.tenant_id = o.tenant_id AND i.order_id = o.order_id
        LEFT JOIN ${t('stg_firebase_products')} p ON p.tenant_id = i.tenant_id AND p.product_id = i.product_id
       WHERE ${where} AND ${isNet}
       GROUP BY 1
       ORDER BY 2 DESC
       LIMIT 12`,

    // Firestore `transactions`: payments / refunds recorded by the shop
    transactions: `
      SELECT COALESCE(NULLIF(LOWER(x.kind), ''), '(trống)') AS kind, COALESCE(NULLIF(LOWER(x.status), ''), '(trống)') AS status,
             COALESCE(NULLIF(LOWER(x.gateway), ''), '(trống)') AS gateway,
             COUNT(*) AS n, SUM(COALESCE(x.amount, 0)) AS amount,
             AVG(CASE WHEN x.processed_at IS NOT NULL AND x.created_at IS NOT NULL THEN ${minutes('x.created_at', 'x.processed_at')} END) AS avg_minutes
        FROM ${t('stg_firebase_transactions')} x
       WHERE x.tenant_id = ${tenant} AND ${alive('x')} AND ${day('x.created_at')} ${range}
       GROUP BY 1, 2, 3`,
    transactionsDaily: `
      SELECT ${fmt(day('x.created_at'))} AS day,
             SUM(CASE WHEN LOWER(COALESCE(x.kind, '')) IN (${list(REFUND_KINDS)}) THEN COALESCE(x.amount, 0) ELSE 0 END) AS refunds,
             SUM(CASE WHEN LOWER(COALESCE(x.kind, '')) IN (${list(REFUND_KINDS)}) THEN 0 ELSE COALESCE(x.amount, 0) END) AS payments
        FROM ${t('stg_firebase_transactions')} x
       WHERE x.tenant_id = ${tenant} AND ${alive('x')} AND ${day('x.created_at')} ${range}
       GROUP BY 1
       ORDER BY 1`,

    // SePay (bank) money flow, from fact_payments
    sepayDaily: `
      SELECT ${fmt('p.payment_date')} AS day,
             SUM(CASE WHEN p.transfer_type = 'in' THEN p.amount ELSE 0 END) AS in_amount,
             SUM(CASE WHEN p.transfer_type = 'out' THEN p.amount ELSE 0 END) AS out_amount,
             SUM(CASE WHEN p.transfer_type = 'in' THEN 1 ELSE 0 END) AS in_count,
             SUM(CASE WHEN p.transfer_type = 'out' THEN 1 ELSE 0 END) AS out_count,
             SUM(CASE WHEN p.match_status = 'matched' THEN 1 ELSE 0 END) AS matched_count
        FROM ${t('fact_payments')} p
       WHERE p.tenant_id = ${tenant} AND p.payment_date ${range}
       GROUP BY 1
       ORDER BY 1`,
    sepayHours: `
      SELECT ${my ? `HOUR(${local('p.transaction_at')})` : `EXTRACT(HOUR FROM ${local('p.transaction_at')})`} AS hour,
             COUNT(*) AS n, SUM(p.amount) AS amount
        FROM ${t('fact_payments')} p
       WHERE p.tenant_id = ${tenant} AND p.payment_date ${range} AND p.transfer_type = 'in'
       GROUP BY 1
       ORDER BY 1`,
    sepayBanks: `
      SELECT COALESCE(NULLIF(p.bank_brand_name, ''), '(không rõ)') AS bank, COUNT(*) AS n, SUM(p.amount) AS amount
        FROM ${t('fact_payments')} p
       WHERE p.tenant_id = ${tenant} AND p.payment_date ${range} AND p.transfer_type = 'in'
       GROUP BY 1
       ORDER BY 3 DESC
       LIMIT 8`,
  };
}

const n = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const ratio = (a, b) => (b ? a / b : null);

/** Raw query rows -> the shape the page draws (pure, unit-tested). */
function summarizeCommerce(r) {
  const t = (r.totals && r.totals[0]) || {};
  const tot = {
    orders: n(t.orders),
    customers: n(t.customers),
    gmv: n(t.gmv),
    discount: n(t.discount),
    subtotal: n(t.subtotal),
    net_orders: n(t.net_orders),
    net_revenue: n(t.net_revenue),
    cancelled_orders: n(t.cancelled_orders),
    cancelled_amount: n(t.cancelled_amount),
    returned_orders: n(t.returned_orders),
    returned_amount: n(t.returned_amount),
    delivered_orders: n(t.delivered_orders),
    paid_orders: n(t.paid_orders),
    paid_amount: n(t.paid_amount),
    coupon_orders: n(t.coupon_orders),
  };
  const b = (r.basket && r.basket[0]) || {};
  const basket = { orders_with_items: n(b.orders_with_items), units: n(b.units), items_value: n(b.items_value), products: n(b.products) };

  const tx = (r.transactions || []).map((x) => ({ ...x, n: n(x.n), amount: n(x.amount), avg_minutes: x.avg_minutes === null ? null : n(x.avg_minutes) }));
  const isRefund = (x) => REFUND_KINDS.includes(x.kind);
  const group = (key) =>
    Object.values(
      tx.reduce((acc, x) => {
        acc[x[key]] = acc[x[key]] || { [key]: x[key], n: 0, amount: 0 };
        acc[x[key]].n += x.n;
        acc[x[key]].amount += x.amount;
        return acc;
      }, {}),
    ).sort((a, c) => c.amount - a.amount);
  const timed = tx.filter((x) => x.avg_minutes !== null && !isRefund(x));
  const timedN = timed.reduce((s, x) => s + x.n, 0);
  const refunds = tx.filter(isRefund);

  const sepayDaily = (r.sepayDaily || []).map((x) => ({
    day: x.day,
    in_amount: n(x.in_amount),
    out_amount: n(x.out_amount),
    in_count: n(x.in_count),
    out_count: n(x.out_count),
    matched_count: n(x.matched_count),
  }));
  const sIn = sepayDaily.reduce((s, x) => s + x.in_amount, 0);
  const sInN = sepayDaily.reduce((s, x) => s + x.in_count, 0);

  const rates = {
    cancel_rate: ratio(tot.cancelled_orders, tot.orders),
    return_rate: ratio(tot.returned_orders, tot.delivered_orders), // returned / orders that reached the customer
    return_value_rate: ratio(tot.returned_amount, tot.gmv),
    net_ratio: ratio(tot.net_revenue, tot.gmv),
    paid_rate: ratio(tot.paid_orders, tot.net_orders),
    discount_rate: ratio(tot.discount, tot.gmv + tot.discount),
    coupon_rate: ratio(tot.coupon_orders, tot.orders),
    aov_gmv: ratio(tot.gmv, tot.orders),
    aov_net: ratio(tot.net_revenue, tot.net_orders),
    units_per_order: ratio(basket.units, basket.orders_with_items),
    avg_item_price: ratio(basket.items_value, basket.units),
    revenue_per_customer: ratio(tot.net_revenue, tot.customers),
    sepay_match_rate: ratio(sepayDaily.reduce((s, x) => s + x.matched_count, 0), sInN),
    collected_vs_net: ratio(sIn, tot.net_revenue),
  };

  return {
    statuses: statusSets(),
    totals: tot,
    rates,
    basket,
    by_day: (r.daily || []).map((x) => ({
      day: x.day,
      orders: n(x.orders),
      gmv: n(x.gmv),
      net: n(x.net),
      cancelled: n(x.cancelled),
      returned: n(x.returned),
      net_orders: n(x.net_orders),
      returned_orders: n(x.returned_orders),
      cancelled_orders: n(x.cancelled_orders),
    })),
    heat: (r.heat || []).map((x) => ({ dow: n(x.dow), hour: n(x.hour), orders: n(x.orders), net: n(x.net) })),
    bands: BANDS.map((lo, i) => {
      const row = (r.bands || []).find((x) => n(x.band) === i) || {};
      return { band: i, from: lo, to: BANDS[i + 1] || null, orders: n(row.orders), gmv: n(row.gmv) };
    }),
    by_method: (r.methods || []).map((x) => {
      const m = {
        payment_method: x.payment_method,
        orders: n(x.orders),
        gmv: n(x.gmv),
        cancelled_orders: n(x.cancelled_orders),
        returned_orders: n(x.returned_orders),
        delivered_orders: n(x.delivered_orders),
        paid_orders: n(x.paid_orders),
        net_orders: n(x.net_orders),
      };
      return { ...m, cancel_rate: ratio(m.cancelled_orders, m.orders), return_rate: ratio(m.returned_orders, m.delivered_orders), paid_rate: ratio(m.paid_orders, m.net_orders) };
    }),
    categories: (r.categories || []).map((x) => ({ category: x.category, revenue: n(x.revenue), units: n(x.units), orders: n(x.orders) })),
    transactions: {
      available: Boolean(r.transactions),
      count: tx.reduce((s, x) => s + x.n, 0),
      amount: tx.filter((x) => !isRefund(x)).reduce((s, x) => s + x.amount, 0),
      refund_count: refunds.reduce((s, x) => s + x.n, 0),
      refund_amount: refunds.reduce((s, x) => s + x.amount, 0),
      avg_minutes_to_process: timedN ? timed.reduce((s, x) => s + x.avg_minutes * x.n, 0) / timedN : null,
      by_kind: group('kind'),
      by_status: group('status'),
      by_gateway: group('gateway'),
      by_day: (r.transactionsDaily || []).map((x) => ({ day: x.day, payments: n(x.payments), refunds: n(x.refunds) })),
    },
    sepay: {
      available: Boolean(r.sepayDaily),
      in_amount: sIn,
      out_amount: sepayDaily.reduce((s, x) => s + x.out_amount, 0),
      in_count: sInN,
      out_count: sepayDaily.reduce((s, x) => s + x.out_count, 0),
      by_day: sepayDaily,
      by_hour: Array.from({ length: 24 }, (_, h) => {
        const row = (r.sepayHours || []).find((x) => n(x.hour) === h) || {};
        return { hour: h, n: n(row.n), amount: n(row.amount) };
      }),
      by_bank: (r.sepayBanks || []).map((x) => ({ bank: x.bank, n: n(x.n), amount: n(x.amount) })),
    },
    available: {
      items: Boolean(r.basket),
      categories: Boolean(r.categories),
      transactions: Boolean(r.transactions),
      sepay: Boolean(r.sepayDaily),
    },
  };
}

const OPTIONAL = ['basket', 'categories', 'transactions', 'transactionsDaily', 'sepayDaily', 'sepayHours', 'sepayBanks'];

/** q(sql, params) returns plain rows; t(name) quotes a table name for the dialect. */
function createCommerceQueries(kind, q, t, log = console) {
  const d = dialect(kind, t);
  return {
    async commerce(tenant, { from, to }) {
      const p = d.params(tenant, from, to);
      const names = ['totals', 'daily', 'heat', 'bands', 'methods', ...OPTIONAL];
      const rows = await Promise.all(
        names.map((name) =>
          q(d[name], p).catch((err) => {
            // the four order queries must work; the others may hit a table that is not synced yet
            if (!OPTIONAL.includes(name)) throw err;
            log.warn(`[commerce] ${name} skipped: ${err.message}`); // eslint-disable-line no-console
            return null;
          }),
        ),
      );
      return summarizeCommerce(Object.fromEntries(names.map((name, i) => [name, rows[i]])));
    },
  };
}

module.exports = { createCommerceQueries, summarizeCommerce, statusSets, BANDS };
