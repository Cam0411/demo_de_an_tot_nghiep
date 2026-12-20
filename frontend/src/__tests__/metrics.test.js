import { describe, expect, it } from 'vitest';
import { delta, duration, fillDays, groupOrders, groupPayments, previousRange, tableSummary, totals } from '../metrics.js';

const day = (business_date, o) => ({
  business_date,
  orders_count: 0,
  revenue_orders_count: 0,
  order_revenue: '0',
  payments_in_amount: 0,
  sessions: 0,
  matched_payments: 0,
  unmatched_payments: 0,
  ...o,
});

describe('KPI', () => {
  const rows = [
    day('2026-11-21', { orders_count: 12, revenue_orders_count: 10, order_revenue: '22050000', payments_in_amount: 9490000, sessions: 610 }),
    day('2026-11-22', { orders_count: 14, revenue_orders_count: 12, order_revenue: '28800000', payments_in_amount: 8270000, sessions: 690 }),
  ];

  it('cộng dồn doanh thu, đơn, tiền vào, phiên', () => {
    const t = totals(rows);
    expect(t.revenue).toBe(50_850_000);
    expect(t.orders).toBe(26);
    expect(t.revenueOrders).toBe(22);
    expect(t.paymentsIn).toBe(17_760_000);
    expect(t.sessions).toBe(1300);
  });

  it('giá trị đơn trung bình = doanh thu ÷ đơn tính doanh thu', () => {
    expect(totals(rows).aov).toBeCloseTo(50_850_000 / 22, 6);
  });

  it('tỉ lệ chuyển đổi = đơn tính doanh thu ÷ phiên', () => {
    expect(totals(rows).conv).toBeCloseTo(22 / 1300, 10);
  });

  it('không chia cho 0 khi chưa có dữ liệu', () => {
    const t = totals([]);
    expect(t.aov).toBe(0);
    expect(t.conv).toBe(0);
    expect(totals([day('2026-11-01', { sessions: null, order_revenue: null })]).revenue).toBe(0);
  });
});

describe('so với kỳ trước', () => {
  it('tăng / giảm / đi ngang', () => {
    expect(delta(126, 100)).toEqual({ pct: 0.26, direction: 'up' });
    expect(delta(97, 100).direction).toBe('down');
    expect(delta(100.2, 100).direction).toBe('flat'); // < 0,5% coi như không đổi
  });

  it('không so sánh khi kỳ trước bằng 0', () => {
    expect(delta(50, 0)).toBeNull();
  });

  it('kỳ trước có cùng độ dài và nằm ngay trước', () => {
    expect(previousRange({ from: '2026-10-25', to: '2026-11-23' }, 30)).toEqual({ from: '2026-09-25', to: '2026-10-24' });
    expect(previousRange({ from: '2026-11-01', to: '2026-11-01' }, 1)).toEqual({ from: '2026-10-31', to: '2026-10-31' });
  });
});

describe('fillDays', () => {
  it('mỗi ngày một điểm, ngày thiếu = 0, phiên thiếu = null', () => {
    const out = fillDays([day('2026-11-02', { order_revenue: '1000', sessions: 5 })], '2026-11-01', '2026-11-03');
    expect(out.map((d) => d.date)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03']);
    expect(out[0]).toEqual({ date: '2026-11-01', revenue: 0, paymentsIn: 0, orders: 0, sessions: null });
    expect(out[1].revenue).toBe(1000);
    expect(out[1].sessions).toBe(5);
  });

  it('khoảng qua tháng', () => {
    expect(fillDays([], '2026-10-30', '2026-11-02')).toHaveLength(4);
  });
});

describe('gom nhóm', () => {
  it('thanh toán: theo trạng thái ghép đơn, tiền ra gom chung', () => {
    const g = groupPayments([
      { transfer_type: 'in', match_status: 'matched', tx_count: 3, amount: 300 },
      { transfer_type: 'in', match_status: 'matched', tx_count: 1, amount: '50' },
      { transfer_type: 'in', match_status: 'no_code', tx_count: 2, amount: 20 },
      { transfer_type: 'out', match_status: 'outgoing', tx_count: 1, amount: 1000 },
    ]);
    expect(g).toEqual({
      matched: { count: 4, amount: 350 },
      no_code: { count: 2, amount: 20 },
      outgoing: { count: 1, amount: 1000 },
    });
  });

  it('đơn hàng: theo trạng thái (giảm dần, có nhãn) và phương thức thanh toán', () => {
    const { statusRows, method } = groupOrders(
      [
        { status: 'delivered', payment_method: 'cod', orders: 5, amount: '500' },
        { status: 'delivered', payment_method: 'bank_transfer', orders: 7, amount: '700' },
        { status: 'cancelled', payment_method: 'cod', orders: 2, amount: '200' },
      ],
      { delivered: 'Đã giao' },
    );
    expect(statusRows).toEqual([
      { key: 'delivered', label: 'Đã giao', orders: 12 },
      { key: 'cancelled', label: 'cancelled', orders: 2 },
    ]);
    expect(method).toEqual({ cod: { orders: 7, amount: 700 }, bank_transfer: { orders: 7, amount: 700 } });
  });
});

describe('trang quản trị', () => {
  it('thời gian chạy', () => {
    const t0 = '2026-11-23T03:00:00Z';
    expect(duration(t0, '2026-11-23T03:00:42Z')).toBe('42 giây');
    expect(duration(t0, '2026-11-23T03:02:05Z')).toBe('2 phút 5 giây');
    expect(duration(t0, '2026-11-23T04:30:00Z')).toBe('1 giờ 30 phút');
    expect(duration(t0, null, new Date('2026-11-23T03:00:10Z'))).toBe('10 giây');
    expect(duration(null)).toBe('—');
  });

  it('tóm tắt so sánh bảng', () => {
    expect(tableSummary([{ state: 'ok' }, { state: 'ok' }, { state: 'diff' }, { state: 'missing' }])).toEqual({
      ok: 2, diff: 1, missing: 1, unknown: 0, total: 4, allOk: false,
    });
    expect(tableSummary([{ state: 'ok' }]).allOk).toBe(true);
  });
});
