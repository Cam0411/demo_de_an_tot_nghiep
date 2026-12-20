'use strict';

/*
 * Admin API for the dashboard's "Quản trị dữ liệu" page.
 *
 *   GET  /api/admin/status            data status: sources, freshness, MySQL vs BigQuery row counts
 *   GET  /api/admin/jobs              available jobs + recent jobs
 *   GET  /api/admin/jobs/:id?since=N  one job with its log lines from line N
 *   GET  /api/admin/log-types         registry ops_log_types + last run of each log_type
 *   POST /api/admin/jobs              {type, from?, to?, full?, pushBigQuery?}  start a job (one at a time)
 *   GET/POST /api/admin/schedules, PUT/DELETE /api/admin/schedules/:id, POST /api/admin/schedules/:id/run
 *                                     "Lịch chạy tự động" (stored in ops_job_schedules, run in this process)
 *                                     {type: 'logtype', logType, from?, to?}  run one log_type branch
 *
 * POST requires the header `X-Requested-With: data-platform`. Browsers cannot send that header
 * cross-site without a CORS preflight (which this server never approves), so another website
 * open in the same browser cannot start jobs on this machine.
 *
 * These routes run commands on the server: protect them with your admin authentication.
 */

const express = require('express');
const { createJobRunner, JobError } = require('./jobs');
const { createStatusService } = require('./status.service');
const { createScheduler } = require('./scheduler');

function createAdminRouter({ statusService, jobRunner, scheduler, authenticate, authorize }) {
  if (typeof authenticate !== 'function') throw new Error('createAdminRouter requires an authenticate middleware');
  const router = express.Router();
  router.use(authenticate);
  router.use((req, res, next) => {
    if (authorize && !authorize(req)) return res.status(403).json({ error: 'forbidden' });
    res.set('Cache-Control', 'no-store');
    return next();
  });

  const handle = (fn) => async (req, res) => {
    try {
      res.json({ data: await fn(req) });
    } catch (err) {
      if (err instanceof JobError) return res.status(err.status).json({ error: err.message });
      console.error('[admin]', err); // eslint-disable-line no-console
      return res.status(500).json({ error: 'internal error' });
    }
  };

  router.get('/status', handle(() => statusService.status()));
  router.get('/log-types', handle(() => statusService.logTypes()));
  router.get('/jobs', handle(() => ({ available: jobRunner.available(), pushBigQueryDefault: !!jobRunner.pushBigQueryDefault, ...jobRunner.list() })));
  router.get('/jobs/:id', handle((req) => jobRunner.get(req.params.id, req.query.since)));
  const csrf = (req, res, next) =>
    req.get('x-requested-with') === 'data-platform' ? next() : res.status(403).json({ error: 'missing X-Requested-With: data-platform header' });
  const idOf = (req) => {
    if (!/^\d{1,9}$/.test(req.params.id)) throw new JobError('invalid schedule id', 400);
    return Number(req.params.id);
  };

  if (scheduler) {
    router.get('/schedules', handle(async () => ({ scheduler: scheduler.status(), items: await scheduler.list() })));
    router.post('/schedules', csrf, express.json({ limit: '4kb' }), handle((req) => scheduler.create(req.body)));
    router.put('/schedules/:id', csrf, express.json({ limit: '4kb' }), handle((req) => scheduler.update(idOf(req), req.body)));
    router.delete('/schedules/:id', csrf, handle((req) => scheduler.remove(idOf(req))));
    router.post('/schedules/:id/run', csrf, handle((req) => scheduler.runNow(idOf(req))));
  }

  router.post(
    '/jobs',
    csrf,
    express.json({ limit: '4kb' }),
    handle(async (req) => {
      const { type, from, to, full, logType } = req.body || {};
      const push = typeof (req.body || {}).pushBigQuery === 'boolean' ? req.body.pushBigQuery : undefined;
      const requestedBy = `${req.socket.remoteAddress}${req.user && req.user.id ? ` user ${req.user.id}` : ''}`;
      if (type === 'logtype') {
        const lt = statusService.findLogType ? await statusService.findLogType(logType) : null;
        if (!lt) throw new JobError('unknown log_type (see /api/admin/log-types)', 400);
        if (!lt.enabled) throw new JobError(`${lt.log_type} is disabled in ops_log_types`, 409);
        return jobRunner.start({ type, logType: lt.log_type, source: lt.source, entity: lt.entity, from: from || undefined, to: to || undefined, pushBigQuery: push, requestedBy });
      }
      return jobRunner.start({ type, from: from || undefined, to: to || undefined, full: full === true, pushBigQuery: push, requestedBy });
    }),
  );
  return router;
}

function mountAdmin(app, { statusService, jobRunner, scheduler, mysqlPool, bigquery, authenticate, authorize, basePath = '/api/admin' }) {
  const status = statusService || createStatusService({ mysqlPool, bigquery });
  const jobs = jobRunner || createJobRunner();
  const sched = scheduler || createScheduler({ mysqlPool, jobRunner: jobs });
  app.use(basePath, createAdminRouter({ statusService: status, jobRunner: jobs, scheduler: sched, authenticate, authorize }));
  return { statusService: status, jobRunner: jobs, scheduler: sched };
}

module.exports = { mountAdmin, createAdminRouter, createJobRunner, createStatusService };
