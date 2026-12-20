import { useCallback, useEffect, useMemo, useState } from 'react';
import { Donut, RankedBars } from '../components/Charts.jsx';
import { Card, Empty, StatusBadge } from '../components/Ui.jsx';
import { api, fmtInt, fmtPct, fmtVnd, fmtVndShort, onDataChanged, presetRange } from '../lib.js';
import { PRESETS } from './Overview.jsx';

// "Tồn kho": stock on hand, its value, what sells and what does not, how many days the stock lasts.
// Data: GET /api/analytics/inventory (domain inventory). Reloads itself when products change (live feed).

const STATE = {
  out: { label: 'Hết hàng', status: 'critical' },
  low: { label: 'Sắp hết', status: 'warning' },
  ok: { label: 'Đủ hàng', status: 'good' },
  unknown: { label: 'Chưa ghi tồn', status: 'neutral' },
};
const STATE_TONE = { out: 'var(--critical)', low: 'var(--warning)', ok: 'var(--good)', unknown: 'var(--neutral)' };
const days = (v) => (v === null || v === undefined ? '—' : v >= 365 ? '> 1 năm' : `${Math.round(v).toLocaleString('vi-VN')} ngày`);

function useInventory(range) {
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      setState({ loading: false, error: null, data: await api('inventory', range) });
    } catch (err) {
      setState({ loading: false, error: err.message, data: null });
    }
  }, [range.from, range.to]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => onDataChanged(() => load()), [load]);
  return { ...state, reload: load };
}

export default function Inventory() {
  const [preset, setPreset] = useState('30d');
  const [range, setRange] = useState(() => presetRange('30d'));
  const [filter, setFilter] = useState('attention');
  const { loading, error, data, reload } = useInventory(range);

  const view = useMemo(() => {
    if (!data) return null;
    const s = data.summary;
    const states = ['out', 'low', 'ok', 'unknown']
      .map((k) => ({ key: k, label: STATE[k].label, value: data.products.filter((p) => p.state === k).length, color: STATE_TONE[k] }))
      .filter((x) => x.value);
    const cover = data.products
      .filter((p) => p.days_of_cover !== null)
      .sort((a, b) => a.days_of_cover - b.days_of_cover)
      .slice(0, 10)
      .map((p) => ({ ...p, cover: Math.min(365, p.days_of_cover) }));
    const sellers = [...data.products].sort((a, b) => b.units_sold - a.units_sold).filter((p) => p.units_sold > 0).slice(0, 10);
    const rows = data.products.filter((p) => (filter === 'attention' ? p.state === 'out' || p.state === 'low' : filter === 'dead' ? p.dead : true));
    return { s, states, cover, sellers, rows };
  }, [data, filter]);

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
      <header className="hero">
        <div>
          <p className="eyebrow">Firebase · products & order_items</p>
          <h1>Tồn kho</h1>
          <p className="sub">Hàng còn, giá trị tồn, sản phẩm sắp hết, hàng không bán được và số ngày tồn kho còn đủ bán</p>
        </div>
        <div className="filters" role="group" aria-label="Khoảng thời gian bán">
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
          <strong>Không tải được tồn kho:</strong> {error}
        </div>
      )}

      {view && (
        <main className={loading ? 'grid dim' : 'grid'} data-testid="inventory">
          <div className="kpis kpis-4">
            <div className="card kpi accent-blue">
              <div className="kpi-label">Giá trị tồn kho</div>
              <div className="kpi-value" title={fmtVnd(view.s.stock_value)}>
                {fmtVndShort(view.s.stock_value)} ₫
              </div>
              <span className="delta muted">{fmtInt(view.s.stock_units)} sản phẩm trong kho</span>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Hết hàng / sắp hết</div>
              <div className="kpi-value">
                {fmtInt(view.s.out_of_stock)} / {fmtInt(view.s.low_stock)}
              </div>
              <span className="delta muted">sắp hết = tồn ≤ {fmtInt(data.low_stock_threshold)}</span>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Đã bán trong kỳ</div>
              <div className="kpi-value">{fmtInt(view.s.units_sold)}</div>
              <span className="delta muted">
                {fmtVndShort(view.s.revenue)} ₫ · tỷ lệ bán ra {view.s.sell_through === null ? '—' : fmtPct(view.s.sell_through)}
              </span>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Hàng không bán được</div>
              <div className="kpi-value">{fmtInt(view.s.dead_stock_products)}</div>
              <span className="delta muted">còn hàng nhưng 0 bán · {fmtVndShort(view.s.dead_stock_value)} ₫ đang nằm kho</span>
            </div>
          </div>

          <Card title="Tình trạng tồn kho" subtitle={`${fmtInt(view.s.products)} sản phẩm đang bán`}>
            {view.states.length ? (
              <Donut parts={view.states} centerValue={fmtInt(view.s.products)} centerLabel="sản phẩm" label="Tình trạng tồn kho" />
            ) : (
              <Empty>Chưa có sản phẩm.</Empty>
            )}
          </Card>
          <Card title="Giá trị tồn theo danh mục" subtitle="Tồn × giá bán hiện tại">
            {data.by_category.length ? <RankedBars data={data.by_category.slice(0, 8)} labelKey="category" valueKey="stock_value" name="Giá trị tồn" /> : <Empty />}
          </Card>
          <Card title="Sắp cạn hàng nhất" subtitle={`Số ngày tồn kho còn đủ bán theo tốc độ bán ${data.period_days} ngày qua`}>
            {view.cover.length ? (
              <RankedBars data={view.cover} labelKey="name" valueKey="cover" name="Số ngày còn đủ bán" valueFmt={days} labelFmt={days} color="var(--series-2)" />
            ) : (
              <Empty>Chưa có sản phẩm vừa có tồn vừa bán được trong kỳ.</Empty>
            )}
          </Card>
          <Card title="Bán chạy nhất" subtitle="Số sản phẩm bán ra trong kỳ (đơn không huỷ, không hoàn trả)">
            {view.sellers.length ? (
              <RankedBars data={view.sellers} labelKey="name" valueKey="units_sold" name="Đã bán" valueFmt={fmtInt} labelFmt={fmtInt} color="var(--series-3)" />
            ) : (
              <Empty />
            )}
          </Card>

          <Card
            className="span-2"
            title="Danh sách sản phẩm"
            subtitle="Ưu tiên hết hàng, sắp hết, rồi số ngày còn đủ bán ít nhất"
            actions={
              <div className="filters" role="group" aria-label="Lọc sản phẩm">
                {[
                  ['attention', 'Cần nhập'],
                  ['dead', 'Không bán được'],
                  ['all', 'Tất cả'],
                ].map(([k, label]) => (
                  <button key={k} type="button" className={`chip ${filter === k ? 'on' : ''}`} aria-pressed={filter === k} onClick={() => setFilter(k)}>
                    {label}
                  </button>
                ))}
              </div>
            }
          >
            {view.rows.length ? (
              <div className="table-wrap">
                <table data-testid="inventory-table">
                  <thead>
                    <tr>
                      <th>Sản phẩm</th>
                      <th>Danh mục</th>
                      <th>Tình trạng</th>
                      <th className="r">Tồn</th>
                      <th className="r">Đã bán</th>
                      <th className="r">Còn đủ bán</th>
                      <th className="r">Giá trị tồn</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.rows.slice(0, 100).map((p) => (
                      <tr key={p.product_id}>
                        <td title={p.product_id}>{p.name}</td>
                        <td className="muted">{p.category}</td>
                        <td>
                          <StatusBadge status={STATE[p.state].status} label={STATE[p.state].label} />
                        </td>
                        <td className="r">{p.stock === null ? '—' : fmtInt(p.stock)}</td>
                        <td className="r">{fmtInt(p.units_sold)}</td>
                        <td className="r">{days(p.days_of_cover)}</td>
                        <td className="r">{p.stock_value === null ? '—' : fmtVnd(p.stock_value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>{filter === 'attention' ? 'Không có sản phẩm hết hoặc sắp hết hàng.' : 'Không có sản phẩm nào.'}</Empty>
            )}
          </Card>
        </main>
      )}
      {!view && loading && <div className="empty big">Đang tải dữ liệu…</div>}
    </div>
  );
}
