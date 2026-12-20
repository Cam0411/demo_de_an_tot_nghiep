'use strict';

/*
 * Drop-in analytics module for the existing Node.js backend.
 *
 *   const mysql = require('mysql2/promise');
 *   const { mountAnalytics } = require('./modules/analytics');
 *   mountAnalytics(app, {
 *     pool: mysql.createPool({            // reuse the backend's existing pool if it already has one
 *       host: process.env.MYSQL_HOST, port: Number(process.env.MYSQL_PORT || 3306),
 *       user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD,
 *       database: process.env.MYSQL_DATABASE || 'data_flow', connectionLimit: 5,
 *     }),
 *     authenticate: existingAuthMiddleware,
 *   });
 *
 * BigQuery instead of MySQL:  mountAnalytics(app, { bigquery: true, authenticate: existingAuthMiddleware });
 *
 * Routes (all GET, JSON): /api/analytics/daily|marketing|payments|reconciliation|orders/breakdown?from=YYYY-MM-DD&to=YYYY-MM-DD
 *                          /api/analytics/products/top?from&to&limit=10
 *                          /api/analytics/ops/runs?limit=50, /api/analytics/ops/quality, /api/analytics/sync-status
 */

const { createAnalyticsService } = require('./analytics.service');
const { createBigQueryAnalyticsService } = require('./analytics.bigquery');
const { createAnalyticsRouter } = require('./analytics.routes');
const { withCache } = require('./cache');

/**
 * Data source: pass `pool` (mysql2) for MySQL, or `bigquery: true` / `bigquery: { client, config }`
 * for the BigQuery copy, or a ready `service`.
 */
function mountAnalytics(app, { pool, bigquery, service: given, authenticate, authorize, resolveTenant, access, basePath = '/api/analytics' }) {
  let service = given;
  if (!service) {
    service = bigquery ? createBigQueryAnalyticsService(bigquery === true ? {} : bigquery) : createAnalyticsService(pool);
    // BigQuery: keep results ANALYTICS_CACHE_SECONDS (default 60). MySQL answers in milliseconds and is the
    // live source, so no cache there unless asked.
    const secs = Number(process.env.ANALYTICS_CACHE_SECONDS ?? (bigquery ? 60 : 0));
    service = withCache(service, { ttlMs: secs * 1000 });
  }
  app.use(basePath, createAnalyticsRouter({ service, authenticate, authorize, resolveTenant, access }));
  return service;
}

module.exports = { mountAnalytics, createAnalyticsService, createBigQueryAnalyticsService, createAnalyticsRouter };
