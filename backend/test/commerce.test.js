'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createCommerceQueries, summarizeCommerce } = require('../src/modules/analytics/commerce');
const { createBigQueryAnalyticsService } = require('../src/modules/analytics/analytics.bigquery');

const rows = {
  totals: [
    {
      orders: '10', customers: '8', gmv: '10000000', discount: '500000', subtotal: '10500000',
      net_orders: '7', net_revenue: '7000000', cancelled_orders: '2', cancelled_amount: '2000000',
      returned_orders: '1', returned_amount: '1000000', delivered_orders: '5', paid_orders: '6', paid_amount: '6000000', coupon_orders: '3',
    },
  ],
  daily: [{ day: '2026-11-01', orders: '10', gmv: '10000000', net: '7000000', cancelled: '2000000', returned: '1000000' }],
  heat: [{ dow: 1, hour: 20, orders: 4, net: '4000000' }],
  bands: [{ band: 2, orders: 5, gmv: '7500000' }],
  methods: [{ payment_method: 'cod', orders: 4, gmv: '4000000', cancelled_orders: 2, returned_orders: 1, delivered_orders: 2, paid_orders: 1, net_orders: 1 }],
  basket: [{ orders_with_items: 7, units: 14, items_value: '7000000', products: 5 }],
  categories: [{ category: 'Tranh', revenue: '3000000', units: 3, orders: 2 }],
  transactions: [
    { kind: 'payment', status: 'success', gateway: 'sepay', n: 6, amount: '6000000', avg_minutes: 4 },
    { kind: 'payment', status: 'pending', gateway: 'cod', n: 4, amount: '4000000', avg_minutes: null },
    { kind: 'refund', status: 'success', gateway: 'sepay', n: 1, amount: '1000000', avg_minutes: 60 },
  ],
  transactionsDaily: [{ day: '2026-11-01', payments: '10000000', refunds: '1000000' }],
  sepayDaily: [{ day: '2026-11-01', in_amount: '6000000', out_amount: '500000', in_count: 5, out_count: 1, matched_count: 4 }],
  sepayHours: [{ hour: 9, n: 3, amount: '3000000' }],
  sepayBanks: [{ bank: 'Vietcombank', n: 5, amount: '6000000' }],
};

test('summarizeCommerce: GMV splits into net + cancelled + returned, rates use the right denominators', () => {
  const s = summarizeCommerce(rows);
  const t = s.totals;
  assert.strictEqual(t.net_revenue + t.cancelled_amount + t.returned_amount, t.gmv);
  assert.strictEqual(s.rates.cancel_rate, 0.2); // 2 of 10 orders
  assert.strictEqual(s.rates.return_rate, 0.2); // 1 of 5 orders that reached the customer
  assert.strictEqual(s.rates.return_value_rate, 0.1);
  assert.strictEqual(s.rates.net_ratio, 0.7);
  assert.strictEqual(s.rates.aov_net, 1000000);
  assert.strictEqual(s.rates.units_per_order, 2);
  assert.strictEqual(s.rates.sepay_match_rate, 0.8);
  assert.strictEqual(s.by_method[0].cancel_rate, 0.5);
  // refunds are counted apart from payments; processing time averages payments only, weighted by count
  assert.strictEqual(s.transactions.amount, 10000000);
  assert.strictEqual(s.transactions.refund_amount, 1000000);
  assert.strictEqual(s.transactions.avg_minutes_to_process, 4);
  // every band and every hour is present, empty ones as 0
  assert.strictEqual(s.bands.length, 5);
  assert.strictEqual(s.bands[2].orders, 5);
  assert.strictEqual(s.sepay.by_hour.length, 24);
  assert.strictEqual(s.sepay.by_hour[9].n, 3);
});

test('summarizeCommerce: no denominator gives null rates, never NaN or Infinity', () => {
  const s = summarizeCommerce({ totals: [{}] });
  for (const v of Object.values(s.rates)) assert.strictEqual(v, null);
  assert.deepStrictEqual(s.available, { items: false, categories: false, transactions: false, sepay: false });
});

test('a table that is not synced yet empties its own part instead of failing the page', async () => {
  const warnings = [];
  const q = async (sql) => {
    if (sql.includes('stg_firebase_transactions')) throw new Error('Table not found');
    return [];
  };
  const svc = createCommerceQueries('mysql', q, (x) => `\`${x}\``, { warn: (m) => warnings.push(m) });
  const r = await svc.commerce('default', { from: '2026-11-01', to: '2026-11-07' });
  assert.strictEqual(r.available.transactions, false);
  assert.strictEqual(r.available.sepay, true);
  assert.ok(warnings.length >= 1);
  // the order queries are not optional
  const bad = createCommerceQueries('mysql', async () => { throw new Error('boom'); }, (x) => x, { warn() {} });
  await assert.rejects(bad.commerce('default', { from: '2026-11-01', to: '2026-11-07' }), /boom/);
});

test('MySQL: every query binds tenant, from, to in that order; status lists never come from input', async () => {
  const calls = [];
  const svc = createCommerceQueries('mysql', async (sql, p) => (calls.push({ sql, p }), []), (x) => `\`${x}\``);
  await svc.commerce('shop1', { from: '2026-11-01', to: '2026-11-07' });
  for (const c of calls) {
    assert.deepStrictEqual(c.p, ['shop1', '2026-11-01', '2026-11-07']);
    assert.strictEqual((c.sql.match(/\?/g) || []).length, 3, c.sql);
  }
});

test('BigQuery: commerce uses the dataset and named parameters', async () => {
  const calls = [];
  const client = { query: async (opts) => (calls.push(opts), [[]]) };
  const svc = createBigQueryAnalyticsService({ client, config: { projectId: 'p', dataset: 'data_flow', location: 'asia-southeast1' } });
  await svc.commerce('shop1', { from: '2026-11-01', to: '2026-11-07' });
  assert.ok(calls.length >= 10);
  for (const c of calls) {
    assert.deepStrictEqual(c.params, { tenant: 'shop1', from: '2026-11-01', to: '2026-11-07' });
    assert.ok(!c.query.includes('shop1'));
  }
  assert.ok(calls.some((c) => c.query.includes('`p.data_flow.fact_payments`')));
});
