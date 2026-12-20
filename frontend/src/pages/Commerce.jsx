import { useCallback, useEffect, useMemo, useState } from 'react';
import { Donut, RankedBars } from '../components/Charts.jsx';
import {
  BucketBars,
  CategoryTreemap,
  DailySingle,
  Gauge,
  InOutBars,
  RateBars,
  Sparkline,
  StackedDaily,
  TwoLines,
  Waterfall,
} from '../components/CommerceCharts.jsx';
import { Card, Empty } from '../components/Ui.jsx';
import { NoAccess, useAuth } from '../auth.jsx';
import { addDays, api, daysBetween, fmtInt, fmtPct, fmtVnd, fmtVndShort, num, onDataChanged, presetRange } from '../lib.js';
import { delta, previousRange } from '../metrics.js';
import { PRESETS } from './Overview.jsx';

// "Chỉ số TMĐT": GMV -> net revenue, returns and cancellations, basket, when people buy,
// Firebase payment transactions and the SePay money flow. One request (/commerce) per period.

const DOW = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
const METHOD = { bank_transfer: 'Chuyển khoản', cod: 'COD', '(trống)': 'Chưa ghi' };
const TX_STATUS = { success: 'Thành công', pending: 'Đang chờ', failed: 'Thất bại', '(trống)': 'Chưa ghi' };
const TX_GATEWAY = { sepay: 'SePay', cod: 'COD', '(trống)': 'Chưa ghi' };
const pct = (v, d = 1) => (v === null || v === undefined ? '—' : fmtPct(v, d));

/** One point per day in [from, to]; missing days are 0. */
export function fillDays(rows, from, to, keys) {
  const by = Object.fromEntries((rows || []).map((r) => [r.day, r]));
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = by[d] || {};
    out.push(Object.fromEntries([['date', d], ...keys.map((k) => [k, num(r[k])])]));
  }
  return out;
}

/** GA4 funnel from the marketing rows, ending with the orders that really count (Firebase). */
export function funnelSteps(marketing, netOrders) {
  const s = (k) => (marketing || []).reduce((acc, m) => acc + num(m[k]), 0);
  return [
    { key: 'sessions', label: 'Phiên truy cập', value: s('sessions'), src: 'GA4' },
    { key: 'add_to_carts', label: 'Thêm vào giỏ', value: s('add_to_carts'), src: 'GA4' },
    { key: 'checkouts', label: 'Bắt đầu thanh toán', value: s('checkouts'), src: 'GA4' },
    { key: 'purchases', label: 'Mua (GA4 ghi nhận)', value: s('purchases'), src: 'GA4' },
    { key: 'orders', label: 'Đơn thật (Firebase)', value: netOrders, src: 'Firebase' },
  ];
}

// Parts the server removed for this department (response.restricted) come back as empty values so the
// page code stays simple; the sections that need them are not shown.
const EMPTY_PARTS = {
  totals: {},
  by_day: [],
  bands: [],
  by_method: [],
  heat: [],
  statuses: [],
  basket: {},
  categories: [],
  sepay: { by_day: [], by_hour: [] },
  transactions: { by_day: [], by_status: [], by_gateway: [], count: 0 },
};
export function fillCommerce(c) {
  const out = { ...c, rates: c.rates || {}, available: c.available || {}, restricted: c.restricted || [] };
  for (const [k, v] of Object.entries(EMPTY_PARTS)) if (out[k] === undefined) out[k] = v;
  return out;
}

function useCommerce(range) {
  const { can } = useAuth();
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const prev = previousRange(range, daysBetween(range.from, range.to));
      const [cur, before, marketing] = await Promise.all([api('commerce', range), api('commerce', prev), can('marketing') ? api('marketing', range) : []]);
      setState({ loading: false, error: null, data: { cur: fillCommerce(cur), before: fillCommerce(before), marketing } });
    } catch (err) {
      setState({ loading: false, error: err.message, data: null });
    }
  }, [range.from, range.to, can]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => onDataChanged(() => load()), [load]);
  return { ...state, reload: load };
}

function Delta({ cur, prev, invert = false, points = false }) {
  if (points) {
    if (cur === null || prev === null || cur === undefined || prev === undefined) return <span className="delta muted">kỳ trước: —</span>;
    const d = cur - prev;
    const dir = Math.abs(d) < 0.0005 ? 'flat' : d > 0 ? 'up' : 'down';
    const good = invert ? dir === 'down' : dir === 'up';
    return (
      <span className={`delta ${dir === 'flat' ? 'muted' : good ? 'up' : 'down'}`}>
        {dir === 'up' ? '▲' : dir === 'down' ? '▼' : '•'} {(Math.abs(d) * 100).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} điểm %{' '}
        <span className="muted">so với kỳ trước</span>
      </span>
    );
  }
  const d = delta(cur, prev);
  if (!d) return <span className="delta muted">kỳ trước: —</span>;
  const good = invert ? d.direction === 'down' : d.direction === 'up';
  return (
    <span className={`delta ${d.direction === 'flat' ? 'muted' : good ? 'up' : 'down'}`}>
      {d.direction === 'up' ? '▲' : d.direction === 'down' ? '▼' : '•'} {fmtPct(Math.abs(d.pct))} <span className="muted">so với kỳ trước</span>
    </span>
  );
}

function Kpi({ label, value, title, children, spark, sparkKey, sparkColor, accent }) {
  return (
    <div className={`card kpi kpi-spark${accent ? ' accent' : ''}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value" title={title || value}>
        {value}
      </div>
      {children}
      {spark && (
        <div className="spark" aria-hidden="true">
          <Sparkline data={spark} dataKey={sparkKey} color={sparkColor} />
        </div>
      )}
    </div>
  );
}

function Section({ title, note, children }) {
  return (
    <>
      <div className="section-head">
        <h2 className="section-title">{title}</h2>
        {note && <span className="section-note">{note}</span>}
      </div>
      {children}
    </>
  );
}

/** Orders by weekday x hour (Vietnam time): sequential single hue, count printed when the cell is busy. */
function WeekHourHeat({ cells }) {
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const c of cells) if (c.dow >= 1 && c.dow <= 7 && c.hour >= 0 && c.hour < 24) grid[c.dow - 1][c.hour] += c.orders;
  const max = Math.max(1, ...grid.flat());
  const peak = grid.flat().indexOf(max);
  return (
    <div className="heat-wrap">
      <table className="heat" data-testid="week-hour-heat">
        <thead>
          <tr>
            <th />
            {Array.from({ length: 24 }, (_, h) => (
              <th key={h}>{h % 3 === 0 ? `${h}h` : ''}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.map((row, d) => (
            <tr key={DOW[d]}>
              <th scope="row">{DOW[d]}</th>
              {row.map((v, h) => {
                const t = v / max;
                return (
                  <td
                    key={h}
                    className={`heat-cell${t >= 0.55 ? ' dark' : ''}${d * 24 + h === peak ? ' peak' : ''}`}
                    style={{ background: v ? `color-mix(in srgb, var(--series-1) ${Math.round(12 + t * 88)}%, var(--surface))` : undefined }}
                    title={`${DOW[d]} ${h}:00–${h}:59 · ${fmtInt(v)} đơn`}
                  >
                    {t >= 0.5 ? v : ''}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="cohort-legend">
        <span>ít đơn</span>
        <span className="cohort-ramp" aria-hidden="true" />
        <span>nhiều đơn · cao nhất {fmtInt(max)} đơn ({DOW[Math.floor(peak / 24)]} {peak % 24}h)</span>
      </div>
    </div>
  );
}

/** Funnel: each stage as wide as its count against the first; the share that carries on sits between. */
function Funnel({ steps }) {
  const top = Math.max(1, steps[0].value);
  return (
    <ol className="funnel" data-testid="funnel">
      {steps.map((s, i) => {
        const prev = i ? steps[i - 1].value : null;
        return (
          <li key={s.key}>
            {i > 0 && <span className="funnel-step">{prev ? `↓ ${fmtPct(s.value / prev, 1)} đi tiếp` : '↓'}</span>}
            <div className="funnel-row">
              <span className="funnel-label">
                {s.label} <span className="muted">· {s.src}</span>
              </span>
              <span className="funnel-track">
                <span className={`funnel-bar${s.src === 'Firebase' ? ' alt' : ''}`} style={{ width: `${Math.max(1.5, (s.value / top) * 100)}%` }} />
              </span>
              <strong className="r">{fmtInt(s.value)}</strong>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export default function Commerce() {
  const [preset, setPreset] = useState('30d');
  const [range, setRange] = useState(() => presetRange('30d'));
  const { loading, error, data, reload } = useCommerce(range);
  const { has } = useAuth();
  const part = (k) => Boolean(data && !data.cur.restricted.includes(k));

  const view = useMemo(() => {
    if (!data) return null;
    const { cur, before } = data;
    const days = fillDays(cur.by_day, range.from, range.to, ['orders', 'gmv', 'net', 'cancelled', 'returned', 'net_orders', 'returned_orders', 'cancelled_orders']).map(
      (d) => ({ ...d, aov: d.net_orders ? d.net / d.net_orders : null, cancel_rate: d.orders ? d.cancelled_orders / d.orders : 0 }),
    );
    const sepayDays = fillDays(cur.sepay.by_day, range.from, range.to, ['in_amount', 'out_amount', 'in_count', 'out_count', 'matched_count']);
    const txDays = fillDays(cur.transactions.by_day, range.from, range.to, ['payments', 'refunds']);
    const t = cur.totals;
    const steps = [
      { name: 'Giá niêm yết', value: t.gmv + t.discount, total: true },
      { name: 'Giảm giá', value: t.discount },
      { name: 'GMV', value: t.gmv, total: true },
      { name: 'Huỷ', value: t.cancelled_amount },
      { name: 'Hoàn trả', value: t.returned_amount },
      { name: 'Doanh thu thuần', value: t.net_revenue, total: true },
    ];
    const bands = cur.bands.map((b) => ({
      ...b,
      label: b.to ? `${fmtVndShort(b.from)}–${fmtVndShort(b.to)}` : `≥ ${fmtVndShort(b.from)}`,
    }));
    if (bands.length) bands[0].label = `< ${fmtVndShort(cur.bands[0].to)}`;
    const methods = cur.by_method.map((m) => ({ ...m, label: METHOD[m.payment_method] || m.payment_method }));
    const hours = cur.sepay.by_hour.map((h) => ({ ...h, label: `${h.hour}h` }));
    const funnel = funnelSteps(data.marketing, t.net_orders);
    return { cur, before, t, p: before.totals, r: cur.rates, pr: before.rates, days, sepayDays, txDays, steps, bands, methods, hours, funnel };
  }, [data, range.from, range.to]);

  const choosePreset = (k) => {
    setPreset(k);
    setRange(presetRange(k));
  };
  const setCustom = (field) => (e) => {
    setPreset('custom');
    setRange((r) => ({ ...r, [field]: e.target.value }));
  };

  return (
    <div>
      <header className="hero hero-commerce">
        <div>
          <p className="eyebrow">Firebase · SePay · GA4</p>
          <h1>Chỉ số thương mại điện tử</h1>
          <p className="sub">GMV, doanh thu thuần, huỷ và hoàn trả, giỏ hàng, thời điểm mua và dòng tiền thực nhận</p>
        </div>
        <div className="filters" role="group" aria-label="Khoảng thời gian">
          {PRESETS.map(([k, label]) => (
            <button key={k} type="button" className={`chip ${preset === k ? 'on' : ''}`} onClick={() => choosePreset(k)} aria-pressed={preset === k}>
              {label}
            </button>
          ))}
          <label className="date">
            Từ <input type="date" value={range.from} max={range.to} onChange={setCustom('from')} />
          </label>
          <label className="date">
            Đến <input type="date" value={range.to} min={range.from} onChange={setCustom('to')} />
          </label>
          <button type="button" className="chip" onClick={reload} disabled={loading}>
            {loading ? 'Đang tải…' : '↻ Tải lại'}
          </button>
        </div>
      </header>

      {error && (
        <div className="alert" role="alert">
          <strong>Không tải được dữ liệu:</strong> {error}
        </div>
      )}

      {view && (
        <main className={loading ? 'grid dim' : 'grid'} data-testid="commerce">
          {view.cur.restricted.length > 0 && (
            <div className="restricted-note span-2" data-testid="restricted-note">
              <NoAccess what={`một phần trang này (${view.cur.restricted.length} nhóm số liệu)`} />
            </div>
          )}
          {part('totals') && (<div className="kpis kpis-4">
            <Kpi label="GMV · tổng giá trị đặt hàng" value={`${fmtVndShort(view.t.gmv)} ₫`} title={fmtVnd(view.t.gmv)} spark={view.days} sparkKey="gmv" accent>
              <Delta cur={view.t.gmv} prev={view.p.gmv} />
            </Kpi>
            <Kpi label="Doanh thu thuần" value={`${fmtVndShort(view.t.net_revenue)} ₫`} title={fmtVnd(view.t.net_revenue)} spark={view.days} sparkKey="net" sparkColor="var(--series-3)">
              <Delta cur={view.t.net_revenue} prev={view.p.net_revenue} />
            </Kpi>
            <Kpi label="Số đơn" value={fmtInt(view.t.orders)} spark={view.days} sparkKey="orders">
              <Delta cur={view.t.orders} prev={view.p.orders} />
            </Kpi>
            <Kpi label="Giá trị đơn TB (AOV)" value={`${fmtVndShort(view.r.aov_net)} ₫`} title={fmtVnd(view.r.aov_net)} spark={view.days} sparkKey="aov">
              <Delta cur={view.r.aov_net} prev={view.pr.aov_net} />
            </Kpi>
            <Kpi label="Tỷ lệ huỷ" value={pct(view.r.cancel_rate)} spark={view.days} sparkKey="cancel_rate" sparkColor="var(--series-2)">
              <Delta cur={view.r.cancel_rate} prev={view.pr.cancel_rate} invert points />
            </Kpi>
            <Kpi label="Tỷ lệ hoàn trả" value={pct(view.r.return_rate, 2)} spark={view.days} sparkKey="returned_orders" sparkColor="var(--series-2)">
              <Delta cur={view.r.return_rate} prev={view.pr.return_rate} invert points />
            </Kpi>
            <Kpi label="Khách mua" value={fmtInt(view.t.customers)}>
              <Delta cur={view.t.customers} prev={view.p.customers} />
              <span className="delta muted">{fmtVndShort(view.r.revenue_per_customer)} ₫ mỗi khách</span>
            </Kpi>
            <Kpi label="Đơn đã thanh toán" value={pct(view.r.paid_rate)}>
              <Delta cur={view.r.paid_rate} prev={view.pr.paid_rate} points />
              <span className="delta muted">{fmtVndShort(view.t.paid_amount)} ₫ đã thu</span>
            </Kpi>
          </div>)}

          {part('totals') && (<Section title="Từ GMV đến doanh thu thuần" note="mỗi đơn thuộc đúng một nhóm: thuần, huỷ hoặc hoàn trả">
            <Card title="Cầu nối doanh thu" subtitle="Giá niêm yết trừ giảm giá thành GMV; GMV trừ đơn huỷ và hoàn trả thành doanh thu thuần">
              {view.t.orders ? <Waterfall steps={view.steps} /> : <Empty />}
            </Card>
            <Card title="Sức khoẻ đơn hàng" subtitle="Ngưỡng: huỷ > 8% theo dõi, > 15% cao · hoàn trả > 3% theo dõi, > 8% cao">
              <div className="gauges">
                <Gauge label="Tỷ lệ huỷ" value={view.r.cancel_rate} good="low" warnAt={0.08} badAt={0.15} note={`${fmtInt(view.t.cancelled_orders)} / ${fmtInt(view.t.orders)} đơn`} />
                <Gauge
                  label="Tỷ lệ hoàn trả"
                  value={view.r.return_rate}
                  good="low"
                  warnAt={0.03}
                  badAt={0.08}
                  note={`${fmtInt(view.t.returned_orders)} / ${fmtInt(view.t.delivered_orders)} đơn đã giao`}
                />
                <Gauge label="Đã thanh toán" value={view.r.paid_rate} good="high" warnAt={0.85} badAt={0.7} note={`${fmtInt(view.t.paid_orders)} / ${fmtInt(view.t.net_orders)} đơn thuần`} />
                <Gauge
                  label="SePay khớp đơn"
                  value={view.r.sepay_match_rate}
                  good="high"
                  warnAt={0.9}
                  badAt={0.8}
                  note={view.cur.available.sepay ? `${fmtInt(view.cur.sepay.in_count)} giao dịch vào` : 'chưa có fact_payments'}
                />
              </div>
              <div className="pills">
                <span className="pill">
                  <span className="pill-label">Giá trị hoàn trả</span> <strong>{fmtVndShort(view.t.returned_amount)} ₫</strong>{' '}
                  <span className="muted">{pct(view.r.return_value_rate, 2)} GMV</span>
                </span>
                <span className="pill">
                  <span className="pill-label">Giá trị huỷ</span> <strong>{fmtVndShort(view.t.cancelled_amount)} ₫</strong>
                </span>
                <span className="pill">
                  <span className="pill-label">Thuần / GMV</span> <strong>{pct(view.r.net_ratio)}</strong>
                </span>
              </div>
            </Card>

            <Card className="span-2" title="GMV theo ngày, tách theo kết cục của đơn" subtitle="Ba lớp cộng lại đúng bằng GMV của ngày">
              <StackedDaily
                data={view.days}
                series={[
                  { key: 'net', name: 'Doanh thu thuần', color: 'var(--series-1)' },
                  { key: 'cancelled', name: 'Huỷ', color: 'var(--series-2)' },
                  { key: 'returned', name: 'Hoàn trả', color: 'var(--series-3)' },
                ]}
              />
            </Card>
            <Card title="Số đơn theo ngày" subtitle="Mọi trạng thái">
              <DailySingle data={view.days} dataKey="orders" name="Đơn" />
            </Card>
            <Card title="Giá trị đơn trung bình theo ngày" subtitle="Doanh thu thuần ÷ số đơn thuần">
              <DailySingle data={view.days} dataKey="aov" name="AOV" kind="line" valueFmt={fmtVnd} tickFmt={fmtVndShort} color="var(--series-3)" />
            </Card>
          </Section>)}

          {(part('heat') || part('bands') || has('marketing')) && (<Section title="Khách mua khi nào, mua bao nhiêu" note="giờ Việt Nam">
            {part('heat') && (<Card className="span-2" title="Đơn theo thứ và giờ" subtitle="Ô càng đậm càng nhiều đơn · số in trên các ô đông nhất">
              {view.cur.heat.length ? <WeekHourHeat cells={view.cur.heat} /> : <Empty />}
            </Card>)}
            {part('bands') && (<Card title="Phân bố giá trị đơn" subtitle="Số đơn thuần theo khoảng tiền">
              <BucketBars data={view.bands} labelKey="label" valueKey="orders" name="Đơn" highlight="var(--series-3)" />
            </Card>)}
            {has('marketing') && (<Card title="Phễu mua hàng" subtitle="GA4 đến đơn thật trên Firebase · tỷ lệ là phần đi tiếp từ bước trước">
              {view.funnel[0].value ? <Funnel steps={view.funnel} /> : <Empty>Chưa có dữ liệu GA4 trong kỳ.</Empty>}
            </Card>)}
          </Section>)}

          {(part('categories') || part('by_method')) && (<Section title="Sản phẩm & giỏ hàng" note="chỉ tính đơn thuần (không huỷ, không hoàn trả)">
            {part('categories') && (<Card title="Doanh thu theo danh mục" subtitle="Diện tích ô = doanh thu dòng hàng">
              {view.cur.categories.length ? <CategoryTreemap data={view.cur.categories} /> : <Empty>Chưa có dòng hàng / danh mục sản phẩm.</Empty>}
            </Card>)}
            {part('basket') && (<Card title="Giỏ hàng" subtitle="Đơn thuần có dòng hàng">
              <div className="cohort-tiles">
                <div className="tile-mini">
                  <span className="muted">Sản phẩm / đơn (UPT)</span>
                  <strong>{view.r.units_per_order === null ? '—' : view.r.units_per_order.toLocaleString('vi-VN', { maximumFractionDigits: 2 })}</strong>
                </div>
                <div className="tile-mini">
                  <span className="muted">Giá bán TB / sản phẩm</span>
                  <strong>{fmtVndShort(view.r.avg_item_price)} ₫</strong>
                </div>
                <div className="tile-mini">
                  <span className="muted">Sản phẩm đã bán</span>
                  <strong>{fmtInt(view.cur.basket.units)}</strong>
                  <span className="muted">{fmtInt(view.cur.basket.products)} mã khác nhau</span>
                </div>
                {has('sales') && <div className="tile-mini">
                  <span className="muted">Đơn dùng mã giảm giá</span>
                  <strong>{pct(view.r.coupon_rate)}</strong>
                  <span className="muted">giảm {pct(view.r.discount_rate)} giá niêm yết</span>
                </div>}
              </div>
              <h3 className="mini-title">Top danh mục</h3>
              {view.cur.categories.length ? (
                <RankedBars data={view.cur.categories.slice(0, 6)} labelKey="category" valueKey="revenue" name="Doanh thu" />
              ) : (
                <Empty />
              )}
            </Card>)}
            {part('by_method') && (<Card className="span-2" title="So sánh phương thức thanh toán" subtitle="Tỷ lệ huỷ, hoàn trả và đã thanh toán của từng phương thức">
              {view.methods.length ? (
                <RateBars
                  data={view.methods}
                  labelKey="label"
                  series={[
                    { key: 'cancel_rate', name: 'Huỷ', color: 'var(--series-2)' },
                    { key: 'return_rate', name: 'Hoàn trả', color: 'var(--series-3)' },
                    { key: 'paid_rate', name: 'Đã thanh toán', color: 'var(--series-1)' },
                  ]}
                />
              ) : (
                <Empty />
              )}
            </Card>)}
          </Section>)}

          {(part('sepay') || part('transactions')) && (<Section title="Dòng tiền" note="SePay = tiền thật vào tài khoản · transactions = giao dịch ghi trên Firebase">
            {part('sepay') && (<Card className="span-2" title="Tiền vào và tiền ra tài khoản theo ngày" subtitle="SePay · tiền vào phía trên, tiền ra phía dưới">
              {view.cur.available.sepay && view.cur.sepay.by_day.length ? (
                <>
                  <div className="pills top">
                    <span className="pill">
                      <span className="pill-label">Tiền vào</span> <strong>{fmtVndShort(view.cur.sepay.in_amount)} ₫</strong>{' '}
                      <span className="muted">{fmtInt(view.cur.sepay.in_count)} GD</span>
                    </span>
                    <span className="pill">
                      <span className="pill-label">Tiền ra</span> <strong>{fmtVndShort(view.cur.sepay.out_amount)} ₫</strong>{' '}
                      <span className="muted">{fmtInt(view.cur.sepay.out_count)} GD</span>
                    </span>
                    <span className="pill">
                      <span className="pill-label">Ròng</span> <strong>{fmtVndShort(view.cur.sepay.in_amount - view.cur.sepay.out_amount)} ₫</strong>
                    </span>
                    <span className="pill">
                      <span className="pill-label">Tiền vào / doanh thu thuần</span> <strong>{pct(view.r.collected_vs_net)}</strong>
                    </span>
                  </div>
                  <InOutBars data={view.sepayDays} />
                </>
              ) : (
                <Empty>Chưa có giao dịch SePay (fact_payments) trong kỳ.</Empty>
              )}
            </Card>)}
            {part('sepay') && (<Card title="Tiền vào theo giờ trong ngày" subtitle="Số giao dịch SePay chiều vào · giờ đông nhất được tô khác">
              <BucketBars data={view.hours} labelKey="label" valueKey="n" name="Giao dịch" labels={false} highlight="var(--series-3)" height={220} />
            </Card>)}
            {part('transactions') && (<Card title="Giao dịch Firebase" subtitle="Collection transactions · theo trạng thái và cổng thanh toán">
              {view.cur.available.transactions && view.cur.transactions.count ? (
                <>
                  <div className="donut-pair">
                    <Donut
                      label="tx-status"
                      centerLabel="giao dịch"
                      parts={view.cur.transactions.by_status.map((s) => ({
                        label: TX_STATUS[s.status] || s.status,
                        value: s.n,
                        color: s.status === 'success' ? 'var(--good)' : s.status === 'pending' ? 'var(--warning)' : s.status === 'failed' ? 'var(--critical)' : 'var(--neutral)',
                      }))}
                    />
                    <Donut
                      label="tx-gateway"
                      centerLabel="giao dịch"
                      parts={view.cur.transactions.by_gateway.map((s, i) => ({
                        label: TX_GATEWAY[s.gateway] || s.gateway,
                        value: s.n,
                        color: ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'][i] || 'var(--neutral)',
                      }))}
                    />
                  </div>
                  <div className="pills">
                    <span className="pill">
                      <span className="pill-label">Hoàn tiền</span> <strong>{fmtVndShort(view.cur.transactions.refund_amount)} ₫</strong>{' '}
                      <span className="muted">{fmtInt(view.cur.transactions.refund_count)} GD</span>
                    </span>
                    <span className="pill">
                      <span className="pill-label">Xử lý TB</span>{' '}
                      <strong>
                        {view.cur.transactions.avg_minutes_to_process === null
                          ? '—'
                          : `${view.cur.transactions.avg_minutes_to_process.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} phút`}
                      </strong>
                    </span>
                  </div>
                </>
              ) : (
                <Empty>Chưa có collection transactions trong kỳ.</Empty>
              )}
            </Card>)}
            {part('transactions') && (<Card className="span-2" title="Thanh toán và hoàn tiền theo ngày" subtitle="Firebase transactions · kind = refund / return tính là hoàn tiền">
              {view.cur.available.transactions ? (
                <TwoLines
                  data={view.txDays}
                  series={[
                    { key: 'payments', name: 'Thanh toán', color: 'var(--series-1)' },
                    { key: 'refunds', name: 'Hoàn tiền', color: 'var(--series-2)' },
                  ]}
                />
              ) : (
                <Empty />
              )}
            </Card>)}
          </Section>)}
        </main>
      )}
      {!view && loading && <div className="empty big">Đang tải dữ liệu…</div>}
    </div>
  );
}
