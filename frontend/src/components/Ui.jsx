export function Card({ title, subtitle, children, actions, className = '' }) {
  return (
    <section className={`card ${className}`}>
      <header className="card-head">
        <div>
          <h2>{title}</h2>
          {subtitle && <p className="sub">{subtitle}</p>}
        </div>
        {actions}
      </header>
      {children}
    </section>
  );
}

export function Empty({ children = 'Chưa có dữ liệu trong khoảng ngày này.' }) {
  return <div className="empty">{children}</div>;
}

const ICON = { ok: '✓', good: '✓', warn: '!', warning: '!', error: '×', critical: '×', running: '…', neutral: '•' };
const TONE = { ok: 'good', warn: 'warning', error: 'critical', running: 'neutral' };

/** Status colour always comes with an icon and a text label, never colour alone. */
export function StatusBadge({ status, label }) {
  const tone = TONE[status] || status;
  return (
    <span className="status-badge">
      <span className={`status-icon ${tone}`} aria-hidden="true">
        {ICON[status] || ICON[tone] || '•'}
      </span>
      <span>{label}</span>
    </span>
  );
}
