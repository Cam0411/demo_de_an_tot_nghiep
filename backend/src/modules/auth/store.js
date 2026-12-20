'use strict';

// MySQL side of accounts, department rules, settings and the audit log (tables from migration 008).

const crypto = require('crypto');
const { DEFAULT_RULES, DEPARTMENT_CODES, DOMAIN_CODES } = require('./policy');

// DATETIME columns hold UTC: format them in SQL so the driver's local time zone never shifts them
const utc = (c) => `DATE_FORMAT(${c}, '%Y-%m-%dT%H:%i:%sZ') AS ${c}`;
const USER_COLS = `id, username, display_name, department, is_active, token_version, ${utc('created_at')}, ${utc('updated_at')}, ${utc('last_login_at')}`;

function createAuthStore(pool, { cacheMs = 10_000 } = {}) {
  const q = async (sql, params) => {
    const [rows] = await pool.query(sql, params);
    return rows;
  };
  const toUser = (r) =>
    r && {
      id: r.id,
      username: r.username,
      displayName: r.display_name || r.username,
      department: r.department,
      isActive: Boolean(r.is_active),
      tokenVersion: r.token_version,
      createdAt: r.created_at,
      lastLoginAt: r.last_login_at,
    };

  let rulesCache = null;
  let countCache = null;
  const userCache = new Map(); // id -> {at, user}
  const fresh = (c) => c && Date.now() - c.at < cacheMs;
  const forget = () => {
    rulesCache = null;
    countCache = null;
    userCache.clear();
  };

  return {
    forget,

    /** True once at least one account exists (then everyone must log in). */
    async hasUsers() {
      if (fresh(countCache)) return countCache.value;
      const [r] = await q('SELECT COUNT(*) AS n FROM app_users');
      countCache = { at: Date.now(), value: Number(r.n) > 0 };
      return countCache.value;
    },

    async findByUsername(username) {
      const [r] = await q(`SELECT ${USER_COLS}, password_hash FROM app_users WHERE username = ?`, [String(username || '').trim()]);
      return r ? { ...toUser(r), passwordHash: r.password_hash } : null;
    },

    async findById(id) {
      const c = userCache.get(id);
      if (fresh(c)) return c.user;
      const [r] = await q(`SELECT ${USER_COLS} FROM app_users WHERE id = ?`, [id]);
      const user = toUser(r) || null;
      userCache.set(id, { at: Date.now(), user });
      return user;
    },

    async listUsers() {
      return (await q(`SELECT ${USER_COLS} FROM app_users ORDER BY department = 'admin' DESC, department, username`)).map(toUser);
    },

    async createUser({ username, displayName, department, passwordHash }) {
      const [res] = await pool.query(
        `INSERT INTO app_users (username, display_name, department, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
        [username, displayName || null, department, passwordHash],
      );
      forget();
      return this.findById(res.insertId);
    },

    /** fields: displayName, department, isActive, passwordHash. A password or active change ends old sessions. */
    async updateUser(id, fields) {
      const sets = [];
      const params = [];
      if (fields.displayName !== undefined) sets.push('display_name = ?') && params.push(fields.displayName || null);
      if (fields.department !== undefined) sets.push('department = ?') && params.push(fields.department);
      if (fields.isActive !== undefined) sets.push('is_active = ?') && params.push(fields.isActive ? 1 : 0);
      if (fields.passwordHash !== undefined) sets.push('password_hash = ?') && params.push(fields.passwordHash);
      if (fields.passwordHash !== undefined || fields.isActive === false || fields.department !== undefined) sets.push('token_version = token_version + 1');
      if (!sets.length) return this.findById(id);
      sets.push('updated_at = UTC_TIMESTAMP(6)');
      await pool.query(`UPDATE app_users SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
      forget();
      return this.findById(id);
    },

    async countActiveAdmins() {
      const [r] = await q("SELECT COUNT(*) AS n FROM app_users WHERE department = 'admin' AND is_active = 1");
      return Number(r.n);
    },

    async touchLogin(id) {
      await pool.query('UPDATE app_users SET last_login_at = UTC_TIMESTAMP(6) WHERE id = ?', [id]);
    },

    /** {sale: ['sales'], ...}; falls back to the defaults when the table cannot be read. */
    async rules() {
      if (fresh(rulesCache)) return rulesCache.value;
      let value;
      try {
        const rows = await q('SELECT department, domain FROM app_department_rules WHERE allowed = 1');
        value = Object.fromEntries(DEPARTMENT_CODES.filter((d) => d !== 'admin').map((d) => [d, []]));
        for (const r of rows) if (value[r.department] && DOMAIN_CODES.includes(r.domain)) value[r.department].push(r.domain);
      } catch (err) {
        console.warn(`[auth] rules not readable, using defaults: ${err.message}`); // eslint-disable-line no-console
        value = DEFAULT_RULES;
      }
      rulesCache = { at: Date.now(), value };
      return value;
    },

    async setRules(rules, by) {
      const rows = [];
      for (const [dep, list] of Object.entries(rules)) for (const d of DOMAIN_CODES) rows.push([dep, d, list.includes(d) ? 1 : 0, by]);
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query(
          `INSERT INTO app_department_rules (department, domain, allowed, updated_by) VALUES ?
           ON DUPLICATE KEY UPDATE allowed = VALUES(allowed), updated_by = VALUES(updated_by), updated_at = UTC_TIMESTAMP(6)`,
          [rows],
        );
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
      forget();
      return this.rules();
    },

    // ---- password reset codes (table from migration 010) ----

    /** New code for an account; older open codes of that account stop working. */
    async createReset({ userId, codeHash, requestedByUser = false, issuedBy = null, ip = null, ttlMinutes = 30 }) {
      await pool.query('UPDATE app_password_resets SET used_at = UTC_TIMESTAMP(6) WHERE user_id = ? AND used_at IS NULL', [userId]);
      await pool.query(
        `INSERT INTO app_password_resets (user_id, code_hash, requested_by_user, issued_by, requested_ip, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL ? MINUTE)`,
        [userId, codeHash, requestedByUser ? 1 : 0, issuedBy, ip, Number(ttlMinutes)],
      );
    },

    /** The account's open, unexpired code: {id, codeHash, attempts} or null. */
    async openReset(userId) {
      const [r] = await q(
        `SELECT id, code_hash, attempts FROM app_password_resets
          WHERE user_id = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP(6) ORDER BY id DESC LIMIT 1`,
        [userId],
      );
      return r ? { id: r.id, codeHash: r.code_hash, attempts: Number(r.attempts) } : null;
    },

    /** One more wrong try; at `max` tries the code is closed. */
    async failReset(id, max = 5) {
      await pool.query(
        'UPDATE app_password_resets SET attempts = attempts + 1, used_at = IF(attempts + 1 >= ?, UTC_TIMESTAMP(6), used_at) WHERE id = ?',
        [max, id],
      );
    },

    async useReset(id) {
      await pool.query('UPDATE app_password_resets SET used_at = UTC_TIMESTAMP(6) WHERE id = ?', [id]);
    },

    /** Open "Quên mật khẩu" requests, for the admin page. */
    async listResetRequests() {
      const rows = await q(
        `SELECT r.id, r.user_id, u.username, u.display_name, u.department, r.requested_ip, r.attempts,
                DATE_FORMAT(r.created_at, '%Y-%m-%dT%H:%i:%sZ') AS created_at,
                DATE_FORMAT(r.expires_at, '%Y-%m-%dT%H:%i:%sZ') AS expires_at
           FROM app_password_resets r JOIN app_users u ON u.id = r.user_id
          WHERE r.requested_by_user = 1 AND r.used_at IS NULL AND r.expires_at > UTC_TIMESTAMP(6)
          ORDER BY r.id DESC LIMIT 50`,
      );
      return rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        username: r.username,
        displayName: r.display_name || r.username,
        department: r.department,
        ip: r.requested_ip,
        attempts: Number(r.attempts),
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      }));
    },

    /** Signing secret for session cookies: SESSION_SECRET, else one random value kept in app_settings. */
    async sessionSecret() {
      if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) return process.env.SESSION_SECRET;
      await pool.query("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('session_secret', ?)", [
        crypto.randomBytes(48).toString('base64url'),
      ]);
      const [r] = await q("SELECT setting_value FROM app_settings WHERE setting_key = 'session_secret'");
      return r.setting_value;
    },

    /** Never throws: an audit failure must not break the request it records. */
    async audit({ username = null, department = null, action, target = null, success = true, ip = null, detail = null }) {
      try {
        await pool.query(
          `INSERT INTO ops_audit_log (occurred_at, username, department, action, target, success, ip, detail)
           VALUES (UTC_TIMESTAMP(6), ?, ?, ?, ?, ?, ?, ?)`,
          [username, department, String(action).slice(0, 64), target ? String(target).slice(0, 255) : null, success ? 1 : 0, ip, detail ? JSON.stringify(detail) : null],
        );
      } catch (err) {
        console.warn(`[audit] not recorded: ${err.message}`); // eslint-disable-line no-console
      }
    },

    async listAudit({ limit = 100, action, username, before } = {}) {
      const where = [];
      const params = [];
      if (action) where.push('action LIKE ?') && params.push(`${action}%`);
      if (username) where.push('username = ?') && params.push(username);
      if (before) where.push('id < ?') && params.push(Number(before));
      const rows = await q(
        `SELECT id, ${utc('occurred_at')}, username, department, action, target, success, ip, detail
           FROM ops_audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY id DESC LIMIT ?`,
        [...params, Math.min(Math.max(Number(limit) || 100, 1), 500)],
      );
      return rows.map((r) => ({ ...r, success: Boolean(r.success), detail: typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail }));
    },
  };
}

module.exports = { createAuthStore };
