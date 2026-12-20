'use strict';

// Standalone analytics server: API /api/analytics/* (BigQuery by default) + the built dashboard
// (../frontend/dist). In production you can instead mount the module in the existing backend:
//   mountAnalytics(app, { bigquery: true, authenticate: existingAuthMiddleware })
//
//   npm start                          -> http://localhost:4100
//   ANALYTICS_SOURCE=mysql npm start   -> read MySQL marts instead of BigQuery (uses MYSQL_* from ../.env)
//
// Nothing has to be added to .env. Network rule: if ANALYTICS_API_KEY is set, requests need header x-api-key;
// if not, only requests from this machine (localhost) are accepted. On top of that, once the first account
// exists (page "Phân quyền" / POST /api/auth/setup) everyone logs in and sees only the data domains of their
// department; /api/admin (which starts data-engine jobs) is for the admin department. ANALYTICS_ADMIN_DISABLED=1
// removes the admin API entirely.

const fs = require('fs');
const path = require('path');
const express = require('express');
const { mountAnalytics } = require('./modules/analytics');
const { securityHeaders, rateLimit } = require('./security');
const { mountAdmin } = require('./modules/admin');
const { createAuth } = require('./modules/auth');
const { mountMonitor } = require('./modules/monitor');
const { createQueryRunner } = require('./modules/analytics/analytics.bigquery');

const ROOT_ENV = path.resolve(__dirname, '../../.env');
if (fs.existsSync(ROOT_ENV) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(ROOT_ENV); // never overrides variables already set
  } catch (err) {
    console.warn(`[analytics] could not read ${ROOT_ENV}: ${err.message}`); // eslint-disable-line no-console
  }
}

const app = express();
app.disable('x-powered-by');
app.use(securityHeaders);
app.use('/api/', rateLimit({ limit: Number(process.env.ANALYTICS_RATE_LIMIT || 240), name: 'api' }));
app.post('/api/admin/jobs', rateLimit({ limit: 10, name: 'jobs' }));
const source = (process.env.ANALYTICS_SOURCE || 'bigquery').toLowerCase();

// MySQL pool (MYSQL_* from ../.env): data source in mysql mode, and the live side of the admin status page.
let mysqlPool = null;
if (process.env.MYSQL_USER) {
  const mysql = require('mysql2/promise'); // eslint-disable-line global-require
  mysqlPool = mysql.createPool({
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE || 'data_flow',
    connectionLimit: 5,
  });
}

// BigQuery (project from the data-engine key unless BQ_PROJECT_ID is set)
let bigquery = null;
try {
  bigquery = createQueryRunner();
} catch (err) {
  if (source !== 'mysql') throw err;
  console.warn(`[analytics] BigQuery not configured: ${err.message}`); // eslint-disable-line no-console
}

// Accounts + department rules + audit (tables from migration 008). Without MySQL, or before the first
// account exists, access works as before: this machine (or the x-api-key header) is the admin.
const apiKey = process.env.ANALYTICS_API_KEY || '';
const auth = createAuth({ pool: mysqlPool, apiKey });
auth.mount(app);
const { authenticate, access } = auth;

let service;
if (source === 'mysql') {
  if (!mysqlPool) throw new Error('ANALYTICS_SOURCE=mysql needs MYSQL_USER / MYSQL_PASSWORD in .env');
  service = mountAnalytics(app, { pool: mysqlPool, authenticate, access });
} else {
  service = mountAnalytics(app, { bigquery: { client: undefined, config: bigquery.cfg }, authenticate, access });
}

// Admin page API (run sync jobs, data status). Set ANALYTICS_ADMIN_DISABLED=1 to turn it off.
const adminEnabled = process.env.ANALYTICS_ADMIN_DISABLED !== '1';
const admin = adminEnabled ? mountAdmin(app, { mysqlPool, bigquery, authenticate, authorize: auth.isAdmin }) : null;
// "Lịch chạy tự động" runs inside this process (SCHEDULER_ENABLED=false to turn it off, e.g. on a 2nd instance)
if (admin) admin.scheduler.start();

// Live changes (CDC, migration 009): MySQL triggers -> ops_change_events -> pushed to open dashboards
const feed = mysqlPool ? mountMonitor(app, { pool: mysqlPool, authenticate }) : null;
if (feed && process.env.CDC_ENABLED !== 'false') feed.start();

app.get('/healthz', (_req, res) => res.json({ ok: true, source, admin: adminEnabled }));

const dist = path.resolve(__dirname, '../../frontend/dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: 'index.html', maxAge: '1h' }));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

const port = Number(process.env.PORT || 4100);
const host = process.env.HOST || (apiKey ? '0.0.0.0' : '127.0.0.1');
app.listen(port, host, () => {
  const where = source === 'mysql' ? 'MySQL' : `BigQuery ${bigquery.cfg.projectId}.${bigquery.cfg.dataset}`;
  console.log(`analytics on http://${host}:${port}  (data: ${where})`); // eslint-disable-line no-console
});
