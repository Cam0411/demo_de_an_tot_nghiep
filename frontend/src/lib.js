// API access, date ranges and Vietnamese number formatting.

// 401 from a data call = the session ended: tell the auth layer (not for /api/auth itself, to avoid loops).
function check401(res, path) {
  if (res.status === 401 && !String(path).startsWith('auth/')) window.dispatchEvent(new CustomEvent('dp:unauthorized'));
}

export async function api(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`/api/analytics/${path}${qs ? `?${qs}` : ''}`, { credentials: 'include', cache: 'no-store' });
  check401(res, path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body.data;
}

const pad = (n) => String(n).padStart(2, '0');
export const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00`);
  d.setDate(d.getDate() + n);
  return iso(d);
}

export function daysBetween(from, to) {
  return Math.round((new Date(`${to}T00:00:00`) - new Date(`${from}T00:00:00`)) / 86400000) + 1;
}

export function presetRange(key, today = new Date()) {
  const t = iso(today);
  if (key === 'mtd') return { from: `${t.slice(0, 8)}01`, to: t };
  const n = { '7d': 7, '30d': 30, '90d': 90 }[key] || 30;
  return { from: addDays(t, -(n - 1)), to: t };
}

export const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

const vnd0 = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });
const int0 = new Intl.NumberFormat('vi-VN');
export const fmtInt = (v) => int0.format(num(v));
export const fmtVnd = (v) => `${vnd0.format(num(v))} ₫`;
export function fmtVndShort(v) {
  const n = num(v);
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toLocaleString('vi-VN', { maximumFractionDigits: 2 })} tỷ`;
  if (a >= 1e6) return `${(n / 1e6).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} tr`;
  if (a >= 1e3) return `${(n / 1e3).toLocaleString('vi-VN', { maximumFractionDigits: 0 })}k`;
  return vnd0.format(n);
}
export const fmtPct = (v, digits = 1) => `${(num(v) * 100).toLocaleString('vi-VN', { maximumFractionDigits: digits })}%`;
export const fmtDay = (isoDate) => {
  const [, m, d] = String(isoDate).split('-');
  return `${d}/${m}`;
};
export function fmtDateTime(isoTs) {
  if (!isoTs) return '—';
  const d = new Date(isoTs);
  return d.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function sum(rows, key) { // kept for external use
  return rows.reduce((s, r) => s + num(r[key]), 0);
}

/** POST JSON to the admin API (the custom header blocks cross-site requests, see backend admin module). */
export function apiPost(path, payload) {
  return apiSend('POST', path, payload);
}

/** POST / PUT / DELETE to /api/... with the anti-CSRF header the admin API requires. */
export async function apiSend(method, path, payload) {
  const res = await fetch(`/api/${path}`, {
    method,
    credentials: 'include',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'data-platform' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  check401(res, path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body.data;
}

/** GET from any /api path (admin endpoints live outside /api/analytics). */
export async function apiGet(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`/api/${path}${qs ? `?${qs}` : ''}`, { credentials: 'include', cache: 'no-store' });
  check401(res, path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body.data;
}

// "Data changed" signal: the admin page sets it when a job finishes, the overview (also in another tab)
// reloads its numbers. localStorage may be unavailable (privacy mode): then only the same tab is told.
const CHANGED_KEY = 'dp:data-changed';
export function signalDataChanged() {
  const at = String(Date.now());
  try {
    window.localStorage.setItem(CHANGED_KEY, at);
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(CHANGED_KEY, { detail: at }));
}
/** Same signal for this tab only: live database changes reach every tab through its own stream. */
export function signalLocalChange(detail) {
  window.dispatchEvent(new CustomEvent(CHANGED_KEY, { detail }));
}
export function onDataChanged(fn) {
  const onStorage = (e) => e.key === CHANGED_KEY && fn();
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGED_KEY, fn);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGED_KEY, fn);
  };
}
export function lastDataChange() {
  try {
    return Number(window.localStorage.getItem(CHANGED_KEY)) || 0;
  } catch {
    return 0;
  }
}

// Theme: 'auto' follows the OS; 'light' / 'dark' are stamped on <html data-theme>, which the CSS lets win.
// Kept per browser in localStorage (may be unavailable: then it lasts until the tab closes).
const THEME_KEY = 'dp:theme';
export const THEME_EVENT = 'dp:theme-changed';
export function getThemePref() {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}
export function applyTheme(pref) {
  const root = document.documentElement;
  if (pref === 'light' || pref === 'dark') root.dataset.theme = pref;
  else delete root.dataset.theme;
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: pref }));
}
export function setThemePref(pref) {
  try {
    if (pref === 'auto') window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, pref);
  } catch {
    /* ignore */
  }
  applyTheme(pref);
}
/** The theme actually shown: the stamp, or the OS setting when there is none. */
export function effectiveTheme() {
  const t = document.documentElement.dataset.theme;
  if (t === 'light' || t === 'dark') return t;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
