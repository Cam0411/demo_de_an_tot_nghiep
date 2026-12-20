import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from './auth.jsx';
import { describeBulk, describeEvent, DOMAIN_INFO } from './events.js';
import { signalLocalChange } from './lib.js';

// One live connection per tab to /api/monitor/stream (Server-Sent Events). The server only sends the
// domains this user's department may see. Each change:
//   - goes into the notification list (bell, unread count),
//   - pops a toast when it matters (new order, payment, stock-out, failed run…),
//   - asks the open page to reload its numbers, at most once every RELOAD_MS.
// The browser reconnects by itself after a drop (the server sends `retry: 5000`).

const LiveContext = createContext(null);
const KEEP = 150;
const RELOAD_MS = 8000;
const TOAST_MS = 6000;

export function LiveProvider({ children }) {
  const { user, mode } = useAuth();
  const [status, setStatus] = useState('off'); // off | connecting | live | error
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [toasts, setToasts] = useState([]);
  const [lastAt, setLastAt] = useState(null);
  const reloadTimer = useRef(null);
  const lastReload = useRef(0);
  const listeners = useRef(new Set());

  const scheduleReload = useCallback(() => {
    if (reloadTimer.current) return;
    const wait = Math.max(0, RELOAD_MS - (Date.now() - lastReload.current));
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = null;
      lastReload.current = Date.now();
      signalLocalChange('live');
    }, wait);
  }, []);

  const push = useCallback(
    (entry) => {
      setItems((xs) => [entry, ...xs].slice(0, KEEP));
      setUnread((n) => n + 1);
      setLastAt(entry.at || new Date().toISOString());
      if (entry.important) {
        const id = `${entry.id}-${Math.random()}`;
        setToasts((ts) => [...ts.slice(-3), { ...entry, toastId: id }]);
        setTimeout(() => setToasts((ts) => ts.filter((t) => t.toastId !== id)), TOAST_MS);
      }
      for (const fn of listeners.current) fn(entry);
      scheduleReload();
    },
    [scheduleReload],
  );

  const signedIn = Boolean(user) || mode === 'open';
  useEffect(() => {
    if (!signedIn || typeof window.EventSource !== 'function') return undefined;
    setStatus('connecting');
    const es = new window.EventSource('/api/monitor/stream', { withCredentials: true });
    es.addEventListener('hello', () => setStatus('live'));
    es.addEventListener('ping', () => setStatus('live'));
    es.addEventListener('change', (m) => {
      try {
        const e = JSON.parse(m.data);
        push({ ...e, ...describeEvent(e) });
      } catch {
        /* ignore a malformed message */
      }
    });
    es.addEventListener('bulk', (m) => {
      try {
        const b = JSON.parse(m.data);
        push({ id: `bulk-${b.lastId}`, at: (b.last && b.last.length && b.last[b.last.length - 1].at) || new Date().toISOString(), domain: 'bulk', bulk: b, ...describeBulk(b) });
      } catch {
        /* ignore */
      }
    });
    es.onerror = () => setStatus(es.readyState === 2 ? 'error' : 'connecting');
    return () => {
      es.close();
      setStatus('off');
    };
  }, [signedIn, user && user.id, push]);

  useEffect(() => () => clearTimeout(reloadTimer.current), []);

  const value = useMemo(
    () => ({
      status,
      items,
      unread,
      lastAt,
      toasts,
      markRead: () => setUnread(0),
      clear: () => {
        setItems([]);
        setUnread(0);
      },
      dismiss: (toastId) => setToasts((ts) => ts.filter((t) => t.toastId !== toastId)),
      /** Pages that want every event (the monitor page) subscribe here. */
      subscribe(fn) {
        listeners.current.add(fn);
        return () => listeners.current.delete(fn);
      },
    }),
    [status, items, unread, lastAt, toasts],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive() {
  return useContext(LiveContext) || { status: 'off', items: [], unread: 0, toasts: [], markRead() {}, clear() {}, dismiss() {}, subscribe: () => () => {} };
}

const STATUS_TEXT = { live: 'Đang nhận thay đổi trực tiếp', connecting: 'Đang kết nối luồng thay đổi…', error: 'Mất kết nối luồng thay đổi', off: 'Không theo dõi' };
const fmtClock = (iso) =>
  iso ? new Date(iso).toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

export function LiveDot() {
  const { status } = useLive();
  return (
    <span className={`live-dot ${status}`} title={STATUS_TEXT[status]} data-testid="live-status" data-status={status}>
      <span className="dot" aria-hidden="true" />
      <span className="sr-only">{STATUS_TEXT[status]}</span>
    </span>
  );
}

export function EventLine({ e }) {
  const d = DOMAIN_INFO[e.domain];
  return (
    <li className={`event-line tone-${e.tone}`}>
      <span className={`event-icon ${e.tone}`} aria-hidden="true">
        {{ good: '✓', warning: '!', critical: '×' }[e.tone] || '•'}
      </span>
      <span className="event-body">
        <span className="event-title">{e.title}</span>
        {e.detail && <span className="event-detail muted">{e.detail}</span>}
      </span>
      <span className="event-meta">
        {d && <span className={`domain-tag ${e.domain}`}>{d.label}</span>}
        <time className="muted">{fmtClock(e.at)}</time>
      </span>
    </li>
  );
}

export function NotificationBell() {
  const { items, unread, markRead, clear, status } = useLive();
  const [open, setOpen] = useState(false);
  const toggle = () => {
    setOpen(!open);
    if (!open) markRead();
  };
  return (
    <div className="bell-wrap">
      <button type="button" className="bell" onClick={toggle} aria-expanded={open} aria-label={`Thông báo, ${unread} chưa đọc`} data-testid="bell">
        <span aria-hidden="true">🔔</span>
        {unread > 0 && (
          <span className="badge-count" data-testid="unread">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div className="menu-pop notif-pop" role="dialog" aria-label="Thông báo">
          <div className="notif-head">
            <strong>Thay đổi dữ liệu</strong>
            <span className="muted small">{STATUS_TEXT[status]}</span>
          </div>
          {items.length ? (
            <ul className="event-list">
              {items.slice(0, 30).map((e) => (
                <EventLine key={e.id} e={e} />
              ))}
            </ul>
          ) : (
            <div className="empty">Chưa có thay đổi nào từ khi mở trang.</div>
          )}
          <div className="notif-foot">
            <a href="#/monitor" onClick={() => setOpen(false)}>
              Mở trang Giám sát →
            </a>
            {items.length > 0 && (
              <button type="button" className="btn small" onClick={clear}>
                Xoá danh sách
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function Toasts() {
  const { toasts, dismiss } = useLive();
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.toastId} className={`toast tone-${t.tone}`} role="status">
          <ul className="event-list">
            <EventLine e={t} />
          </ul>
          <button type="button" className="toast-x" aria-label="Đóng" onClick={() => dismiss(t.toastId)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
