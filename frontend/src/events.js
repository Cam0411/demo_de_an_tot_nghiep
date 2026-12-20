// Turns one change event from /api/monitor (written by the MySQL triggers of migration 009) into a
// line people can read. Pure functions, unit-tested.

import { fmtInt, fmtVnd } from './lib.js';

export const DOMAIN_INFO = {
  sales: { label: 'Bán hàng', tone: 'series-1' },
  inventory: { label: 'Tồn kho', tone: 'series-3' },
  marketing: { label: 'Marketing', tone: 'series-4' },
  finance: { label: 'Tài chính', tone: 'series-2' },
  operations: { label: 'Vận hành', tone: 'series-5' },
};

const ORDER_STATUS = {
  pending: 'chờ xác nhận',
  processing: 'đang xử lý',
  shipping: 'đang giao',
  delivered: 'đã giao',
  completed: 'hoàn tất',
  cancelled: 'đã huỷ',
  canceled: 'đã huỷ',
  returned: 'hoàn trả',
  refunded: 'hoàn tiền',
};
const st = (s) => ORDER_STATUS[String(s || '').toLowerCase()] || s || '—';
const money = (v) => (v === null || v === undefined ? '' : fmtVnd(v));

/** -> { title, detail, tone: good|warning|critical|neutral, important } */
export function describeEvent(e) {
  const s = e.summary || {};
  const key = e.key || '';
  switch (e.table) {
    case 'stg_firebase_orders': {
      if (e.op === 'insert') return { title: `Đơn mới ${key}`, detail: `${money(s.total_amount)} · ${st(s.status)}`, tone: 'good', important: true };
      if (e.op === 'delete') return { title: `Đơn ${key} bị xoá`, detail: '', tone: 'warning', important: false };
      const parts = [];
      if (s.old_status !== undefined && s.old_status !== s.status) parts.push(`${st(s.old_status)} → ${st(s.status)}`);
      if (s.old_payment_status !== undefined && s.old_payment_status !== s.payment_status) parts.push(`thanh toán: ${s.old_payment_status || '—'} → ${s.payment_status || '—'}`);
      const cancelled = ['cancelled', 'canceled', 'returned', 'refunded'].includes(String(s.status || '').toLowerCase()) && s.old_status !== s.status;
      const paid = s.payment_status === 'paid' && s.old_payment_status !== 'paid';
      return {
        title: `Đơn ${key} cập nhật`,
        detail: parts.join(' · ') || money(s.total_amount),
        tone: cancelled ? 'critical' : paid ? 'good' : 'neutral',
        important: cancelled || paid,
      };
    }
    case 'stg_firebase_products': {
      const name = s.name || key;
      if (e.op === 'insert') return { title: `Sản phẩm mới: ${name}`, detail: `tồn ${fmtInt(s.stock)} · ${money(s.price)}`, tone: 'neutral', important: false };
      if (e.op === 'delete') return { title: `Ngừng bán: ${name}`, detail: '', tone: 'warning', important: false };
      const out = Number(s.stock) <= 0 && Number(s.old_stock) > 0;
      const detail = s.old_stock !== undefined && s.old_stock !== s.stock ? `tồn ${fmtInt(s.old_stock)} → ${fmtInt(s.stock)}` : s.old_price !== undefined && s.old_price !== s.price ? `giá ${money(s.old_price)} → ${money(s.price)}` : '';
      return { title: out ? `Hết hàng: ${name}` : `Cập nhật ${name}`, detail, tone: out ? 'critical' : 'neutral', important: out };
    }
    case 'stg_sepay_transactions': {
      const incoming = s.transfer_type === 'in';
      return {
        title: incoming ? `Tiền vào ${money(s.amount)}` : `Tiền ra ${money(s.amount)}`,
        detail: [s.bank, key && `mã ${key}`].filter(Boolean).join(' · '),
        tone: incoming ? 'good' : 'neutral',
        important: incoming,
      };
    }
    case 'fact_payments': {
      const matched = s.match_status === 'matched';
      return {
        title: matched ? `Đã khớp thanh toán đơn ${key || '—'}` : `Thanh toán chưa khớp (${s.match_status || '—'})`,
        detail: money(s.amount),
        tone: matched ? 'good' : 'warning',
        important: !matched,
      };
    }
    case 'stg_firebase_transactions':
      return {
        title: `Giao dịch ${s.kind || ''} đơn ${key}`.replace(/\s+/g, ' '),
        detail: [s.old_status && s.old_status !== s.status ? `${s.old_status} → ${s.status}` : s.status, s.gateway, money(s.amount)].filter(Boolean).join(' · '),
        tone: /fail|error/i.test(s.status || '') ? 'critical' : 'neutral',
        important: /refund|return/i.test(s.kind || ''),
      };
    case 'ops_pipeline_runs': {
      const ok = s.status === 'success';
      return {
        title: ok ? `Pipeline ${key} xong` : `Pipeline ${key} lỗi`,
        detail: ok ? `${fmtInt(s.records_loaded)} bản ghi` : s.error || s.status || '',
        tone: ok ? 'good' : 'critical',
        important: !ok,
      };
    }
    case 'ops_data_quality_results':
      return { title: `Kiểm tra chất lượng không đạt: ${s.rule || key}`, detail: [s.source, s.severity].filter(Boolean).join(' · '), tone: s.severity === 'error' ? 'critical' : 'warning', important: s.severity === 'error' };
    default:
      return { title: `${e.table} · ${e.op}`, detail: key, tone: 'neutral', important: false };
  }
}

/** A `bulk` message (many changes at once, e.g. a backfill) -> one readable line. */
export function describeBulk(b) {
  const by = {};
  for (const x of b.by || []) by[x.domain] = (by[x.domain] || 0) + x.count;
  const parts = Object.entries(by).map(([d, n]) => `${(DOMAIN_INFO[d] || { label: d }).label}: ${fmtInt(n)}`);
  return { title: `${fmtInt(b.count)} thay đổi cùng lúc`, detail: parts.join(' · '), tone: 'neutral', important: false };
}
