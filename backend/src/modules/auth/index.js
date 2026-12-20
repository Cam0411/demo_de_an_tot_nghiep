'use strict';

/*
 * Accounts, department access and audit for the dashboard.
 *
 * Two checks run on every /api request:
 *   1. gate      the network rule that existed before: this machine only, or the x-api-key header
 *                (set by a reverse proxy such as ngrok/Caddy). Unchanged.
 *   2. identity  who is calling. Until the first account is created ("open" mode) the caller is the
 *                local admin, exactly as before. Once an account exists, every request needs a session
 *                cookie from POST /api/auth/login; the API key alone no longer means admin.
 *
 * req.user = {id, username, displayName, department, tenantId}; req.domains = data domains it may see.
 *
 *   GET  /api/auth/me                 who am I, my domains, the catalog of departments / domains
 *   POST /api/auth/setup              create the first admin (only while there is no account)
 *   POST /api/auth/login | /logout    session cookie dp_session (HttpOnly, SameSite=Strict)
 *   POST /api/auth/password           change my password
 *   POST /api/auth/forgot             "Quên mật khẩu": make a reset code (printed in this server's console,
 *                                     and listed for admins on the "Phân quyền" page)
 *   POST /api/auth/reset              username + code + new password -> new password, signed in
 *   GET /api/access/resets, POST /api/access/users/:id/reset-code   (admin: open requests, make a code)
 *   GET/POST /api/access/users, PUT /api/access/users/:id, GET/PUT /api/access/rules, GET /api/access/audit  (admin)
 *
 * Every POST / PUT / DELETE needs the header X-Requested-With: data-platform (CSRF guard, as on /api/admin).
 */

const crypto = require('crypto');
const express = require('express');
const { viaProxy, rateLimit } = require('../../security');
const policy = require('./policy');
const { createAuthStore } = require('./store');
const { hashPassword, verifyPassword, passwordProblem, issueToken, readToken, newResetCode, hashResetCode, sameHash } = require('./crypto');

const COOKIE = 'dp_session';
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const RESET_MINUTES = 30;
const RESET_TRIES = 5;

// MySQL errors that mean "the database is not reachable / not usable", not "bad input".
const DB_DOWN = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST', 'ER_ACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ER_CON_COUNT_ERROR']);
function dbProblem(err) {
  if (!err || !err.code) return null;
  if (err.code === 'ER_NO_SUCH_TABLE') return `Thiếu bảng trong MySQL (${String(err.sqlMessage || err.message).replace(/^Table '[^.]*\./, "'")}): chạy  python -m scripts.migrate  trong data-engine rồi thử lại`;
  if (DB_DOWN.has(err.code) || err.fatal) return `Không kết nối được MySQL (${err.code}). Kiểm tra MySQL đang chạy và MYSQL_* trong .env`;
  return null;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

const clientIp = (req) => (viaProxy(req) ? String(req.get('x-forwarded-for') || '').split(',')[0].trim() || req.socket.remoteAddress : req.socket.remoteAddress);

function createAuth({ pool, apiKey = process.env.ANALYTICS_API_KEY || '', sessionHours = Number(process.env.SESSION_HOURS || 12), store: given } = {}) {
  const store = given || (pool ? createAuthStore(pool) : null);
  const tenantId = process.env.ANALYTICS_DEFAULT_TENANT || process.env.TENANT_ID || 'default';
  const ttl = Math.max(1, sessionHours) * 3600;
  let secretP = null;
  const secret = () => {
    secretP =
      secretP ||
      store.sessionSecret().catch((err) => {
        secretP = null; // MySQL was down: try again on the next request instead of failing forever
        throw err;
      });
    return secretP;
  };

  // Wrong passwords per (IP, username): after LOCK_AFTER misses the pair waits LOCK_MINUTES. A correct
  // login clears it. Keyed by username too, so one person's typos do not lock everyone behind one proxy.
  const LOCK_AFTER = Number(process.env.LOGIN_MAX_FAILURES || 8);
  const LOCK_MINUTES = Number(process.env.LOGIN_LOCK_MINUTES || 10);
  const misses = new Map();
  const missKey = (req, username) => `${clientIp(req)}|${username}`;
  const lockedFor = (key) => {
    const m = misses.get(key);
    if (!m) return 0;
    if (m.until && m.until > Date.now()) return Math.ceil((m.until - Date.now()) / 60000);
    if (m.until) misses.delete(key);
    return 0;
  };
  const miss = (key) => {
    const m = misses.get(key) || { count: 0, until: 0 };
    m.count += 1;
    if (m.count >= LOCK_AFTER) {
      m.until = Date.now() + LOCK_MINUTES * 60000;
      m.count = 0;
    }
    misses.set(key, m);
    if (misses.size > 5000) misses.delete(misses.keys().next().value);
  };
  const localAdmin = { id: 0, username: 'local', displayName: 'Máy này (chưa bật đăng nhập)', department: 'admin', tenantId, open: true };

  // 1. network gate (unchanged behaviour)
  function gate(req, res, next) {
    if (apiKey) {
      const provided = Buffer.from(req.get('x-api-key') || '');
      const expected = Buffer.from(apiKey);
      if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
        return res.status(401).json({ error: 'unauthorized' });
      }
    } else if (!LOOPBACK.has(req.socket.remoteAddress) || viaProxy(req)) {
      return res.status(401).json({ error: 'set ANALYTICS_API_KEY to allow remote or proxied access' });
    }
    return next();
  }

  /** The signed-in user, the local admin in open mode, or null. */
  async function resolveUser(req) {
    if (!store) return localAdmin;
    let hasUsers;
    try {
      hasUsers = await store.hasUsers();
    } catch (err) {
      // Only a missing table (migration 008 not run yet) keeps the old open behaviour. Any other failure
      // (MySQL down, wrong password) must NOT turn every visitor into an admin: fail closed.
      if (err && err.code === 'ER_NO_SUCH_TABLE') {
        console.warn(`[auth] app_users missing (${err.message}); run python -m scripts.migrate`); // eslint-disable-line no-console
        return localAdmin;
      }
      throw Object.assign(new Error(dbProblem(err) || 'Không đọc được tài khoản từ MySQL; thử lại sau'), { status: 503, cause: err });
    }
    if (!hasUsers) return localAdmin;
    const t = readToken(await secret(), readCookie(req, COOKIE));
    if (!t) return null;
    const u = await store.findById(t.userId);
    if (!u || !u.isActive || u.tokenVersion !== t.tokenVersion) return null;
    return { ...u, tenantId };
  }

  async function attach(req) {
    req.user = await resolveUser(req);
    req.domains = req.user ? policy.domainsFor(req.user, store ? await store.rules() : policy.DEFAULT_RULES) : [];
    return req.user;
  }

  // 2. gate + identity: what the data routers use
  function authenticate(req, res, next) {
    gate(req, res, async () => {
      try {
        if (!(await attach(req))) return res.status(401).json({ error: 'Cần đăng nhập', login: true });
        return next();
      } catch (err) {
        if (err.status === 503) return res.status(503).json({ error: err.message });
        return next(err);
      }
    });
  }

  const audit = (req, action, extra = {}) =>
    store &&
    store.audit({
      username: req.user ? req.user.username : extra.username || null,
      department: req.user ? req.user.department : null,
      action,
      ip: clientIp(req),
      ...extra,
    });

  /** Analytics endpoint guard + response mask. */
  const access = {
    guard: (endpoint) => (req, res, next) => {
      if (policy.canEndpoint(req.domains || [], endpoint)) return next();
      audit(req, 'access_denied', { target: `analytics/${endpoint}`, success: false });
      return res.status(403).json({ error: 'Phòng ban của bạn không được xem dữ liệu này', domains: policy.ENDPOINTS[endpoint] || [] });
    },
    mask: (req, endpoint, data) => policy.maskResponse(endpoint, data, req.domains || []),
  };

  const isAdmin = (req) => policy.isAdmin(req.user);
  const requireAdmin = (req, res, next) => {
    if (isAdmin(req)) return next();
    audit(req, 'access_denied', { target: req.originalUrl.split('?')[0], success: false });
    return res.status(403).json({ error: 'Chỉ quản trị viên' });
  };
  const csrf = (req, res, next) =>
    req.get('x-requested-with') === 'data-platform' ? next() : res.status(403).json({ error: 'missing X-Requested-With: data-platform header' });

  const setCookie = (req, res, value, maxAge) => {
    const secure = req.secure || req.get('x-forwarded-proto') === 'https';
    res.append(
      'Set-Cookie',
      // Lax (not Strict): opening the dashboard from a link in Zalo / mail keeps the session. Writes are
      // still safe: every POST/PUT needs the X-Requested-With header, which another site cannot send.
      `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`,
    );
  };
  const startSession = async (req, res, user) => {
    setCookie(req, res, issueToken(await secret(), { userId: user.id, tokenVersion: user.tokenVersion }, ttl), ttl);
    await store.touchLogin(user.id);
  };
  const publicUser = (u) => u && { id: u.id, username: u.username, displayName: u.displayName, department: u.department, open: Boolean(u.open) };

  const handle = (fn) => async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json({ data: await fn(req, res) });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Tên đăng nhập đã tồn tại' });
      const db = dbProblem(err);
      if (db) {
        console.error('[auth]', err.code, err.message); // eslint-disable-line no-console
        return res.status(503).json({ error: db });
      }
      console.error('[auth]', err); // eslint-disable-line no-console
      return res.status(500).json({ error: 'internal error' });
    }
  };
  const needStore = () => {
    if (!store) throw new HttpError(503, 'Cần MySQL (MYSQL_USER trong .env) để dùng tài khoản và phân quyền');
  };
  const validUser = ({ username, department, password, displayName }, { partial = false } = {}) => {
    if (!partial || username !== undefined) {
      if (!USERNAME.test(String(username || '').toLowerCase())) throw new HttpError(400, 'Tên đăng nhập 3–32 ký tự: chữ thường, số, . _ -');
    }
    if ((!partial || department !== undefined) && !policy.DEPARTMENT_CODES.includes(department)) throw new HttpError(400, 'Phòng ban không hợp lệ');
    if (!partial || password !== undefined) {
      const p = passwordProblem(password);
      if (p) throw new HttpError(400, p);
    }
    if (displayName !== undefined && String(displayName).length > 150) throw new HttpError(400, 'Tên hiển thị quá dài');
  };

  // ---------------- /api/auth ----------------
  const authRouter = express.Router();
  authRouter.use(gate);
  authRouter.use(express.json({ limit: '4kb' }));

  authRouter.get(
    '/me',
    handle(async (req) => {
      const user = await attach(req);
      const hasUsers = store ? await store.hasUsers().catch(() => false) : false;
      return {
        mode: hasUsers ? 'login' : 'open',
        canSetup: Boolean(store) && !hasUsers,
        user: publicUser(user),
        domains: req.domains,
        departments: policy.DEPARTMENTS,
        domainCatalog: policy.DOMAINS,
        endpoints: policy.ENDPOINTS,
      };
    }),
  );

  authRouter.post(
    '/setup',
    csrf,
    handle(async (req, res) => {
      needStore();
      if (await store.hasUsers()) throw new HttpError(409, 'Đã có tài khoản; hãy đăng nhập');
      const body = { ...req.body, department: 'admin' };
      validUser(body);
      const user = await store.createUser({
        username: String(body.username).toLowerCase(),
        displayName: body.displayName,
        department: 'admin',
        passwordHash: await hashPassword(body.password),
      });
      req.user = user;
      await startSession(req, res, user);
      audit(req, 'setup_admin', { target: user.username });
      return { user: publicUser(user) };
    }),
  );

  authRouter.post(
    '/login',
    rateLimit({ limit: Number(process.env.LOGIN_RATE_LIMIT || 30), name: 'login' }),
    csrf,
    handle(async (req, res) => {
      needStore();
      const username = String((req.body || {}).username || '').trim().toLowerCase();
      const key = missKey(req, username);
      const wait = lockedFor(key);
      if (wait) throw new HttpError(429, `Nhập sai quá nhiều lần. Thử lại sau ${wait} phút, hoặc bấm "Quên mật khẩu"`);
      const user = username ? await store.findByUsername(username) : null;
      const ok = await verifyPassword((req.body || {}).password || '', user ? user.passwordHash : null);
      if (!user || !ok) {
        miss(key);
        audit(req, 'login_failed', { username, target: username, success: false, detail: { reason: user ? 'password' : 'unknown_user' } });
        throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu');
      }
      if (!user.isActive) {
        // right password: say what is really wrong instead of "wrong password"
        audit(req, 'login_failed', { username, target: username, success: false, detail: { reason: 'disabled' } });
        throw new HttpError(403, 'Tài khoản này đang bị khoá. Nhờ quản trị viên mở khoá ở trang Phân quyền');
      }
      misses.delete(key);
      req.user = user;
      await startSession(req, res, user);
      audit(req, 'login');
      return { user: publicUser(user) };
    }),
  );

  authRouter.post(
    '/logout',
    csrf,
    handle(async (req, res) => {
      await attach(req).catch(() => null);
      setCookie(req, res, '', 0);
      if (req.user && !req.user.open) audit(req, 'logout');
      return { ok: true };
    }),
  );

  authRouter.post(
    '/password',
    csrf,
    handle(async (req, res) => {
      needStore();
      const me = await attach(req);
      if (!me || me.open) throw new HttpError(401, 'Cần đăng nhập');
      const full = await store.findByUsername(me.username);
      if (!(await verifyPassword((req.body || {}).current || '', full.passwordHash))) throw new HttpError(400, 'Mật khẩu hiện tại không đúng');
      validUser({ password: (req.body || {}).next }, { partial: true });
      const user = await store.updateUser(me.id, { passwordHash: await hashPassword(req.body.next) });
      await startSession(req, res, user); // other sessions end (token_version bumped), this one continues
      audit(req, 'password_change');
      return { ok: true };
    }),
  );

  // ---- forgot password ----
  const codeFor = async (userId, extra) => {
    const code = newResetCode();
    await store.createReset({ userId, codeHash: hashResetCode(await secret(), userId, code), ttlMinutes: RESET_MINUTES, ...extra });
    return code;
  };

  authRouter.post(
    '/forgot',
    rateLimit({ limit: Number(process.env.FORGOT_RATE_LIMIT || 5), name: 'forgot' }),
    csrf,
    handle(async (req) => {
      needStore();
      const username = String((req.body || {}).username || '').trim().toLowerCase();
      if (!username) throw new HttpError(400, 'Nhập tên đăng nhập');
      const user = await store.findByUsername(username);
      // Same answer whether the account exists or not (no account guessing).
      if (user && user.isActive) {
        const code = await codeFor(user.id, { requestedByUser: true, ip: clientIp(req) });
        if (process.env.PASSWORD_RESET_CONSOLE !== '0') {
          // The person who runs the server (usually the admin) reads it here; admins also see the request.
          console.log(`\n[auth] ===== QUÊN MẬT KHẨU =====\n[auth] tài khoản: ${user.username} (${user.displayName})\n[auth] mã đặt lại: ${code}   (dùng 1 lần, hết hạn sau ${RESET_MINUTES} phút)\n`); // eslint-disable-line no-console
        }
        audit(req, 'password_reset_request', { username: user.username, target: user.username });
      } else {
        audit(req, 'password_reset_request', { username, target: username, success: false, detail: { reason: user ? 'disabled' : 'unknown_user' } });
      }
      return {
        ok: true,
        minutes: RESET_MINUTES,
        message: 'Đã gửi yêu cầu. Quản trị viên sẽ đưa bạn mã đặt lại (8 ký tự); nhập mã đó cùng mật khẩu mới ở bước sau.',
      };
    }),
  );

  authRouter.post(
    '/reset',
    rateLimit({ limit: Number(process.env.RESET_RATE_LIMIT || 10), name: 'reset' }),
    csrf,
    handle(async (req, res) => {
      needStore();
      const body = req.body || {};
      const username = String(body.username || '').trim().toLowerCase();
      const bad = new HttpError(400, 'Mã đặt lại không đúng hoặc đã hết hạn. Bấm "Quên mật khẩu" để lấy mã mới');
      const user = username ? await store.findByUsername(username) : null;
      const open = user ? await store.openReset(user.id) : null;
      if (!user || !open) {
        audit(req, 'password_reset_failed', { username, target: username, success: false, detail: { reason: user ? 'no_code' : 'unknown_user' } });
        throw bad;
      }
      if (!sameHash(open.codeHash, hashResetCode(await secret(), user.id, body.code))) {
        await store.failReset(open.id, RESET_TRIES);
        audit(req, 'password_reset_failed', { username, target: username, success: false, detail: { reason: 'wrong_code', tries: open.attempts + 1 } });
        throw bad;
      }
      if (!user.isActive) throw new HttpError(403, 'Tài khoản này đang bị khoá. Nhờ quản trị viên mở khoá ở trang Phân quyền');
      validUser({ password: body.password }, { partial: true });
      const updated = await store.updateUser(user.id, { passwordHash: await hashPassword(body.password) });
      await store.useReset(open.id);
      misses.delete(missKey(req, username));
      req.user = updated;
      await startSession(req, res, updated);
      audit(req, 'password_reset');
      return { user: publicUser(updated) };
    }),
  );

  // ---------------- /api/access (admin) ----------------
  const accessRouter = express.Router();
  accessRouter.use(authenticate, requireAdmin, express.json({ limit: '8kb' }));
  const idOf = (req) => {
    if (!/^\d{1,9}$/.test(req.params.id)) throw new HttpError(400, 'invalid id');
    return Number(req.params.id);
  };

  accessRouter.get('/users', handle(async () => (needStore(), store.listUsers())));
  accessRouter.post(
    '/users',
    csrf,
    handle(async (req) => {
      needStore();
      validUser(req.body || {});
      const user = await store.createUser({
        username: String(req.body.username).toLowerCase(),
        displayName: req.body.displayName,
        department: req.body.department,
        passwordHash: await hashPassword(req.body.password),
      });
      audit(req, 'user_create', { target: user.username, detail: { department: user.department } });
      return user;
    }),
  );
  accessRouter.put(
    '/users/:id',
    csrf,
    handle(async (req, res) => {
      needStore();
      const id = idOf(req);
      const body = req.body || {};
      validUser(body, { partial: true });
      const before = await store.findById(id);
      if (!before) throw new HttpError(404, 'Không có tài khoản này');
      const losingAdmin = before.department === 'admin' && before.isActive && ((body.department && body.department !== 'admin') || body.isActive === false);
      if (losingAdmin && (await store.countActiveAdmins()) <= 1) throw new HttpError(409, 'Phải còn ít nhất một quản trị viên đang hoạt động');
      // Only a real department change ends that person's sessions (the edit form always sends it).
      const department = body.department !== undefined && body.department !== before.department ? body.department : undefined;
      const user = await store.updateUser(id, {
        displayName: body.displayName,
        department,
        isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
        passwordHash: body.password ? await hashPassword(body.password) : undefined,
      });
      if (id === req.user.id && user.isActive) await startSession(req, res, user); // editing yourself must not log you out
      audit(req, 'user_update', {
        target: user.username,
        detail: { department, isActive: body.isActive, passwordReset: Boolean(body.password), displayName: body.displayName },
      });
      return user;
    }),
  );
  accessRouter.get('/resets', handle(async () => (needStore(), store.listResetRequests())));
  accessRouter.post(
    '/users/:id/reset-code',
    csrf,
    handle(async (req) => {
      needStore();
      const target = await store.findById(idOf(req));
      if (!target) throw new HttpError(404, 'Không có tài khoản này');
      const code = await codeFor(target.id, { issuedBy: req.user.username, ip: clientIp(req) });
      audit(req, 'password_reset_code', { target: target.username });
      return { username: target.username, code, minutes: RESET_MINUTES };
    }),
  );
  accessRouter.get('/rules', handle(async () => ({ rules: store ? await store.rules() : policy.DEFAULT_RULES, departments: policy.DEPARTMENTS, domains: policy.DOMAINS, endpoints: policy.ENDPOINTS })));
  accessRouter.put(
    '/rules',
    csrf,
    handle(async (req) => {
      needStore();
      const rules = policy.normalizeRules((req.body || {}).rules);
      const saved = await store.setRules(rules, req.user.username);
      audit(req, 'rules_update', { detail: rules });
      return { rules: saved };
    }),
  );
  accessRouter.get(
    '/audit',
    handle(async (req) => (needStore(), store.listAudit({ limit: req.query.limit, action: req.query.action, username: req.query.username, before: req.query.before }))),
  );

  /** Record every change made on /api/admin (jobs, schedules) once the response is sent. */
  const auditAdminWrites = (req, res, next) => {
    if (req.method === 'GET') return next();
    res.on('finish', () => {
      const b = req.body || {};
      audit(req, `admin_${req.method.toLowerCase()}`, {
        target: req.originalUrl.split('?')[0].replace(/^\/api\/admin/, ''),
        success: res.statusCode < 400,
        detail: { status: res.statusCode, type: b.type, logType: b.logType, from: b.from, to: b.to, full: b.full, interval: b.interval_minutes, at: b.at_time },
      });
    });
    return next();
  };

  function mount(app) {
    app.use('/api/auth', authRouter);
    app.use('/api/access', accessRouter);
    app.use('/api/admin', auditAdminWrites);
  }

  return { gate, authenticate, access, requireAdmin, isAdmin, mount, store, audit, attach };
}

module.exports = { createAuth, readCookie, COOKIE };
