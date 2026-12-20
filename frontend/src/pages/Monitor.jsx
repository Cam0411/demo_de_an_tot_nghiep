import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { resolve, TooltipBox, useTheme } from '../components/Charts.jsx';
import { Card, Empty, StatusBadge } from '../components/Ui.jsx';
import { useAuth } from '../auth.jsx';
import { describeEvent, DOMAIN_INFO } from '../events.js';
import { api, apiGet, fmtDateTime, fmtInt } from '../lib.js';
import { EventLine, useLive } from '../live.jsx';

// "Giám sát": is change capture working (triggers, poller), what changed in the last 24 h per domain,
// the live feed, pipeline runs / data quality (operations) and the audit log (admin).

const ACTION_LABEL = {
  login: 'Đăng nhập',
  login_failed: 'Đăng nhập sai',
  password_reset_request: 'Yêu cầu quên mật khẩu',
  password_reset_code: 'Admin tạo mã đặt lại',
  password_reset: 'Đặt lại mật khẩu bằng mã',
  password_reset_failed: 'Nhập sai mã đặt lại',
  password_reset_console: 'Đặt lại mật khẩu từ máy chủ',
  logout: 'Đăng xuất',
  setup_admin: 'Tạo quản trị viên đầu tiên',
  password_change: 'Đổi mật khẩu',
  user_create: 'Tạo tài khoản',
  user_update: 'Sửa tài khoản',
  rules_update: 'Đổi quyền phòng ban',
  access_denied: 'Bị chặn truy cập',
};
const actionLabel = (a) => ACTION_LABEL[a] || (a && a.startsWith('admin_') ? `Quản trị dữ liệu (${a.slice(6).toUpperCase()})` : a);
const hourLabel = (iso) => `${(new Date(iso).getUTCHours() + 7) % 24}h`; // Vietnam time (UTC+7, no DST)

function HourlyByDomain({ hours, domains }) {
  const c = useTheme();
  const data = useMemo(() => {
    const start = new Date();
    start.setUTCMinutes(0, 0, 0);
    const rows = [];
    for (let i = 23; i >= 0; i -= 1) {
      const t = new Date(start.getTime() - i * 3600_000).toISOString().slice(0, 13) + ':00:00Z';
      rows.push({ hour: t, label: hourLabel(t), ...Object.fromEntries(domains.map((d) => [d, 0])) });
    }
    const at = Object.fromEntries(rows.map((r) => [r.hour, r]));
    for (const h of hours) if (at[h.hour]) at[h.hour][h.domain] = (at[h.hour][h.domain] || 0) + h.n;
    return rows;
  }, [hours, domains]);
  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }} barCategoryGap={3}>
        <CartesianGrid vertical={false} stroke={c.grid} />
        <XAxis dataKey="label" tick={{ fill: c['text-muted'], fontSize: 11 }} axisLine={{ stroke: c.axis }} tickLine={false} interval={2} />
        <YAxis allowDecimals={false} tick={{ fill: c['text-muted'], fontSize: 11 }} axisLine={false} tickLine={false} width={40} />
        <Tooltip content={<TooltipBox valueFmt={fmtInt} />} cursor={{ fill: c.hover }} />
        <Legend formatter={(v) => <span style={{ color: c['text-secondary'] }}>{v}</span>} />
        {domains.map((d, i) => (
          <Bar
            key={d}
            dataKey={d}
            name={(DOMAIN_INFO[d] || { label: d }).label}
            stackId="a"
            fill={resolve(c, `var(--${DOMAIN_INFO[d] ? DOMAIN_INFO[d].tone : 'series-1'})`)}
            stroke={c.surface}
            strokeWidth={1}
            radius={i === domains.length - 1 ? [3, 3, 0, 0] : 0}
            isAnimationActive={false}
          />
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}

function useMonitor() {
  const { has, isAdmin } = useAuth();
  const [state, setState] = useState({ loading: true, error: null, summary: null, events: [], runs: null, quality: null, audit: null });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const ops = has('operations');
      const [summary, events, runs, quality, audit] = await Promise.all([
        apiGet('monitor/summary'),
        apiGet('monitor/events', { limit: 60 }),
        ops ? api('ops/runs', { limit: 10 }) : null,
        ops ? api('ops/quality') : null,
        isAdmin ? apiGet('access/audit', { limit: 40 }) : null,
      ]);
      setState({ loading: false, error: null, summary, events: events.map((e) => ({ ...e, ...describeEvent(e) })), runs, quality, audit });
    } catch (err) {
      setState((s) => ({ ...s, loading: false, error: err.message }));
    }
  }, [has, isAdmin]);
  useEffect(() => {
    load();
  }, [load]);
  return { ...state, reload: load, setState };
}

export default function Monitor() {
  const { isAdmin, has } = useAuth();
  const live = useLive();
  const { loading, error, summary, events, runs, quality, audit, reload, setState } = useMonitor();
  const [domain, setDomain] = useState('all');

  // New events from the live stream go on top of the list loaded at start.
  useEffect(
    () =>
      live.subscribe((e) => {
        if (e.bulk) return;
        setState((s) => (s.events.some((x) => x.id === e.id) ? s : { ...s, events: [e, ...s.events].slice(0, 200) }));
      }),
    [live.subscribe, setState],
  );
  // Health and the hourly chart refresh every 30 s.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && reload(), 30_000);
    return () => clearInterval(t);
  }, [reload]);

  const shown = domain === 'all' ? events : events.filter((e) => e.domain === domain);
  const cdc = summary && summary.cdc;
  const domains = (summary && summary.domains) || [];
  const triggersOk = cdc && cdc.triggers >= cdc.expected_triggers;

  return (
    <div>
      <header className="hero">
        <div>
          <p className="eyebrow">CDC · log · giám sát</p>
          <h1>Giám sát dữ liệu</h1>
          <p className="sub">Mỗi thay đổi trong MySQL (đơn, tồn kho, tiền vào, pipeline) được trigger ghi lại và đẩy lên trang trong vài giây</p>
        </div>
        <div className="filters">
          <button type="button" className="chip" onClick={reload} disabled={loading}>
            {loading ? 'Đang tải…' : '↻ Tải lại'}
          </button>
        </div>
      </header>

      {error && (
        <div className="alert" role="alert">
          <strong>Không tải được:</strong> {error}
        </div>
      )}

      {cdc && (
        <main className={loading ? 'grid dim' : 'grid'} data-testid="monitor">
          <div className="kpis kpis-4">
            <div className="card kpi">
              <div className="kpi-label">Luồng trực tiếp</div>
              <div className="kpi-value">
                <StatusBadge status={live.status === 'live' ? 'ok' : live.status === 'error' ? 'error' : 'warn'} label={live.status === 'live' ? 'Đang chạy' : live.status === 'error' ? 'Mất kết nối' : 'Đang kết nối'} />
              </div>
              <span className="delta muted">kiểm tra MySQL mỗi {fmtInt(cdc.poll_ms / 1000)} giây · {fmtInt(cdc.live_clients)} trang đang mở</span>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Trigger CDC</div>
              <div className="kpi-value">
                <StatusBadge status={triggersOk ? 'ok' : 'error'} label={`${cdc.triggers} / ${cdc.expected_triggers}`} />
              </div>
              <span className="delta muted">{triggersOk ? 'đủ trigger trên các bảng' : 'thiếu trigger: root MySQL bật log_bin_trust_function_creators rồi chạy lại migrate'}</span>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Thay đổi 24 giờ</div>
              <div className="kpi-value">{fmtInt(summary.hours.reduce((s, h) => s + h.n, 0))}</div>
              <span className="delta muted">trong phần dữ liệu bạn được xem</span>
            </div>
            <div className="card kpi">
              <div className="kpi-label">Thay đổi gần nhất</div>
              <div className="kpi-value small-value">{cdc.last_event_at ? fmtDateTime(cdc.last_event_at) : '—'}</div>
              <span className="delta muted">{cdc.last_error ? `lỗi đọc: ${cdc.last_error}` : `quét lần cuối ${cdc.last_poll_at ? fmtDateTime(cdc.last_poll_at) : '—'}`}</span>
            </div>
          </div>

          <Card className="span-2" title="Thay đổi theo giờ" subtitle="24 giờ qua · theo nhóm dữ liệu bạn được xem">
            {summary.hours.length ? <HourlyByDomain hours={summary.hours} domains={domains} /> : <Empty>Chưa có thay đổi nào trong 24 giờ qua.</Empty>}
          </Card>

          <Card
            className="span-2"
            title="Nhật ký thay đổi"
            subtitle="Mới nhất trước · thêm vào tự động khi có thay đổi"
            actions={
              <div className="filters" role="group" aria-label="Lọc theo nhóm">
                {['all', ...domains].map((d) => (
                  <button key={d} type="button" className={`chip ${domain === d ? 'on' : ''}`} aria-pressed={domain === d} onClick={() => setDomain(d)}>
                    {d === 'all' ? 'Tất cả' : (DOMAIN_INFO[d] || { label: d }).label}
                  </button>
                ))}
              </div>
            }
          >
            {shown.length ? (
              <ul className="event-list tall" data-testid="event-feed">
                {shown.slice(0, 80).map((e) => (
                  <EventLine key={e.id} e={e} />
                ))}
              </ul>
            ) : (
              <Empty>Chưa có thay đổi. Chạy một lần kéo dữ liệu ở trang Quản trị dữ liệu để thấy luồng này hoạt động.</Empty>
            )}
          </Card>

          {has('operations') && runs && (
            <Card className="span-2" title="Pipeline & chất lượng dữ liệu" subtitle={<a href="#/admin">Mở trang Quản trị dữ liệu →</a>}>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Nguồn / thực thể</th>
                      <th>Trạng thái</th>
                      <th className="r">Bản ghi</th>
                      <th className="r">Bắt đầu</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((r) => (
                      <tr key={r.run_id} title={r.error_message || ''}>
                        <td className="mono">
                          {r.source}/{r.entity}
                        </td>
                        <td>
                          <StatusBadge status={r.status === 'success' ? 'ok' : r.status === 'failed' ? 'error' : 'running'} label={r.status === 'success' ? 'Thành công' : r.status === 'failed' ? 'Lỗi' : 'Đang chạy'} />
                        </td>
                        <td className="r">{fmtInt(r.records_loaded)}</td>
                        <td className="r">{fmtDateTime(r.started_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {quality && quality.length > 0 && (
                <div className="pills">
                  {quality.map((q) => (
                    <span key={q.rule_name} className="pill" title={q.rule_name}>
                      <StatusBadge status={q.passed ? 'ok' : q.severity === 'error' ? 'error' : 'warn'} label={q.rule_name} />
                    </span>
                  ))}
                </div>
              )}
            </Card>
          )}

          {isAdmin && audit && (
            <Card className="span-2" title="Nhật ký truy cập & quản trị" subtitle={<a href="#/access">Quản lý tài khoản và quyền →</a>}>
              <AuditTable rows={audit} />
            </Card>
          )}
        </main>
      )}
      {!cdc && loading && <div className="empty big">Đang tải…</div>}
    </div>
  );
}

export function AuditTable({ rows }) {
  if (!rows.length) return <Empty>Chưa có dòng nhật ký nào.</Empty>;
  return (
    <div className="table-wrap">
      <table data-testid="audit-table">
        <thead>
          <tr>
            <th>Lúc</th>
            <th>Người</th>
            <th>Hành động</th>
            <th>Đối tượng</th>
            <th>Kết quả</th>
            <th>IP</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id}>
              <td className="nowrap">{fmtDateTime(a.occurred_at)}</td>
              <td>
                {a.username || '—'} {a.department && <span className="muted">· {a.department}</span>}
              </td>
              <td>{actionLabel(a.action)}</td>
              <td className="mono" title={a.detail ? JSON.stringify(a.detail) : ''}>
                {a.target || '—'}
              </td>
              <td>
                <StatusBadge status={a.success ? 'ok' : 'error'} label={a.success ? 'OK' : 'Từ chối'} />
              </td>
              <td className="mono muted">{a.ip || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
