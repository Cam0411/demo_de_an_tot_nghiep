import { useEffect, useState } from 'react';
import { AuthProvider, LoginScreen, SetupBanner, useAuth, UserMenu } from './auth.jsx';
import { getThemePref, setThemePref } from './lib.js';
import { LiveDot, LiveProvider, NotificationBell, Toasts } from './live.jsx';
import Access from './pages/Access.jsx';
import Admin from './pages/Admin.jsx';
import Commerce from './pages/Commerce.jsx';
import Inventory from './pages/Inventory.jsx';
import Monitor from './pages/Monitor.jsx';
import Overview from './pages/Overview.jsx';

// Pages chosen by the URL hash so each has a stable link. `show` decides who sees the page in the nav;
// the backend enforces the same rules on every request, this only hides what would answer 403.
const PAGES = [
  { hash: '#/', label: 'Tổng quan', Component: Overview, show: (a) => a.can('daily') || a.can('orders/overview') || a.can('payments') },
  { hash: '#/commerce', label: 'Chỉ số TMĐT', Component: Commerce, show: (a) => a.can('commerce') },
  { hash: '#/inventory', label: 'Tồn kho', Component: Inventory, show: (a) => a.can('inventory') },
  { hash: '#/monitor', label: 'Giám sát', Component: Monitor, show: () => true },
  { hash: '#/admin', label: 'Quản trị dữ liệu', Component: Admin, show: (a) => a.isAdmin },
  { hash: '#/access', label: 'Phân quyền', Component: Access, show: (a) => a.isAdmin },
];

const THEMES = [
  ['auto', 'Tự động', 'Theo cài đặt máy'],
  ['light', '☀ Sáng', 'Giao diện sáng'],
  ['dark', '☾ Tối', 'Giao diện tối'],
];

function ThemeToggle() {
  const [pref, setPref] = useState(getThemePref);
  const choose = (k) => {
    setThemePref(k);
    setPref(k);
  };
  return (
    <div className="theme-toggle" role="group" aria-label="Giao diện">
      {THEMES.map(([k, label, title]) => (
        <button key={k} type="button" className={pref === k ? 'on' : ''} aria-pressed={pref === k} title={title} onClick={() => choose(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function useHash() {
  const [hash, setHash] = useState(() => window.location.hash || '#/');
  useEffect(() => {
    const on = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

function Shell() {
  const auth = useAuth();
  const hash = useHash();
  if (auth.loading) return <div className="empty big">Đang tải…</div>;
  if (auth.error && !auth.me)
    return (
      <div className="page">
        <div className="alert" role="alert">
          <strong>Không kết nối được server API:</strong> {auth.error}. Kiểm tra <code>cd backend &amp;&amp; npm start</code>.
        </div>
      </div>
    );
  if (auth.mode === 'login' && !auth.user) return <LoginScreen />;

  const visible = PAGES.filter((p) => p.show(auth));
  const page = visible.find((p) => p.hash === hash) || visible[0];
  const { Component } = page;
  return (
    <LiveProvider>
      <div className="page">
        {auth.mode === 'open' && auth.me && auth.me.canSetup && <SetupBanner />}
        <nav className="nav" aria-label="Trang">
          <span className="brand">Data Platform</span>
          {visible.map((p) => (
            <a key={p.hash} href={p.hash} className={p === page ? 'on' : ''} aria-current={p === page ? 'page' : undefined}>
              {p.label}
            </a>
          ))}
          <span className="nav-spacer" />
          <LiveDot />
          <NotificationBell />
          <ThemeToggle />
          <UserMenu />
        </nav>
        <Component key={page.hash} />
        <Toasts />
      </div>
    </LiveProvider>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}
