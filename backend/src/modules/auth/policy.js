'use strict';

// Who may see what. Pure data + functions, no I/O (unit-tested).
//
// A department (app_users.department) is granted data DOMAINS (app_department_rules). Every analytics
// endpoint needs at least one domain; endpoints that mix domains (daily mart, commerce) are also MASKED:
// the response keeps only the parts the user's domains cover, and lists what was removed in `restricted`.
// The admin department always has every domain and is the only one allowed on /api/admin and /api/access.

const DEPARTMENTS = [
  { code: 'admin', label: 'Quản trị' },
  { code: 'sale', label: 'Kinh doanh (Sale)' },
  { code: 'inventory', label: 'Kho (Tồn kho)' },
  { code: 'marketing', label: 'Marketing' },
  { code: 'accounting', label: 'Kế toán' },
];

const DOMAINS = [
  { code: 'sales', label: 'Bán hàng', description: 'Đơn hàng, doanh thu, GMV, huỷ / hoàn trả, khách hàng, cohort, khuyến mãi' },
  { code: 'inventory', label: 'Tồn kho', description: 'Sản phẩm, tồn kho, danh mục, sản phẩm bán chạy, giỏ hàng' },
  { code: 'marketing', label: 'Marketing', description: 'GA4: phiên, kênh, phễu, chuyển đổi' },
  { code: 'finance', label: 'Tài chính', description: 'SePay, giao dịch, thanh toán, đối soát' },
  { code: 'operations', label: 'Vận hành dữ liệu', description: 'Lần chạy pipeline, chất lượng dữ liệu, trạng thái đồng bộ' },
];

const DEPARTMENT_CODES = DEPARTMENTS.map((d) => d.code);
const DOMAIN_CODES = DOMAINS.map((d) => d.code);

// Same as the seed in 008_access_control.sql, used when the rules table cannot be read.
const DEFAULT_RULES = { sale: ['sales'], inventory: ['inventory'], marketing: ['marketing'], accounting: ['finance'] };

// endpoint (path under /api/analytics) -> domains, any one of which opens it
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

// mart_daily_business columns by domain (business_date, built_at always kept)
const DAILY_FIELDS = {
  sales: ['orders_count', 'revenue_orders_count', 'order_revenue'],
  finance: ['payments_in_count', 'payments_in_amount', 'matched_payments', 'unmatched_payments'],
  marketing: ['sessions', 'engaged_sessions', 'ga4_purchases', 'ga4_purchase_revenue'],
};
// order_conversion_rate = orders / sessions: needs both
const DAILY_BOTH = { order_conversion_rate: ['sales', 'marketing'] };

// commerce response parts by domain
const COMMERCE_PARTS = {
  sales: ['totals', 'by_day', 'bands', 'by_method', 'heat', 'statuses'],
  marketing: ['heat'],
  inventory: ['basket', 'categories'],
  finance: ['transactions', 'sepay'],
};
const COMMERCE_RATES = {
  sales: ['cancel_rate', 'return_rate', 'return_value_rate', 'net_ratio', 'paid_rate', 'discount_rate', 'coupon_rate', 'aov_gmv', 'aov_net', 'revenue_per_customer'],
  inventory: ['units_per_order', 'avg_item_price'],
  finance: ['sepay_match_rate', 'collected_vs_net'],
};

const isAdmin = (user) => Boolean(user && user.department === 'admin');

/** Domains a user holds: everything for admin, else the department's allowed rules. */
function domainsFor(user, rules) {
  if (!user) return [];
  if (isAdmin(user)) return [...DOMAIN_CODES];
  const r = (rules && rules[user.department]) || DEFAULT_RULES[user.department] || [];
  return DOMAIN_CODES.filter((d) => r.includes(d));
}

function canEndpoint(domains, endpoint) {
  const need = ENDPOINTS[endpoint];
  if (!need) return false; // unknown endpoint: closed
  return need.some((d) => domains.includes(d));
}

function maskDaily(rows, domains) {
  const keep = new Set(['business_date', 'built_at']);
  for (const [d, cols] of Object.entries(DAILY_FIELDS)) if (domains.includes(d)) cols.forEach((c) => keep.add(c));
  for (const [c, need] of Object.entries(DAILY_BOTH)) if (need.every((d) => domains.includes(d))) keep.add(c);
  return (rows || []).map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k))));
}

function maskCommerce(data, domains) {
  if (!data) return data;
  const out = { restricted: [] };
  const parts = new Set();
  for (const [d, ps] of Object.entries(COMMERCE_PARTS)) if (domains.includes(d)) ps.forEach((p) => parts.add(p));
  for (const [k, v] of Object.entries(data)) {
    if (k === 'rates' || k === 'available') continue;
    if (parts.has(k)) out[k] = v;
    else if (Object.values(COMMERCE_PARTS).some((ps) => ps.includes(k))) out.restricted.push(k);
    else out[k] = v;
  }
  out.rates = {};
  for (const [d, keys] of Object.entries(COMMERCE_RATES)) {
    if (!domains.includes(d)) continue;
    for (const k of keys) if (data.rates && k in data.rates) out.rates[k] = data.rates[k];
  }
  out.available = { ...(data.available || {}) };
  for (const k of out.restricted) if (k in out.available) out.available[k] = false;
  return out;
}

/** Response filter per endpoint; endpoints not listed here return as they are. */
function maskResponse(endpoint, data, domains) {
  if (domains.length === DOMAIN_CODES.length) return data;
  if (endpoint === 'daily') return maskDaily(data, domains);
  if (endpoint === 'commerce') return maskCommerce(data, domains);
  return data;
}

/** Which change events (ops_change_events.domain) a user may receive. */
const canSeeEvent = (domains, event) => domains.includes(event.domain);

/** Validate a rules matrix posted by the admin page: {sale: ['sales', ...], ...}. */
function normalizeRules(input) {
  if (!input || typeof input !== 'object') throw Object.assign(new Error('rules must be an object'), { status: 400 });
  const out = {};
  for (const dep of DEPARTMENT_CODES) {
    if (dep === 'admin') continue;
    const list = input[dep] === undefined ? [] : input[dep];
    if (!Array.isArray(list) || list.some((d) => !DOMAIN_CODES.includes(d))) {
      throw Object.assign(new Error(`rules.${dep}: unknown domain`), { status: 400 });
    }
    out[dep] = [...new Set(list)];
  }
  return out;
}

module.exports = {
  DEPARTMENTS,
  DOMAINS,
  DEPARTMENT_CODES,
  DOMAIN_CODES,
  DEFAULT_RULES,
  ENDPOINTS,
  isAdmin,
  domainsFor,
  canEndpoint,
  maskResponse,
  maskDaily,
  maskCommerce,
  canSeeEvent,
  normalizeRules,
};
