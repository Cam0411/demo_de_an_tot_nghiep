'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BigQuery } = require('@google-cloud/bigquery');
const { createBigQueryAnalyticsService, resolveConfig, normalizeValue } = require('../src/modules/analytics/analytics.bigquery');

const config = { projectId: 'my-proj', dataset: 'data_flow', location: 'asia-southeast1' };

function fakeClient(rows = []) {
  const calls = [];
  return { calls, query: async (opts) => (calls.push(opts), [rows]) };
}

test('project defaults to the project_id inside the key file; env overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-'));
  const key = path.join(dir, 'key.json');
  fs.writeFileSync(key, JSON.stringify({ type: 'service_account', project_id: 'alert-nimbus-484012-j6' }));
  const cfg = resolveConfig({ BQ_CREDENTIALS: key });
  assert.strictEqual(cfg.projectId, 'alert-nimbus-484012-j6');
  assert.strictEqual(cfg.dataset, 'data_flow');
  assert.strictEqual(cfg.location, 'asia-southeast1');
  assert.strictEqual(cfg.keyFilename, key);
  assert.strictEqual(resolveConfig({ BQ_CREDENTIALS: key, BQ_PROJECT_ID: 'other', BQ_DATASET: 'x' }).projectId, 'other');
  assert.throws(() => resolveConfig({ BQ_CREDENTIALS: key, BQ_DATASET: 'bad`name' }), /invalid/);
});

test('queries use the configured dataset, typed parameters and no string interpolation of input', async () => {
  const client = fakeClient([]);
  const svc = createBigQueryAnalyticsService({ client, config });
  await svc.dailyBusiness('shop1', { from: '2026-11-01', to: '2026-11-20' });
  await svc.topProducts('shop1', { from: '2026-11-01', to: '2026-11-20' }, 5);
  const [daily, top] = client.calls;
  assert.match(daily.query, /FROM `my-proj\.data_flow\.mart_daily_business`/);
  assert.deepStrictEqual(daily.params, { tenant: 'shop1', from: '2026-11-01', to: '2026-11-20' });
  assert.ok(!daily.query.includes('shop1') && !daily.query.includes('2026-11-01'));
  assert.strictEqual(daily.location, 'asia-southeast1');
  assert.deepStrictEqual(top.params.limit, '5');
  assert.strictEqual(top.types.limit, 'INT64');
  assert.strictEqual(top.types.from, 'STRING');
});

test('BigQuery values become the same JSON as the MySQL service', () => {
  assert.strictEqual(normalizeValue(BigQuery.date('2026-11-20')), '2026-11-20');
  assert.strictEqual(normalizeValue(BigQuery.timestamp('2026-11-20T02:00:00Z')), '2026-11-20T02:00:00.000Z');
  const Big = require('big.js'); // eslint-disable-line global-require
  assert.strictEqual(normalizeValue(new Big('1234567890123.45')), '1234567890123.45');
  assert.strictEqual(normalizeValue(null), null);
  assert.strictEqual(normalizeValue(7), 7);
});

test('reconciliation details JSON is returned as an object', async () => {
  const svc = createBigQueryAnalyticsService({ client: fakeClient([{ check_name: 'x', details: '{"a":1}' }]), config });
  const rows = await svc.reconciliation('shop1', { from: '2026-11-01', to: '2026-11-02' });
  assert.deepStrictEqual(rows[0].details, { a: 1 });
});

test('mountAnalytics can serve BigQuery through the same routes', async () => {
  const express = require('express'); // eslint-disable-line global-require
  const http = require('node:http'); // eslint-disable-line global-require
  const { mountAnalytics } = require('../src/modules/analytics'); // eslint-disable-line global-require
  const client = fakeClient([{ product_id: 'p1', revenue: '10' }]);
  const app = express();
  mountAnalytics(app, { bigquery: { client, config }, authenticate: (req, _res, next) => ((req.user = { tenantId: 't1' }), next()) });
  const server = http.createServer(app).listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/analytics/products/top?from=2026-11-01&to=2026-11-02&limit=999`);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual((await res.json()).data, [{ product_id: 'p1', revenue: '10' }]);
    assert.strictEqual(client.calls[0].params.limit, '50'); // clamped
    assert.strictEqual(client.calls[0].params.tenant, 't1');
  } finally {
    server.close();
  }
});
