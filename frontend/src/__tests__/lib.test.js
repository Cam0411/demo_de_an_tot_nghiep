import { describe, expect, it } from 'vitest';
import { addDays, daysBetween, fmtDay, fmtInt, fmtPct, fmtVnd, fmtVndShort, iso, num, presetRange } from '../lib.js';

// Intl output uses a narrow no-break space in some locales/Node versions: compare on normal spaces.
const norm = (s) => s.replace(/[  ]/g, ' ');

describe('định dạng số kiểu Việt Nam', () => {
  it('tiền đầy đủ: dấu chấm hàng nghìn, ký hiệu ₫', () => {
    expect(norm(fmtVnd(1234567))).toBe('1.234.567 ₫');
    expect(norm(fmtVnd('797780000'))).toBe('797.780.000 ₫'); // NUMERIC từ API là chuỗi
    expect(norm(fmtVnd(1809025.4))).toBe('1.809.025 ₫');
    expect(norm(fmtVnd(null))).toBe('0 ₫');
  });

  it('tiền rút gọn: k / tr / tỷ', () => {
    expect(fmtVndShort(950)).toBe('950');
    expect(fmtVndShort(45_000)).toBe('45k');
    expect(fmtVndShort(1_809_025)).toBe('1,8 tr');
    expect(fmtVndShort(797_780_000)).toBe('797,8 tr');
    expect(fmtVndShort(2_350_000_000)).toBe('2,35 tỷ');
    expect(fmtVndShort(-5_000_000)).toBe('-5 tr');
  });

  it('phần trăm và số nguyên', () => {
    expect(fmtPct(0.0195, 2)).toBe('1,95%');
    expect(fmtPct(0.26)).toBe('26%');
    expect(fmtPct(0.301)).toBe('30,1%');
    expect(fmtInt(22564)).toBe('22.564');
    expect(fmtInt('15535')).toBe('15.535');
  });

  it('num chịu được null, rỗng và chuỗi', () => {
    expect(num(null)).toBe(0);
    expect(num(undefined)).toBe(0);
    expect(num('')).toBe(0);
    expect(num('12.5')).toBe(12.5);
  });
});

describe('ngày', () => {
  it('cộng ngày qua tháng/năm', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('đếm số ngày gồm cả hai đầu', () => {
    expect(daysBetween('2026-11-01', '2026-11-30')).toBe(30);
    expect(daysBetween('2026-11-23', '2026-11-23')).toBe(1);
  });

  it('khoảng ngày mặc định tính tới hôm nay', () => {
    const today = new Date(2026, 10, 23); // 23/11/2026
    expect(iso(today)).toBe('2026-11-23');
    expect(presetRange('7d', today)).toEqual({ from: '2026-11-17', to: '2026-11-23' });
    expect(presetRange('30d', today)).toEqual({ from: '2026-10-25', to: '2026-11-23' });
    expect(presetRange('90d', today)).toEqual({ from: '2026-08-26', to: '2026-11-23' });
    expect(presetRange('mtd', today)).toEqual({ from: '2026-11-01', to: '2026-11-23' });
  });

  it('nhãn trục ngày dd/mm', () => {
    expect(fmtDay('2026-11-05')).toBe('05/11');
  });
});
