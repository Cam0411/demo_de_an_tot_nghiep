'use strict';

// Order analytics read straight from stg_firebase_orders (and stg_firebase_documents for promotions),
// so the dashboard shows Firebase orders as soon as the Firebase connector has run, without waiting
// for fact_* / mart_* to be rebuilt. One SQL set per dialect (MySQL / BigQuery), one shared summary.
//
// Customers: email / name / phone are hashed by the connector (PII), so a customer is shown as a short
// stable code (KH-xxxxxx) derived from the hashed customer_id.

const EXCLUDED = (process.env.ORDER_EXCLUDED_STATUSES || 'cancelled,canceled,refunded,failed')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const UNPAID = ['unpaid', 'pending', 'awaiting_payment', ''];
const COD = ['cod', 'cash_on_delivery', 'cash'];

const list = (xs) => xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(', '); // constants only, never user input

function dialect(kind, t) {
  const my = kind === 'mysql';
  const date = my ? "DATE(CONVERT_TZ(o.created_at, '+00:00', '+07:00'))" : "DATE(o.created_at, 'Asia/Ho_Chi_Minh')";
  const range = my ? 'BETWEEN ? AND ?' : 'BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)';
  const tenant = my ? '?' : '@tenant';
  const notDeleted = my ? 'o.is_deleted = 0' : 'NOT o.is_deleted';
  const lower = (c) => `LOWER(COALESCE(${c}, ''))`;
  const revenue = `${lower('o.status')} NOT IN (${list(EXCLUDED)})`;
  const unpaid = `${lower('o.payment_status')} IN (${list(UNPAID)})`;
  const cod = `${lower('o.payment_method')} IN (${list(COD)})`;
  const where = `o.tenant_id = ${tenant} AND ${notDeleted} AND ${date} ${range}`;
  const orders = t('stg_firebase_orders');
  const json = my
    ? (field) => `JSON_UNQUOTE(JSON_EXTRACT(d.data, '$.${field}'))`
    : (field) => `JSON_VALUE(d.data, '$.${field}')`;
  return {
    params: (tenantId, from, to, extra = {}) => (my ? [tenantId, from, to, ...Object.values(extra)] : { tenant: tenantId, from, to, ...extra }),
    limit: my ? '?' : '@limit',

    groups: `
      SELECT COALESCE(o.status, '(trống)') AS status, COALESCE(o.payment_status, '(trống)') AS payment_status,
             COALESCE(o.payment_method, '(trống)') AS payment_method,
             COUNT(*) AS orders, SUM(o.total_amount) AS amount,
             SUM(CASE WHEN o.coupon_code IS NOT NULL AND o.coupon_code <> '' THEN 1 ELSE 0 END) AS coupon_orders,
             SUM(COALESCE(o.discount_amount, 0) + COALESCE(o.combo_discount, 0)) AS discount
        FROM ${orders} o
       WHERE ${where}
       GROUP BY 1, 2, 3`,

    totals: `
      SELECT COUNT(*) AS orders, COUNT(DISTINCT o.customer_id) AS customers,
             SUM(CASE WHEN ${revenue} THEN o.total_amount ELSE 0 END) AS revenue,
             SUM(CASE WHEN ${revenue} THEN 1 ELSE 0 END) AS revenue_orders,
             SUM(CASE WHEN ${cod} THEN 1 ELSE 0 END) AS cod_orders,
             SUM(CASE WHEN ${cod} THEN o.total_amount ELSE 0 END) AS cod_amount,
             SUM(CASE WHEN ${unpaid} AND ${revenue} THEN 1 ELSE 0 END) AS unpaid_orders,
             SUM(CASE WHEN ${unpaid} AND ${revenue} THEN o.total_amount ELSE 0 END) AS unpaid_amount,
             SUM(CASE WHEN NOT (${revenue}) THEN 1 ELSE 0 END) AS cancelled_orders,
             MIN(o.created_at) AS first_order_at, MAX(o.created_at) AS last_order_at
        FROM ${orders} o
       WHERE ${where}`,

    daily: `
      SELECT ${my ? `DATE_FORMAT(${date}, '%Y-%m-%d')` : `FORMAT_DATE('%Y-%m-%d', ${date})`} AS day,
             COUNT(*) AS orders,
             SUM(CASE WHEN ${revenue} THEN 1 ELSE 0 END) AS revenue_orders,
             SUM(CASE WHEN ${revenue} THEN o.total_amount ELSE 0 END) AS revenue,
             SUM(CASE WHEN ${cod} THEN 1 ELSE 0 END) AS cod_orders
        FROM ${orders} o
       WHERE ${where}
       GROUP BY 1
       ORDER BY 1`,

    unpaid: `
      SELECT o.order_code, o.order_id, o.created_at, o.status, o.payment_status, o.payment_method, o.total_amount,
             ${cod} AS is_cod
        FROM ${orders} o
       WHERE ${where} AND ${unpaid} AND ${revenue}
       ORDER BY o.created_at DESC
       LIMIT ${my ? '?' : '@limit'}`,

    customers: `
      SELECT o.customer_id, COUNT(*) AS orders,
             SUM(CASE WHEN ${revenue} THEN o.total_amount ELSE 0 END) AS revenue,
             SUM(CASE WHEN ${cod} THEN 1 ELSE 0 END) AS cod_orders,
             SUM(CASE WHEN NOT (${revenue}) THEN 1 ELSE 0 END) AS cancelled_orders,
             SUM(CASE WHEN ${unpaid} AND ${revenue} THEN 1 ELSE 0 END) AS unpaid_orders,
             MIN(o.created_at) AS first_order_at, MAX(o.created_at) AS last_order_at
        FROM ${orders} o
       WHERE ${where} AND o.customer_id IS NOT NULL AND o.customer_id <> ''
       GROUP BY o.customer_id
       ORDER BY orders DESC, revenue DESC
       LIMIT ${my ? '?' : '@limit'}`,

    coupons: `
      SELECT o.coupon_code, COUNT(*) AS orders,
             SUM(COALESCE(o.discount_amount, 0) + COALESCE(o.combo_discount, 0)) AS discount,
             SUM(CASE WHEN ${revenue} THEN o.total_amount ELSE 0 END) AS revenue,
             MAX(o.created_at) AS last_used_at
        FROM ${orders} o
       WHERE ${where} AND o.coupon_code IS NOT NULL AND o.coupon_code <> ''
       GROUP BY o.coupon_code
       ORDER BY orders DESC
       LIMIT 50`,

    catalog: `
      SELECT d.collection, d.document_id,
             COALESCE(${json('name')}, ${json('title')}, ${json('code')}, d.document_id) AS name,
             ${json('code')} AS code,
             COALESCE(${json('isActive')}, ${json('active')}, ${json('status')}) AS active,
             d.source_created_at AS created_at
        FROM ${t('stg_firebase_documents')} d
       WHERE d.tenant_id = ${tenant} AND ${my ? 'd.is_deleted = 0' : 'NOT d.is_deleted'}
         AND d.collection IN ('promotions', 'coupons')
       ORDER BY d.collection, d.source_created_at DESC
       LIMIT 100`,

    // Cohort: customers grouped by the month of their FIRST (non-cancelled) order, then counted again in
    // every later month they ordered. Cohort months are limited to the selected range; activity runs to today.
    cohort: my
      ? `
      WITH ord AS (
        SELECT o.customer_id, DATE_FORMAT(CONVERT_TZ(o.created_at, '+00:00', '+07:00'), '%Y-%m-01') AS m
          FROM ${orders} o
         WHERE o.tenant_id = ? AND o.is_deleted = 0 AND o.customer_id IS NOT NULL AND o.customer_id <> '' AND ${revenue}),
      firsts AS (SELECT customer_id, MIN(m) AS cohort FROM ord GROUP BY customer_id)
      SELECT DATE_FORMAT(f.cohort, '%Y-%m') AS cohort,
             PERIOD_DIFF(DATE_FORMAT(ord.m, '%Y%m'), DATE_FORMAT(f.cohort, '%Y%m')) AS k,
             COUNT(DISTINCT ord.customer_id) AS customers
        FROM ord JOIN firsts f ON f.customer_id = ord.customer_id
       WHERE f.cohort BETWEEN DATE_FORMAT(?, '%Y-%m-01') AND ?
       GROUP BY 1, 2
       ORDER BY 1, 2`
      : `
      WITH ord AS (
        SELECT o.customer_id, DATE_TRUNC(DATE(o.created_at, 'Asia/Ho_Chi_Minh'), MONTH) AS m
          FROM ${orders} o
         WHERE o.tenant_id = @tenant AND NOT o.is_deleted AND o.customer_id IS NOT NULL AND o.customer_id <> '' AND ${revenue}),
      firsts AS (SELECT customer_id, MIN(m) AS cohort FROM ord GROUP BY customer_id)
      SELECT FORMAT_DATE('%Y-%m', f.cohort) AS cohort, DATE_DIFF(ord.m, f.cohort, MONTH) AS k,
             COUNT(DISTINCT ord.customer_id) AS customers
        FROM ord JOIN firsts f ON f.customer_id = ord.customer_id
       WHERE f.cohort BETWEEN DATE_TRUNC(CAST(@from AS DATE), MONTH) AND CAST(@to AS DATE)
       GROUP BY 1, 2
       ORDER BY 1, 2`,

    // new vs returning inside the range: "returning" = first order was before the range started.
    // No correlated subqueries (the BigQuery emulator and some engines choke on them).
    repeat: `
      WITH firsts AS (
        SELECT o.customer_id, MIN(${date}) AS first_ever
          FROM ${orders} o
         WHERE o.tenant_id = ${tenant} AND ${notDeleted} AND ${revenue}
         GROUP BY o.customer_id),
      inr AS (
        SELECT o.customer_id, COUNT(*) AS n
          FROM ${orders} o
         WHERE ${where} AND ${revenue} AND o.customer_id IS NOT NULL AND o.customer_id <> ''
         GROUP BY o.customer_id)
      SELECT COUNT(*) AS customers,
             SUM(CASE WHEN inr.n >= 2 THEN 1 ELSE 0 END) AS repeat_customers,
             SUM(CASE WHEN f.first_ever < ${my ? '?' : 'CAST(@from AS DATE)'} THEN 1 ELSE 0 END) AS returning_customers
        FROM inr JOIN firsts f ON f.customer_id = inr.customer_id`,

    // registered customers (Firestore `customers`, typed in stg_firebase_customers) vs. who ever ordered
    registered: `
      SELECT COUNT(*) AS registered,
             SUM(CASE WHEN oc.customer_id IS NOT NULL THEN 1 ELSE 0 END) AS with_orders,
             SUM(CASE WHEN ${my ? "DATE(CONVERT_TZ(c.created_at, '+00:00', '+07:00'))" : "DATE(c.created_at, 'Asia/Ho_Chi_Minh')"} ${range} THEN 1 ELSE 0 END) AS new_in_range
        FROM ${t('stg_firebase_customers')} c
        LEFT JOIN (SELECT DISTINCT o.customer_id FROM ${orders} o WHERE o.tenant_id = ${tenant} AND ${notDeleted}) oc
          ON oc.customer_id = c.customer_id
       WHERE c.tenant_id = ${tenant} AND ${my ? 'c.is_deleted = 0' : 'NOT c.is_deleted'}`,

    // what each Firestore collection holds in the warehouse (keys of the newest document only, never values)
    collections: `
      SELECT d.collection, COUNT(*) AS documents,
             SUM(CASE WHEN d.is_deleted ${my ? '= 1' : ''} THEN 1 ELSE 0 END) AS deleted,
             MAX(d.loaded_at) AS loaded_at, MIN(d.source_created_at) AS first_created_at, MAX(d.source_created_at) AS last_created_at
        FROM ${t('stg_firebase_documents')} d
       WHERE d.tenant_id = ${tenant}
       GROUP BY d.collection
       ORDER BY d.collection`,
    collectionSample: `
      SELECT collection, data FROM (
        SELECT d.collection, d.data,
               ROW_NUMBER() OVER (PARTITION BY d.collection ORDER BY d.source_created_at DESC) AS rn
          FROM ${t('stg_firebase_documents')} d
         WHERE d.tenant_id = ${tenant} AND ${my ? 'd.is_deleted = 0' : 'NOT d.is_deleted'}) s
       WHERE rn = 1`,

    promoProducts: `
      SELECT COUNT(*) AS n FROM ${t('stg_firebase_documents')} d
       WHERE d.tenant_id = ${tenant} AND ${my ? 'd.is_deleted = 0' : 'NOT d.is_deleted'} AND d.collection = 'promotion_products'`,
  };
}

const n = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

/** Group rows -> the shape the dashboard draws. */
function summarize(groups, totalsRow) {
  const t = totalsRow || {};
  const by = (key) => {
    const acc = {};
    for (const g of groups) {
      const k = g[key];
      acc[k] = acc[k] || { [key]: k, orders: 0, amount: 0 };
      acc[k].orders += n(g.orders);
      acc[k].amount += n(g.amount);
    }
    return Object.values(acc).sort((a, b) => b.orders - a.orders);
  };
  const totals = {
    orders: n(t.orders),
    customers: n(t.customers),
    revenue: n(t.revenue),
    revenue_orders: n(t.revenue_orders),
    cod_orders: n(t.cod_orders),
    cod_amount: n(t.cod_amount),
    unpaid_orders: n(t.unpaid_orders),
    unpaid_amount: n(t.unpaid_amount),
    cancelled_orders: n(t.cancelled_orders),
    coupon_orders: groups.reduce((s, g) => s + n(g.coupon_orders), 0),
    discount: groups.reduce((s, g) => s + n(g.discount), 0),
    first_order_at: t.first_order_at || null,
    last_order_at: t.last_order_at || null,
  };
  totals.aov = totals.revenue_orders ? totals.revenue / totals.revenue_orders : 0;
  return {
    totals,
    by_status: by('status'),
    by_payment_status: by('payment_status'),
    by_method: by('payment_method'),
    // status x method, for "COD đang ở trạng thái nào"
    matrix: groups.map((g) => ({ status: g.status, payment_method: g.payment_method, payment_status: g.payment_status, orders: n(g.orders), amount: n(g.amount) })),
  };
}

// Which collections have a typed table and which fields are hashed PII (mirror of firebase_entities.yaml)
const TYPED = {
  orders: 'stg_firebase_orders',
  products: 'stg_firebase_products',
  transactions: 'stg_firebase_transactions',
  customers: 'stg_firebase_customers',
};
const EXPECTED = ['orders', 'products', 'transactions', 'customers', 'users', 'coupons', 'promotions', 'promotion_products', 'catalogs'];
const PII = new Set(['customerEmail', 'customerPhone', 'customerName', 'shippingAddress', 'giftRecipientName', 'giftCardMessage', 'email', 'phone', 'full_name', 'displayName']);

/** Pivot cohort rows -> [{cohort, size, cells: [{k, customers, pct}]}], k = months since first order. */
function buildCohort(rows) {
  const by = new Map();
  for (const r of rows) {
    const c = String(r.cohort);
    if (!by.has(c)) by.set(c, []);
    by.get(c).push({ k: n(r.k), customers: n(r.customers) });
  }
  const out = [];
  for (const [cohort, cells] of [...by.entries()].sort()) {
    cells.sort((a, b) => a.k - b.k);
    const size = (cells.find((x) => x.k === 0) || { customers: 0 }).customers;
    out.push({ cohort, size, cells: cells.map((x) => ({ ...x, pct: size ? x.customers / size : 0 })) });
  }
  const maxK = out.reduce((m, r) => Math.max(m, ...r.cells.map((x) => x.k)), 0);
  return { cohorts: out, months: maxK + 1 };
}

function keysOf(data) {
  let obj = data;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return [];
    }
  }
  if (!obj || typeof obj !== 'object') return [];
  return Object.keys(obj).sort().map((k) => ({ field: k, pii: PII.has(k) }));
}

const customerCode = (id) => (id ? `KH-${String(id).replace(/^h:/, '').slice(0, 6).toUpperCase()}` : '—');

/** Wire the four order endpoints for one data source. q(sql, params) returns plain rows. */
function createOrderQueries(kind, q, t) {
  const d = dialect(kind, t);
  return {
    async ordersOverview(tenant, { from, to }) {
      const [groups, totals, daily] = await Promise.all([
        q(d.groups, d.params(tenant, from, to)),
        q(d.totals, d.params(tenant, from, to)),
        q(d.daily, d.params(tenant, from, to)),
      ]);
      return {
        ...summarize(groups, totals[0]),
        by_day: daily.map((r) => ({ day: r.day, orders: n(r.orders), revenue_orders: n(r.revenue_orders), revenue: n(r.revenue), cod_orders: n(r.cod_orders) })),
      };
    },
    unpaidOrders(tenant, { from, to }, limit = 20) {
      return q(d.unpaid, d.params(tenant, from, to, { limit }));
    },
    async topCustomers(tenant, { from, to }, limit = 10) {
      const rows = await q(d.customers, d.params(tenant, from, to, { limit }));
      // only the short code leaves the server, never the full hash
      return rows.map(({ customer_id: id, ...r }) => ({ customer: customerCode(id), ...r }));
    },
    async customerCohort(tenant, { from, to }) {
      const p = kind === 'mysql' ? [tenant, from, to] : { tenant, from, to };
      const [rows, rep] = await Promise.all([
        q(d.cohort, p),
        q(d.repeat, kind === 'mysql' ? [tenant, tenant, from, to, from] : { tenant, from, to }),
      ]);
      let registered = null;
      try {
        // MySQL placeholders follow the text: date range (SELECT list), tenant (join), tenant (WHERE)
        const r = await q(d.registered, kind === 'mysql' ? [from, to, tenant, tenant] : { tenant, from, to });
        registered = r[0] ? { registered: n(r[0].registered), with_orders: n(r[0].with_orders), new_in_range: n(r[0].new_in_range) } : null;
      } catch {
        registered = null; // stg_firebase_customers not created / not synced yet
      }
      const x = rep[0] || {};
      return {
        ...buildCohort(rows),
        customers: n(x.customers),
        repeat_customers: n(x.repeat_customers),
        returning_customers: n(x.returning_customers),
        registered,
      };
    },
    async firebaseCollections(tenant) {
      const p = kind === 'mysql' ? [tenant] : { tenant };
      const [counts, samples] = await Promise.all([q(d.collections, p), q(d.collectionSample, p)]);
      const fields = new Map(samples.map((r) => [r.collection, keysOf(r.data)]));
      const seen = new Map(counts.map((r) => [r.collection, r]));
      const names = [...new Set([...EXPECTED, ...seen.keys()])];
      return names.map((name) => {
        const r = seen.get(name) || {};
        const docs = n(r.documents) - n(r.deleted);
        const typed = TYPED[name] || null;
        const status = !seen.has(name) ? 'missing' : typed ? 'typed' : 'json';
        return {
          collection: name,
          documents: docs,
          deleted: n(r.deleted),
          typed_table: typed,
          status,
          configured: EXPECTED.includes(name),
          loaded_at: r.loaded_at || null,
          first_created_at: r.first_created_at || null,
          last_created_at: r.last_created_at || null,
          fields: fields.get(name) || [],
        };
      });
    },
    async promotions(tenant, { from, to }) {
      const [coupons, catalog, pp] = await Promise.all([
        q(d.coupons, d.params(tenant, from, to)),
        q(d.catalog, kind === 'mysql' ? [tenant] : { tenant }),
        q(d.promoProducts, kind === 'mysql' ? [tenant] : { tenant }),
      ]);
      return { coupons, catalog, promotion_products: n(pp[0] && pp[0].n) };
    },
  };
}

module.exports = { createOrderQueries, summarize, customerCode, buildCohort, keysOf, EXCLUDED };
