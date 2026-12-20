'use strict';

// "Lịch chạy tự động": schedules stored in MySQL (ops_job_schedules), run by this backend process.
//
//   daily    at HH:MM Vietnam time, optionally only on some weekdays (1 = Monday ... 7 = Sunday)
//   interval every N minutes (5..1440), aligned to Vietnam midnight: every 15 min = :00 :15 :30 :45
//
// A due schedule starts the same whitelisted job as the admin page (jobs.js), with the same validation.
// Only one job runs at a time: a schedule that comes due while another job runs waits for it, up to a
// grace period, and is otherwise recorded as "skipped". Runs missed while the server was off are not
// replayed: on start-up overdue schedules move to their next slot.
// Run the scheduler in ONE backend process only (SCHEDULER_ENABLED=false on the others).

const { JOBS, JobError, buildCommand } = require('./jobs');

const VN_OFFSET_MS = 7 * 3600 * 1000; // Asia/Ho_Chi_Minh, no daylight saving
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_SCHEDULES = 30;
const TICK_MS = 20 * 1000;
const MAX_WAIT_MS = 30 * 60 * 1000; // how long a due run may wait for a busy runner
const INTERVALS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440];

const DAY_MS = 86400000;
const toSql = (d) => (d ? d.toISOString().replace('T', ' ').replace('Z', '') : null);
const vnDateOf = (d) => new Date(d.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);

/** Next run strictly after `after` (a Date), in UTC. */
function nextRun(s, after = new Date()) {
  const t = after.getTime();
  const vn = t + VN_OFFSET_MS; // Vietnam wall clock expressed as UTC ms
  const vnMidnight = Math.floor(vn / DAY_MS) * DAY_MS;
  if (s.kind === 'interval') {
    const step = s.interval_minutes * 60000;
    const k = Math.floor((vn - vnMidnight) / step) + 1;
    let next = vnMidnight + k * step;
    if (next > vnMidnight + DAY_MS) next = vnMidnight + DAY_MS; // intervals restart at midnight
    return new Date(next - VN_OFFSET_MS);
  }
  const [, hh, mm] = TIME_RE.exec(s.time_of_day);
  const days = s.weekdays && s.weekdays.length ? s.weekdays : [1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i += 1) {
    const day = vnMidnight + i * DAY_MS;
    const iso = ((new Date(day).getUTCDay() + 6) % 7) + 1; // 1 = Monday
    const at = day + (Number(hh) * 60 + Number(mm)) * 60000;
    if (at > vn && days.includes(iso)) return new Date(at - VN_OFFSET_MS);
  }
  return null;
}

/** Validate a schedule coming from the admin page. Throws JobError(400). Returns the clean row. */
function validate(body) {
  const b = body || {};
  const name = String(b.name || '').trim();
  if (!name || name.length > 80) throw new JobError('name: 1–80 characters');
  if (!Object.prototype.hasOwnProperty.call(JOBS, b.job_type)) throw new JobError(`job_type must be one of ${Object.keys(JOBS).join(', ')}`);
  const kind = b.kind;
  const out = {
    name,
    job_type: b.job_type,
    kind,
    time_of_day: null,
    interval_minutes: null,
    weekdays: null,
    days_back: null,
    push_bigquery: b.push_bigquery !== false,
    enabled: b.enabled !== false,
  };
  if (kind === 'daily') {
    if (!TIME_RE.test(b.time_of_day || '')) throw new JobError('time_of_day must be HH:MM');
    out.time_of_day = b.time_of_day;
    if (b.weekdays !== undefined && b.weekdays !== null) {
      if (!Array.isArray(b.weekdays) || !b.weekdays.length || b.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
        throw new JobError('weekdays: a non-empty list of 1 (Monday) .. 7 (Sunday)');
      }
      const uniq = [...new Set(b.weekdays)].sort();
      out.weekdays = uniq.length === 7 ? null : uniq;
    }
  } else if (kind === 'interval') {
    const n = Number(b.interval_minutes);
    if (!INTERVALS.includes(n)) throw new JobError(`interval_minutes must be one of ${INTERVALS.join(', ')}`);
    out.interval_minutes = n;
  } else {
    throw new JobError("kind must be 'daily' or 'interval'");
  }
  if (b.days_back !== undefined && b.days_back !== null && b.days_back !== '') {
    const d = Number(b.days_back);
    if (!Number.isInteger(d) || d < 1 || d > 400) throw new JobError('days_back: 1–400');
    if (!JOBS[out.job_type].dates) throw new JobError(`${out.job_type} does not take a date range`);
    out.days_back = d;
  }
  buildCommand(jobInput(out, new Date())); // same checks as a manual run
  return out;
}

function jobInput(s, now) {
  const input = { type: s.job_type, pushBigQuery: !!s.push_bigquery, trigger: 'schedule' };
  if (s.days_back) {
    const to = vnDateOf(now);
    const from = vnDateOf(new Date(now.getTime() - (s.days_back - 1) * DAY_MS));
    Object.assign(input, { from, to });
  }
  return input;
}

const fromRow = (r) => ({
  id: r.id,
  name: r.name,
  job_type: r.job_type,
  kind: r.kind,
  time_of_day: r.time_of_day,
  interval_minutes: r.interval_minutes === null ? null : Number(r.interval_minutes),
  weekdays: r.weekdays ? r.weekdays.split(',').map(Number) : null,
  days_back: r.days_back === null ? null : Number(r.days_back),
  push_bigquery: !!r.push_bigquery,
  enabled: !!r.enabled,
  next_run_at: r.next_run_at,
  last_run_at: r.last_run_at,
  last_finished_at: r.last_finished_at,
  last_status: r.last_status,
  last_job_id: r.last_job_id,
  last_message: r.last_message,
});

function createScheduler({ mysqlPool, jobRunner, now = () => new Date(), tickMs = TICK_MS, enabled = process.env.SCHEDULER_ENABLED !== 'false', log = console }) {
  const { typeCast } = require('../analytics/analytics.service'); // eslint-disable-line global-require
  const q = async (sql, values = []) => {
    if (!mysqlPool) throw new JobError('Lịch chạy cần MySQL (MYSQL_* trong .env)', 503);
    try {
      const [rows] = await mysqlPool.query({ sql, values, typeCast });
      return rows;
    } catch (err) {
      if (err.code === 'ER_NO_SUCH_TABLE') throw new JobError('Chưa có bảng ops_job_schedules: chạy "python -m scripts.migrate" trong data-engine', 503);
      throw err;
    }
  };
  let timer = null;
  let ticking = false;
  let lastError = null;

  async function list() {
    return (await q('SELECT * FROM ops_job_schedules ORDER BY id')).map(fromRow);
  }
  async function get(id) {
    const rows = await q('SELECT * FROM ops_job_schedules WHERE id = ?', [Number(id)]);
    if (!rows.length) throw new JobError('schedule not found', 404);
    return fromRow(rows[0]);
  }
  const params = (s) => [
    s.name,
    s.job_type,
    s.kind,
    s.time_of_day,
    s.interval_minutes,
    s.weekdays ? s.weekdays.join(',') : null,
    s.days_back,
    s.push_bigquery ? 1 : 0,
    s.enabled ? 1 : 0,
    s.enabled ? toSql(nextRun(s, now())) : null,
  ];

  async function create(body) {
    const s = validate(body);
    const [{ n }] = await q('SELECT COUNT(*) AS n FROM ops_job_schedules');
    if (Number(n) >= MAX_SCHEDULES) throw new JobError(`at most ${MAX_SCHEDULES} schedules`, 409);
    const res = await q(
      `INSERT INTO ops_job_schedules
         (name, job_type, kind, time_of_day, interval_minutes, weekdays, days_back, push_bigquery, enabled, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params(s),
    );
    return get(res.insertId);
  }
  async function update(id, body) {
    await get(id);
    const s = validate(body);
    await q(
      `UPDATE ops_job_schedules SET name = ?, job_type = ?, kind = ?, time_of_day = ?, interval_minutes = ?, weekdays = ?,
              days_back = ?, push_bigquery = ?, enabled = ?, next_run_at = ? WHERE id = ?`,
      [...params(s), Number(id)],
    );
    return get(id);
  }
  async function remove(id) {
    await get(id);
    await q('DELETE FROM ops_job_schedules WHERE id = ?', [Number(id)]);
    return { deleted: Number(id) };
  }

  /** Start the job of one schedule now. Throws JobError 409 when another job is running. */
  async function fire(s, { manual = false } = {}) {
    const at = now();
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const job = jobRunner.start(
      { ...jobInput(s, at), requestedBy: `schedule #${s.id} ${s.name}${manual ? ' (chạy tay)' : ''}` },
      {
        onFinish: (j) => {
          // after the "running" row is written, even when the job ends almost immediately
          started.then(() => q('UPDATE ops_job_schedules SET last_status = ?, last_finished_at = ?, last_message = ? WHERE id = ? AND last_job_id = ?', [
            j.status,
            toSql(new Date()),
            j.status === 'success' ? null : String(j.lastLine || '').slice(0, 500),
            s.id,
            j.id,
          ])).catch((err) => log.error('[scheduler] cannot record result', err.message));
        },
      },
    );
    const next = manual ? s.next_run_at && new Date(s.next_run_at) : nextRun(s, at);
    try {
      await q(
        `UPDATE ops_job_schedules SET last_run_at = ?, last_status = 'running', last_job_id = ?, last_message = NULL, last_finished_at = NULL,
                next_run_at = ? WHERE id = ?`,
        [toSql(at), job.id, next ? toSql(next) : null, s.id],
      );
    } finally {
      markStarted();
    }
    log.log(`[scheduler] #${s.id} ${s.name}: started job ${job.id}`);
    return job;
  }

  async function runNow(id) {
    return fire(await get(id), { manual: true });
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const at = now();
      const due = (await q('SELECT * FROM ops_job_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, id', [toSql(at)])).map(fromRow);
      for (const s of due) {
        const late = at.getTime() - new Date(s.next_run_at).getTime();
        if (jobRunner.isBusy()) {
          // wait for the running job, but never past the next slot (or 30 minutes)
          const nextSlot = nextRun(s, new Date(s.next_run_at));
          const limit = Math.min(MAX_WAIT_MS, nextSlot ? nextSlot.getTime() - new Date(s.next_run_at).getTime() : MAX_WAIT_MS);
          if (late >= limit) {
            await q("UPDATE ops_job_schedules SET last_status = 'skipped', last_message = ?, next_run_at = ? WHERE id = ?", [
              'Bỏ qua: đang có tác vụ khác chạy',
              toSql(nextSlot || nextRun(s, at)), // the following slot (may already be due: tried next tick)
              s.id,
            ]);
          }
          continue; // eslint-disable-line no-continue
        }
        try {
          await fire(s);
        } catch (err) {
          const busy = err instanceof JobError && err.status === 409;
          if (!busy) {
            await q("UPDATE ops_job_schedules SET last_status = 'failed', last_message = ?, next_run_at = ? WHERE id = ?", [
              String(err.message).slice(0, 500),
              toSql(nextRun(s, at)),
              s.id,
            ]);
          }
        }
      }
      lastError = null;
    } catch (err) {
      lastError = err.message;
      if (!(err instanceof JobError)) log.error('[scheduler]', err.message);
    } finally {
      ticking = false;
    }
  }

  /** Runs missed while the server was off are not replayed: move them to their next slot. */
  async function catchUp() {
    const at = now();
    const rows = (await q('SELECT * FROM ops_job_schedules WHERE enabled = 1')).map(fromRow);
    for (const s of rows) {
      const overdue = !s.next_run_at || at.getTime() - new Date(s.next_run_at).getTime() > 5 * 60000;
      if (overdue) await q('UPDATE ops_job_schedules SET next_run_at = ? WHERE id = ?', [toSql(nextRun(s, at)), s.id]);
    }
    // a "running" left by a previous process that died
    await q("UPDATE ops_job_schedules SET last_status = 'failed', last_message = 'Server dừng khi tác vụ đang chạy' WHERE last_status = 'running'");
  }

  return {
    list,
    get,
    create,
    update,
    remove,
    runNow,
    tick,
    status: () => ({ enabled: enabled && !!mysqlPool, running: !!timer, tickSeconds: tickMs / 1000, error: lastError, timezone: 'Asia/Ho_Chi_Minh (UTC+7)' }),
    async start() {
      if (!enabled || !mysqlPool || timer) return false;
      try {
        await catchUp();
      } catch (err) {
        lastError = err.message;
        log.error('[scheduler] not started:', err.message);
      }
      timer = setInterval(tick, tickMs);
      if (timer.unref) timer.unref();
      log.log(`[scheduler] started (every ${tickMs / 1000}s)`);
      return true;
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createScheduler, nextRun, validate, jobInput, INTERVALS };
