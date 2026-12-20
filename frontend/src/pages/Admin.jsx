import { useCallback, useEffect, useRef, useState } from 'react';
import { Card, Empty, StatusBadge } from '../components/Ui.jsx';
import { api, apiGet, apiPost, apiSend, fmtDateTime, fmtInt, signalDataChanged } from '../lib.js';
import { duration, tableSummary } from '../metrics.js';

const OVERALL = {
  ok: 'Tất cả nguồn dữ liệu bình thường',
  warn: 'Có cảnh báo cần xem',
  error: 'Có lỗi cần xử lý',
};
const STATUS_LABEL = { ok: 'Bình thường', warn: 'Cảnh báo', error: 'Lỗi' };
const JOB_STATUS = { running: 'Đang chạy', success: 'Thành công', failed: 'Lỗi' };
const JOB_TONE = { running: 'running', success: 'ok', failed: 'error' };
const TABLE_STATE = {
  ok: ['ok', 'Khớp'],
  diff: ['warn', 'Lệch'],
  missing: ['error', 'Chưa có trên BigQuery'],
  stale: ['warn', 'BigQuery cũ hơn MySQL'],
  unknown: ['neutral', 'Không xác định'],
};
const LATEST_LABEL = { ga4: 'Ngày dữ liệu mới nhất', firebase: 'Đơn mới nhất', sepay: 'Giao dịch mới nhất', bigquery: 'Đồng bộ gần nhất' };
const CONFIRM_TYPES = new Set(['pipeline']);
const POLL_MS = 1500;

function fmtLatest(source, value) {
  if (!value) return '—';
  return source === 'ga4' ? value.split('-').reverse().join('/') : fmtDateTime(value);
}

function useStatus() {
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      setState({ loading: false, error: null, data: await apiGet('admin/status') });
    } catch (err) {
      setState((s) => ({ loading: false, error: err.message, data: s.data }));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return { ...state, reload: load };
}

function SourceCard({ s }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="card source-card" data-testid={`source-${s.source}`}>
      <div className="source-head">
        <h2>{s.label}</h2>
        <StatusBadge status={s.status} label={STATUS_LABEL[s.status]} />
      </div>
      <dl className="facts">
        <dt>{LATEST_LABEL[s.source]}</dt>
        <dd>{fmtLatest(s.source, s.latestData)}</dd>
        <dt>Chạy thành công gần nhất</dt>
        <dd>{fmtDateTime(s.lastSuccessAt)}</dd>
      </dl>
      <ul className="messages">
        {s.messages.map((m) => (
          <li key={m} className={s.status === 'ok' ? 'muted' : ''}>
            {m}
          </li>
        ))}
      </ul>
      {s.runs.length > 0 && (
        <>
          <button type="button" className="link" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? 'Ẩn chi tiết' : `Xem ${s.runs.length} thực thể`}
          </button>
          {open && (
            <ul className="status-list compact">
              {s.runs.map((r) => (
                <li key={r.entity} title={r.error_message || ''}>
                  <StatusBadge status={JOB_TONE[r.status] || 'neutral'} label="" />
                  <span className="mono">{r.entity}</span>
                  <span className="r muted">{fmtDateTime(r.finished_at || r.started_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

const SOURCE_LABEL = { ga4: 'GA4', firebase: 'Firebase', sepay: 'SePay' };

function useLogTypes() {
  const [state, setState] = useState({ items: [], error: null, loading: true });
  const load = useCallback(async () => {
    try {
      const d = await apiGet('admin/log-types');
      setState({ items: d.items || [], error: d.error || null, loading: false });
    } catch (err) {
      setState({ items: [], error: err.message, loading: false });
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return { ...state, reload: load };
}

const COLLECTION_STATE = {
  typed: ['ok', 'Bảng typed'],
  json: ['warn', 'Chỉ JSON'],
  missing: ['error', 'Chưa có dữ liệu'],
};

/** Which Firestore collections reached the warehouse, in what shape, and with which fields (names only). */
function FirebaseCollections({ refreshKey }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    api('firebase/collections')
      .then((r) => {
        setRows(r);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, [refreshKey]);
  return (
    <Card
      className="span-2"
      title="Collection Firebase trong kho"
      subtitle="Collection nào đã kéo về, có bảng typed hay chỉ JSON (stg_firebase_documents) · field lấy từ document mới nhất, field PII đã mã hoá"
    >
      {error && <p className="error-text">{error}</p>}
      {!rows && !error && <Empty>Đang tải…</Empty>}
      {rows && (
        <div className="table-wrap">
          <table data-testid="firebase-collections">
            <thead>
              <tr>
                <th>Collection</th>
                <th>Dạng</th>
                <th className="r">Document</th>
                <th className="r">Đã xoá</th>
                <th>Tạo từ → đến</th>
                <th>Field</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => {
                const [tone, label] = COLLECTION_STATE[c.status] || ['neutral', c.status];
                return (
                  <tr key={c.collection}>
                    <td className="mono strong">{c.collection}</td>
                    <td>
                      <StatusBadge status={tone} label={c.typed_table ? `${label} · ${c.typed_table}` : label} />
                    </td>
                    <td className="r">{fmtInt(c.documents)}</td>
                    <td className="r muted">{c.deleted ? fmtInt(c.deleted) : '—'}</td>
                    <td className="muted">
                      {c.first_created_at ? `${fmtDateTime(c.first_created_at)} → ${fmtDateTime(c.last_created_at)}` : '—'}
                    </td>
                    <td>
                      <div className="field-chips">
                        {c.fields.map((f) => (
                          <span key={f.field} className={`field-chip${f.pii ? ' pii' : ''}`} title={f.pii ? 'PII: đã mã hoá' : ''}>
                            {f.pii ? '🔒 ' : ''}
                            {f.field}
                          </span>
                        ))}
                        {!c.fields.length && <span className="muted">—</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Phân tích chi tiết (tỉ lệ có giá trị của từng field, field chưa map):{' '}
        <code>python -m scripts.firebase_gaps --fields</code>
      </p>
    </Card>
  );
}

/** B4: every log_type is its own branch with its own status, and can be re-run alone. */
function LogTypes({ data, running, onStarted }) {
  const [error, setError] = useState(null);
  const run = async (lt) => {
    setError(null);
    try {
      onStarted(await apiPost('admin/jobs', { type: 'logtype', logType: lt.log_type }));
    } catch (err) {
      setError(`${lt.log_type}: ${err.message}`);
    }
  };
  return (
    <Card
      className="span-2"
      title="Luồng dữ liệu (log_type)"
      subtitle="Mỗi nhánh có trạng thái riêng và chạy lại độc lập · đăng ký trong bảng ops_log_types"
    >
      {data.error && <p className="note">{data.error}</p>}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
      {data.items.length > 0 && (
        <div className="table-wrap">
          <table data-testid="log-types">
            <thead>
              <tr>
                <th>log_type</th>
                <th>Nguồn</th>
                <th>Nạp</th>
                <th>Bảng đích</th>
                <th>Lịch</th>
                <th>Lần chạy gần nhất</th>
                <th className="r">Bản ghi</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.items.map((lt) => {
                const st = lt.last_status ? JOB_TONE[lt.last_status] || 'neutral' : 'warn';
                const label = lt.last_status ? JOB_STATUS[lt.last_status] || lt.last_status : 'Chưa chạy';
                return (
                  <tr key={lt.log_type} title={lt.last_error || lt.grain || ''}>
                    <td className="mono">{lt.log_type}</td>
                    <td>{SOURCE_LABEL[lt.source] || lt.source}</td>
                    <td className="muted">{lt.ingestion === 'push' ? 'webhook' : 'kéo API'}</td>
                    <td className="mono muted">{(lt.target_tables || []).join(', ')}</td>
                    <td className="muted">{lt.schedule || '—'}</td>
                    <td>
                      <StatusBadge status={st} label={`${label} · ${fmtDateTime(lt.last_finished_at || lt.last_success_at)}`} />
                    </td>
                    <td className="r">{lt.last_records === null || lt.last_records === undefined ? '—' : fmtInt(lt.last_records)}</td>
                    <td className="r">
                      {lt.ingestion === 'pull' && (
                        <button type="button" className="link" onClick={() => run(lt)} disabled={Boolean(running) || !lt.enabled}>
                          {lt.enabled ? 'Chạy' : 'Đã tắt'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

const INTERVALS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440];
const WEEKDAYS = [
  [1, 'T2'],
  [2, 'T3'],
  [3, 'T4'],
  [4, 'T5'],
  [5, 'T6'],
  [6, 'T7'],
  [7, 'CN'],
];
const SCHEDULE_STATUS = { running: ['running', 'Đang chạy'], success: ['ok', 'Thành công'], failed: ['error', 'Lỗi'], skipped: ['warn', 'Bỏ qua'] };
const fmtEvery = (m) => (m < 60 ? `${m} phút` : m % 60 ? `${m / 60} giờ` : m === 1440 ? '24 giờ' : `${m / 60} giờ`);
function describeSchedule(s) {
  if (s.kind === 'interval') return `Mỗi ${fmtEvery(s.interval_minutes)}`;
  const days = s.weekdays && s.weekdays.length < 7 ? ` (${s.weekdays.map((d) => WEEKDAYS[d - 1][1]).join(', ')})` : '';
  return `Hằng ngày ${s.time_of_day}${days}`;
}
const EMPTY_FORM = {
  name: '',
  job_type: 'pipeline',
  kind: 'daily',
  time_of_day: '07:00',
  interval_minutes: 15,
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  days_back: '',
  push_bigquery: true,
  enabled: true,
};
const SCHEDULE_PRESETS = [
  ['Hằng ngày 07:00', { name: 'Toàn bộ pipeline 7h sáng', job_type: 'pipeline', kind: 'daily', time_of_day: '07:00' }],
  ['Mỗi 15 phút', { name: 'Firebase mỗi 15 phút', job_type: 'firebase', kind: 'interval', interval_minutes: 15 }],
  ['Mỗi giờ', { name: 'SePay mỗi giờ', job_type: 'sepay', kind: 'interval', interval_minutes: 60 }],
];

/** "Lịch chạy tự động": daily at a time, or every N minutes; run by the backend (ops_job_schedules). */
function Schedules({ available, running, onStarted, refreshKey, pushDefault }) {
  const [state, setState] = useState({ items: [], scheduler: null, error: null, loaded: false });
  const [form, setForm] = useState(null); // null = closed; {id?} = editing
  const [formError, setFormError] = useState(null);
  const [armedDelete, setArmedDelete] = useState(null);
  const [rowError, setRowError] = useState(null);

  const load = useCallback(async () => {
    try {
      const d = await apiGet('admin/schedules');
      setState({ items: d.items, scheduler: d.scheduler, error: null, loaded: true });
    } catch (err) {
      setState((st) => ({ ...st, error: err.message, loaded: true }));
    }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30000); // next / last run move on their own
    return () => clearInterval(t);
  }, [load, refreshKey]);

  const spec = form ? available.find((j) => j.type === form.job_type) : null;
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e && e.target ? (e.target.type === 'checkbox' ? e.target.checked : e.target.value) : e }));
  const openNew = (preset = {}) => {
    setFormError(null);
    setForm({ ...EMPTY_FORM, push_bigquery: pushDefault, ...preset });
  };
  const openEdit = (s) => {
    setFormError(null);
    setForm({ ...EMPTY_FORM, ...s, weekdays: s.weekdays || EMPTY_FORM.weekdays, days_back: s.days_back || '', interval_minutes: s.interval_minutes || 15, time_of_day: s.time_of_day || '07:00' });
  };
  const toggleDay = (d) =>
    setForm((f) => ({ ...f, weekdays: f.weekdays.includes(d) ? f.weekdays.filter((x) => x !== d) : [...f.weekdays, d].sort() }));

  async function save(e) {
    e.preventDefault();
    setFormError(null);
    const body = {
      name: form.name.trim(),
      job_type: form.job_type,
      kind: form.kind,
      push_bigquery: !!form.push_bigquery,
      enabled: !!form.enabled,
      days_back: spec?.dates && form.days_back !== '' ? Number(form.days_back) : null,
    };
    if (form.kind === 'daily') Object.assign(body, { time_of_day: form.time_of_day, weekdays: form.weekdays });
    else body.interval_minutes = Number(form.interval_minutes);
    try {
      if (form.id) await apiSend('PUT', `admin/schedules/${form.id}`, body);
      else await apiSend('POST', 'admin/schedules', body);
      setForm(null);
      load();
    } catch (err) {
      setFormError(err.message);
    }
  }
  async function act(fn) {
    setRowError(null);
    try {
      await fn();
    } catch (err) {
      setRowError(err.message);
    }
    load();
  }
  const toggle = (s) => act(() => apiSend('PUT', `admin/schedules/${s.id}`, { ...s, enabled: !s.enabled }));
  const remove = (s) => {
    if (armedDelete !== s.id) return setArmedDelete(s.id);
    setArmedDelete(null);
    return act(() => apiSend('DELETE', `admin/schedules/${s.id}`));
  };
  const runNow = (s) =>
    act(async () => {
      onStarted(await apiSend('POST', `admin/schedules/${s.id}/run`));
    });

  const sch = state.scheduler;
  return (
    <Card
      className="span-2"
      title="Lịch chạy tự động"
      subtitle="Giờ Việt Nam · chạy trong backend (npm start phải đang chạy) · mỗi lần một tác vụ, lịch đến lúc đang bận sẽ chờ rồi bỏ qua"
      actions={
        !form && (
          <button type="button" className="btn primary" onClick={() => openNew()} data-testid="schedule-add">
            + Thêm lịch
          </button>
        )
      }
    >
      {state.error && <p className="note error" role="alert">{state.error}</p>}
      {sch && !sch.enabled && <p className="note">Bộ lập lịch đang tắt (SCHEDULER_ENABLED=false hoặc chưa cấu hình MySQL): lịch được lưu nhưng không tự chạy.</p>}
      {sch && sch.error && <p className="note error">{sch.error}</p>}
      {rowError && <p className="note error" role="alert">{rowError}</p>}

      {form && (
        <form className="schedule-form" onSubmit={save} data-testid="schedule-form">
          {!form.id && (
            <div className="preset-row">
              <span className="muted">Mẫu nhanh:</span>
              {SCHEDULE_PRESETS.map(([label, p]) => (
                <button key={label} type="button" className="chip" onClick={() => setForm((f) => ({ ...f, ...p }))}>
                  {label}
                </button>
              ))}
            </div>
          )}
          <div className="form-grid">
            <label>
              Tên
              <input value={form.name} onChange={set('name')} maxLength={80} required placeholder="VD: Kéo Firebase mỗi 15 phút" />
            </label>
            <label>
              Tác vụ
              <select value={form.job_type} onChange={set('job_type')} aria-label="Tác vụ">
                {available.map((j) => (
                  <option key={j.type} value={j.type}>
                    {j.label}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="kind">
              <legend>Chạy khi nào</legend>
              <label className="check">
                <input type="radio" name="kind" checked={form.kind === 'daily'} onChange={() => setForm((f) => ({ ...f, kind: 'daily' }))} /> Hằng ngày lúc
                <input type="time" value={form.time_of_day} onChange={set('time_of_day')} disabled={form.kind !== 'daily'} aria-label="Giờ chạy" required={form.kind === 'daily'} />
              </label>
              <label className="check">
                <input type="radio" name="kind" checked={form.kind === 'interval'} onChange={() => setForm((f) => ({ ...f, kind: 'interval' }))} /> Lặp lại mỗi
                <select value={form.interval_minutes} onChange={set('interval_minutes')} disabled={form.kind !== 'interval'} aria-label="Chu kỳ">
                  {INTERVALS.map((m) => (
                    <option key={m} value={m}>
                      {fmtEvery(m)}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
            {form.kind === 'daily' && (
              <div className="weekdays" role="group" aria-label="Ngày trong tuần">
                {WEEKDAYS.map(([d, label]) => (
                  <button key={d} type="button" className={`chip ${form.weekdays.includes(d) ? 'on' : ''}`} aria-pressed={form.weekdays.includes(d)} onClick={() => toggleDay(d)}>
                    {label}
                  </button>
                ))}
              </div>
            )}
            <label>
              Khoảng dữ liệu
              <span className="inline">
                <input
                  type="number"
                  min="1"
                  max="400"
                  value={form.days_back}
                  onChange={set('days_back')}
                  disabled={!spec?.dates}
                  placeholder="mặc định"
                  aria-label="Số ngày gần nhất"
                />
                <span className="muted">ngày gần nhất</span>
              </span>
            </label>
            <div className="checks">
              {spec?.canPush && (
                <label className="check">
                  <input type="checkbox" checked={!!form.push_bigquery} onChange={set('push_bigquery')} /> Đẩy lên BigQuery sau khi xong
                </label>
              )}
              <label className="check">
                <input type="checkbox" checked={!!form.enabled} onChange={set('enabled')} /> Bật
              </label>
            </div>
          </div>
          {form.job_type === 'firebase' && form.days_back !== '' && (
            <p className="note">
              Firebase có khoảng ngày chỉ đọc đơn <strong>tạo</strong> trong khoảng đó: đơn cũ vừa đổi trạng thái (vừa thanh toán, vừa huỷ) sẽ không được cập nhật. Để
              trống để đọc toàn bộ.
            </p>
          )}
          {formError && <p className="note error" role="alert">{formError}</p>}
          <div className="job-actions">
            <button type="submit" className="btn primary">
              {form.id ? 'Lưu thay đổi' : 'Tạo lịch'}
            </button>
            <button type="button" className="link" onClick={() => setForm(null)}>
              Huỷ
            </button>
          </div>
        </form>
      )}

      {state.items.length ? (
        <div className="table-wrap">
          <table data-testid="schedules">
            <thead>
              <tr>
                <th>Tên</th>
                <th>Tác vụ</th>
                <th>Lịch</th>
                <th className="r">Lần tới</th>
                <th>Lần trước</th>
                <th>Bật</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {state.items.map((s) => {
                const job = available.find((j) => j.type === s.job_type);
                const [tone, label] = SCHEDULE_STATUS[s.last_status] || [null, null];
                return (
                  <tr key={s.id} className={s.enabled ? '' : 'off'}>
                    <td className="strong">{s.name}</td>
                    <td>
                      {job ? job.label : s.job_type}
                      <span className="sub">
                        {[s.days_back ? `${s.days_back} ngày gần nhất` : 'khoảng mặc định', s.push_bigquery && job?.canPush ? '→ BigQuery' : null].filter(Boolean).join(' · ')}
                      </span>
                    </td>
                    <td>{describeSchedule(s)}</td>
                    <td className="r">{s.enabled ? fmtDateTime(s.next_run_at) : '—'}</td>
                    <td title={s.last_message || ''}>
                      {tone ? <StatusBadge status={tone} label={`${label} · ${fmtDateTime(s.last_run_at)}`} /> : <span className="muted">Chưa chạy</span>}
                    </td>
                    <td>
                      <label className="switch">
                        <input type="checkbox" checked={s.enabled} onChange={() => toggle(s)} aria-label={`Bật lịch ${s.name}`} />
                        <span />
                      </label>
                    </td>
                    <td className="r nowrap">
                      <button type="button" className="link" onClick={() => runNow(s)} disabled={Boolean(running)}>
                        Chạy ngay
                      </button>
                      {' · '}
                      <button type="button" className="link" onClick={() => openEdit(s)}>
                        Sửa
                      </button>
                      {' · '}
                      <button type="button" className={`link ${armedDelete === s.id ? 'danger-text' : ''}`} onClick={() => remove(s)}>
                        {armedDelete === s.id ? 'Bấm lần nữa để xoá' : 'Xoá'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        state.loaded && !state.error && !form && <Empty>Chưa có lịch nào. Bấm "+ Thêm lịch", ví dụ chạy toàn bộ pipeline lúc 7h sáng hoặc kéo Firebase mỗi 15 phút.</Empty>
      )}
    </Card>
  );
}

function SyncPanel({ available, running, onStarted, pushDefault }) {
  const [type, setType] = useState('bigquery');
  const [push, setPush] = useState(pushDefault);
  useEffect(() => setPush(pushDefault), [pushDefault]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [full, setFull] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const spec = available.find((j) => j.type === type);
  const needsConfirm = CONFIRM_TYPES.has(type) || (full && spec?.full);
  const halfRange = Boolean(from) !== Boolean(to);

  useEffect(() => {
    setArmed(false);
    setError(null);
  }, [type, from, to, full]);

  async function start() {
    if (needsConfirm && !armed) {
      setArmed(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const payload = { type };
      if (spec?.dates && from && to) Object.assign(payload, { from, to });
      if (spec?.full && full) payload.full = true;
      if (spec?.canPush) payload.pushBigQuery = push;
      const job = await apiPost('admin/jobs', payload);
      setArmed(false);
      onStarted(job);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Chạy đồng bộ dữ liệu" subtitle="Chạy lệnh của data-engine ngay trên máy chủ — mỗi lần một lệnh">
      <fieldset className="jobs" disabled={Boolean(running)}>
        <legend className="sr-only">Chọn tác vụ</legend>
        {available.map((j) => (
          <label key={j.type} className={`job-option ${type === j.type ? 'on' : ''}`}>
            <input type="radio" name="job" value={j.type} checked={type === j.type} onChange={() => setType(j.type)} />
            <span>
              <strong>{j.label}</strong>
              <span className="sub">{j.description}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="job-params">
        <label className="date">
          Từ <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} disabled={!spec?.dates} aria-label="Từ ngày" />
        </label>
        <label className="date">
          Đến <input type="date" value={to} onChange={(e) => setTo(e.target.value)} disabled={!spec?.dates} aria-label="Đến ngày" />
        </label>
        {spec?.full && (
          <label className="check">
            <input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} /> Chép toàn bộ (--full)
          </label>
        )}
        {spec?.canPush && (
          <label className="check" title="Dashboard đọc BigQuery: không đẩy thì giao diện vẫn hiện số cũ">
            <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} data-testid="push-bigquery" /> Đẩy lên BigQuery sau khi xong
          </label>
        )}
        {(from || to) && (
          <button type="button" className="link" onClick={() => (setFrom(''), setTo(''))}>
            Bỏ chọn ngày
          </button>
        )}
      </div>
      {halfRange && <p className="note">Chọn đủ cả "Từ" và "Đến", hoặc bỏ trống cả hai.</p>}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
      <div className="job-actions">
        <button type="button" className={`btn ${armed ? 'danger' : 'primary'}`} onClick={start} disabled={busy || Boolean(running) || halfRange}>
          {running ? 'Đang có tác vụ chạy…' : armed ? 'Bấm lần nữa để xác nhận' : 'Chạy ngay'}
        </button>
        {armed && (
          <button type="button" className="link" onClick={() => setArmed(false)}>
            Huỷ
          </button>
        )}
      </div>
    </Card>
  );
}

function JobLog({ job }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [job?.log?.length]);
  if (!job) return <Empty>Chưa chạy tác vụ nào. Chọn tác vụ bên trái rồi bấm "Chạy ngay".</Empty>;
  return (
    <div data-testid="job-log">
      <div className="job-meta">
        <StatusBadge status={JOB_TONE[job.status]} label={JOB_STATUS[job.status]} />
        <strong>{job.label}</strong>
        <span className="muted">
          {fmtDateTime(job.startedAt)} · {duration(job.startedAt, job.finishedAt)}
          {job.exitCode !== null && job.exitCode !== undefined ? ` · mã thoát ${job.exitCode}` : ''}
        </span>
      </div>
      <code className="command">{job.command}</code>
      <pre className="log" ref={ref} aria-live="polite">
        {(job.log || []).join('\n') || 'Đang khởi động…'}
      </pre>
    </div>
  );
}

export default function Admin() {
  const status = useStatus();
  const logTypes = useLogTypes();
  const [jobs, setJobs] = useState({ available: [], running: null, jobs: [] });
  const [current, setCurrent] = useState(null); // job being shown, with accumulated log
  const timer = useRef(null);

  const loadJobs = useCallback(async () => {
    try {
      setJobs(await apiGet('admin/jobs'));
    } catch {
      /* status card already shows connectivity problems */
    }
  }, []);

  const cursor = useRef({ id: null, next: 0 }); // which job is shown and how many log lines we already have

  const follow = useCallback(
    async (id, reset = false) => {
      clearTimeout(timer.current);
      if (reset || cursor.current.id !== id) {
        cursor.current = { id, next: 0 };
        setCurrent({ id, log: [] });
      }
      try {
        const j = await apiGet(`admin/jobs/${id}`, { since: cursor.current.next });
        if (cursor.current.id !== id) return; // user switched to another job meanwhile
        cursor.current.next = j.since + j.log.length;
        setCurrent((c) => ({ ...j, log: c && c.id === id ? [...c.log, ...j.log] : j.log }));
        if (j.status === 'running') {
          timer.current = setTimeout(() => follow(id), POLL_MS);
        } else {
          loadJobs();
          status.reload();
          logTypes.reload();
          if (j.status === 'success') signalDataChanged(); // the overview reloads its numbers
        }
      } catch {
        timer.current = setTimeout(() => follow(id), POLL_MS * 2);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadJobs],
  );

  useEffect(() => {
    loadJobs().then(() => {});
    return () => clearTimeout(timer.current);
  }, [loadJobs]);

  // Re-attach to a job that was already running when the page opened
  useEffect(() => {
    if (jobs.running && (!current || current.id !== jobs.running)) follow(jobs.running, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs.running]);

  const onStarted = (job) => {
    setJobs((j) => ({ ...j, running: job.id, jobs: [job, ...j.jobs] }));
    follow(job.id, true);
  };

  const d = status.data;
  const summary = d ? tableSummary(d.tables) : null;

  return (
    <div>
      <header className="topbar">
        <div>
          <h1>Quản trị dữ liệu</h1>
          <p className="sub">
            {d ? (
              <>
                Kiểm tra lúc {fmtDateTime(d.checkedAt)}
                {d.bigquery.dataset && <> · BigQuery {d.bigquery.dataset}</>}
              </>
            ) : (
              'Trạng thái các nguồn GA4 · Firebase · SePay và bản sao BigQuery'
            )}
          </p>
        </div>
        <div className="filters">
          <button type="button" className="chip" onClick={status.reload} disabled={status.loading}>
            {status.loading ? 'Đang kiểm tra…' : '↻ Kiểm tra lại'}
          </button>
        </div>
      </header>

      {status.error && (
        <div className="alert" role="alert">
          <strong>Không lấy được trạng thái:</strong> {status.error}
        </div>
      )}

      {d && (
        <div className={`banner ${d.overall}`} data-testid="overall">
          <StatusBadge status={d.overall} label={OVERALL[d.overall]} />
          <span className="muted">
            MySQL: {d.mysql.ok ? 'kết nối được' : d.mysql.error} · BigQuery: {d.bigquery.ok ? 'kết nối được' : d.bigquery.error}
          </span>
        </div>
      )}

      <main className={status.loading && d ? 'grid dim' : 'grid'}>
        {d && (
          <div className="sources span-2">
            {d.sources.map((s) => (
              <SourceCard key={s.source} s={s} />
            ))}
          </div>
        )}

        <LogTypes data={logTypes} running={jobs.running} onStarted={onStarted} />

        <FirebaseCollections refreshKey={jobs.jobs.length} />

        <SyncPanel available={jobs.available} running={jobs.running} onStarted={onStarted} pushDefault={jobs.pushBigQueryDefault !== false} />

        <Card title="Tiến trình" subtitle="Nhật ký của tác vụ đang chạy hoặc vừa chọn">
          <JobLog job={current} />
        </Card>

        <Schedules available={jobs.available} running={jobs.running} onStarted={onStarted} refreshKey={jobs.jobs.length} pushDefault={jobs.pushBigQueryDefault !== false} />

        <Card className="span-2" title="Lịch sử tác vụ" subtitle="20 tác vụ gần nhất kể từ khi khởi động server">
          {jobs.jobs.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Bắt đầu</th>
                    <th>Tác vụ</th>
                    <th>Tham số</th>
                    <th>Trạng thái</th>
                    <th className="r">Thời gian</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {jobs.jobs.map((j) => (
                    <tr key={j.id}>
                      <td>{fmtDateTime(j.startedAt)}</td>
                      <td>{j.label}</td>
                      <td className="muted">
                        {[
                          j.trigger === 'schedule' ? '⏰ theo lịch' : null,
                          j.mode === 'backfill' ? 'backfill' : 'daily',
                          j.params.from && `${j.params.from} → ${j.params.to}`,
                          j.params.full && 'toàn bộ',
                          j.params.pushBigQuery && '→ BigQuery',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                      <td>
                        <StatusBadge status={JOB_TONE[j.status]} label={JOB_STATUS[j.status]} />
                      </td>
                      <td className="r muted">{duration(j.startedAt, j.finishedAt)}</td>
                      <td className="r">
                        <button type="button" className="link" onClick={() => follow(j.id, true)}>
                          Xem nhật ký
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>Chưa có tác vụ nào.</Empty>
          )}
        </Card>

        {d && (
          <Card
            className="span-2"
            title="So sánh MySQL ↔ BigQuery"
            subtitle={`${summary.ok}/${summary.total} bảng khớp số dòng${
              d.bigquery.lastSyncedAt ? ` · đồng bộ gần nhất ${fmtDateTime(d.bigquery.lastSyncedAt)}` : ''
            } · bảng ops_* thay đổi sau mỗi lần chạy nên lệch nhẹ là bình thường`}
          >
            <div className="table-wrap">
              <table data-testid="tables">
                <thead>
                  <tr>
                    <th>Bảng</th>
                    <th className="r">MySQL</th>
                    <th className="r">BigQuery</th>
                    <th className="r">Chênh lệch</th>
                    <th className="r">Đồng bộ lúc</th>
                    <th>Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {d.tables.map((t) => {
                    const [tone, label] = TABLE_STATE[t.state] || TABLE_STATE.unknown;
                    return (
                      <tr
                        key={t.table}
                        title={
                          t.note ||
                          (t.state === 'stale' ? `MySQL đổi lúc ${t.mysqlChangedAt} UTC, BigQuery mới tới ${t.bigqueryChangedAt} UTC` : '')
                        }
                      >
                        <td className="mono">{t.table}</td>
                        <td className="r">{t.mysqlRows === null ? '—' : fmtInt(t.mysqlRows)}</td>
                        <td className="r">{t.bigqueryRows === null ? '—' : fmtInt(t.bigqueryRows)}</td>
                        <td className="r">{t.difference ? (t.difference > 0 ? '+' : '') + fmtInt(t.difference) : t.difference === 0 ? '0' : '—'}</td>
                        <td className="r muted">{fmtDateTime(t.syncedAt)}</td>
                        <td>
                          <StatusBadge status={tone} label={label} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </main>
    </div>
  );
}
