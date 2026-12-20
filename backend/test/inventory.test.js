'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { summarizeInventory, inventorySql, createInventoryQueries } = require('../src/modules/analytics/inventory');

const rows = [
  { product_id: 'a', name: 'A', category: 'Áo', price: 100, stock: 0, units_sold: 10, revenue: 1000, orders: 8 },
  { product_id: 'b', name: 'B', category: 'Áo', price: 50, stock: 3, units_sold: 30, revenue: 1500, orders: 20 },
  { product_id: 'c', name: 'C', category: 'Quần', price: 200, stock: 20, units_sold: 0, revenue: 0, orders: 0 },
  { product_id: 'd', name: null, category: 'Quần', price: null, stock: null, units_sold: 1, revenue: 10, orders: 1 },
];

test('inventory: states, stock value, dead stock and days of cover', () => {
  const r = summarizeInventory(rows, { from: '2026-11-01', to: '2026-11-30' }, 5);
  assert.strictEqual(r.period_days, 30);
  assert.deepStrictEqual(r.products.map((p) => [p.product_id, p.state]), [['a', 'out'], ['b', 'low'], ['c', 'ok'], ['d', 'unknown']]);
  const b = r.products.find((p) => p.product_id === 'b');
  assert.strictEqual(b.days_of_cover, 3); // 3 in stock / (30 sold / 30 days)
  assert.strictEqual(r.summary.stock_value, 3 * 50 + 20 * 200);
  assert.strictEqual(r.summary.dead_stock_products, 1);
  assert.strictEqual(r.summary.dead_stock_value, 4000);
  assert.strictEqual(r.summary.units_sold, 41);
  assert.strictEqual(r.by_category[0].category, 'Quần', 'sorted by stock value');
  assert.strictEqual(r.products.find((p) => p.product_id === 'd').name, 'd');
});

test('inventory: empty input gives zeros, not NaN', () => {
  const r = summarizeInventory([], { from: '2026-11-01', to: '2026-11-01' });
  assert.strictEqual(r.summary.products, 0);
  assert.strictEqual(r.summary.sell_through, null);
});

test('inventory: MySQL uses 4 positional params, BigQuery uses named ones', async () => {
  const t = (x) => x;
  assert.strictEqual((inventorySql('mysql', t).match(/\?/g) || []).length, 4);
  assert.ok(inventorySql('bigquery', t).includes('@tenant'));
  let seen;
  const q = async (sql, params) => ((seen = params), []);
  await createInventoryQueries('mysql', q, t).inventory('default', { from: '2026-11-01', to: '2026-11-02' });
  assert.deepStrictEqual(seen, ['default', '2026-11-01', '2026-11-02', 'default']);
  await createInventoryQueries('bigquery', q, t).inventory('default', { from: '2026-11-01', to: '2026-11-02' });
  assert.deepStrictEqual(seen, { tenant: 'default', from: '2026-11-01', to: '2026-11-02' });
});
