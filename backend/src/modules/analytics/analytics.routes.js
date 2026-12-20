'use strict';

const express = require('express');
const { parseRange } = require('./analytics.service');

/**
 * @param {object} deps
 * @param {object} deps.service          result of createAnalyticsService(pool)
 * @param {Function} deps.authenticate   your existing auth middleware (must set req.user or reject)
 * @param {Function} [deps.authorize]    optional role check, e.g. (req) => req.user.roles.includes('analytics')
 * @param {Function} [deps.resolveTenant] (req) => tenant id; defaults to req.user.tenantId or ANALYTICS_DEFAULT_TENANT
 * @param {object} [deps.access]         department rules (modules/auth): access.guard(endpoint) middleware and
 *                                       access.mask(req, endpoint, data). Without it every endpoint is open.
 */
function createAnalyticsRouter({ service, authenticate, authorize, resolveTenant, access }) {
  if (typeof authenticate !== 'function') {
    throw new Error('createAnalyticsRouter requires an authenticate middleware (reuse the existing one)');
  }
  const router = express.Router();
  const tenantOf =
    resolveTenant || ((req) => (req.user && req.user.tenantId) || process.env.ANALYTICS_DEFAULT_TENANT || 'default');

  router.use(authenticate);
  router.use((req, res, next) => {
    if (authorize && !authorize(req)) return res.status(403).json({ error: 'forbidden' });
    return next();
  });

  const guard = (endpoint) => (access ? access.guard(endpoint) : (_req, _res, next) => next());
  const handle = (fn, endpoint) => async (req, res) => {
    try {
      // no-store: the browser must not answer from its cache, otherwise a status that just changed
      // (an order paid in Firebase, synced to MySQL/BigQuery) stays hidden for up to a minute
      res.set('Cache-Control', 'no-store');
      const data = await fn(req);
      res.json({ data: access && endpoint ? access.mask(req, endpoint, data) : data });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      console.error('[analytics]', err); // eslint-disable-line no-console
      return res.status(500).json({ error: 'internal error' });
    }
  };

  router.get('/daily', guard('daily'), handle((req) => service.dailyBusiness(tenantOf(req), parseRange(req.query)), 'daily'));
  router.get('/marketing', guard('marketing'), handle((req) => service.marketingChannels(tenantOf(req), parseRange(req.query))));
  router.get('/payments', guard('payments'), handle((req) => service.payments(tenantOf(req), parseRange(req.query))));
  router.get('/products/top', guard('products/top'), handle((req) =>
      service.topProducts(tenantOf(req), parseRange(req.query), Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50)),
    ),
  );
  const lim = (v, d, max) => Math.min(Math.max(parseInt(v, 10) || d, 1), max);
  // live from stg_firebase_orders: visible right after a Firebase pull
  router.get('/orders/overview', guard('orders/overview'), handle((req) => service.ordersOverview(tenantOf(req), parseRange(req.query))));
  router.get('/orders/unpaid', guard('orders/unpaid'), handle((req) => service.unpaidOrders(tenantOf(req), parseRange(req.query), lim(req.query.limit, 20, 100))));
  router.get('/customers/top', guard('customers/top'), handle((req) => service.topCustomers(tenantOf(req), parseRange(req.query), lim(req.query.limit, 10, 50))));
  router.get('/customers/cohort', guard('customers/cohort'), handle((req) => service.customerCohort(tenantOf(req), parseRange(req.query))));
  router.get('/firebase/collections', guard('firebase/collections'), handle((req) => service.firebaseCollections(tenantOf(req))));
  router.get('/promotions', guard('promotions'), handle((req) => service.promotions(tenantOf(req), parseRange(req.query))));
  // GMV, returns, cancellations, basket, timing, Firebase transactions, SePay flow ("Chỉ số TMĐT" page)
  router.get('/commerce', guard('commerce'), handle((req) => service.commerce(tenantOf(req), parseRange(req.query)), 'commerce'));
  // products, stock, days of cover ("Tồn kho" page)
  router.get('/inventory', guard('inventory'), handle((req) => service.inventory(tenantOf(req), parseRange(req.query))));
  router.get('/orders/breakdown', guard('orders/breakdown'), handle((req) => service.ordersBreakdown(tenantOf(req), parseRange(req.query))));
  router.get('/sync-status', guard('sync-status'), handle(() => service.syncStatus()));
  router.get('/reconciliation', guard('reconciliation'), handle((req) => service.reconciliation(tenantOf(req), parseRange(req.query))));
  router.get('/ops/runs', guard('ops/runs'), handle((req) => service.pipelineRuns(Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500))),
  );
  router.get('/ops/quality', guard('ops/quality'), handle(() => service.latestQuality()));

  return router;
}

module.exports = { createAnalyticsRouter };
