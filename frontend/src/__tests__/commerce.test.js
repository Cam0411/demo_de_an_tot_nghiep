import { describe, expect, it } from 'vitest';
import { fillDays, funnelSteps } from '../pages/Commerce.jsx';
import { mix } from '../components/CommerceCharts.jsx';

describe('Chỉ số TMĐT helpers', () => {
  it('fillDays gives one point per day, missing days as 0', () => {
    const out = fillDays([{ day: '2026-11-02', gmv: '5' }], '2026-11-01', '2026-11-03', ['gmv']);
    expect(out).toEqual([
      { date: '2026-11-01', gmv: 0 },
      { date: '2026-11-02', gmv: 5 },
      { date: '2026-11-03', gmv: 0 },
    ]);
  });
  it('funnelSteps sums GA4 rows and ends with the Firebase orders', () => {
    const s = funnelSteps(
      [
        { sessions: '100', add_to_carts: 20, checkouts: 10, purchases: 5 },
        { sessions: 50, add_to_carts: 5, checkouts: 2, purchases: 1 },
      ],
      7,
    );
    expect(s.map((x) => x.value)).toEqual([150, 25, 12, 6, 7]);
    expect(s.at(-1).src).toBe('Firebase');
  });
  it('mix blends two hex colours', () => {
    expect(mix('#000000', '#ffffff', 0.5)).toBe('rgb(128, 128, 128)');
  });
});
