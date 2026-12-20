import { useCallback, useEffect, useState } from "react";
import { Card, Empty, StatusBadge } from "../components/Ui.jsx";
import { DEPT_LABEL, PasswordInput, useAuth } from "../auth.jsx";
import { apiGet, apiSend, fmtDateTime } from "../lib.js";
import { AuditTable } from "./Monitor.jsx";

// "Phân quyền" (admin only): accounts, which data each department sees, and the audit log.
// The backend enforces all of it; this page only edits it.

const EMPTY = {
  username: "",
  displayName: "",
  department: "sale",
  password: "",
};

function useAccess() {
  const [state, setState] = useState({
    loading: true,
    error: null,
    users: [],
    rules: {},
    departments: [],
    domains: [],
    endpoints: {},
    audit: [],
    resets: [],
  });
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const [users, r, audit, resets] = await Promise.all([
        apiGet("access/users"),
        apiGet("access/rules"),
        apiGet("access/audit", { limit: 100 }),
        apiGet("access/resets").catch(() => []), // older database without migration 010: no requests panel content
      ]);
      setState({
        loading: false,
        error: null,
        users,
        rules: r.rules,
        departments: r.departments,
        domains: r.domains,
        endpoints: r.endpoints,
        audit,
        resets,
      });
    } catch (err) {
      setState((s) => ({ ...s, loading: false, error: err.message }));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return { ...state, reload: load };
}

/** Make a one-time reset code for an account and show it once, for the admin to pass on. */
function useResetCode(onSaved) {
  const [issued, setIssued] = useState(null);
  const [err, setErr] = useState(null);
  const issue = async (id) => {
    setErr(null);
    try {
      setIssued(await apiSend("POST", `access/users/${id}/reset-code`));
      if (onSaved) onSaved();
    } catch (e) {
      setErr(e.message);
    }
  };
  return { issued, err, issue, clear: () => setIssued(null) };
}

function CodeBox({ issued, onClose }) {
  const [copied, setCopied] = useState(false);
  if (!issued) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(issued.code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="code-box" role="status" data-testid="reset-code">
      <span>
        Mã đặt lại cho <strong>@{issued.username}</strong>:
      </span>
      <code className="code-big">{issued.code}</code>
      <button type="button" className="btn small" onClick={copy}>
        {copied ? "Đã chép" : "Chép"}
      </button>
      <span className="muted small">
        Đưa mã này cho người đó (dùng 1 lần, hết hạn sau {issued.minutes} phút).
        Họ bấm “Quên mật khẩu” → “Tôi đã có mã”.
      </span>
      <button type="button" className="link-btn" onClick={onClose}>
        Đóng
      </button>
    </div>
  );
}

function UserRow({ u, departments, me, onSaved }) {
  const [edit, setEdit] = useState(null);
  const [msg, setMsg] = useState(null);
  const reset = useResetCode();
  const save = async (patch) => {
    setMsg(null);
    try {
      await apiSend("PUT", `access/users/${u.id}`, patch);
      setEdit(null);
      onSaved();
    } catch (err) {
      setMsg(err.message);
    }
  };
  return (
    <tr className={u.isActive ? "" : "row-off"}>
      <td>
        <strong>{u.displayName}</strong>{" "}
        <span className="muted mono">@{u.username}</span>
        {me && me.id === u.id && <span className="muted"> (bạn)</span>}
      </td>
      <td>
        {edit ? (
          <select
            value={edit.department}
            onChange={(e) => setEdit({ ...edit, department: e.target.value })}
            aria-label="Phòng ban"
          >
            {departments.map((d) => (
              <option key={d.code} value={d.code}>
                {d.label}
              </option>
            ))}
          </select>
        ) : (
          <span className={`dept-tag dept-${u.department}`}>
            {DEPT_LABEL[u.department] || u.department}
          </span>
        )}
      </td>
      <td>
        <StatusBadge
          status={u.isActive ? "ok" : "neutral"}
          label={u.isActive ? "Hoạt động" : "Đã khoá"}
        />
      </td>
      <td className="nowrap muted">
        {u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : "chưa đăng nhập"}
      </td>
      <td className="actions-cell">
        {edit ? (
          <>
            <PasswordInput
              placeholder="Mật khẩu mới (bỏ trống = giữ)"
              value={edit.password}
              onChange={(v) => setEdit({ ...edit, password: v })}
              autoComplete="new-password"
              required={false}
              label="Mật khẩu mới"
            />
            <button
              type="button"
              className="btn primary small"
              onClick={() =>
                save({
                  ...(edit.department !== u.department
                    ? { department: edit.department }
                    : {}),
                  ...(edit.password ? { password: edit.password } : {}),
                })
              }
            >
              Lưu
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => setEdit(null)}
            >
              Huỷ
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn small"
              onClick={() =>
                setEdit({ department: u.department, password: "" })
              }
            >
              Sửa
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => save({ isActive: !u.isActive })}
            >
              {u.isActive ? "Khoá" : "Mở khoá"}
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => reset.issue(u.id)}
              title="Tạo mã để người này tự đặt mật khẩu mới"
            >
              Mã đặt lại
            </button>
          </>
        )}
        {msg && <div className="alert small">{msg}</div>}
        {reset.err && <div className="alert small">{reset.err}</div>}
        <CodeBox issued={reset.issued} onClose={reset.clear} />
      </td>
    </tr>
  );
}

function ResetRequests({ resets, onSaved }) {
  const reset = useResetCode(onSaved);
  return (
    <>
      <CodeBox issued={reset.issued} onClose={reset.clear} />
      {reset.err && <div className="alert small">{reset.err}</div>}
      {!resets.length ? (
        !reset.issued && <Empty>Không có yêu cầu nào đang chờ.</Empty>
      ) : (
        <div className="table-wrap">
          <table data-testid="reset-requests">
            <thead>
              <tr>
                <th>Người dùng</th>
                <th>Gửi lúc</th>
                <th>Hết hạn</th>
                <th>IP</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {resets.map((r) => (
                <tr key={r.id}>
                  <td>
                    <strong>{r.displayName}</strong>{" "}
                    <span className="muted mono">@{r.username}</span>{" "}
                    <span className={`dept-tag dept-${r.department}`}>
                      {DEPT_LABEL[r.department] || r.department}
                    </span>
                  </td>
                  <td className="nowrap muted">{fmtDateTime(r.createdAt)}</td>
                  <td className="nowrap muted">{fmtDateTime(r.expiresAt)}</td>
                  <td className="mono muted">{r.ip || "—"}</td>
                  <td className="actions-cell">
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => reset.issue(r.userId)}
                    >
                      Tạo mã & đưa cho họ
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function NewUser({ departments, onSaved }) {
  const [form, setForm] = useState(EMPTY);
  const [msg, setMsg] = useState(null);
  const submit = async (e) => {
    e.preventDefault();
    setMsg(null);
    try {
      await apiSend("POST", "access/users", {
        ...form,
        username: form.username.trim(),
        displayName: form.displayName.trim() || undefined,
      });
      setForm(EMPTY);
      setMsg({ ok: true, text: "Đã tạo tài khoản" });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  };
  return (
    <form
      className="inline-form"
      onSubmit={submit}
      aria-label="Tạo tài khoản"
      data-testid="new-user"
    >
      <input
        placeholder="Tên đăng nhập"
        value={form.username}
        onChange={(e) => setForm({ ...form, username: e.target.value })}
        required
        pattern="[A-Za-z0-9._-]{3,32}"
        title="3–32 ký tự: chữ, số, . _ -"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        name="new-account-username"
      />
      <input
        placeholder="Tên hiển thị"
        value={form.displayName}
        onChange={(e) => setForm({ ...form, displayName: e.target.value })}
      />
      <select
        value={form.department}
        onChange={(e) => setForm({ ...form, department: e.target.value })}
        aria-label="Phòng ban"
      >
        {departments.map((d) => (
          <option key={d.code} value={d.code}>
            {d.label}
          </option>
        ))}
      </select>
      <PasswordInput
        placeholder="Mật khẩu (≥ 8, chữ + số)"
        value={form.password}
        onChange={(v) => setForm({ ...form, password: v })}
        minLength={8}
        autoComplete="new-password"
        label="Mật khẩu tài khoản mới"
      />
      <button type="submit" className="btn primary">
        + Tạo tài khoản
      </button>
      {msg && (
        <span className={msg.ok ? "ok-text" : "alert small"}>{msg.text}</span>
      )}
    </form>
  );
}

function RuleMatrix({ rules, departments, domains, endpoints, onSaved }) {
  const [draft, setDraft] = useState(rules);
  const [msg, setMsg] = useState(null);
  useEffect(() => setDraft(rules), [rules]);
  const depts = departments.filter((d) => d.code !== "admin");
  const toggle = (dept, dom) => {
    const cur = new Set(draft[dept] || []);
    if (cur.has(dom)) cur.delete(dom);
    else cur.add(dom);
    setDraft({ ...draft, [dept]: [...cur] });
  };
  const dirty =
    JSON.stringify(depts.map((d) => [...(draft[d.code] || [])].sort())) !==
    JSON.stringify(depts.map((d) => [...(rules[d.code] || [])].sort()));
  const save = async () => {
    setMsg(null);
    try {
      await apiSend("PUT", "access/rules", { rules: draft });
      setMsg({
        ok: true,
        text: "Đã lưu. Áp dụng ngay cho lần tải tiếp theo của mỗi người.",
      });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  };
  const pagesFor = (dom) =>
    Object.entries(endpoints)
      .filter(([, ds]) => ds.includes(dom))
      .map(([ep]) => ep)
      .join(", ");
  return (
    <>
      <div className="table-wrap">
        <table className="rule-matrix" data-testid="rule-matrix">
          <thead>
            <tr>
              <th>Nhóm dữ liệu</th>
              <th className="c">Quản trị</th>
              {depts.map((d) => (
                <th key={d.code} className="c">
                  {d.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {domains.map((dom) => (
              <tr key={dom.code}>
                <th scope="row" title={`API: ${pagesFor(dom.code)}`}>
                  <span className={`domain-tag ${dom.code}`}>{dom.label}</span>
                  <div className="muted small">{dom.description}</div>
                </th>
                <td className="c">
                  <span className="lock" title="Quản trị luôn thấy toàn bộ">
                    ✓
                  </span>
                </td>
                {depts.map((d) => {
                  const on = (draft[d.code] || []).includes(dom.code);
                  return (
                    <td key={d.code} className="c">
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() => toggle(d.code, dom.code)}
                          aria-label={`${d.label} xem ${dom.label}`}
                        />
                      </label>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="form-foot">
        <button
          type="button"
          className="btn primary"
          disabled={!dirty}
          onClick={save}
        >
          Lưu quyền
        </button>
        <button
          type="button"
          className="btn"
          disabled={!dirty}
          onClick={() => setDraft(rules)}
        >
          Bỏ thay đổi
        </button>
        {msg && (
          <span className={msg.ok ? "ok-text" : "alert small"}>{msg.text}</span>
        )}
      </div>
      <p className="muted small">
        Trang và biểu đồ trộn nhiều nhóm (Tổng quan, Chỉ số TMĐT) chỉ hiện phần
        thuộc nhóm được tick; phần còn lại hiện “Không có quyền”. Thông báo trực
        tiếp cũng lọc theo các nhóm này.
      </p>
    </>
  );
}

export default function Access() {
  const { user } = useAuth();
  const {
    loading,
    error,
    users,
    rules,
    departments,
    domains,
    endpoints,
    audit,
    resets,
    reload,
  } = useAccess();
  const [actionFilter, setActionFilter] = useState("");
  const shownAudit = actionFilter
    ? audit.filter(
        (a) =>
          a.action === actionFilter ||
          (actionFilter === "admin_" && a.action.startsWith("admin_")),
      )
    : audit;
  return (
    <div>
      <header className="hero">
        <div>
          <p className="eyebrow">Tài khoản · phòng ban · nhật ký</p>
          <h1>Phân quyền</h1>
          <p className="sub">
            Bốn phòng ban (Kinh doanh, Kho, Marketing, Kế toán) chỉ thấy nhóm dữ
            liệu được cấp; quản trị viên thấy toàn bộ
          </p>
        </div>
        <div className="filters">
          <button
            type="button"
            className="chip"
            onClick={reload}
            disabled={loading}
          >
            {loading ? "Đang tải…" : "↻ Tải lại"}
          </button>
        </div>
      </header>
      {error && (
        <div className="alert" role="alert">
          {error}
        </div>
      )}
      <main className={loading ? "grid dim" : "grid"} data-testid="access">
        <Card
          className="span-2"
          title="Tài khoản"
          subtitle="Khoá tài khoản, đổi phòng ban hoặc đặt lại mật khẩu sẽ đăng xuất người đó ngay"
        >
          <NewUser departments={departments} onSaved={reload} />
          {users.length ? (
            <div className="table-wrap">
              <table data-testid="users-table">
                <thead>
                  <tr>
                    <th>Người dùng</th>
                    <th>Phòng ban</th>
                    <th>Trạng thái</th>
                    <th>Đăng nhập gần nhất</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <UserRow
                      key={u.id}
                      u={u}
                      departments={departments}
                      me={user}
                      onSaved={reload}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>Chưa có tài khoản.</Empty>
          )}
        </Card>
        <Card
          className="span-2"
          title={`Yêu cầu quên mật khẩu${resets.length ? ` (${resets.length})` : ""}`}
          subtitle="Người dùng bấm “Quên mật khẩu” ở trang đăng nhập. Tạo mã rồi gửi riêng cho họ (Zalo, gặp trực tiếp); mã cũ hết hiệu lực"
        >
          <ResetRequests resets={resets} onSaved={reload} />
        </Card>
        <Card
          className="span-2"
          title="Quyền xem dữ liệu theo phòng ban"
          subtitle="Tick = phòng ban được xem nhóm dữ liệu đó"
        >
          {domains.length ? (
            <RuleMatrix
              rules={rules}
              departments={departments}
              domains={domains}
              endpoints={endpoints}
              onSaved={reload}
            />
          ) : (
            <Empty />
          )}
        </Card>
        <Card
          className="span-2"
          title="Nhật ký"
          subtitle="Đăng nhập, bị chặn, thay đổi tài khoản / quyền và mọi thao tác ở trang Quản trị dữ liệu"
          actions={
            <select
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              aria-label="Lọc hành động"
            >
              <option value="">Mọi hành động</option>
              <option value="login">Đăng nhập</option>
              <option value="login_failed">Đăng nhập sai</option>
              <option value="access_denied">Bị chặn truy cập</option>
              <option value="user_create">Tạo tài khoản</option>
              <option value="user_update">Sửa tài khoản</option>
              <option value="password_reset_request">
                Yêu cầu quên mật khẩu
              </option>
              <option value="password_reset">Đặt lại mật khẩu bằng mã</option>
              <option value="rules_update">Đổi quyền</option>
              <option value="admin_">Quản trị dữ liệu</option>
            </select>
          }
        >
          <AuditTable rows={shownAudit} />
        </Card>
      </main>
    </div>
  );
}
