// Pure calculations behind the dashboard (no React, no fetch) - unit-tested with Vitest.
import { addDays, num } from './lib.js';

/** KPI totals for a list of mart_daily_business rows. */
export function totals(rows) {
  const sumOf = (k) => rows.reduce((s, r) => s + num(r[k]), 0);
  const t = {
    revenue: sumOf('order_revenue'),
    orders: sumOf('orders_count'),
    revenueOrders: sumOf('revenue_orders_count'),
    paymentsIn: sumOf('payments_in_amount'),
    sessions: sumOf('sessions'),
    unmatched: sumOf('unmatched_payments'),
    matched: sumOf('matched_payments'),
  };
  t.aov = t.revenueOrders ? t.revenue / t.revenueOrders : 0; // average order value
  t.conv = t.sessions ? t.revenueOrders / t.sessions : 0; // revenue orders per session
  return t;
}

/** Change vs previous period: null when there is nothing to compare with. */
export function delta(cur, prev) {
  if (!prev) return null;
  const pct = (cur - prev) / prev;
  return { pct, direction: Math.abs(pct) < 0.005 ? 'flat' : pct > 0 ? 'up' : 'down' };
}

/** The period of the same length immediately before [from, to]. */
export function previousRange({ from, to }, days) {
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

/** One point per calendar day in [from, to]; days without a mart row become 0 (sessions: null = no GA4 data). */
export function fillDays(rows, from, to) {
  const byDate = Object.fromEntries(rows.map((r) => [r.business_date, r]));
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDate[d] || {};
    out.push({
      date: d,
      revenue: num(r.order_revenue),
      paymentsIn: num(r.payments_in_amount),
      orders: num(r.orders_count),
      sessions: r.sessions === null || r.sessions === undefined ? null : num(r.sessions),
    });
  }
  return out;
}

/** mart_payment_daily rows -> {match_status: {count, amount}}; every outgoing transfer counts as "outgoing". */
export function groupPayments(rows) {
  const out = {};
  for (const r of rows) {
    const k = r.transfer_type === 'out' ? 'outgoing' : r.match_status;
    out[k] = out[k] || { count: 0, amount: 0 };
    out[k].count += num(r.tx_count);
    out[k].amount += num(r.amount);
  }
  return out;
}

/** orders/breakdown rows -> orders per status (sorted desc) and {payment_method: {orders, amount}}. */
export function groupOrders(rows, statusLabels = {}) {
  const status = {};
  const method = {};
  for (const r of rows) {
    status[r.status] = (status[r.status] || 0) + num(r.orders);
    method[r.payment_method] = method[r.payment_method] || { orders: 0, amount: 0 };
    method[r.payment_method].orders += num(r.orders);
    method[r.payment_method].amount += num(r.amount);
  }
  const statusRows = Object.entries(status)
    .map(([k, v]) => ({ key: k, label: statusLabels[k] || k, orders: v }))
    .sort((a, b) => b.orders - a.orders);
  return { statusRows, method };
}

/** "2 phút 5 giây" style duration between two ISO timestamps (end defaults to now). */
export function duration(startIso, endIso, now = new Date()) {
  if (!startIso) return '—';
  const s = Math.max(0, Math.round(((endIso ? new Date(endIso) : now) - new Date(startIso)) / 1000));
  if (s < 60) return `${s} giây`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} phút ${s % 60} giây`;
  return `${Math.floor(m / 60)} giờ ${m % 60} phút`;
}

/** Summary of the MySQL vs BigQuery table comparison for the admin page. */
export function tableSummary(tables) {
  const by = { ok: 0, diff: 0, missing: 0, unknown: 0 };
  for (const t of tables) by[t.state] = (by[t.state] || 0) + 1;
  return { ...by, total: tables.length, allOk: by.ok === tables.length };
}

/**
 * One point per day in [from, to]: orders / revenue / COD from the live order series (stg_firebase_orders),
 * money received and sessions from mart_daily_business. Missing days are 0 (sessions: null = no GA4 data).
 */
export function mergeDays(orderDays, martRows, from, to) {
  const o = Object.fromEntries((orderDays || []).map((r) => [r.day, r]));
  const m = Object.fromEntries((martRows || []).map((r) => [r.business_date, r]));
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const a = o[d] || {};
    const b = m[d] || {};
    out.push({
      date: d,
      orders: num(a.orders),
      cod: num(a.cod_orders),
      revenue: num(a.revenue),
      paymentsIn: num(b.payments_in_amount),
      sessions: b.sessions === null || b.sessions === undefined ? null : num(b.sessions),
    });
  }
  return out;
}
