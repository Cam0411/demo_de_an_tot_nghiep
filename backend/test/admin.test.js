'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');
const { mountAdmin } = require('../src/modules/admin');
const { createJobRunner, buildCommand } = require('../src/modules/admin/jobs');
const { createStatusService, evaluateSource } = require('../src/modules/admin/status.service');

function fakeSpawn() {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit('close', null);
    calls.push({ cmd, args, opts, child });
    return child;
  };
  fn.calls = calls;
  return fn;
}

async function call(app, method, path, { headers = {}, body } = {}) {
  const server = http.createServer(app).listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test('only whitelisted jobs with validated arguments are built', () => {
  assert.deepStrictEqual(buildCommand({ type: 'bigquery' }).args, ['-m', 'scripts.sync_bigquery']);
  assert.deepStrictEqual(buildCommand({ type: 'bigquery', full: true, from: '2026-11-01', to: '2026-11-02' }).args, [
    '-m', 'scripts.sync_bigquery', '--start-date', '2026-11-01', '--end-date', '2026-11-02', '--full',
  ]);
  assert.deepStrictEqual(buildCommand({ type: 'sepay', from: '2026-11-01', to: '2026-11-02' }).args, [
    '-m', 'connectors.sepay.connector', '--mode', 'backfill', '--start-date', '2026-11-01', '--end-date', '2026-11-02',
  ]);
  assert.deepStrictEqual(buildCommand({ type: 'firebase' }).args, ['-m', 'connectors.firebase.connector', '--all']);
  assert.throws(() => buildCommand({ type: 'rm -rf /' }), /unknown job type/);
  assert.throws(() => buildCommand({ type: 'bigquery', from: '2026-11-01; drop', to: '2026-11-02' }), /YYYY-MM-DD/);
  assert.throws(() => buildCommand({ type: 'bigquery', from: '2026-11-05', to: '2026-11-01' }), /on or after/);
  const fb = buildCommand({ type: 'firebase', from: '2026-11-01', to: '2026-11-02' });
  assert.deepStrictEqual(fb.args, ['-m', 'connectors.firebase.connector', '--all', '--start-date', '2026-11-01', '--end-date', '2026-11-02']);
  assert.deepStrictEqual(fb.then, [['-m', 'transformations.runner', '--start-date', '2026-11-01', '--end-date', '2026-11-02']]);
  assert.strictEqual(buildCommand({ type: 'firebase' }).then[0][0], '-m'); // no range: rebuild last 365 days
  assert.throws(() => buildCommand({ type: 'firebase', from: '2026-11-01', to: 'x' }), /YYYY-MM-DD/);
  const lt = buildCommand({ type: 'logtype', source: 'firebase', entity: 'customers', logType: 'firebase_customers', from: '2026-11-01', to: '2026-11-02' });
  assert.deepStrictEqual(lt.args.slice(-4), ['--start-date', '2026-11-01', '--end-date', '2026-11-02']);
  assert.throws(() => buildCommand({ type: 'warehouse', full: true }), /no full option/);
});

test('job runner: no shell, one job at a time, log lines and exit status', () => {
  const spawn = fakeSpawn();
  const runner = createJobRunner({ spawn, python: 'py', cwd: '/engine', env: { A: '1' } });
  const job = runner.start({ type: 'bigquery' });
  assert.strictEqual(job.status, 'running');
  const { cmd, args, opts, child } = spawn.calls[0];
  assert.strictEqual(cmd, 'py');
  assert.deepStrictEqual(args, ['-m', 'scripts.sync_bigquery']);
  assert.strictEqual(opts.shell, false);
  assert.strictEqual(opts.cwd, '/engine');
  assert.strictEqual(opts.env.PYTHONIOENCODING, 'utf-8');
  assert.throws(() => runner.start({ type: 'ga4' }), (e) => e.status === 409);

  child.stdout.emit('data', Buffer.from('[OK  ] mart_daily_business  rows=3\n[OK  ] fact'));
  child.stderr.emit('data', Buffer.from('_orders rows=870\n'));
  child.emit('close', 0);
  const done = runner.get(job.id);
  assert.strictEqual(done.status, 'success');
  assert.strictEqual(done.exitCode, 0);
  assert.deepStrictEqual(done.log, ['[OK  ] mart_daily_business  rows=3', '[OK  ] fact_orders rows=870']);
  assert.deepStrictEqual(runner.get(job.id, 1).log, ['[OK  ] fact_orders rows=870']);
  assert.strictEqual(runner.list().running, null);

  const second = runner.start({ type: 'ga4' }); // free again
  spawn.calls[1].child.emit('close', 1);
  assert.strictEqual(runner.get(second.id).status, 'failed');
  assert.strictEqual(runner.list().jobs[0].id, second.id); // newest first
  assert.throws(() => runner.get('nope'), (e) => e.status === 404);
});

test('POST /jobs needs the X-Requested-With header (blocks cross-site requests) and auth', async () => {
  const spawn = fakeSpawn();
  const app = express();
  const authenticate = (req, res, next) => (req.get('authorization') === 'ok' ? next() : res.status(401).json({ error: 'no' }));
  mountAdmin(app, {
    statusService: { status: async () => ({ overall: 'ok' }) },
    jobRunner: createJobRunner({ spawn, python: 'py' }),
    authenticate,
  });
  assert.strictEqual((await call(app, 'GET', '/api/admin/status')).status, 401);
  const auth = { authorization: 'ok' };
  assert.strictEqual((await call(app, 'POST', '/api/admin/jobs', { headers: auth, body: { type: 'bigquery' } })).status, 403);
  const ok = await call(app, 'POST', '/api/admin/jobs', {
    headers: { ...auth, 'x-requested-with': 'data-platform' },
    body: { type: 'warehouse', from: '2026-11-01', to: '2026-11-03' },
  });
  assert.strictEqual(ok.status, 200);
  // dashboard reads BigQuery by default: the same job copies the rebuilt window up
  assert.match(ok.body.data.command, /transformations\.runner --start-date 2026-11-01 --end-date 2026-11-03 {2}→ {2}python -m scripts\.sync_bigquery --start-date 2026-11-01 --end-date 2026-11-03$/);
  const bad = await call(app, 'POST', '/api/admin/jobs', {
    headers: { ...auth, 'x-requested-with': 'data-platform' },
    body: { type: 'ga4' },
  });
  assert.strictEqual(bad.status, 409); // one already running
  const list = await call(app, 'GET', '/api/admin/jobs', { headers: auth });
  assert.strictEqual(list.body.data.available.length, 6);
  assert.strictEqual((await call(app, 'GET', '/api/admin/status', { headers: auth })).body.data.overall, 'ok');
});

const NOW = new Date('2026-11-23T03:00:00Z'); // 10:00 in Vietnam

test('source verdicts: failures, staleness, GA4 lag', () => {
  const run = (source, entity, status, finished, error) => ({
    source, entity, status, started_at: finished, finished_at: finished, error_message: error || null,
  });
  const ok = evaluateSource('firebase', [run('firebase', 'orders', 'success', '2026-11-23T02:30:00Z')], null, NOW);
  assert.strictEqual(ok.status, 'ok');
  const stale = evaluateSource('sepay', [run('sepay', 'transactions', 'success', '2026-11-22T20:00:00Z')], null, NOW);
  assert.strictEqual(stale.status, 'warn');
  assert.match(stale.messages[0], /7 giờ/);
  const failed = evaluateSource('firebase', [
    run('firebase', 'orders', 'success', '2026-11-23T02:30:00Z'),
    run('firebase', 'products', 'failed', '2026-11-23T02:31:00Z', 'PermissionDenied'),
  ], null, NOW);
  assert.strictEqual(failed.status, 'error');
  assert.match(failed.messages[0], /products.*PermissionDenied/);
  const ga4Lag = evaluateSource('ga4', [run('ga4', 'traffic', 'success', '2026-11-22T23:15:00Z')], '2026-11-19', NOW);
  assert.strictEqual(ga4Lag.status, 'warn');
  assert.match(ga4Lag.messages.join(' '), /2026-11-19/);
  assert.strictEqual(evaluateSource('ga4', [], null, NOW).status, 'warn');
});

test('status compares MySQL and BigQuery row counts per table', async () => {
  const mysqlPool = {
    query: async ({ sql }) => {
      if (sql.includes('ops_pipeline_runs r')) {
        return [[{ source: 'bigquery', entity: 'sync', status: 'success', started_at: '2026-11-23T02:55:00Z', finished_at: '2026-11-23T02:56:00Z' }]];
      }
      if (sql.includes('MAX(report_date)')) return [[{ ga4: '2026-11-22', firebase: null, sepay: null }]];
      if (sql.includes('`fact_orders`')) return [[{ n: 870 }]];
      return [[{ n: 5 }]];
    },
  };
  const bigquery = {
    cfg: { projectId: 'p', dataset: 'd' },
    t: (n) => `\`p.d.${n}\``,
    q: async (sql) => {
      if (sql.includes('fact_payments')) throw new Error('Not found: Table p:d.fact_payments');
      if (sql.includes('fact_orders')) return [{ n: 860, synced_at: '2026-11-23T02:56:00Z' }];
      if (sql.includes('ROW_NUMBER')) return [];
      if (sql.includes('MAX(report_date)')) return [{}];
      return [{ n: 5, synced_at: '2026-11-23T02:56:00Z' }];
    },
  };
  const s = await createStatusService({ mysqlPool, bigquery, now: () => NOW }).status();
  const by = Object.fromEntries(s.tables.map((t) => [t.table, t]));
  assert.deepStrictEqual([by.fact_orders.state, by.fact_orders.difference], ['diff', -10]);
  assert.strictEqual(by.fact_payments.state, 'missing');
  assert.strictEqual(by.mart_daily_business.state, 'ok');
  const bq = s.sources.find((x) => x.source === 'bigquery');
  assert.strictEqual(bq.status, 'warn');
  assert.match(bq.messages.join(' '), /fact_orders, fact_payments/);
  assert.strictEqual(s.mysql.ok, true);
  assert.strictEqual(s.bigquery.lastSyncedAt, '2026-11-23T02:56:00Z');
});

test('status reports unreachable BigQuery as an error without failing the request', async () => {
  const bigquery = { cfg: { projectId: 'p', dataset: 'd' }, t: (n) => n, q: async () => { throw new Error('403 Access Denied'); } };
  const s = await createStatusService({ mysqlPool: null, bigquery, now: () => NOW }).status();
  assert.strictEqual(s.overall, 'error');
  assert.match(s.bigquery.error, /403 Access Denied/);
  assert.match(s.mysql.error, /MySQL/);
});

test('cohort pivot and collection field keys never expose values', () => {
  const { buildCohort, keysOf } = require('../src/modules/analytics/orders');
  const c = buildCohort([
    { cohort: '2026-10', k: 0, customers: 10 },
    { cohort: '2026-10', k: 1, customers: 4 },
    { cohort: '2026-11', k: 0, customers: 5 },
  ]);
  assert.strictEqual(c.months, 2);
  assert.strictEqual(c.cohorts[0].size, 10);
  assert.strictEqual(c.cohorts[0].cells[1].pct, 0.4);
  const keys = keysOf('{"email":"h:abc","createdAt":"2026"}');
  assert.deepStrictEqual(keys, [{ field: 'createdAt', pii: false }, { field: 'email', pii: true }]);
  assert.ok(!JSON.stringify(keys).includes('h:abc'));
});

test('data jobs push to BigQuery unless asked not to; scheduler slots in Vietnam time', () => {
  const { buildCommand: b } = require('../src/modules/admin/jobs');
  assert.deepStrictEqual(b({ type: 'sepay', pushBigQuery: true }).then, [['-m', 'transformations.runner'], ['-m', 'scripts.sync_bigquery']]);
  assert.deepStrictEqual(b({ type: 'sepay', pushBigQuery: false }).then, [['-m', 'transformations.runner']]);
  assert.deepStrictEqual(b({ type: 'bigquery', pushBigQuery: true }).then, []); // never push twice

  const { nextRun, validate } = require('../src/modules/admin/scheduler');
  const at = new Date('2026-11-23T00:05:00Z'); // 07:05 in Vietnam, a Monday
  assert.strictEqual(nextRun({ kind: 'daily', time_of_day: '07:00' }, at).toISOString(), '2026-11-24T00:00:00.000Z');
  assert.strictEqual(nextRun({ kind: 'daily', time_of_day: '07:10' }, at).toISOString(), '2026-11-23T00:10:00.000Z');
  // only Saturdays (6)
  assert.strictEqual(nextRun({ kind: 'daily', time_of_day: '07:00', weekdays: [6] }, at).toISOString(), '2026-11-28T00:00:00.000Z');
  assert.strictEqual(nextRun({ kind: 'interval', interval_minutes: 15 }, at).toISOString(), '2026-11-23T00:15:00.000Z');
  assert.strictEqual(nextRun({ kind: 'interval', interval_minutes: 15 }, new Date('2026-11-23T00:15:00Z')).toISOString(), '2026-11-23T00:30:00.000Z');
  assert.strictEqual(nextRun({ kind: 'interval', interval_minutes: 60 }, new Date('2026-11-23T16:59:00Z')).toISOString(), '2026-11-23T17:00:00.000Z');

  const ok = validate({ name: 'Firebase 15 phút', job_type: 'firebase', kind: 'interval', interval_minutes: 15, days_back: 3 });
  assert.strictEqual(ok.interval_minutes, 15);
  assert.strictEqual(ok.push_bigquery, true);
  assert.strictEqual(validate({ name: 'x', job_type: 'pipeline', kind: 'daily', time_of_day: '07:00', weekdays: [1, 2, 3, 4, 5, 6, 7] }).weekdays, null);
  assert.throws(() => validate({ name: 'x', job_type: 'rm -rf', kind: 'daily', time_of_day: '07:00' }), /job_type/);
  assert.throws(() => validate({ name: 'x', job_type: 'ga4', kind: 'daily', time_of_day: '7h' }), /HH:MM/);
  assert.throws(() => validate({ name: 'x', job_type: 'ga4', kind: 'interval', interval_minutes: 1 }), /interval_minutes/);
  assert.throws(() => validate({ name: 'x', job_type: 'ga4', kind: 'interval', interval_minutes: 15, days_back: 999 }), /days_back/);
});
