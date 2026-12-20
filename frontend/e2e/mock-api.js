// Fake /api for Playwright: fixed JSON (e2e/fixtures) so tests need no backend, MySQL or BigQuery,
// and record every request so tests can assert which date range the UI asked for.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));

export const fixtures = {
  daily: load('daily'),
  marketing: load('marketing'),
  payments: load('payments'),
  products: load('products'),
  orders: load('orders'),
  runs: load('runs'),
  quality: load('quality'),
  reconciliation: load('reconciliation'),
  syncStatus: load('sync-status'),
  adminStatus: load('admin-status'),
  adminJobs: load('admin-jobs'),
  ordersOverview: load('orders-overview'),
  ordersUnpaid: load('orders-unpaid'),
  customersTop: load('customers-top'),
  promotions: load('promotions'),
  customersCohort: load('customers-cohort'),
  firebaseCollections: load('firebase-collections'),
  commerce: load('commerce'),
  commercePrev: load('commerce-prev'),
  inventory: load('inventory'),
};

// Same rules as backend/src/modules/auth/policy.js (defaults of migration 008).
const ENDPOINTS = {
  daily: ['sales', 'marketing', 'finance'],
  marketing: ['marketing'],
  payments: ['finance'],
  'products/top': ['inventory', 'sales'],
  'orders/overview': ['sales'],
  'orders/unpaid': ['sales', 'finance'],
  'customers/top': ['sales'],
  'customers/cohort': ['sales'],
  'firebase/collections': ['operations'],
  promotions: ['sales', 'marketing'],
  commerce: ['sales', 'inventory', 'marketing', 'finance'],
  inventory: ['inventory'],
  'orders/breakdown': ['sales'],
  'sync-status': ['operations'],
  reconciliation: ['finance'],
  'ops/runs': ['operations'],
  'ops/quality': ['operations'],
};
const ALL = ['sales', 'inventory', 'marketing', 'finance', 'operations'];
const RULES = { sale: ['sales'], inventory: ['inventory'], marketing: ['marketing'], accounting: ['finance'] };
const DEPARTMENTS = [
  { code: 'admin', label: 'Quản trị' },
  { code: 'sale', label: 'Kinh doanh (Sale)' },
  { code: 'inventory', label: 'Kho (Tồn kho)' },
  { code: 'marketing', label: 'Marketing' },
  { code: 'accounting', label: 'Kế toán' },
];
const DOMAINS = ALL.map((code) => ({ code, label: code, description: '' }));
const COMMERCE_PARTS = { sales: ['totals', 'by_day', 'bands', 'by_method', 'heat', 'statuses'], marketing: ['heat'], inventory: ['basket', 'categories'], finance: ['transactions', 'sepay'] };
function maskCommerce(c, domains) {
  if (domains.length === ALL.length) return c;
  const keep = new Set(domains.flatMap((d) => COMMERCE_PARTS[d] || []));
  const out = { ...c, restricted: [], available: { ...c.available } };
  for (const k of new Set(Object.values(COMMERCE_PARTS).flat())) {
    if (!keep.has(k)) {
      delete out[k];
      out.restricted.push(k);
    }
  }
  return out;
}
export const USERS = {
  admin: { id: 1, username: 'admin', displayName: 'Quản trị', department: 'admin' },
  sale: { id: 2, username: 'sale', displayName: 'Lan Sale', department: 'sale' },
  kho: { id: 3, username: 'kho', displayName: 'Minh Kho', department: 'inventory' },
  mkt: { id: 4, username: 'mkt', displayName: 'Hà Marketing', department: 'marketing' },
  ketoan: { id: 5, username: 'ketoan', displayName: 'Tú Kế toán', department: 'accounting' },
};
export const CHANGE_EVENTS = [
  { id: 3, at: '2026-11-23T02:59:00.000Z', tenant: 'default', domain: 'inventory', table: 'stg_firebase_products', op: 'update', key: 'p000', summary: { name: 'Bình gốm men rạn', stock: 0, old_stock: 2, price: 450000, old_price: 450000 } },
  { id: 2, at: '2026-11-23T02:58:00.000Z', tenant: 'default', domain: 'finance', table: 'stg_sepay_transactions', op: 'insert', key: 'DTV-841008', summary: { transfer_type: 'in', amount: 1250000, bank: 'VCB' } },
  { id: 1, at: '2026-11-23T02:57:00.000Z', tenant: 'default', domain: 'sales', table: 'stg_firebase_orders', op: 'insert', key: 'DTV-841008', summary: { status: 'pending', payment_status: 'unpaid', total_amount: 1250000 } },
];

const JOB_LOG = [
  '10_fact_orders                   rows=870      0.019s',
  '20_fact_payments                 rows=478      0.016s',
  '40_mart_daily_business           rows=61       0.013s',
];

/**
 * Installs the fake API on a page. Options:
 *   failAnalytics: true  -> every /api/analytics call returns 500 (error-state test)
 * Returns { requests } with the URL of every /api call.
 */
export async function mockApi(page, { failAnalytics = false, as = 'admin', mode = 'login' } = {}) {
  const rules = Object.fromEntries(Object.entries(RULES).map(([k, v]) => [k, [...v]]));
  let current = mode === 'open' ? null : as ? USERS[as] : null;
  const domainsOf = (u) => (mode === 'open' || (u && u.department === 'admin') ? ALL : u ? rules[u.department] || [] : []);
  const requests = [];
  const jobs = { ...fixtures.adminJobs, jobs: [] };
  let nextId = 2;
  const schedules = [
    {
      id: 1,
      name: 'Toàn bộ pipeline 7h sáng',
      job_type: 'pipeline',
      kind: 'daily',
      time_of_day: '07:00',
      interval_minutes: null,
      weekdays: null,
      days_back: null,
      push_bigquery: true,
      enabled: true,
      next_run_at: '2026-11-24T00:00:00.000Z',
      last_run_at: '2026-11-23T00:00:00.000Z',
      last_finished_at: '2026-11-23T00:02:10.000Z',
      last_status: 'success',
      last_job_id: null,
      last_message: null,
    },
  ];
  let polls = 0;

  const json = (route, data, status = 200) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(status === 200 ? { data } : data) });

  await page.route('**/healthz', (route) => route.fulfill({ json: { ok: true, source: 'mysql', admin: true } }));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname.replace(/^\/api\//, '');
    const q = Object.fromEntries(url.searchParams);
    let body;
    try {
      body = route.request().postDataJSON();
    } catch {
      body = undefined;
    }
    requests.push({ method: route.request().method(), path: p, query: q, headers: route.request().headers(), body });

    if (p.startsWith('analytics/') && failAnalytics) return json(route, { error: 'internal error' }, 500);
    const domains = domainsOf(current);
    const isAdmin = mode === 'open' || (current && current.department === 'admin');
    if (p === 'auth/me')
      return json(route, {
        mode,
        canSetup: mode === 'open',
        user: mode === 'open' ? { id: 0, username: 'local', displayName: 'Quản trị (máy này)', department: 'admin', open: true } : current,
        domains,
        departments: DEPARTMENTS,
        domainCatalog: DOMAINS,
        endpoints: ENDPOINTS,
      });
    if (p === 'auth/login') {
      const u = USERS[(body || {}).username];
      if (!u || body.password !== 'Demo12345') return json(route, { error: 'Sai tên đăng nhập hoặc mật khẩu' }, 401);
      current = u;
      return json(route, { user: u });
    }
    if (p === 'auth/forgot') return json(route, { ok: true, minutes: 30, message: 'Đã gửi yêu cầu. Quản trị viên sẽ đưa bạn mã đặt lại (8 ký tự); nhập mã đó cùng mật khẩu mới ở bước sau.' });
    if (p === 'auth/reset') {
      const u = USERS[(body || {}).username];
      if (!u || String(body.code || '').replace(/[\s-]/g, '').toUpperCase() !== 'ABCDEFGH') return json(route, { error: 'Mã đặt lại không đúng hoặc đã hết hạn. Bấm "Quên mật khẩu" để lấy mã mới' }, 400);
      current = u;
      return json(route, { user: u });
    }
    if (p === 'auth/logout') {
      current = null;
      return json(route, { ok: true });
    }
    if (mode === 'login' && !current) return json(route, { error: 'Cần đăng nhập', login: true }, 401);
    if (p.startsWith('analytics/')) {
      const ep = p.slice('analytics/'.length);
      if (!(ENDPOINTS[ep] || []).some((d) => domains.includes(d))) return json(route, { error: 'Phòng ban của bạn không được xem dữ liệu này' }, 403);
    }
    if ((p.startsWith('admin/') || p.startsWith('access/')) && !isAdmin) return json(route, { error: 'forbidden' }, 403);
    if (p === 'monitor/stream') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `retry: 600000\n\nevent: hello\ndata: {"lastId":3}\n\n` });
    if (p === 'monitor/events') return json(route, CHANGE_EVENTS.filter((e) => domains.includes(e.domain)));
    if (p === 'monitor/summary')
      return json(route, {
        cdc: { triggers: 11, expected_triggers: 11, poll_ms: 3000, retention_days: 14, last_poll_at: '2026-11-23T03:00:00.000Z', last_error: null, last_event_at: '2026-11-23T02:59:00Z', live_clients: 2 },
        domains,
        hours: CHANGE_EVENTS.filter((e) => domains.includes(e.domain)).map((e) => ({ hour: '2026-11-23T02:00:00Z', domain: e.domain, n: 1 })),
      });
    if (p === 'access/users') return json(route, Object.values(USERS).map((u) => ({ ...u, isActive: true, lastLoginAt: '2026-11-23T02:00:00Z' })));
    if (p === 'access/rules') {
      if (route.request().method() === 'PUT') Object.assign(rules, body.rules);
      return json(route, { rules, departments: DEPARTMENTS, domains: DOMAINS, endpoints: ENDPOINTS });
    }
    if (p === 'access/resets') return json(route, [{ id: 1, userId: 4, username: 'mkt', displayName: 'Hà Marketing', department: 'marketing', ip: '127.0.0.1', attempts: 0, createdAt: '2026-11-23T02:00:00Z', expiresAt: '2026-11-23T02:30:00Z' }]);
    if (/^access\/users\/\d+\/reset-code$/.test(p)) return json(route, { username: 'mkt', code: 'ABCD-EFGH', minutes: 30 });
    if (p === 'access/audit') return json(route, [{ id: 1, occurred_at: '2026-11-23T02:00:00Z', username: 'sale', department: 'sale', action: 'access_denied', target: 'analytics/payments', success: false, ip: '127.0.0.1', detail: null }]);
    if (p === 'analytics/inventory') return json(route, fixtures.inventory);
    if (p === 'analytics/commerce') return json(route, maskCommerce(q.to < '2026-10-25' ? fixtures.commercePrev : fixtures.commerce, domains));
    switch (p) {
      case 'analytics/daily':
        return json(route, fixtures.daily.filter((r) => r.business_date >= q.from && r.business_date <= q.to));
      case 'analytics/marketing':
        return json(route, fixtures.marketing);
      case 'analytics/payments':
        return json(route, fixtures.payments.filter((r) => r.business_date >= q.from && r.business_date <= q.to));
      case 'analytics/products/top':
        return json(route, fixtures.products.slice(0, Number(q.limit || 10)));
      case 'analytics/orders/breakdown':
        return json(route, fixtures.orders);
      case 'analytics/ops/runs':
        return json(route, fixtures.runs);
      case 'analytics/ops/quality':
        return json(route, fixtures.quality);
      case 'analytics/reconciliation':
        return json(route, fixtures.reconciliation);
      case 'analytics/orders/overview':
        return json(route, {
          ...fixtures.ordersOverview,
          by_day: fixtures.ordersOverview.by_day.filter((r) => r.day >= q.from && r.day <= q.to),
        });
      case 'analytics/orders/unpaid':
        return json(route, fixtures.ordersUnpaid);
      case 'analytics/customers/top':
        return json(route, fixtures.customersTop);
      case 'analytics/promotions':
        return json(route, fixtures.promotions);
      case 'analytics/customers/cohort':
        return json(route, fixtures.customersCohort);
      case 'analytics/firebase/collections':
        return json(route, fixtures.firebaseCollections);
      case 'analytics/commerce':
        // the page asks for the range and the period before it
        return json(route, q.to < '2026-10-25' ? fixtures.commercePrev : fixtures.commerce);
      case 'analytics/sync-status':
        return json(route, fixtures.syncStatus);
      case 'admin/status':
        return json(route, fixtures.adminStatus);
      case 'admin/log-types':
        return json(route, {
          error: null,
          items: [
            { log_type: 'ga4_traffic', source: 'ga4', entity: 'traffic', ingestion: 'pull', target_tables: ['stg_ga4_traffic'], schedule: 'daily 06:15', enabled: true, last_status: 'success', last_finished_at: '2026-11-22T23:16:00.000Z', last_records: 21 },
            { log_type: 'firebase_orders', source: 'firebase', entity: 'orders', ingestion: 'pull', target_tables: ['stg_firebase_documents', 'stg_firebase_orders', 'stg_firebase_order_items'], schedule: 'hourly', enabled: true, last_status: 'success', last_finished_at: '2026-11-23T02:46:00.000Z', last_records: 870 },
            { log_type: 'sepay_transactions', source: 'sepay', entity: 'transactions', ingestion: 'pull', target_tables: ['stg_sepay_transactions'], schedule: 'every 30 minutes', enabled: true, last_status: 'failed', last_finished_at: '2026-11-23T02:30:00.000Z', last_records: 0, last_error: '401 Unauthorized' },
            { log_type: 'sepay_webhook', source: 'sepay', entity: 'webhook', ingestion: 'push', target_tables: ['stg_sepay_transactions'], schedule: 'real time', enabled: true, last_status: 'success', last_success_at: '2026-11-23T02:55:00.000Z', last_records: 12 },
          ],
        });
      case 'admin/schedules':
        if (route.request().method() === 'POST') {
          if (route.request().headers()['x-requested-with'] !== 'data-platform') return json(route, { error: 'forbidden' }, 403);
          const body = route.request().postDataJSON();
          if (!body.name) return json(route, { error: 'name: 1–80 characters' }, 400);
          const row = { ...body, id: nextId++, next_run_at: '2026-11-23T03:15:00.000Z', last_run_at: null, last_status: null };
          schedules.push(row);
          return json(route, row);
        }
        return json(route, { scheduler: { enabled: true, running: true, error: null }, items: schedules });
      case 'admin/jobs':
        if (route.request().method() === 'POST') {
          if (route.request().headers()['x-requested-with'] !== 'data-platform') return json(route, { error: 'forbidden' }, 403);
          const body = route.request().postDataJSON();
          const spec = jobs.available.find((j) => j.type === body.type);
          const job = {
            id: 'job-1',
            type: body.type,
            label: spec.label,
            params: { from: body.from || null, to: body.to || null, full: !!body.full },
            command: `python -m transformations.runner${body.from ? ` --start-date ${body.from} --end-date ${body.to}` : ''}`,
            status: 'running',
            exitCode: null,
            startedAt: '2026-11-23T03:00:00.000Z',
            finishedAt: null,
            lines: 0,
            lastLine: '',
          };
          jobs.running = job.id;
          jobs.jobs = [job];
          return json(route, job);
        }
        return json(route, jobs);
      default:
        if (p.startsWith('admin/schedules/')) {
          const id = Number(p.split('/')[2]);
          const i = schedules.findIndex((x) => x.id === id);
          const m = route.request().method();
          if (m === 'DELETE') {
            schedules.splice(i, 1);
            return json(route, { deleted: id });
          }
          if (m === 'PUT') {
            Object.assign(schedules[i], route.request().postDataJSON());
            return json(route, schedules[i]);
          }
        }
        if (p.startsWith('admin/jobs/')) {
          // first poll: still running with one line; afterwards: finished
          polls += 1;
          const job = jobs.jobs[0];
          const since = Number(q.since || 0);
          if (polls === 1) return json(route, { ...job, since, log: JOB_LOG.slice(0, 1).slice(since) });
          Object.assign(job, { status: 'success', exitCode: 0, finishedAt: '2026-11-23T03:00:03.000Z', lines: JOB_LOG.length });
          jobs.running = null;
          return json(route, { ...job, since, log: JOB_LOG.slice(since) });
        }
        return json(route, { error: `no mock for ${p}` }, 404);
    }
  });
  return { requests };
}
