import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { apiGet, apiSend } from "./lib.js";

// Who is signed in and what they may see. /api/auth/me answers:
//   mode 'open'  : no account yet, the local caller acts as admin (canSetup: create the first admin)
//   mode 'login' : a session cookie is required; user is null until signed in
// domains: data domains this user holds; endpoints: analytics endpoint -> domains that open it.

const AuthContext = createContext(null);

export const DEPT_LABEL = {
  admin: "Quản trị",
  sale: "Kinh doanh",
  inventory: "Kho",
  marketing: "Marketing",
  accounting: "Kế toán",
};

/** Pure: may a holder of `domains` call this endpoint? (mirrors backend policy.canEndpoint) */
export function canEndpoint(endpoints, domains, endpoint) {
  const need = (endpoints || {})[endpoint];
  return Boolean(need && need.some((d) => (domains || []).includes(d)));
}

export function AuthProvider({ children }) {
  const [state, setState] = useState({ loading: true, error: null, me: null });
  const refresh = useCallback(async () => {
    try {
      const me = await apiGet("auth/me");
      setState({ loading: false, error: null, me });
    } catch (err) {
      setState({ loading: false, error: err.message, me: null });
    }
  }, []);
  useEffect(() => {
    refresh();
  }, [refresh]);
  // Any API call answering 401 means the session ended (expired, password changed, account disabled).
  useEffect(() => {
    const on = () => refresh();
    window.addEventListener("dp:unauthorized", on);
    return () => window.removeEventListener("dp:unauthorized", on);
  }, [refresh]);

  const value = useMemo(() => {
    const me = state.me;
    const domains = (me && me.domains) || [];
    const user = (me && me.user) || null;
    return {
      ...state,
      refresh,
      user,
      domains,
      mode: me && me.mode,
      isAdmin: Boolean(user && user.department === "admin"),
      has: (d) => domains.includes(d),
      can: (endpoint) => canEndpoint(me && me.endpoints, domains, endpoint),
      domainCatalog: (me && me.domainCatalog) || [],
      departments: (me && me.departments) || [],
      async login(username, password) {
        await apiSend("POST", "auth/login", { username, password });
        await refresh();
      },
      async setup(payload) {
        await apiSend("POST", "auth/setup", payload);
        await refresh();
      },
      async logout() {
        await apiSend("POST", "auth/logout").catch(() => {});
        await refresh();
      },
    };
  }, [state, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const v = useContext(AuthContext);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}

/** Card body shown where a department has no right to the data. */
export function NoAccess({ what = "dữ liệu này" }) {
  return (
    <div className="empty no-access" data-testid="no-access">
      <span aria-hidden="true">🔒</span> Phòng ban của bạn không được xem {what}
      . Hỏi quản trị viên nếu cần quyền.
    </div>
  );
}

/** Password input with show/hide and a Caps Lock warning (the usual cause of "right password, refused"). */
export function PasswordInput({
  value,
  onChange,
  autoComplete = "current-password",
  placeholder,
  minLength,
  required = true,
  label = "Mật khẩu",
}) {
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);
  const onKey = (e) =>
    setCaps(Boolean(e.getModifierState && e.getModifierState("CapsLock")));
  return (
    <span className="pw-input">
      <span className="pw-row">
        <input
          type={show ? "text" : "password"}
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKey}
          onKeyUp={onKey}
          onBlur={() => setCaps(false)}
          placeholder={placeholder}
          minLength={minLength}
          required={required}
          aria-label={label}
          spellCheck={false}
          autoCapitalize="off"
        />
        <button
          type="button"
          className="pw-eye"
          onClick={() => setShow(!show)}
          aria-label={show ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
          aria-pressed={show}
        >
          {show ? "Ẩn" : "Hiện"}
        </button>
      </span>
      {caps && (
        <span className="caps-warn" role="status">
          ⇪ Caps Lock đang bật
        </span>
      )}
    </span>
  );
}

function ForgotPassword({ initialUsername, onDone, onBack }) {
  const { refresh } = useAuth();
  const [step, setStep] = useState("ask"); // ask -> code
  const [form, setForm] = useState({
    username: initialUsername || "",
    code: "",
    password: "",
    confirm: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [info, setInfo] = useState(null);
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));
  const ask = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await apiSend("POST", "auth/forgot", {
        username: form.username.trim(),
      });
      setInfo(r.message);
      setStep("code");
    } catch (err) {
      setError(err.message);
    }
    setBusy(false);
  };
  const reset = async (e) => {
    e.preventDefault();
    if (form.password !== form.confirm)
      return setError("Hai lần nhập mật khẩu không khớp");
    setBusy(true);
    setError(null);
    try {
      await apiSend("POST", "auth/reset", {
        username: form.username.trim(),
        code: form.code,
        password: form.password,
      });
      onDone();
      await refresh();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <form
      className="card login"
      onSubmit={step === "ask" ? ask : reset}
      aria-label="Quên mật khẩu"
      data-testid="forgot"
    >
      <p className="eyebrow">Data Platform</p>
      <h1>Quên mật khẩu</h1>
      {step === "ask" ? (
        <>
          <p className="sub">
            Nhập tên đăng nhập. Quản trị viên sẽ nhận yêu cầu và đưa bạn một mã
            đặt lại 8 ký tự (dùng được 30 phút).
          </p>
          <label className="field">
            Tên đăng nhập
            <input
              autoComplete="username"
              value={form.username}
              onChange={(e) => set("username")(e.target.value)}
              required
              autoFocus
            />
          </label>
        </>
      ) : (
        <>
          {info && <p className="ok-box">{info}</p>}
          <label className="field">
            Mã đặt lại
            <input
              className="mono code-input"
              value={form.code}
              onChange={(e) => set("code")(e.target.value.toUpperCase())}
              placeholder="ABCD-EFGH"
              autoComplete="one-time-code"
              required
              autoFocus
              maxLength={12}
            />
          </label>
          <label className="field">
            Mật khẩu mới
            <PasswordInput
              value={form.password}
              onChange={set("password")}
              autoComplete="new-password"
              minLength={8}
              label="Mật khẩu mới"
              placeholder="≥ 8 ký tự, có chữ và số"
            />
          </label>
          <label className="field">
            Nhập lại mật khẩu mới
            <PasswordInput
              value={form.confirm}
              onChange={set("confirm")}
              autoComplete="new-password"
              label="Nhập lại mật khẩu mới"
            />
          </label>
        </>
      )}
      {error && (
        <div className="alert" role="alert">
          {error}
        </div>
      )}
      <button type="submit" className="btn primary" disabled={busy}>
        {busy
          ? "Đang gửi…"
          : step === "ask"
            ? "Gửi yêu cầu"
            : "Đặt mật khẩu mới"}
      </button>
      <div className="login-links">
        <button type="button" className="link-btn" onClick={onBack}>
          ← Quay lại đăng nhập
        </button>
        {step === "ask" ? (
          <button
            type="button"
            className="link-btn"
            onClick={() => setStep("code")}
          >
            Tôi đã có mã
          </button>
        ) : (
          <button
            type="button"
            className="link-btn"
            onClick={() => (setStep("ask"), setError(null))}
          >
            Lấy mã mới
          </button>
        )}
      </div>
      <p className="muted small">
        Quản trị viên quên mật khẩu? Trên máy chạy server, mã đặt lại hiện ngay
        trong cửa sổ backend; hoặc chạy{" "}
        <code>npm run reset-password -- admin</code> trong thư mục backend.
      </p>
    </form>
  );
}

export function LoginScreen() {
  const { login } = useAuth();
  const [form, setForm] = useState({ username: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [forgot, setForgot] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(form.username.trim(), form.password);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  if (forgot) {
    return (
      <div className="login-wrap">
        <ForgotPassword
          initialUsername={form.username.trim()}
          onBack={() => setForgot(false)}
          onDone={() => setForgot(false)}
        />
      </div>
    );
  }
  return (
    <div className="login-wrap">
      <form className="card login" onSubmit={submit} aria-label="Đăng nhập">
        <p className="eyebrow">Data Platform</p>
        <h1>Đăng nhập</h1>
        <p className="sub">
          Mỗi phòng ban thấy phần dữ liệu của mình; quản trị viên thấy toàn bộ.
        </p>
        <label className="field">
          Tên đăng nhập
          <input
            autoComplete="username"
            value={form.username}
            onChange={(e) => setForm({ ...form, username: e.target.value })}
            required
            autoFocus
            autoCapitalize="off"
            spellCheck={false}
            placeholder="vd: admin (không phải tên hiển thị)"
          />
        </label>
        <label className="field">
          Mật khẩu
          <PasswordInput
            value={form.password}
            onChange={(v) => setForm({ ...form, password: v })}
          />
        </label>
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "Đang đăng nhập…" : "Đăng nhập"}
        </button>
        <div className="login-links">
          <button
            type="button"
            className="link-btn"
            onClick={() => (setForgot(true), setError(null))}
            data-testid="forgot-link"
          >
            Quên mật khẩu?
          </button>
        </div>
      </form>
    </div>
  );
}

/** Open mode: anyone reaching this server locally is admin until the first account exists. */
export function SetupBanner() {
  const { setup } = useAuth();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    username: "admin",
    displayName: "",
    password: "",
    confirm: "",
  });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (form.password !== form.confirm)
      return setError("Hai lần nhập mật khẩu không khớp");
    setBusy(true);
    setError(null);
    try {
      await setup({
        username: form.username.trim(),
        displayName: form.displayName.trim() || undefined,
        password: form.password,
      });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
    return undefined;
  };
  return (
    <div
      className="setup-banner"
      role="region"
      aria-label="Tạo tài khoản quản trị"
    >
      <div className="setup-row">
        <span>
          <strong>Chưa có tài khoản nào.</strong> Ai mở được trang này đang có
          quyền quản trị. Tạo tài khoản quản trị đầu tiên để bật đăng nhập và
          phân quyền theo phòng ban.
        </span>
        {!open && (
          <button
            type="button"
            className="btn primary"
            onClick={() => setOpen(true)}
          >
            Tạo tài khoản quản trị
          </button>
        )}
      </div>
      {open && (
        <form className="setup-form" onSubmit={submit}>
          <label className="field">
            Tên đăng nhập
            <input
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
              required
              pattern="[A-Za-z0-9._-]{3,32}"
              title="3–32 ký tự: chữ, số, . _ -"
              autoComplete="username"
              autoCapitalize="off"
            />
          </label>
          <label className="field">
            Tên hiển thị
            <input
              value={form.displayName}
              onChange={(e) =>
                setForm({ ...form, displayName: e.target.value })
              }
              placeholder="tuỳ chọn"
            />
          </label>
          <label className="field">
            Mật khẩu
            <PasswordInput
              autoComplete="new-password"
              value={form.password}
              onChange={(v) => setForm({ ...form, password: v })}
              minLength={8}
            />
          </label>
          <label className="field">
            Nhập lại
            <PasswordInput
              autoComplete="new-password"
              value={form.confirm}
              onChange={(v) => setForm({ ...form, confirm: v })}
              label="Nhập lại mật khẩu"
            />
          </label>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Đang tạo…" : "Tạo và đăng nhập"}
          </button>
          <button type="button" className="btn" onClick={() => setOpen(false)}>
            Để sau
          </button>
          {error && (
            <div className="alert" role="alert">
              {error}
            </div>
          )}
          <p className="muted small">
            Mật khẩu ít nhất 8 ký tự, có cả chữ và số. Lần sau đăng nhập bằng{" "}
            <strong>tên đăng nhập</strong> ở ô đầu (chữ thường), không phải tên
            hiển thị.
          </p>
        </form>
      )}
    </div>
  );
}

export function UserMenu() {
  const { user, mode, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState(null);
  const [msg, setMsg] = useState(null);
  if (!user || mode === "open") return null;
  const change = async (e) => {
    e.preventDefault();
    setMsg(null);
    try {
      await apiSend("POST", "auth/password", {
        current: pw.current,
        next: pw.next,
      });
      setMsg({ ok: true, text: "Đã đổi mật khẩu" });
      setPw(null);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  };
  return (
    <div className="user-menu">
      <button
        type="button"
        className="user-chip"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-testid="user-chip"
      >
        <span className="avatar" aria-hidden="true">
          {(user.displayName || user.username).slice(0, 1).toUpperCase()}
        </span>
        <span className="user-name">{user.displayName || user.username}</span>
        <span className={`dept-tag dept-${user.department}`}>
          {DEPT_LABEL[user.department] || user.department}
        </span>
      </button>
      {open && (
        <div className="menu-pop" role="menu">
          <div className="muted small">
            Đăng nhập: <strong>{user.username}</strong>
          </div>
          {pw ? (
            <form onSubmit={change} className="pw-form">
              <input
                type="password"
                placeholder="Mật khẩu hiện tại"
                autoComplete="current-password"
                value={pw.current}
                onChange={(e) => setPw({ ...pw, current: e.target.value })}
                required
              />
              <input
                type="password"
                placeholder="Mật khẩu mới"
                autoComplete="new-password"
                value={pw.next}
                onChange={(e) => setPw({ ...pw, next: e.target.value })}
                required
                minLength={8}
              />
              <button type="submit" className="btn primary">
                Lưu
              </button>
            </form>
          ) : (
            <button
              type="button"
              className="btn"
              onClick={() => setPw({ current: "", next: "" })}
            >
              Đổi mật khẩu
            </button>
          )}
          {msg && (
            <div className={msg.ok ? "ok-text" : "alert"}>{msg.text}</div>
          )}
          <button
            type="button"
            className="btn"
            onClick={logout}
            data-testid="logout"
          >
            Đăng xuất
          </button>
        </div>
      )}
    </div>
  );
}
