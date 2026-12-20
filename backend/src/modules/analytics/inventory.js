'use strict';

// "Tồn kho" page: every live product with its stock, price and what sold in the period
// (lines of net orders: not cancelled, not returned), then summaries computed in JS.
// days_of_cover = stock / (units sold per day in the period): how long the stock lasts at this pace.

const { statusSets } = require('./commerce');

const LOW = () => Math.max(0, Number(process.env.INVENTORY_LOW_STOCK || 5));
const list = (xs) => xs.map((x) => `'${x.replace(/'/g, "''")}'`).join(', '); // constants only

function inventorySql(kind, t) {
  const my = kind === 'mysql';
  const { returned, cancelled } = statusSets();
  const day = (c) => (my ? `DATE(CONVERT_TZ(${c}, '+00:00', '+07:00'))` : `DATE(${c}, 'Asia/Ho_Chi_Minh')`);
  const range = my ? 'BETWEEN ? AND ?' : 'BETWEEN CAST(@from AS DATE) AND CAST(@to AS DATE)';
  const tenant = my ? '?' : '@tenant';
  const alive = (a) => (my ? `${a}.is_deleted = 0` : `NOT ${a}.is_deleted`);
  const st = `LOWER(COALESCE(o.status, ''))`;
  return `
    SELECT p.product_id, p.name, COALESCE(NULLIF(p.category, ''), 'Chưa phân loại') AS category, p.price, p.stock,
           COALESCE(s.units, 0) AS units_sold, COALESCE(s.revenue, 0) AS revenue, COALESCE(s.orders, 0) AS orders
      FROM ${t('stg_firebase_products')} p
      LEFT JOIN (
            SELECT i.product_id, SUM(COALESCE(i.quantity, 0)) AS units, SUM(COALESCE(i.price, 0) * COALESCE(i.quantity, 0)) AS revenue,
                   COUNT(DISTINCT i.order_id) AS orders
              FROM ${t('stg_firebase_orders')} o
              JOIN ${t('stg_firebase_order_items')} i ON i.tenant_id = o.tenant_id AND i.order_id = o.order_id
             WHERE o.tenant_id = ${tenant} AND ${alive('o')} AND ${day('o.created_at')} ${range}
               AND ${st} NOT IN (${list([...returned, ...cancelled])})
             GROUP BY i.product_id
           ) s ON s.product_id = p.product_id
     WHERE p.tenant_id = ${tenant} AND ${alive('p')}
     ORDER BY p.product_id
     LIMIT 5000`;
}

const n = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/** rows -> {summary, by_category, products} (pure, unit-tested). */
function summarizeInventory(rows, { from, to }, low = LOW()) {
  const days = Math.max(1, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5) + 1);
  const products = (rows || []).map((r) => {
    const stock = n(r.stock);
    const price = n(r.price);
    const units = n(r.units_sold) || 0;
    const perDay = units / days;
    let state = 'ok';
    if (stock === null) state = 'unknown';
    else if (stock <= 0) state = 'out';
    else if (stock <= low) state = 'low';
    return {
      product_id: r.product_id,
      name: r.name || r.product_id,
      category: r.category,
      price,
      stock,
      units_sold: units,
      revenue: n(r.revenue) || 0,
      orders: n(r.orders) || 0,
      stock_value: stock !== null && price !== null ? Math.max(0, stock) * price : null,
      days_of_cover: stock !== null && stock > 0 && perDay > 0 ? stock / perDay : null,
      state,
      dead: stock !== null && stock > 0 && units === 0,
    };
  });
  const sum = (xs, k) => xs.reduce((s, x) => s + (x[k] || 0), 0);
  const cats = {};
  for (const p of products) {
    const c = (cats[p.category] = cats[p.category] || { category: p.category, products: 0, stock_units: 0, stock_value: 0, units_sold: 0, revenue: 0, out: 0, low: 0 });
    c.products += 1;
    c.stock_units += Math.max(0, p.stock || 0);
    c.stock_value += p.stock_value || 0;
    c.units_sold += p.units_sold;
    c.revenue += p.revenue;
    if (p.state === 'out') c.out += 1;
    if (p.state === 'low') c.low += 1;
  }
  const dead = products.filter((p) => p.dead);
  return {
    period_days: days,
    low_stock_threshold: low,
    summary: {
      products: products.length,
      out_of_stock: products.filter((p) => p.state === 'out').length,
      low_stock: products.filter((p) => p.state === 'low').length,
      unknown_stock: products.filter((p) => p.state === 'unknown').length,
      stock_units: products.reduce((s, p) => s + Math.max(0, p.stock || 0), 0),
      stock_value: sum(products, 'stock_value'),
      units_sold: sum(products, 'units_sold'),
      revenue: sum(products, 'revenue'),
      dead_stock_products: dead.length,
      dead_stock_value: sum(dead, 'stock_value'),
      // stock turnover for the period: units sold / units on hand (higher = stock moves faster)
      sell_through: (() => {
        const onHand = products.reduce((s, p) => s + Math.max(0, p.stock || 0), 0);
        const sold = sum(products, 'units_sold');
        return sold + onHand ? sold / (sold + onHand) : null;
      })(),
    },
    by_category: Object.values(cats).sort((a, b) => b.stock_value - a.stock_value),
    products: products.sort((a, b) => {
      const rank = { out: 0, low: 1, ok: 2, unknown: 3 };
      return rank[a.state] - rank[b.state] || (a.days_of_cover ?? Infinity) - (b.days_of_cover ?? Infinity) || b.units_sold - a.units_sold;
    }),
  };
}

function createInventoryQueries(kind, q, t) {
  return {
    async inventory(tenant, range) {
      const sql = inventorySql(kind, t);
      const params = kind === 'mysql' ? [tenant, range.from, range.to, tenant] : { tenant, from: range.from, to: range.to };
      return summarizeInventory(await q(sql, params), range);
    },
  };
}

module.exports = { createInventoryQueries, summarizeInventory, inventorySql };
