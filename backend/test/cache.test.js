'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { withCache } = require('../src/modules/analytics/cache');

test('cache: same call within TTL hits once; different args and expiry call again; errors are not kept', async () => {
  let t = 0;
  let calls = 0;
  let fail = true;
  const svc = {
    daily: async (tenant, r) => ((calls += 1), [{ tenant, from: r.from }]),
    flaky: async () => {
      if (fail) throw new Error('boom');
      return 'ok';
    },
    label: 'x',
  };
  const c = withCache(svc, { ttlMs: 1000, now: () => t });
  const [a, b] = await Promise.all([c.daily('d', { from: '1' }), c.daily('d', { from: '1' })]);
  assert.strictEqual(calls, 1, 'concurrent identical calls share one query');
  assert.strictEqual(a, b);
  await c.daily('d', { from: '2' });
  assert.strictEqual(calls, 2);
  t = 1500;
  await c.daily('d', { from: '1' });
  assert.strictEqual(calls, 3, 'expired entry is fetched again');
  await assert.rejects(c.flaky(), /boom/);
  fail = false;
  assert.strictEqual(await c.flaky(), 'ok', 'a failure is not cached');
  assert.strictEqual(c.label, 'x');
  c.clearCache();
  assert.strictEqual(c.cacheSize(), 0);
  assert.strictEqual(withCache(svc, { ttlMs: 0 }), svc, 'ttl 0 = no cache');
});
