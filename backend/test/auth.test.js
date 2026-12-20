'use strict';

const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const policy = require('../src/modules/auth/policy');
const { hashPassword, verifyPassword, passwordProblem, issueToken, readToken } = require('../src/modules/auth/crypto');
const { createAuth } = require('../src/modules/auth');
const { createAnalyticsRouter } = require('../src/modules/analytics/analytics.routes');
const { createChangeFeed } = require('../src/modules/monitor');

// ---------------- policy ----------------
test('policy: admin has every domain, a department only its rules', () => {
  const rules = { sale: ['sales'], inventory: ['inventory'], marketing: ['marketing'], accounting: ['finance', 'sales'] };
  assert.deepStrictEqual(policy.domainsFor({ department: 'admin' }, rules), policy.DOMAIN_CODES);
  assert.deepStrictEqual(policy.domainsFor({ department: 'accounting' }, rules), ['sales', 'finance']);
  assert.deepStrictEqual(policy.domainsFor(null, rules), []);
  assert.ok(policy.canEndpoint(['finance'], 'payments'));
  assert.ok(!policy.canEndpoint(['finance'], 'marketing'));
  assert.ok(!policy.canEndpoint(['sales'], 'no-such-endpoint'), 'unknown endpoints are closed');
});

test('policy: mixed endpoints keep only the parts a department covers', () => {
  const row = { business_date: '2026-11-01', order_revenue: 10, sessions: 5, payments_in_amount: 7, order_conversion_rate: 0.1, built_at: 'x' };
  assert.deepStrictEqual(policy.maskDaily([row], ['marketing'])[0], { business_date: '2026-11-01', sessions: 5, built_at: 'x' });
  assert.ok('order_conversion_rate' in policy.maskDaily([row], ['sales', 'marketing'])[0], 'conversion needs both domains');
  const commerce = { totals: {}, by_day: [], basket: {}, categories: [], sepay: {}, transactions: {}, rates: { cancel_rate: 0.1, sepay_match_rate: 0.9, units_per_order: 2 }, available: { sepay: true, items: true } };
  const m = policy.maskCommerce(commerce, ['finance']);
  assert.ok(m.sepay && m.transactions && !m.totals && !m.basket);
  assert.deepStrictEqual(m.rates, { sepay_match_rate: 0.9 });
  assert.ok(m.restricted.includes('totals'));
  assert.strictEqual(policy.maskResponse('commerce', commerce, policy.DOMAIN_CODES), commerce, 'admin gets the original');
});

test('policy: rules posted by the admin page are validated', () => {
  assert.deepStrictEqual(policy.normalizeRules({ sale: ['sales', 'sales'], marketing: ['marketing'] }).sale, ['sales']);
  assert.throws(() => policy.normalizeRules({ sale: ['everything'] }), /unknown domain/);
  assert.throws(() => policy.normalizeRules('x'), /object/);
});

// ---------------- crypto ----------------
test('passwords: scrypt hash verifies, wrong password and garbage do not', async () => {
  const h = await hashPassword('Secret123');
  assert.ok(h.startsWith('scrypt$'));
  assert.ok(await verifyPassword('Secret123', h));
  assert.ok(!(await verifyPassword('secret123', h)));
  assert.ok(!(await verifyPassword('x', 'not-a-hash')));
  assert.ok(passwordProblem('short1'));
  assert.ok(passwordProblem('onlyletters'));
  assert.strictEqual(passwordProblem('letters123'), null);
});

test('session token: signed, expires, cannot be edited', () => {
  const t = issueToken('k'.repeat(40), { userId: 7, tokenVersion: 3 }, 60, 1_000_000);
  assert.deepStrictEqual(readToken('k'.repeat(40), t, 1_000_000), { userId: 7, tokenVersion: 3 });
  assert.strictEqual(readToken('k'.repeat(40), t, 1_000_000 + 61_000), null, 'expired');
  assert.strictEqual(readToken('other-secret-'.repeat(4), t, 1_000_000), null, 'wrong secret');
  const [, v, exp, sig] = t.split('.');
  assert.strictEqual(readToken('k'.repeat(40), `1.${v}.${exp}.${sig}`, 1_000_000), null, 'user id edited');
});

// ---------------- routes with an in-memory store ----------------
function memoryStore() {
  const users = [];
  let rules = { ...policy.DEFAULT_RULES };
  const audits = [];
  const resets = [];
  const pub = (u) => u && { ...u, passwordHash: undefined };
  return {
    audits,
    forget() {},
    hasUsers: async () => users.length > 0,
    findByUsername: async (n) => users.find((u) => u.username === n) || null,
    findById: async (id) => pub(users.find((u) => u.id === id)) || null,
    listUsers: async () => users.map(pub),
    createUser: async ({ username, displayName, department, passwordHash }) => {
      if (users.some((u) => u.username === username)) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
      const u = { id: users.length + 1, username, displayName: displayName || username, department, passwordHash, isActive: true, tokenVersion: 1 };
      users.push(u);
      return pub(u);
    },
    updateUser: async (id, f) => {
      const u = users.find((x) => x.id === id);
      if (f.department !== undefined) u.department = f.department;
      if (f.isActive !== undefined) u.isActive = f.isActive;
      if (f.passwordHash !== undefined) u.passwordHash = f.passwordHash;
      if (f.passwordHash !== undefined || f.isActive === false || f.department !== undefined) u.tokenVersion += 1;
      return pub(u);
    },
    countActiveAdmins: async () => users.filter((u) => u.department === 'admin' && u.isActive).length,
    touchLogin: async () => {},
    rules: async () => rules,
    setRules: async (r) => (rules = r),
    sessionSecret: async () => 's'.repeat(48),
    resets,
    createReset: async ({ userId, codeHash, requestedByUser = false, issuedBy = null }) => {
      for (const r of resets) if (r.userId === userId && !r.used) r.used = true;
      resets.push({ id: resets.length + 1, userId, codeHash, requestedByUser, issuedBy, attempts: 0, used: false });
    },
    openReset: async (userId) => {
      const r = [...resets].reverse().find((x) => x.userId === userId && !x.used);
      return r ? { id: r.id, codeHash: r.codeHash, attempts: r.attempts } : null;
    },
    failReset: async (id, max) => {
      const r = resets.find((x) => x.id === id);
      r.attempts += 1;
      if (r.attempts >= max) r.used = true;
    },
    useReset: async (id) => {
      resets.find((x) => x.id === id).used = true;
    },
    listResetRequests: async () =>
      resets.filter((r) => r.requestedByUser && !r.used).map((r) => ({ id: r.id, userId: r.userId, username: users.find((u) => u.id === r.userId).username })),
    audit: async (a) => audits.push(a),
    listAudit: async () => audits,
  };
}

async function server(store) {
  const app = express();
  const auth = createAuth({ store, apiKey: '' });
  auth.mount(app);
  const service = { dailyBusiness: async () => [{ business_date: '2026-11-01', order_revenue: 1, sessions: 2 }], marketingChannels: async () => [] };
  app.use('/api/analytics', createAnalyticsRouter({ service, authenticate: auth.authenticate, access: auth.access }));
  const s = app.listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const base = `http://127.0.0.1:${s.address().port}`;
  const jar = {};
  const call = async (who, method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-requested-with': 'data-platform', ...(jar[who] ? { cookie: jar[who] } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) jar[who] = set.split(';')[0];
    return { status: res.status, body: await res.json() };
  };
  return { s, call };
}

test('auth flow: open until the first admin, then login + department rules + admin-only access', async () => {
  const store = memoryStore();
  const { s, call } = await server(store);
  try {
    // open mode: the local caller is admin, as before
    assert.strictEqual((await call('x', 'GET', '/api/auth/me')).body.data.mode, 'open');
    assert.strictEqual((await call('x', 'GET', '/api/analytics/marketing?from=2026-11-01&to=2026-11-02')).status, 200);

    // first admin
    const setup = await call('admin', 'POST', '/api/auth/setup', { username: 'Boss', password: 'Admin12345' });
    assert.strictEqual(setup.status, 200);
    assert.strictEqual(setup.body.data.user.username, 'boss');
    assert.strictEqual((await call('x', 'POST', '/api/auth/setup', { username: 'other', password: 'Admin12345' })).status, 409);

    // now a session is required
    assert.strictEqual((await call('nobody', 'GET', '/api/analytics/daily?from=2026-11-01&to=2026-11-02')).status, 401);

    // admin creates a marketing user
    const created = await call('admin', 'POST', '/api/access/users', { username: 'mkt', password: 'Pass12345', department: 'marketing' });
    assert.strictEqual(created.status, 200);
    assert.strictEqual((await call('admin', 'POST', '/api/access/users', { username: 'mkt', password: 'Pass12345', department: 'marketing' })).status, 409);
    assert.strictEqual((await call('admin', 'POST', '/api/access/users', { username: 'x', password: 'Pass12345', department: 'sale' })).status, 400);

    // wrong password, then login
    assert.strictEqual((await call('mkt', 'POST', '/api/auth/login', { username: 'mkt', password: 'nope' })).status, 401);
    assert.strictEqual((await call('mkt', 'POST', '/api/auth/login', { username: 'mkt', password: 'Pass12345' })).status, 200);
    const me = (await call('mkt', 'GET', '/api/auth/me')).body.data;
    assert.deepStrictEqual(me.domains, ['marketing']);

    // marketing sees marketing, daily masked to its fields, nothing admin
    assert.strictEqual((await call('mkt', 'GET', '/api/analytics/marketing?from=2026-11-01&to=2026-11-02')).status, 200);
    const daily = await call('mkt', 'GET', '/api/analytics/daily?from=2026-11-01&to=2026-11-02');
    assert.deepStrictEqual(daily.body.data, [{ business_date: '2026-11-01', sessions: 2 }]);
    assert.strictEqual((await call('mkt', 'GET', '/api/access/users')).status, 403);
    assert.ok(store.audits.some((a) => a.action === 'access_denied' && a.username === 'mkt'));

    // the admin gives marketing the sales domain too: the next request sees revenue
    assert.strictEqual((await call('admin', 'PUT', '/api/access/rules', { rules: { marketing: ['marketing', 'sales'] } })).status, 200);
    const daily2 = await call('mkt', 'GET', '/api/analytics/daily?from=2026-11-01&to=2026-11-02');
    assert.strictEqual(daily2.body.data[0].order_revenue, 1);

    // disabling the user ends the session at once; the last admin cannot be disabled
    await call('admin', 'PUT', `/api/access/users/${created.body.data.id}`, { isActive: false });
    assert.strictEqual((await call('mkt', 'GET', '/api/analytics/marketing?from=2026-11-01&to=2026-11-02')).status, 401);
    assert.strictEqual((await call('admin', 'PUT', '/api/access/users/1', { isActive: false })).status, 409);

    // writes without the CSRF header are refused
    const res = await fetch(`${s.address && `http://127.0.0.1:${s.address().port}`}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'boss', password: 'Admin12345' }),
    });
    assert.strictEqual(res.status, 403);
  } finally {
    s.close();
  }
});

// ---------------- change feed ----------------
test('change feed: each client receives only its domains; a burst becomes one bulk message', async () => {
  const rows = [];
  let id = 0;
  const pool = {
    query: async (sql) => {
      if (sql.includes('MAX(id)')) return [[{ id: 0 }]];
      if (sql.startsWith('DELETE')) return [[]];
      const out = rows.splice(0);
      return [out];
    },
  };
  const feed = createChangeFeed({ pool, pollMs: 60_000, log: { warn() {} } });
  const client = (domains) => {
    const writes = [];
    const handlers = {};
    const res = { writeHead() {}, write: (s) => writes.push(s), end() {} };
    const req = { domains, user: { tenantId: 'default' }, on: (ev, fn) => (handlers[ev] = fn) };
    feed.stream(req, res);
    return { writes, close: () => handlers.close() };
  };
  const sale = client(['sales']);
  const kho = client(['inventory']);
  await feed.poll(); // sets the start id
  const ev = (domain) => ({ id: (id += 1), occurred_at: '2026-11-30T00:00:00.000000Z', tenant_id: 'default', domain, table_name: 't', op: 'update', entity_key: 'k', summary: '{"a":1}' });
  rows.push(ev('sales'), ev('inventory'), ev('finance'));
  await feed.poll();
  const changes = (c) => c.writes.filter((w) => w.startsWith('event: change'));
  assert.strictEqual(changes(sale).length, 1);
  assert.ok(changes(sale)[0].includes('"domain":"sales"'));
  assert.strictEqual(changes(kho).length, 1);
  for (let i = 0; i < 40; i += 1) rows.push(ev('sales'));
  await feed.poll();
  assert.strictEqual(sale.writes.filter((w) => w.startsWith('event: bulk')).length, 1);
  assert.strictEqual(feed.clientCount(), 2);
  sale.close();
  kho.close();
  assert.strictEqual(feed.clientCount(), 0);
});

test('auth fails closed when MySQL is unreachable (no accidental admin), open only when tables are missing', async () => {
  const down = memoryStore();
  down.hasUsers = async () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  };
  const a = await server(down);
  try {
    assert.strictEqual((await a.call('x', 'GET', '/api/analytics/marketing?from=2026-11-01&to=2026-11-02')).status, 503);
    assert.strictEqual((await a.call('x', 'GET', '/api/auth/me')).status, 503);
  } finally {
    a.s.close();
  }
  const fresh = memoryStore();
  fresh.hasUsers = async () => {
    throw Object.assign(new Error("Table 'app_users' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
  };
  const b = await server(fresh);
  try {
    assert.strictEqual((await b.call('x', 'GET', '/api/analytics/marketing?from=2026-11-01&to=2026-11-02')).status, 200);
  } finally {
    b.s.close();
  }
});


test('login: disabled account with the right password says so; repeated misses lock only that name', async () => {
  const store = memoryStore();
  const { s, call } = await server(store);
  try {
    await call('admin', 'POST', '/api/auth/setup', { username: 'boss', password: 'Admin12345' });
    const kho = (await call('admin', 'POST', '/api/access/users', { username: 'kho', password: 'Kho12345', department: 'inventory' })).body.data;
    await call('admin', 'PUT', `/api/access/users/${kho.id}`, { isActive: false });
    const disabled = await call('k', 'POST', '/api/auth/login', { username: 'kho', password: 'Kho12345' });
    assert.strictEqual(disabled.status, 403);
    assert.match(disabled.body.error, /khoá/);
    assert.strictEqual((await call('k', 'POST', '/api/auth/login', { username: 'kho', password: 'wrong123' })).body.error, 'Sai tên đăng nhập hoặc mật khẩu');

    for (let i = 0; i < 8; i += 1) await call('z', 'POST', '/api/auth/login', { username: 'boss', password: 'nope' });
    const locked = await call('z', 'POST', '/api/auth/login', { username: 'boss', password: 'Admin12345' });
    assert.strictEqual(locked.status, 429);
    assert.match(locked.body.error, /Quên mật khẩu/);
    await call('admin', 'PUT', `/api/access/users/${kho.id}`, { isActive: true });
    assert.strictEqual((await call('k', 'POST', '/api/auth/login', { username: 'kho', password: 'Kho12345' })).status, 200);
  } finally {
    s.close();
  }
});

test('password typed as NFD (Unikey / pasted) matches a hash made from NFC', async () => {
  const { hashPassword, verifyPassword, passwordProblem } = require('../src/modules/auth/crypto');
  const h = await hashPassword('Cẩm12345');
  assert.ok(await verifyPassword('Cẩm12345'.normalize('NFD'), h));
  assert.ok(await verifyPassword('Cẩm12345'.normalize('NFC'), h));
  assert.ok(!(await verifyPassword('Cam12345', h)));
  assert.strictEqual(passwordProblem('Cẩm1234'.normalize('NFD')), 'Mật khẩu cần ít nhất 8 ký tự'); // 7 letters, 9+ code points
});

test('editing your own account (same department, new password) keeps you signed in', async () => {
  const store = memoryStore();
  const { s, call } = await server(store);
  try {
    const boss = (await call('admin', 'POST', '/api/auth/setup', { username: 'boss', password: 'Admin12345' })).body.data.user;
    const r = await call('admin', 'PUT', `/api/access/users/${boss.id}`, { department: 'admin', password: 'Moi123456' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await call('admin', 'GET', '/api/access/users')).status, 200);
    assert.strictEqual((await call('admin', 'POST', '/api/auth/login', { username: 'boss', password: 'Moi123456' })).status, 200);
  } finally {
    s.close();
  }
});

test('forgot password: request -> code (console / admin) -> new password; codes are single use and limited', async () => {
  const store = memoryStore();
  const { s, call } = await server(store);
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await call('admin', 'POST', '/api/auth/setup', { username: 'boss', password: 'Admin12345' });
    await call('admin', 'POST', '/api/access/users', { username: 'sale', password: 'Sale12345', department: 'sale' });

    // same answer for an unknown name (no account guessing), no code made
    const unknown = await call('u', 'POST', '/api/auth/forgot', { username: 'ghost' });
    const known = await call('u', 'POST', '/api/auth/forgot', { username: 'SALE' });
    assert.strictEqual(unknown.status, 200);
    assert.deepStrictEqual(unknown.body, known.body);
    assert.strictEqual(store.resets.length, 1);
    const code = logs.join('\n').match(/mã đặt lại: ([A-Z0-9]{4}-[A-Z0-9]{4})/)[1];

    // admin sees the request (and only admin)
    assert.strictEqual((await call('admin', 'GET', '/api/access/resets')).body.data[0].username, 'sale');
    assert.strictEqual((await call('u', 'GET', '/api/access/resets')).status, 401);

    // wrong code, weak password, then the right code typed loosely
    assert.strictEqual((await call('u', 'POST', '/api/auth/reset', { username: 'sale', code: 'AAAA-AAAA', password: 'Moi12345' })).status, 400);
    assert.strictEqual((await call('u', 'POST', '/api/auth/reset', { username: 'sale', code, password: 'short' })).status, 400);
    const ok = await call('u', 'POST', '/api/auth/reset', { username: 'sale', code: ` ${code.replace('-', '').toLowerCase()} `, password: 'Moi12345' });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual((await call('u', 'GET', '/api/auth/me')).body.data.domains, ['sales']); // signed in
    assert.strictEqual((await call('u', 'POST', '/api/auth/reset', { username: 'sale', code, password: 'Moi99999' })).status, 400); // used
    assert.strictEqual((await call('x', 'POST', '/api/auth/login', { username: 'sale', password: 'Sale12345' })).status, 401);
    assert.strictEqual((await call('x', 'POST', '/api/auth/login', { username: 'sale', password: 'Moi12345' })).status, 200);

    // admin-made code; 5 wrong tries close it
    const sale = (await call('admin', 'GET', '/api/access/users')).body.data.find((u) => u.username === 'sale');
    const issued = (await call('admin', 'POST', `/api/access/users/${sale.id}/reset-code`)).body.data;
    assert.match(issued.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.strictEqual((await call('x', 'POST', `/api/access/users/${sale.id}/reset-code`)).status, 403); // non-admin
    for (let i = 0; i < 5; i += 1) await call('v', 'POST', '/api/auth/reset', { username: 'sale', code: 'ZZZZ-ZZZZ', password: 'Moi12345' });
    assert.strictEqual((await call('v', 'POST', '/api/auth/reset', { username: 'sale', code: issued.code, password: 'Moi12345' })).status, 400);
    assert.ok(store.audits.some((a) => a.action === 'password_reset'));
  } finally {
    console.log = orig;
    s.close();
  }
});
