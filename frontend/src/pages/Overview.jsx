import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CohortHeatmap, DailyBars, DailyLines, Donut, RankedBars } from '../components/Charts.jsx';
import { Card, Empty, StatusBadge } from '../components/Ui.jsx';
import { NoAccess, useAuth } from '../auth.jsx';
import { api, apiGet, onDataChanged, daysBetween, fmtDateTime, fmtDay, fmtInt, fmtPct, fmtVnd, fmtVndShort, num, presetRange } from '../lib.js';
import { delta, groupPayments, mergeDays, previousRange, totals } from '../metrics.js';

export const PRESETS = [
  ['7d', '7 ngày'],
  ['30d', '30 ngày'],
  ['90d', '90 ngày'],
  ['mtd', 'Tháng này'],
];

// SePay ↔ order matching: colour always comes with an icon and a label.
const MATCH = {
  matched: { label: 'Khớp đơn', icon: '✓', tone: 'good' },
  amount_mismatch: { label: 'Lệch số tiền', icon: '!', tone: 'warning' },
  order_not_found: { label: 'Chưa thấy đơn', icon: '?', tone: 'serious' },
  no_code: { label: 'Không có mã đơn', icon: '×', tone: 'critical' },
  outgoing: { label: 'Tiền ra', icon: '↗', tone: 'neutral' },
};
// Order lifecycle, in the order a shop reads it; unknown statuses follow.
const ORDER_STATUS = [
  ['pending', 'Chờ xác nhận', 'warning'],
  ['processing', 'Đang xử lý', 'neutral'],
  ['shipping', 'Đang giao', 'neutral'],
  ['delivered', 'Đã giao', 'good'],
  ['completed', 'Hoàn tất', 'good'],
  ['cancelled', 'Đã huỷ', 'critical'],
  ['canceled', 'Đã huỷ', 'critical'],
  ['refunded', 'Hoàn tiền', 'serious'],
  ['failed', 'Thất bại', 'critical'],
];
const STATUS = Object.fromEntries(ORDER_STATUS.map(([k, label, tone]) => [k, { label, tone }]));
const STATUS_ICON = { good: '✓', warning: '!', critical: '×', serious: '↺', neutral: '•' };
const PAY_METHOD = { bank_transfer: 'Chuyển khoản', cod: 'COD', '(trống)': 'Chưa ghi' };
const PAY_STATUS = { paid: 'Đã thanh toán', unpaid: 'Chưa thanh toán', pending: 'Chờ thanh toán', '(trống)': 'Chưa ghi' };
const fmtTime = (iso) =>
  new Date(iso).toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const SOURCE_NAME = { ga4: 'GA4', firebase: 'Firebase', sepay: 'SePay', bigquery: 'BigQuery' };

const AUTO_REFRESH_MS = 5 * 60 * 1000; // while the tab is visible
const STALE_ON_RETURN_MS = 60 * 1000; // coming back to the tab after this long reloads

// What a department without the right gets instead of a call that would answer 403.
const EMPTY_ORDERS = { totals: {}, by_day: [], by_status: [], by_method: [], by_payment_status: [], matrix: [] };
const FALLBACK = {
  daily: [],
  marketing: [],
  payments: [],
  'products/top': [],
  'orders/overview': EMPTY_ORDERS,
  'orders/unpaid': [],
  'customers/top': [],
  promotions: { coupons: [], catalog: [], promotion_products: 0 },
  'customers/cohort': { customers: 0, repeat_customers: 0, returning_customers: 0, cohorts: [], months: [] },
  'ops/runs': [],
  'ops/quality': [],
  reconciliation: null,
  'sync-status': {},
};

function useDashboard(range) {
  const { can } = useAuth();
  // Core numbers must load; a side card (cohort, quality, sync…) that fails or times out shows empty
  // instead of blocking the whole page.
  const CORE = ['daily', 'orders/overview'];
  const get = (ep, params) =>
    can(ep) ? api(ep, params).catch((err) => (CORE.includes(ep) ? Promise.reject(err) : FALLBACK[ep])) : Promise.resolve(FALLBACK[ep]);
  const [state, setState] = useState({ loading: true, error: null, data: null, loadedAt: null });
  const loadedAt = useRef(0);
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    const prev = previousRange(range, daysBetween(range.from, range.to));
    try {
      const [daily, marketing, payments, products, orders, prevOrders, unpaid, customers, promos, cohort, runs, quality, recon, sync, health] =
        await Promise.all([
          get('daily', range),
          get('marketing', range),
          get('payments', range),
          get('products/top', { ...range, limit: 10 }),
          get('orders/overview', range),
          get('orders/overview', prev),
          get('orders/unpaid', { ...range, limit: 10 }),
          get('customers/top', { ...range, limit: 10 }),
          get('promotions', range),
          get('customers/cohort', range),
          get('ops/runs', { limit: 10 }),
          get('ops/quality'),
          get('reconciliation', range),
          get('sync-status'),
          fetch('/healthz')
            .then((r) => r.json())
            .catch(() => ({})),
        ]);
      loadedAt.current = Date.now();
      setState({
        loading: false,
        error: null,
        loadedAt: new Date(loadedAt.current).toISOString(),
        data: { daily, marketing, payments, products, orders, prevOrders, unpaid, customers, promos, cohort, runs, quality, recon, sync, health },
      });
    } catch (err) {
      setState((st) => ({ ...st, loading: false, error: err.message, data: null }));
    }
  }, [range.from, range.to, can]);
  useEffect(() => {
    load();
  }, [load]);
  // Keep the numbers current: a job finished on the admin page (this or another tab), the tab came back
  // into view after a while, or every few minutes while it stays open.
  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    const off = onDataChanged(() => load());
    const onVisible = () => visible() && Date.now() - loadedAt.current > STALE_ON_RETURN_MS && load();
    document.addEventListener('visibilitychange', onVisible);
    const t = setInterval(() => visible() && load(), AUTO_REFRESH_MS);
    return () => {
      off();
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(t);
    };
  }, [load]);
  return { ...state, reload: load };
}

function Delta({ cur, prev, invert = false }) {
  const d = delta(cur, prev);
  if (!d) return <span className="delta muted">kỳ trước: —</span>;
  const good = invert ? d.direction === 'down' : d.direction === 'up';
  const cls = d.direction === 'flat' ? 'muted' : good ? 'up' : 'down';
  return (
    <span className={`delta ${cls}`}>
      {d.direction === 'up' ? '▲' : d.direction === 'down' ? '▼' : '•'} {fmtPct(Math.abs(d.pct))} <span className="muted">so với kỳ trước</span>
    </span>
  );
}

function Kpi({ label, value, title, cur, prev, invert, hint, accent }) {
  return (
    <div className={`card kpi ${accent ? `accent-${accent}` : ''}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value" title={title || value}>
        {value}
      </div>
      {cur !== undefined ? <Delta cur={cur} prev={prev} invert={invert} /> : <span className="delta muted">{hint}</span>}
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

/** Horizontal 100% bar for a few parts of one whole, with a legend that carries the numbers. */
function statusRows(byStatus) {
  const known = ORDER_STATUS.map(([k]) => k);
  const rows = [...byStatus].sort((a, b) => {
    const ia = known.indexOf(a.status);
    const ib = known.indexOf(b.status);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || b.orders - a.orders;
  });
  return rows.map((r) => ({ ...r, ...(STATUS[r.status] || { label: r.status, tone: 'neutral' }) }));
}

function hoursSince(iso) {
  if (!iso) return '—';
  const h = (Date.now() - new Date(iso).getTime()) / 3600000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} phút`;
  if (h < 48) return `${Math.round(h)} giờ`;
  return `${Math.round(h / 24)} ngày`;
}

export default function Overview() {
  const [preset, setPreset] = useState('30d');
  const [range, setRange] = useState(() => presetRange('30d'));
  const { loading, error, data, reload, loadedAt } = useDashboard(range);
  const { can } = useAuth();
  const sales = can('orders/overview');
  const [showTable, setShowTable] = useState(false);

  const view = useMemo(() => {
    if (!data) return null;
    const o = data.orders.totals;
    const p = data.prevOrders.totals;
    const mart = totals(data.daily);
    const days = mergeDays(data.orders.by_day, data.daily, range.from, range.to);
    const pay = groupPayments(data.payments);
    const statuses = statusRows(data.orders.by_status);
    const maxStatus = Math.max(1, ...statuses.map((s) => s.orders));
    const maxSessions = Math.max(1, ...data.marketing.map((m) => num(m.sessions)));
    const products = data.products.map((x) => ({ ...x, revenue: num(x.revenue), name: x.product_name || x.product_id }));
    const codByStatus = statusRows(
      Object.values(
        data.orders.matrix
          .filter((m) => m.payment_method === 'cod')
          .reduce((acc, m) => {
            acc[m.status] = acc[m.status] || { status: m.status, orders: 0, amount: 0 };
            acc[m.status].orders += m.orders;
            acc[m.status].amount += m.amount;
            return acc;
          }, {}),
      ),
    );
    const conv = mart.sessions ? o.revenue_orders / mart.sessions : 0;
    return { o, p, mart, days, pay, statuses, maxStatus, maxSessions, products, codByStatus, conv };
  }, [data, range.from, range.to]);

  const choosePreset = (k) => {
    setPreset(k);
    setRange(presetRange(k));
  };
  const setCustom = (field) => (e) => {
    setPreset('custom');
    setRange((r) => ({ ...r, [field]: e.target.value }));
  };
  const source = data?.health?.source === 'mysql' ? 'MySQL' : data?.health?.source ? 'BigQuery' : null;

  return (
    <div>
      <header className="hero">
        <div>
          <p className="eyebrow">Anyn Boutique Deco · bảng điều khiển</p>
          <h1>Tổng quan kinh doanh</h1>
          <p className="sub">
            {source && <span className="pill-source">Nguồn: {source}</span>}
            Firebase · SePay · GA4
            {data?.sync?.last_synced_at && <> · đồng bộ lúc {fmtDateTime(data.sync.last_synced_at)}</>}
            {loadedAt && (
              <span className="muted" data-testid="loaded-at">
                {' '}
                · số liệu tải lúc {fmtTime(loadedAt)}
              </span>
            )}
          </p>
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
          <button type="button" className="chip" onClick={reload} disabled={loading} title="Tải lại">
            {loading ? 'Đang tải…' : '↻ Tải lại'}
          </button>
        </div>
      </header>

      {error && (
        <div className="alert" role="alert">
          <strong>Không tải được dữ liệu:</strong> {error}. Kiểm tra server API (<code>cd backend &amp;&amp; npm start</code>).
        </div>
      )}

      {view && (
        <main className={loading ? 'grid dim' : 'grid'}>
          <div className="kpis">
            {sales && <>
            <Kpi label="Doanh thu" value={`${fmtVndShort(view.o.revenue)} ₫`} title={fmtVnd(view.o.revenue)} cur={view.o.revenue} prev={view.p.revenue} accent="blue" />
            <Kpi label="Đơn hàng" value={fmtInt(view.o.orders)} cur={view.o.orders} prev={view.p.orders} />
            <Kpi label="Giá trị đơn TB" value={`${fmtVndShort(view.o.aov)} ₫`} title={fmtVnd(view.o.aov)} cur={view.o.aov} prev={view.p.aov} />
            <Kpi label="Khách đặt hàng" value={fmtInt(view.o.customers)} cur={view.o.customers} prev={view.p.customers} />
            </>}
 {can('payments') && <Kpi label="Tiền vào SePay" value={`${fmtVndShort(view.mart.paymentsIn)} ₫`} title={fmtVnd(view.mart.paymentsIn)} hint="tiền chuyển khoản nhận được" />}
            {sales && can('marketing') && <Kpi label="Tỉ lệ chuyển đổi" value={fmtPct(view.conv, 2)} hint={`${fmtInt(view.mart.sessions)} phiên GA4`} />}
            {can('marketing') && !sales && <Kpi label="Phiên GA4" value={fmtInt(view.mart.sessions)} hint="phiên truy cập trong kỳ" />}
          </div>

          {sales && (<Section title="Đơn hàng" note="trực tiếp từ Firebase (stg_firebase_orders) — có ngay sau khi kéo dữ liệu">
            <div className="tiles span-2">
              <div className="card tile" data-testid="tile-cod">
                <span className="tile-label">Đơn COD</span>
                <span className="tile-value">{fmtInt(view.o.cod_orders)}</span>
                <span className="tile-sub">
                  {fmtVndShort(view.o.cod_amount)} ₫ · {fmtPct(view.o.orders ? view.o.cod_orders / view.o.orders : 0)} số đơn
                </span>
              </div>
              <div className="card tile tile-warn" data-testid="tile-unpaid">
                <span className="tile-label">
                  <span className="status-icon warning" aria-hidden="true">
                    !
                  </span>{' '}
                  Chưa thanh toán
                </span>
                <span className="tile-value">{fmtInt(view.o.unpaid_orders)}</span>
                <span className="tile-sub">{fmtVnd(view.o.unpaid_amount)} đang chờ thu · không tính đơn huỷ</span>
              </div>
              <div className="card tile">
                <span className="tile-label">Huỷ / hoàn</span>
                <span className="tile-value">{fmtInt(view.o.cancelled_orders)}</span>
                <span className="tile-sub">{fmtPct(view.o.orders ? view.o.cancelled_orders / view.o.orders : 0)} số đơn</span>
              </div>
              <div className="card tile">
                <span className="tile-label">Dùng mã giảm giá</span>
                <span className="tile-value">{fmtInt(view.o.coupon_orders)}</span>
                <span className="tile-sub">giảm {fmtVndShort(view.o.discount)} ₫</span>
              </div>
            </div>

            <Card title="Trạng thái đơn" subtitle="Số đơn theo trạng thái trong kỳ">
              {view.statuses.length ? (
                <ul className="status-bars" data-testid="order-status">
                  {view.statuses.map((s) => (
                    <li key={s.status}>
                      <span className={`chip-status ${s.tone}`}>
                        <span aria-hidden="true">{STATUS_ICON[s.tone]}</span> {s.label}
                      </span>
                      <span className="bar-track">
                        <span className="bar-fill" style={{ width: `${(s.orders / view.maxStatus) * 100}%` }} />
                      </span>
                      <strong className="r">{fmtInt(s.orders)}</strong>
                      <span className="r muted">{fmtVndShort(s.amount)} ₫</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>Chưa có đơn trong kỳ. Kéo dữ liệu Firebase ở trang Quản trị.</Empty>
              )}
            </Card>

            <Card title="Thanh toán" subtitle="Phương thức và tình trạng thanh toán">
              <div className="donut-pair">
                <Donut
                  label="method"
                  centerLabel="đơn"
                  parts={data.orders.by_method.map((m, i) => ({
                    label: PAY_METHOD[m.payment_method] || m.payment_method,
                    value: m.orders,
                    color: i === 0 ? 'var(--series-1)' : i === 1 ? 'var(--series-2)' : 'var(--neutral)',
                  }))}
                />
                <Donut
                  label="pay-status"
                  centerLabel="đơn"
                  parts={data.orders.by_payment_status.map((m) => ({
                    label: PAY_STATUS[m.payment_status] || m.payment_status,
                    value: m.orders,
                    color: m.payment_status === 'paid' ? 'var(--good)' : m.payment_status === 'unpaid' ? 'var(--warning)' : 'var(--neutral)',
                  }))}
                />
              </div>
              {view.codByStatus.length > 0 && (
                <>
                  <h3 className="mini-title">Đơn COD đang ở đâu</h3>
                  <div className="cod-chips">
                    {view.codByStatus.map((s) => (
                      <span key={s.status} className={`chip-status ${s.tone}`}>
                        {s.label} <strong>{fmtInt(s.orders)}</strong>
                      </span>
                    ))}
                  </div>
                </>
              )}
            </Card>

            <Card className="span-2" title="Đơn chưa thanh toán gần nhất" subtitle="Đơn chưa huỷ, payment_status chưa thanh toán · mới nhất trước">
              {data.unpaid.length ? (
                <div className="table-wrap">
                  <table data-testid="unpaid">
                    <thead>
                      <tr>
                        <th>Mã đơn</th>
                        <th>Đặt lúc</th>
                        <th>Phương thức</th>
                        <th>Trạng thái</th>
                        <th className="r">Số tiền</th>
                        <th className="r">Đã chờ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.unpaid.map((u) => {
                        const st = STATUS[u.status] || { label: u.status, tone: 'neutral' };
                        return (
                          <tr key={u.order_id}>
                            <td className="mono strong">{u.order_code || u.order_id}</td>
                            <td>{fmtDateTime(u.created_at)}</td>
                            <td>
                              <span className={`tag ${Number(u.is_cod) ? 'tag-cod' : ''}`}>{PAY_METHOD[u.payment_method] || u.payment_method || '—'}</span>
                            </td>
                            <td>
                              <span className={`chip-status ${st.tone}`}>{st.label}</span>
                            </td>
                            <td className="r strong">{fmtVnd(u.total_amount)}</td>
                            <td className="r muted">{hoursSince(u.created_at)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty>Không có đơn chưa thanh toán trong kỳ.</Empty>
              )}
            </Card>
          </Section>)}

          <Section title="Doanh thu & truy cập">
            {(sales || can('payments')) && (<Card
              className="span-2"
              title="Doanh thu đơn hàng và tiền vào tài khoản theo ngày"
              subtitle="Doanh thu: đơn Firebase không huỷ · Tiền vào: giao dịch SePay chiều vào"
              actions={
                <button type="button" className="link" onClick={() => setShowTable((v) => !v)}>
                  {showTable ? 'Xem biểu đồ' : 'Xem bảng'}
                </button>
              }
            >
              {showTable ? (
                <div className="table-wrap tall">
                  <table>
                    <thead>
                      <tr>
                        <th>Ngày</th>
                        <th className="r">Đơn</th>
                        <th className="r">COD</th>
                        <th className="r">Doanh thu</th>
                        <th className="r">Tiền vào</th>
                        <th className="r">Phiên</th>
                      </tr>
                    </thead>
                    <tbody>
                      {view.days.map((d) => (
                        <tr key={d.date}>
                          <td>{fmtDay(d.date)}</td>
                          <td className="r">{fmtInt(d.orders)}</td>
                          <td className="r">{fmtInt(d.cod)}</td>
                          <td className="r">{fmtVnd(d.revenue)}</td>
                          <td className="r">{fmtVnd(d.paymentsIn)}</td>
                          <td className="r">{d.sessions === null ? '—' : fmtInt(d.sessions)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <DailyLines
                  data={view.days}
                  series={[
                    { key: 'revenue', name: 'Doanh thu đơn hàng', color: 'var(--series-1)' },
                    { key: 'paymentsIn', name: 'Tiền vào SePay', color: 'var(--series-2)' },
                  ]}
                />
              )}
            </Card>)}
            {sales && (<Card title="Số đơn theo ngày" subtitle="Firebase · mọi trạng thái">
              <DailyBars data={view.days} dataKey="orders" name="Đơn hàng" />
            </Card>)}
            {can('marketing') && (<Card title="Phiên truy cập theo ngày" subtitle="GA4 · sessions">
              <DailyBars data={view.days} dataKey="sessions" name="Phiên" />
            </Card>)}
          </Section>

          {(can('customers/top') || can('promotions')) && (<Section title="Khách hàng & khuyến mãi" note="khách được ẩn danh (email đã mã hoá), hiện bằng mã KH">
            {can('customers/top') && (<Card title="Khách đặt nhiều nhất" subtitle="Xếp theo số đơn, rồi doanh thu">
              {data.customers.length ? (
                <div className="table-wrap">
                  <table data-testid="top-customers">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Khách</th>
                        <th className="r">Đơn</th>
                        <th className="r">Doanh thu</th>
                        <th className="r">COD</th>
                        <th className="r">Huỷ</th>
                        <th className="r">Gần nhất</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.customers.map((c, i) => (
                        <tr key={c.customer}>
                          <td className="muted">{i + 1}</td>
                          <td className="mono strong">{c.customer}</td>
                          <td className="r strong">{fmtInt(c.orders)}</td>
                          <td className="r">{fmtVndShort(c.revenue)} ₫</td>
                          <td className="r">{fmtInt(c.cod_orders)}</td>
                          <td className="r">{num(c.cancelled_orders) ? fmtInt(c.cancelled_orders) : '—'}</td>
                          <td className="r muted">{fmtDateTime(c.last_order_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty />
              )}
            </Card>)}

            {can('promotions') && (<Card title="Khuyến mãi & mã giảm giá" subtitle="Mã được dùng trong đơn · danh mục promotions / coupons trên Firebase">
              {data.promos.coupons.length ? (
                <div className="table-wrap">
                  <table data-testid="coupons">
                    <thead>
                      <tr>
                        <th>Mã</th>
                        <th className="r">Đơn</th>
                        <th className="r">Đã giảm</th>
                        <th className="r">Doanh thu</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.promos.coupons.map((c) => (
                        <tr key={c.coupon_code}>
                          <td>
                            <span className="tag tag-code">{c.coupon_code}</span>
                          </td>
                          <td className="r strong">{fmtInt(c.orders)}</td>
                          <td className="r">{fmtVndShort(c.discount)} ₫</td>
                          <td className="r">{fmtVndShort(c.revenue)} ₫</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty>Chưa có đơn dùng mã giảm giá trong kỳ.</Empty>
              )}
              <h3 className="mini-title">
                Đang khai báo trên Firebase · {fmtInt(data.promos.catalog.length)} mục · {fmtInt(data.promos.promotion_products)} sản phẩm khuyến mãi
              </h3>
              <div className="cod-chips">
                {data.promos.catalog.slice(0, 16).map((c) => (
                  <span key={`${c.collection}/${c.document_id}`} className="tag" title={c.collection}>
                    {c.collection === 'coupons' ? '🏷' : '🎁'} {c.name}
                  </span>
                ))}
                {!data.promos.catalog.length && <span className="muted">Chưa có promotions / coupons.</span>}
              </div>
            </Card>)}

            {can('customers/cohort') && (<Card
              className="span-2"
              title="Cohort khách hàng"
              subtitle="Nhóm khách theo tháng mua đầu tiên (đơn không huỷ) · % khách của nhóm quay lại mua ở các tháng sau"
            >
              <div className="cohort-tiles">
                <div className="tile-mini">
                  <span className="muted">Khách mua trong kỳ</span>
                  <strong>{fmtInt(data.cohort.customers)}</strong>
                </div>
                <div className="tile-mini">
                  <span className="muted">Mua từ 2 đơn trong kỳ</span>
                  <strong>{fmtInt(data.cohort.repeat_customers)}</strong>
                  <span className="muted">{fmtPct(data.cohort.customers ? data.cohort.repeat_customers / data.cohort.customers : 0)}</span>
                </div>
                <div className="tile-mini">
                  <span className="muted">Khách cũ quay lại</span>
                  <strong>{fmtInt(data.cohort.returning_customers)}</strong>
                  <span className="muted">đơn đầu trước kỳ này</span>
                </div>
                {data.cohort.registered && (
                  <div className="tile-mini">
                    <span className="muted">Tài khoản đã đăng ký</span>
                    <strong>{fmtInt(data.cohort.registered.registered)}</strong>
                    <span className="muted">
                      {fmtInt(data.cohort.registered.with_orders)} đã từng mua ·{' '}
                      {fmtInt(data.cohort.registered.registered - data.cohort.registered.with_orders)} chưa mua
                    </span>
                  </div>
                )}
              </div>
              {data.cohort.cohorts.length ? (
                <>
                  <CohortHeatmap cohorts={data.cohort.cohorts} months={data.cohort.months} />
                  <div className="cohort-legend">
                    <span>0%</span>
                    <span className="cohort-ramp" aria-hidden="true" />
                    <span>100% khách của nhóm quay lại</span>
                  </div>
                </>
              ) : (
                <Empty>Chưa có khách có đơn đầu tiên trong kỳ này.</Empty>
              )}
            </Card>)}
          </Section>)}

          {(can('products/top') || can('marketing')) && (<Section title="Sản phẩm & marketing">
            {can('products/top') && (<Card title="Top 10 sản phẩm theo doanh thu" subtitle="Dòng hàng của đơn tính doanh thu">
              {view.products.length ? (
                <RankedBars data={view.products} labelKey="name" valueKey="revenue" name="Doanh thu" />
              ) : (
                <Empty>Chưa có — cần "Dựng lại fact & mart" cho khoảng ngày này.</Empty>
              )}
            </Card>)}
            {can('marketing') && (<Card title="Kênh marketing" subtitle="GA4 · nguồn / phương tiện">
              {data.marketing.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Nguồn / phương tiện</th>
                        <th className="r">Phiên</th>
                        <th className="r">Mua</th>
                        <th className="r">Tỉ lệ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.marketing.slice(0, 10).map((m) => (
                        <tr key={`${m.session_source}/${m.session_medium}`}>
                          <td>
                            <span className="src">{m.session_source}</span> <span className="muted">/ {m.session_medium}</span>
                          </td>
                          <td className="r bar-cell">
                            <span className="inline-bar" style={{ width: `${(num(m.sessions) / view.maxSessions) * 100}%` }} />
                            <span>{fmtInt(m.sessions)}</span>
                          </td>
                          <td className="r">{fmtInt(m.purchases)}</td>
                          <td className="r">{num(m.sessions) ? fmtPct(num(m.purchases) / num(m.sessions), 2) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty>Chưa có dữ liệu GA4 trong kỳ.</Empty>
              )}
            </Card>)}
          </Section>)}

          {(can('payments') || can('ops/runs')) && (<Section title="Thanh toán & vận hành">
            {can('payments') && (<Card title="Đối soát thanh toán SePay" subtitle="Giao dịch được ghép với đơn theo mã DTV-…">
              {Object.keys(view.pay).length ? (
                <ul className="status-list">
                  {Object.entries(MATCH)
                    .filter(([k]) => view.pay[k])
                    .map(([k, m]) => (
                      <li key={k}>
                        <span className={`status-icon ${m.tone}`} aria-hidden="true">
                          {m.icon}
                        </span>
                        <span className="status-label">{m.label}</span>
                        <span className="r">{fmtInt(view.pay[k].count)} GD</span>
                        <span className="r strong">{fmtVnd(view.pay[k].amount)}</span>
                      </li>
                    ))}
                </ul>
              ) : (
                <Empty />
              )}
            </Card>)}
            {can('ops/quality') && (<Card title="Chất lượng dữ liệu" subtitle="Lần kiểm tra gần nhất">
              <ul className="status-list compact">
                {data.quality.map((q) => (
                  <li key={q.rule_name} title={q.rule_name}>
                    <StatusBadge status={q.passed ? 'ok' : q.severity === 'error' ? 'error' : 'warn'} label="" />
                    <span className="status-label mono">{q.rule_name}</span>
                    <span className="r muted">{q.passed ? 'Đạt' : q.severity === 'error' ? 'Lỗi' : 'Cảnh báo'}</span>
                  </li>
                ))}
              </ul>
            </Card>)}
            {can('ops/runs') && (<Card className="span-2" title="Các lần chạy pipeline gần nhất" subtitle={<a href="#/admin">Mở trang Quản trị dữ liệu →</a>}>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Nguồn</th>
                      <th>Thực thể</th>
                      <th>Trạng thái</th>
                      <th className="r">Bản ghi</th>
                      <th className="r">Bắt đầu</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.runs.map((r) => (
                      <tr key={r.run_id} title={r.error_message || ''}>
                        <td>{SOURCE_NAME[r.source] || r.source}</td>
                        <td className="mono">{r.entity}</td>
                        <td>
                          <span className={`badge ${r.status}`}>
                            {r.status === 'success' ? '✓ Thành công' : r.status === 'failed' ? '× Lỗi' : '… Đang chạy'}
                          </span>
                        </td>
                        <td className="r">{fmtInt(r.records_loaded)}</td>
                        <td className="r">{fmtDateTime(r.started_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>)}
          </Section>)}
        </main>
      )}
      {!view && loading && <div className="empty big">Đang tải dữ liệu…</div>}
    </div>
  );
}
