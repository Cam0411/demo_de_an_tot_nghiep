'use strict';

// Runs data-engine commands from the admin page. Only the whitelisted jobs below can run;
// arguments are built here from validated input (never from free text) and passed without a shell.
// One job at a time; history and logs are kept in memory (last MAX_HISTORY jobs).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');

const ENGINE_DIR = path.resolve(__dirname, '../../../../data-engine');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_HISTORY = 20;
const MAX_LOG_LINES = 3000;
const MAX_LINE_CHARS = 2000;
const TIMEOUT_MS = 2 * 60 * 60 * 1000;

const JOBS = {
  bigquery: {
    label: 'Đẩy MySQL lên BigQuery',
    description: 'Chép stg/fact/mart/ops sang BigQuery. Không chọn ngày: 3 ngày gần nhất.',
    module: 'scripts.sync_bigquery',
    dates: true,
    full: true,
  },
  warehouse: {
    label: 'Dựng lại fact & mart (MySQL)',
    description: 'Tính lại các bảng fact_* và mart_* từ dữ liệu staging. Không chọn ngày: 3 ngày gần nhất.',
    module: 'transformations.runner',
    dates: true,
  },
  ga4: {
    label: 'Kéo dữ liệu GA4',
    description: 'Gọi GA4 Data API. Không chọn ngày: lookback theo GA4_LOOKBACK_DAYS.',
    module: 'connectors.ga4.connector',
    dates: true,
    then: (input) => [rebuildSame(input)],
  },
  firebase: {
    label: 'Kéo dữ liệu Firebase',
    description:
      'Không chọn ngày: đọc toàn bộ collection (phát hiện cả document đã xoá) rồi dựng lại fact & mart 365 ngày. ' +
      'Có ngày: chỉ kéo document có ngày tạo (createdAt) trong khoảng đó, không đánh dấu xoá, rồi dựng lại đúng khoảng đó.',
    module: 'connectors.firebase.connector',
    args: ['--all'],
    dates: true,
    // orders land in stg_firebase_orders; the dashboard's daily numbers come from fact_/mart_,
    // so rebuild them right after the pull: the chosen range, or the last year after a full read
    then: (input) => [rebuildFor(input)],
  },
  sepay: {
    label: 'Kéo giao dịch SePay',
    description: 'Không chọn ngày: phần mới từ lần trước (lùi 24 giờ). Có ngày: kéo lại khoảng đó.',
    module: 'connectors.sepay.connector',
    dates: true,
    datedArgs: ['--mode', 'backfill'],
    then: (input) => [rebuildSame(input)],
  },
  pipeline: {
    label: 'Chạy toàn bộ pipeline',
    description: 'GA4 + Firebase + SePay → mart → chất lượng → đối soát → BigQuery.',
    module: 'scripts.run_all',
    dates: true,
  },
};

function vnDate(offsetDays = 0) {
  const d = new Date(Date.now() + 7 * 3600 * 1000); // Asia/Ho_Chi_Minh = UTC+7
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
const rebuildArgs = (days) => ['-m', 'transformations.runner', '--start-date', vnDate(-(days - 1)), '--end-date', vnDate(0)];
// rebuild exactly the chosen range, or the runner's default (last 3 days)
const rebuildSame = (input) =>
  input && input.from && input.to ? ['-m', 'transformations.runner', '--start-date', input.from, '--end-date', input.to] : ['-m', 'transformations.runner'];
// dates are validated by dateArgs() before this runs
const rebuildFor = (input) =>
  input && input.from && input.to ? ['-m', 'transformations.runner', '--start-date', input.from, '--end-date', input.to] : rebuildArgs(365);

class JobError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function defaultPython() {
  if (process.env.DATA_ENGINE_PYTHON) return process.env.DATA_ENGINE_PYTHON;
  const win = path.join(ENGINE_DIR, '.venv', 'Scripts', 'python.exe');
  const nix = path.join(ENGINE_DIR, '.venv', 'bin', 'python');
  return process.platform === 'win32' ? win : nix;
}

// One log_type (registry ops_log_types) = one connector branch, run on its own (B4: cô lập lỗi, chạy lại độc lập).
// Only source/entity are taken from the registry, and the command is built here from fixed templates.
const ENTITY_RE = /^[a-z0-9_]{1,60}$/;
function logTypeCommand({ source, entity, from, to }) {
  if (!ENTITY_RE.test(entity || '')) throw new JobError('invalid log_type entity');
  if (source === 'ga4') return { args: ['-m', 'connectors.ga4.connector', '--reports', entity], dates: true };
  if (source === 'firebase') return { args: ['-m', 'connectors.firebase.connector', '--collection', entity], dates: true };
  if (source === 'sepay' && entity === 'transactions') {
    return { args: ['-m', 'connectors.sepay.connector'], dates: true, datedArgs: ['--mode', 'backfill'] };
  }
  if (source === 'sepay' && entity === 'webhook') throw new JobError('sepay_webhook is pushed by SePay in real time: nothing to run');
  throw new JobError(`no runner for ${source}_${entity}`);
  // eslint-disable-next-line no-unreachable
  return { from, to };
}

function dateArgs(spec, from, to) {
  if (!from && !to) return [];
  if (!spec.dates) throw new JobError('this job does not take a date range');
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) throw new JobError('from and to must both be YYYY-MM-DD');
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) throw new JobError('invalid date');
  if (b < a) throw new JobError('to must be on or after from');
  if ((b - a) / 86400000 > 400) throw new JobError('date range is limited to 400 days');
  return [...(spec.datedArgs || []), '--start-date', from, '--end-date', to];
}

function buildCommand(input) {
  const { type, from, to, full } = input || {};
  if (type === 'logtype') {
    const lt = logTypeCommand(input);
    if (full) throw new JobError('a log_type run has no full option');
    const args = [...lt.args, ...dateArgs(lt, from, to)];
    const then = input.source === 'firebase' ? [rebuildFor(input)] : [rebuildSame(input)];
    if (input.pushBigQuery) then.push(bigQueryStep(then, input));
    return { spec: { label: `log_type ${input.logType}` }, args, then };
  }
  const spec = JOBS[type];
  if (!spec) throw new JobError(`unknown job type; choose from ${Object.keys(JOBS).join(', ')}`);
  if ((from || to) && !spec.dates) throw new JobError(`${type} does not take a date range`);
  const args = ['-m', spec.module, ...(spec.args || []), ...dateArgs(spec, from, to)];
  const then = spec.then ? spec.then(input) : [];
  if (full) {
    if (!spec.full) throw new JobError(`${type} has no full option`);
    args.push('--full');
  }
  if (input.pushBigQuery && !NO_PUSH.has(type)) then.push(bigQueryStep(then, input));
  return { spec, args, then };
}

// The dashboard reads BigQuery: after data changed in MySQL, copy it up in the same job, otherwise the
// dashboard keeps showing the previous state until somebody runs "Đẩy MySQL lên BigQuery".
// stg_* tables go by their watermark (every changed row, whatever the date); fact_/mart_ are replaced for
// the same date window that was just rebuilt.
const NO_PUSH = new Set(['bigquery', 'pipeline']); // bigquery is the push itself, run_all already pushes
function bigQueryStep(steps, input) {
  const rebuild = [...steps].reverse().find((a) => a[1] === 'transformations.runner');
  const i = rebuild ? rebuild.indexOf('--start-date') : -1;
  if (i >= 0) return ['-m', 'scripts.sync_bigquery', '--start-date', rebuild[i + 1], '--end-date', rebuild[i + 3]];
  if (input.from && input.to) return ['-m', 'scripts.sync_bigquery', '--start-date', input.from, '--end-date', input.to];
  return ['-m', 'scripts.sync_bigquery'];
}

const defaultPush = () => (process.env.ANALYTICS_SOURCE || 'bigquery').toLowerCase() !== 'mysql';

function createJobRunner({
  spawn = nodeSpawn,
  python = defaultPython(),
  cwd = ENGINE_DIR,
  env = process.env,
  timeoutMs = TIMEOUT_MS,
  pushBigQueryDefault = defaultPush(),
} = {}) {
  const jobs = new Map(); // id -> job, insertion order = start order
  let running = null;

  const summary = (j) => ({
    id: j.id,
    type: j.type,
    label: j.label,
    params: j.params,
    command: j.command,
    status: j.status,
    trigger: j.trigger,
    mode: j.mode,
    exitCode: j.exitCode,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    lines: j.dropped + j.log.length,
    lastLine: j.log[j.log.length - 1] || '',
  });

  function append(job, chunk) {
    const text = job.partial + chunk.toString('utf8');
    const parts = text.split(/\r?\n/);
    job.partial = parts.pop();
    for (const line of parts) {
      job.log.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);
      if (job.log.length > MAX_LOG_LINES) {
        const drop = job.log.length - MAX_LOG_LINES;
        job.log.splice(0, drop);
        job.dropped += drop; // line numbers stay absolute for ?since=
      }
    }
  }

  function finish(job, status, exitCode, message) {
    if (job.status !== 'running') return;
    if (job.partial) append(job, '\n');
    if (message) job.log.push(message);
    job.status = status;
    job.exitCode = exitCode;
    job.finishedAt = new Date().toISOString();
    clearTimeout(job.timer);
    running = null;
    if (job.onFinish) {
      try {
        job.onFinish(summary(job));
      } catch (err) {
        console.error('[admin] onFinish', err); // eslint-disable-line no-console
      }
    }
  }

  return {
    available: () =>
      Object.entries(JOBS).map(([type, s]) => ({
        type,
        label: s.label,
        description: s.description,
        dates: s.dates,
        full: !!s.full,
        canPush: !NO_PUSH.has(type),
      })),
    pushBigQueryDefault,
    isBusy: () => !!running,

    /** hooks.onFinish(summary) is called once when the job ends (success or failure). */
    start(rawInput, hooks = {}) {
      const input = { ...rawInput, pushBigQuery: rawInput.pushBigQuery === undefined ? pushBigQueryDefault : rawInput.pushBigQuery === true };
      const { spec, args, then = [] } = buildCommand(input);
      if (running) throw new JobError(`a job is already running (${running.label})`, 409);
      if (!fs.existsSync(python) && !process.env.DATA_ENGINE_PYTHON && spawn === nodeSpawn) {
        throw new JobError(`Python of data-engine not found at ${python} (create the venv or set DATA_ENGINE_PYTHON)`, 500);
      }
      const job = {
        id: crypto.randomUUID(),
        type: input.type,
        label: input.type === 'logtype' ? `Chạy ${input.logType}` : spec.label,
        params: { from: input.from || null, to: input.to || null, full: !!input.full, logType: input.logType || null, pushBigQuery: input.pushBigQuery && !NO_PUSH.has(input.type) },
        trigger: input.trigger || 'manual',
        onFinish: hooks.onFinish || null,
        mode: input.from ? 'backfill' : 'daily', // B3: same branch, two situations
        command: [args, ...then].map((a) => `python ${a.join(' ')}`).join('  →  '),
        status: 'running',
        exitCode: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        log: [],
        partial: '',
        dropped: 0,
      };
      const steps = [args, ...then];
      const spawnStep = (stepArgs) =>
        spawn(python, stepArgs, {
          cwd,
          env: { ...env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', LOG_FORMAT: 'text' },
          windowsHide: true,
          shell: false,
        });
      let child;
      try {
        child = spawnStep(steps[0]);
      } catch (err) {
        throw new JobError(`cannot start python: ${err.message}`, 500);
      }
      running = job;
      jobs.set(job.id, job);
      while (jobs.size > MAX_HISTORY) jobs.delete(jobs.keys().next().value);
      const attach = (proc, index) => {
        job.child = proc;
        proc.stdout.on('data', (c) => append(job, c));
        proc.stderr.on('data', (c) => append(job, c));
        proc.on('error', (err) => finish(job, 'failed', null, `[admin] cannot run python: ${err.message}`));
        proc.on('close', (code) => {
          if (code === 0 && index + 1 < steps.length && job.status === 'running') {
            if (job.partial) append(job, '\n');
            job.log.push('', `=== bước ${index + 2}/${steps.length}: python ${steps[index + 1].join(' ')}`);
            try {
              attach(spawnStep(steps[index + 1]), index + 1);
            } catch (err) {
              finish(job, 'failed', null, `[admin] cannot start step ${index + 2}: ${err.message}`);
            }
            return;
          }
          console.log(`[admin] job ${job.id} finished: exit ${code}`); // eslint-disable-line no-console
          finish(job, code === 0 ? 'success' : 'failed', code);
        });
      };
      attach(child, 0);
      console.log(`[admin] job ${job.id} started: ${job.command} (by ${input.requestedBy || 'unknown'})`); // eslint-disable-line no-console
      job.timer = setTimeout(() => {
        if (job.child) job.child.kill();
        finish(job, 'failed', null, `[admin] stopped after ${Math.round(timeoutMs / 60000)} minutes`);
      }, timeoutMs);
      if (job.timer.unref) job.timer.unref();
      return summary(job);
    },

    list: () => ({ running: running ? running.id : null, jobs: [...jobs.values()].reverse().map(summary) }),

    get(id, since = 0) {
      const job = jobs.get(id);
      if (!job) throw new JobError('job not found', 404);
      // since = absolute line number already received by the client
      const start = Math.max(0, Math.min((Number(since) || 0) - job.dropped, job.log.length));
      return { ...summary(job), since: job.dropped + start, log: job.log.slice(start) };
    },
  };
}

module.exports = { createJobRunner, buildCommand, JOBS, JobError, vnDate };
