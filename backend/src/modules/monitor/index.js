'use strict';

/*
 * Live monitor: reads the change events that the MySQL triggers (migration 009) write into
 * ops_change_events and pushes them to open dashboards with Server-Sent Events.
 *
 *   GET /api/monitor/stream    text/event-stream: `change` per event, `bulk` when many arrive at once
 *                              (a backfill), `ping` every 25 s. Each user only receives the domains
 *                              their department may see (same rules as the data API).
 *   GET /api/monitor/events?after=&limit=&domain=   recent events (newest first), filtered the same way
 *   GET /api/monitor/summary   events per hour and domain over 24 h, CDC health (triggers, last event)
 *
 * The poller asks MySQL for `id > last seen` every CDC_POLL_MS (3000), so a change shows up within a
 * few seconds of the pipeline writing it, whoever ran the pipeline (this backend, a scheduler, a CLI).
 * Events older than CDC_RETENTION_DAYS (14) are deleted once an hour.
 */

const express = require('express');
const { canSeeEvent, DOMAIN_CODES } = require('../auth/policy');

const BULK_AT = 30; // more events than this in one poll for one client -> one summary message

function parseSummary(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}
// UTC text straight from MySQL: no driver time-zone conversion on the way
const AT = "DATE_FORMAT(occurred_at, '%Y-%m-%dT%H:%i:%s.%fZ')";
const toEvent = (r) => ({
  id: Number(r.id),
  at: r.occurred_at,
  tenant: r.tenant_id,
  domain: r.domain,
  table: r.table_name,
  op: r.op,
  key: r.entity_key,
  summary: parseSummary(r.summary),
});

function createChangeFeed({ pool, pollMs = Number(process.env.CDC_POLL_MS || 3000), retentionDays = Number(process.env.CDC_RETENTION_DAYS || 14), log = console } = {}) {
  const clients = new Set();
  let lastId = null;
  let timer = null;
  let cleanupAt = 0;
  let lastError = null;
  let lastPollAt = null;
  const q = async (sql, params) => (await pool.query(sql, params))[0];

  function send(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function deliver(events) {
    for (const c of clients) {
      const mine = events.filter((e) => canSeeEvent(c.domains, e) && (e.tenant === c.tenant || e.tenant === '*'));
      if (!mine.length) continue;
      if (mine.length > BULK_AT) {
        const by = {};
        for (const e of mine) {
          const k = `${e.domain}|${e.table}|${e.op}`;
          by[k] = (by[k] || 0) + 1;
        }
        send(c.res, 'bulk', {
          count: mine.length,
          by: Object.entries(by).map(([k, count]) => {
            const [domain, table, op] = k.split('|');
            return { domain, table, op, count };
          }),
          last: mine.slice(-5),
          lastId: mine[mine.length - 1].id,
        });
      } else for (const e of mine) send(c.res, 'change', e);
    }
  }

  async function poll() {
    try {
      if (lastId === null) {
        const [r] = await q('SELECT COALESCE(MAX(id), 0) AS id FROM ops_change_events');
        lastId = Number(r.id);
      }
      for (let i = 0; i < 20; i += 1) {
        const rows = await q(
          `SELECT id, ${AT} AS occurred_at, tenant_id, domain, table_name, op, entity_key, summary FROM ops_change_events WHERE id > ? ORDER BY id LIMIT 500`,
          [lastId],
        );
        if (!rows.length) break;
        lastId = Number(rows[rows.length - 1].id);
        deliver(rows.map(toEvent));
        if (rows.length < 500) break;
      }
      if (Date.now() > cleanupAt) {
        cleanupAt = Date.now() + 3600_000;
        await pool.query('DELETE FROM ops_change_events WHERE occurred_at < UTC_TIMESTAMP() - INTERVAL ? DAY LIMIT 20000', [retentionDays]);
      }
      lastError = null;
    } catch (err) {
      if (!lastError) log.warn(`[cdc] poll failed: ${err.message} (run python -m scripts.migrate?)`); // eslint-disable-line no-console
      lastError = err.message;
    }
    lastPollAt = new Date().toISOString();
  }

  return {
    start() {
      if (timer || !pool) return;
      poll();
      timer = setInterval(poll, pollMs);
      if (timer.unref) timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = null;
      for (const c of clients) c.res.end();
      clients.clear();
    },
    poll,
    clientCount: () => clients.size,

    /** Express handler: keeps the response open as an event stream. */
    stream(req, res) {
      if (clients.size >= Number(process.env.CDC_MAX_CLIENTS || 200)) return res.status(503).json({ error: 'too many live connections' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // nginx / proxies: do not buffer
      });
      res.write('retry: 5000\n\n');
      const client = { res, domains: req.domains || [], tenant: (req.user && req.user.tenantId) || 'default' };
      clients.add(client);
      send(res, 'hello', { lastId, domains: client.domains, pollMs });
      const ping = setInterval(() => send(res, 'ping', { at: new Date().toISOString(), lastId }), 25_000);
      req.on('close', () => {
        clearInterval(ping);
        clients.delete(client);
      });
      return undefined;
    },

    async recent({ domains, tenant, after, limit, domain }) {
      const allowed = domains.filter((d) => !domain || d === domain);
      if (!allowed.length) return [];
      const rows = await q(
        `SELECT id, ${AT} AS occurred_at, tenant_id, domain, table_name, op, entity_key, summary
           FROM ops_change_events
          WHERE domain IN (?) AND tenant_id IN (?, '*') ${after ? 'AND id > ?' : ''}
          ORDER BY id DESC LIMIT ?`,
        [allowed, tenant, ...(after ? [Number(after)] : []), Math.min(Math.max(Number(limit) || 100, 1), 500)],
      );
      return rows.map(toEvent);
    },

    async summary({ domains, tenant }) {
      const allowed = domains.length ? domains : ['__none__'];
      const [hours, triggers, last] = await Promise.all([
        q(
          `SELECT DATE_FORMAT(occurred_at, '%Y-%m-%dT%H:00:00Z') AS hour, domain, COUNT(*) AS n
             FROM ops_change_events
            WHERE occurred_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR AND domain IN (?) AND tenant_id IN (?, '*')
            GROUP BY 1, 2 ORDER BY 1`,
          [allowed, tenant],
        ),
        q(
          `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS table_name, EVENT_MANIPULATION AS op
             FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE 'trg_cdc_%'`,
        ),
        q(`SELECT DATE_FORMAT(MAX(occurred_at), '%Y-%m-%dT%H:%i:%sZ') AS at, COUNT(*) AS n FROM ops_change_events WHERE occurred_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR`),
      ]);
      return {
        cdc: {
          triggers: triggers.length,
          expected_triggers: 11,
          trigger_list: triggers,
          poll_ms: pollMs,
          retention_days: retentionDays,
          last_poll_at: lastPollAt,
          last_error: lastError,
          last_event_at: (last[0] && last[0].at) || null,
          events_24h_all: Number((last[0] && last[0].n) || 0),
          live_clients: clients.size,
        },
        domains: DOMAIN_CODES.filter((d) => domains.includes(d)),
        hours: hours.map((h) => ({ hour: h.hour, domain: h.domain, n: Number(h.n) })),
      };
    },
  };
}

function mountMonitor(app, { pool, authenticate, feed: given, basePath = '/api/monitor' }) {
  const feed = given || createChangeFeed({ pool });
  const router = express.Router();
  router.use(authenticate);
  const handle = (fn) => async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json({ data: await fn(req) });
    } catch (err) {
      console.error('[monitor]', err); // eslint-disable-line no-console
      res.status(500).json({ error: err.code === 'ER_NO_SUCH_TABLE' ? 'Chưa có bảng ops_change_events: chạy python -m scripts.migrate' : 'internal error' });
    }
  };
  const ctx = (req) => ({ domains: req.domains || [], tenant: (req.user && req.user.tenantId) || 'default' });
  router.get('/stream', (req, res) => feed.stream(req, res));
  router.get('/events', handle((req) => feed.recent({ ...ctx(req), after: req.query.after, limit: req.query.limit, domain: req.query.domain })));
  router.get('/summary', handle((req) => feed.summary(ctx(req))));
  app.use(basePath, router);
  return feed;
}

module.exports = { createChangeFeed, mountMonitor, toEvent };
