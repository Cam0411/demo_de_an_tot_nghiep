'use strict';

// "Trạng thái dữ liệu" for the admin page:
//   * per source (GA4, Firebase, SePay, BigQuery): last run of every entity, newest data, freshness verdict
//   * per synced table: row count in MySQL vs BigQuery + last BigQuery sync time
// MySQL (live ops_* tables) is preferred for runs and newest data; BigQuery is used when MySQL is not reachable.

const { typeCast } = require('../analytics/analytics.service');

// Must match DEFAULT_TABLES in data-engine/storage/bigquery_sync.py
const SYNC_TABLES = [
  'stg_ga4_traffic',
  'stg_ga4_events',
  'stg_ga4_ecommerce',
  'stg_firebase_orders',
  'stg_firebase_order_items',
  'stg_firebase_products',
  'stg_firebase_transactions',
  'stg_firebase_customers',
  'stg_firebase_documents',
  'stg_sepay_transactions',
  'fact_orders',
  'fact_payments',
  'fact_ga4_traffic_daily',
  'mart_daily_business',
  'mart_marketing_channel_daily',
  'mart_payment_daily',
  'ops_pipeline_runs',
  'ops_data_quality_results',
  'ops_reconciliation_results',
];

// A source is "stale" when its last successful run is older than this (hours). GA4 runs once a day.
// Tables copied by watermark: a changed row (e.g. an order going unpaid -> paid) keeps the row count,
// so counts alone say "Khớp" while BigQuery still holds the old status. Compare the newest watermark too.
const WATERMARKS = {
  stg_firebase_orders: 'loaded_at',
  stg_firebase_products: 'loaded_at',
  stg_firebase_transactions: 'loaded_at',
  stg_firebase_customers: 'loaded_at',
  stg_firebase_documents: 'loaded_at',
  stg_sepay_transactions: 'updated_at',
};

const SOURCES = {
  ga4: { label: 'GA4', maxAgeHours: 30 },
  firebase: { label: 'Firebase', maxAgeHours: 3 },
  sepay: { label: 'SePay', maxAgeHours: 2 },
  bigquery: { label: 'BigQuery', maxAgeHours: 3 },
};

const RUNS_SQL_MYSQL = `
  SELECT source, entity, mode, status, records_loaded, error_message, started_at, finished_at
    FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY source, entity ORDER BY started_at DESC) AS rn
            FROM ops_pipeline_runs r WHERE started_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY) x
   WHERE rn = 1
   ORDER BY source, entity`;

const LATEST_SQL_MYSQL = `
  SELECT (SELECT MAX(report_date) FROM stg_ga4_traffic) AS ga4,
         (SELECT MAX(created_at) FROM stg_firebase_orders WHERE is_deleted = 0) AS firebase,
         (SELECT MAX(transaction_at) FROM stg_sepay_transactions) AS sepay`;

function vnToday(now) {
  // Asia/Ho_Chi_Minh is UTC+7 all year
  return new Date(now.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

const hoursSince = (iso, now) => (iso ? (now - new Date(iso)) / 3600000 : null);

function evaluateSource(source, runs, latest, now, extra = {}) {
  const cfg = SOURCES[source];
  const mine = runs.filter((r) => r.source === source);
  const out = { source, label: cfg.label, status: 'ok', messages: [], runs: mine, latestData: latest || null };
  const add = (status, msg) => {
    const rank = { ok: 0, warn: 1, error: 2 };
    if (rank[status] > rank[out.status]) out.status = status;
    out.messages.push(msg);
  };
  if (extra.error) add('error', extra.error);
  const failed = mine.filter((r) => r.status === 'failed');
  for (const r of failed) add('error', `Lần chạy gần nhất của ${r.entity} bị lỗi: ${(r.error_message || '').slice(0, 300)}`);
  const stuck = mine.filter((r) => r.status === 'running' && hoursSince(r.started_at, now) > 2);
  for (const r of stuck) add('warn', `${r.entity} đang ở trạng thái "running" hơn 2 giờ (có thể đã bị dừng giữa chừng)`);
  const lastOk = mine
    .filter((r) => r.status === 'success')
    .map((r) => r.finished_at || r.started_at)
    .sort()
    .pop();
  out.lastSuccessAt = lastOk || null;
  if (!mine.length) add('warn', 'Chưa có lần chạy nào trong 30 ngày');
  else if (!lastOk) add('warn', 'Chưa có lần chạy thành công');
  else if (hoursSince(lastOk, now) > cfg.maxAgeHours) {
    add('warn', `Lần chạy thành công gần nhất cách đây ${Math.round(hoursSince(lastOk, now))} giờ (ngưỡng ${cfg.maxAgeHours} giờ)`);
  }
  if (source === 'ga4' && latest) {
    const twoDaysAgo = new Date(`${vnToday(now)}T00:00:00Z`);
    twoDaysAgo.setUTCDate(twoDaysAgo.getUTCDate() - 2);
    if (latest < twoDaysAgo.toISOString().slice(0, 10)) add('warn', `Dữ liệu GA4 mới đến ngày ${latest}`);
  }
  if (extra.tableDiffs) add('warn', extra.tableDiffs);
  if (!out.messages.length) out.messages.push('Bình thường');
  return out;
}

// Registry (ops_log_types, filled by `python -m scripts.log_types --register`) + last run of each log_type.
const LOG_TYPES_SQL = `
  SELECT l.log_type, l.tenant_id, l.shop_id, l.shop_name, l.source, l.entity, l.main_stream, l.ingestion,
         l.raw_table, l.target_tables, l.grain, l.incremental, l.schedule, l.enabled,
         r.status AS last_status, r.mode AS last_mode, r.started_at AS last_started_at,
         r.finished_at AS last_finished_at, r.records_loaded AS last_records, r.error_message AS last_error,
         (SELECT MAX(COALESCE(x.finished_at, x.started_at)) FROM ops_pipeline_runs x
           WHERE x.source = l.source AND x.entity = l.entity AND x.tenant_id = l.tenant_id
             AND x.status = 'success') AS last_success_at
    FROM ops_log_types l
    LEFT JOIN (SELECT p.*, ROW_NUMBER() OVER (PARTITION BY source, entity, tenant_id ORDER BY started_at DESC) rn
                 FROM ops_pipeline_runs p) r
      ON r.source = l.source AND r.entity = l.entity AND r.tenant_id = l.tenant_id AND r.rn = 1
   ORDER BY FIELD(l.source, 'ga4', 'firebase', 'sepay'), l.log_type`;

function createStatusService({ mysqlPool, bigquery, now = () => new Date() } = {}) {
  const my = mysqlPool
    ? async (sql, values = []) => {
        const [rows] = await mysqlPool.query({ sql, values, typeCast });
        return rows;
      }
    : null;

  async function collectMysql() {
    if (!my) return { error: 'MySQL chưa cấu hình (MYSQL_* trong .env)' };
    try {
      const [runs, latestRows, counts] = await Promise.all([
        my(RUNS_SQL_MYSQL),
        my(LATEST_SQL_MYSQL),
        Promise.all(
          SYNC_TABLES.map((name) =>
            my(`SELECT COUNT(*) AS n FROM \`${name}\``)
              .then((r) => [name, Number(r[0].n)])
              .catch(() => [name, null]),
          ),
        ),
      ]);
      const marks = await Promise.all(
        Object.entries(WATERMARKS).map(([name, col]) =>
          my(`SELECT DATE_FORMAT(MAX(\`${col}\`), '%Y-%m-%d %H:%i:%s') AS w FROM \`${name}\``)
            .then((r) => [name, r[0].w || null])
            .catch(() => [name, null]),
        ),
      );
      return { runs, latest: latestRows[0] || {}, counts: Object.fromEntries(counts), marks: Object.fromEntries(marks) };
    } catch (err) {
      return { error: `Không đọc được MySQL: ${err.message}` };
    }
  }

  async function collectBigQuery() {
    if (!bigquery) return { error: 'BigQuery chưa cấu hình' };
    const { q, t, cfg } = bigquery;
    try {
      const counts = await Promise.all(
        SYNC_TABLES.map((name) =>
          q(`SELECT COUNT(*) AS n, MAX(_synced_at) AS synced_at FROM ${t(name)}`)
            .then((r) => [name, { n: Number(r[0].n), syncedAt: r[0].synced_at }])
            .catch((err) => [name, { n: null, syncedAt: null, error: /not found/i.test(err.message) ? 'chưa có bảng' : err.message }]),
        ),
      );
      const byName = Object.fromEntries(counts);
      await Promise.all(
        Object.entries(WATERMARKS).map(([name, col]) =>
          byName[name] && !byName[name].error
            ? q(`SELECT FORMAT_DATETIME('%Y-%m-%d %H:%M:%S', DATETIME(MAX(${col}))) AS w FROM ${t(name)}`)
                .then((r) => {
                  byName[name].mark = r[0].w || null;
                })
                .catch(() => {})
            : null,
        ),
      );
      // if every table failed for another reason than "missing", the problem is access, not data
      const errs = counts.map(([, v]) => v.error).filter(Boolean);
      if (errs.length === counts.length && errs.some((e) => e !== 'chưa có bảng')) {
        return { error: `Không truy vấn được BigQuery: ${errs.find((e) => e !== 'chưa có bảng')}`, dataset: `${cfg.projectId}.${cfg.dataset}` };
      }
      let runs = [];
      let latest = {};
      if (!byName.ops_pipeline_runs.error) {
        runs = await q(
          `SELECT source, entity, mode, status, records_loaded, error_message, started_at, finished_at
             FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY source, entity ORDER BY started_at DESC) AS rn
                     FROM ${t('ops_pipeline_runs')} r) x
            WHERE rn = 1 ORDER BY source, entity`,
        );
      }
      if (!byName.stg_ga4_traffic.error && !byName.stg_firebase_orders.error && !byName.stg_sepay_transactions.error) {
        [latest] = await q(
          `SELECT (SELECT MAX(report_date) FROM ${t('stg_ga4_traffic')}) AS ga4,
                  (SELECT MAX(created_at) FROM ${t('stg_firebase_orders')} WHERE NOT is_deleted) AS firebase,
                  (SELECT MAX(transaction_at) FROM ${t('stg_sepay_transactions')}) AS sepay`,
        );
      }
      return { dataset: `${cfg.projectId}.${cfg.dataset}`, counts: byName, runs, latest: latest || {} };
    } catch (err) {
      return { error: `Không truy vấn được BigQuery: ${err.message}`, dataset: `${cfg.projectId}.${cfg.dataset}` };
    }
  }

  return {
    async logTypes() {
      if (!my) return { error: 'MySQL chưa cấu hình (MYSQL_* trong .env)', items: [] };
      try {
        const rows = await my(LOG_TYPES_SQL);
        const [hook] = await my('SELECT MAX(received_at) AS at, COUNT(*) AS n FROM raw_sepay_webhook_events');
        const items = rows.map((r) => {
          const out = { ...r, enabled: Boolean(r.enabled) };
          if (typeof out.target_tables === 'string') out.target_tables = JSON.parse(out.target_tables);
          if (r.log_type === 'sepay_webhook') {
            // push: no runs, the freshness is the last event received
            Object.assign(out, { last_status: hook && hook.at ? 'success' : null, last_success_at: hook ? hook.at : null, last_records: hook ? Number(hook.n) : 0 });
          }
          return out;
        });
        return { items, error: items.length ? null : 'Chưa có log_type: chạy python -m scripts.migrate (hoặc scripts.log_types --register)' };
      } catch (err) {
        if (/ops_log_types/.test(err.message)) {
          return { items: [], error: 'Chưa có bảng ops_log_types: chạy python -m scripts.migrate' };
        }
        return { items: [], error: `Không đọc được MySQL: ${err.message}` };
      }
    },

    async findLogType(name) {
      if (!my || typeof name !== 'string' || !/^[a-z0-9_]{1,100}$/.test(name)) return null;
      const rows = await my('SELECT log_type, source, entity, ingestion, enabled FROM ops_log_types WHERE log_type = ? LIMIT 1', [name]);
      return rows[0] || null;
    },

    async status() {
      const at = now();
      const [m, b] = await Promise.all([collectMysql(), collectBigQuery()]);
      const runs = (!m.error ? m.runs : b.runs) || [];
      const latest = (!m.error ? m.latest : b.latest) || {};

      const tables = SYNC_TABLES.map((name) => {
        const mysqlRows = m.counts ? m.counts[name] : null;
        const bq = b.counts ? b.counts[name] : null;
        const bigqueryRows = bq ? bq.n : null;
        let state = 'unknown';
        const mysqlMark = m.marks ? m.marks[name] || null : null;
        const bigqueryMark = bq ? bq.mark || null : null;
        if (bq && bq.error === 'chưa có bảng') state = 'missing';
        else if (mysqlRows !== null && mysqlRows !== undefined && bigqueryRows !== null) state = mysqlRows === bigqueryRows ? 'ok' : 'diff';
        // same count but MySQL has rows changed after the last copy -> BigQuery shows an old state
        if (state === 'ok' && mysqlMark && bigqueryMark && mysqlMark > bigqueryMark) state = 'stale';
        return {
          table: name,
          mysqlRows,
          bigqueryRows,
          difference: mysqlRows !== null && mysqlRows !== undefined && bigqueryRows !== null ? bigqueryRows - mysqlRows : null,
          syncedAt: bq ? bq.syncedAt : null,
          mysqlChangedAt: mysqlMark,
          bigqueryChangedAt: bigqueryMark,
          state,
          note: bq && bq.error && bq.error !== 'chưa có bảng' ? bq.error : null,
        };
      });
      // ops_* keep changing after every run, so a difference there is expected until the next sync
      const dataDiffs = tables.filter((x) => !x.table.startsWith('ops_') && ['diff', 'missing', 'stale'].includes(x.state));
      const lastSync = tables.map((x) => x.syncedAt).filter(Boolean).sort().pop() || null;

      const sources = ['ga4', 'firebase', 'sepay'].map((s) => evaluateSource(s, runs, latest[s], at));
      sources.push(
        evaluateSource('bigquery', runs, lastSync, at, {
          error: b.error,
          tableDiffs: dataDiffs.length
            ? `${dataDiffs.length} bảng trên BigQuery khác MySQL (số dòng, dữ liệu cũ hơn hoặc chưa có): ${dataDiffs.map((x) => x.table).join(', ')} · chạy "Đẩy MySQL lên BigQuery"`
            : null,
        }),
      );
      const rank = { ok: 0, warn: 1, error: 2 };
      const overall = sources.reduce((acc, s) => (rank[s.status] > rank[acc] ? s.status : acc), 'ok');
      return {
        checkedAt: at.toISOString(),
        overall,
        mysql: { ok: !m.error, error: m.error || null },
        bigquery: { ok: !b.error, error: b.error || null, dataset: b.dataset || null, lastSyncedAt: lastSync },
        sources,
        tables,
      };
    },
  };
}

module.exports = { createStatusService, evaluateSource, SYNC_TABLES, SOURCES };
