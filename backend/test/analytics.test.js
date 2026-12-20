'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { mountAnalytics } = require('../src/modules/analytics');

function fakePool(rows = [{ business_date: '2026-11-20', orders_count: 3 }]) {
  const calls = [];
  return { calls, query: async ({ sql, values }) => (calls.push({ sql, params: values }), [rows]) };
}

async function request(app, path, headers = {}) {
  const server = http.createServer(app).listen(0);
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

function makeApp(pool, authorize) {
  const app = express();
  const authenticate = (req, res, next) =>
    req.get('authorization') === 'Bearer ok' ? ((req.user = { tenantId: 'shop1' }), next()) : res.status(401).json({ error: 'no' });
  mountAnalytics(app, { pool, authenticate, authorize });
  return app;
}

test('requires authentication', async () => {
  const res = await request(makeApp(fakePool()), '/api/analytics/daily?from=2026-11-01&to=2026-11-20');
  assert.strictEqual(res.status, 401);
});

test('returns daily mart rows with tenant from the user, parameterised', async () => {
  const pool = fakePool();
  const res = await request(makeApp(pool), '/api/analytics/daily?from=2026-11-01&to=2026-11-20', { authorization: 'Bearer ok' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body.data[0].orders_count, 3);
  assert.deepStrictEqual(pool.calls[0].params, ['shop1', '2026-11-01', '2026-11-20']);
  assert.match(pool.calls[0].sql, /FROM mart_daily_business/);
});

test('validates date range', async () => {
  const auth = { authorization: 'Bearer ok' };
  const app = makeApp(fakePool());
  assert.strictEqual((await request(app, '/api/analytics/daily?from=2026-11-20&to=2026-11-01', auth)).status, 400);
  assert.strictEqual((await request(app, "/api/analytics/daily?from=2026-11-01';drop&to=x", auth)).status, 400);
  assert.strictEqual((await request(app, '/api/analytics/daily?from=2024-01-01&to=2026-01-01', auth)).status, 400);
});

test('authorization hook can forbid', async () => {
  const res = await request(makeApp(fakePool(), () => false), '/api/analytics/ops/quality', { authorization: 'Bearer ok' });
  assert.strictEqual(res.status, 403);
});

test('clamps ops/runs limit and hides internal errors', async () => {
  const pool = fakePool();
  await request(makeApp(pool), '/api/analytics/ops/runs?limit=99999', { authorization: 'Bearer ok' });
  assert.deepStrictEqual(pool.calls[0].params, [500]);
  const failing = { query: async () => { throw new Error('password authentication failed'); } };
  const res = await request(makeApp(failing), '/api/analytics/ops/quality', { authorization: 'Bearer ok' });
  assert.strictEqual(res.status, 500);
  assert.strictEqual(res.body.error, 'internal error');
});

test('typeCast returns DATE as plain string and DATETIME as UTC ISO', async () => {
  let captured;
  const pool = { query: async (opts) => ((captured = opts), [[]]) };
  require('../src/modules/analytics').createAnalyticsService(pool).latestQuality();
  await new Promise((r) => setImmediate(r));
  const cast = captured.typeCast;
  assert.strictEqual(cast({ type: 'DATE', string: () => '2026-11-20' }), '2026-11-20');
  assert.strictEqual(cast({ type: 'DATETIME', string: () => '2026-11-20 02:00:00.000000' }), '2026-11-20T02:00:00.000000Z');
  assert.strictEqual(cast({ type: 'DATETIME', string: () => null }), null);
  assert.strictEqual(cast({ type: 'LONG' }, () => 7), 7);
});
