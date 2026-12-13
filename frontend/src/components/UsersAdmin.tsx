import RegistrationPolicy from "./RegistrationPolicy";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { AdminUser, api, SelfHostSettings, SignupInvite } from "../api";
import { confirmDialog } from "./Dialog";
import { formatBytes, formatDateTime } from "../format";
import { localized, tk, tr } from "../i18n";
import HelpLink from "./HelpLink";
import { workspaceEntryLink } from "../qr";
import { QrCodeCard } from "./QrCode";
import "./OnboardingGuide.css";

const INVITE_HOURS: [number, string][] = localized([
  [1, tk("1 小时")],
  [24, tk("24 小时")],
  [168, tk("7 天")],
  [720, tk("30 天")],
]);

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,49}$/;

function bytesToMbInput(bytes: number | null): string {
  if (bytes == null) return "";
  if (bytes === 0) return "0";
  const mb = bytes / (1024 * 1024);
  return String(Number(mb.toFixed(4)));
}

function parseQuotaInput(raw: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const mb = Number(trimmed);
  if (!Number.isFinite(mb) || mb < 0 || mb > 1e9) return { ok: false };
  return { ok: true, value: Math.round(mb * 1024 * 1024) };
}

export default function UsersAdmin({ currentUserId }: { currentUserId: number | null }) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [invites, setInvites] = useState<SignupInvite[]>([]);
  const [selfHost, setSelfHost] = useState<SelfHostSettings | null>(null);
  const [defUserQuotaMb, setDefUserQuotaMb] = useState("");
  const [defSpaceQuotaMb, setDefSpaceQuotaMb] = useState("");
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Create invite state
  const [hours, setHours] = useState<number>(24);
  const [maxUses, setMaxUses] = useState<number>(1);
  const [note, setNote] = useState("");
  const [defaultQuotaMb, setDefaultQuotaMb] = useState("");
  const [createdInvite, setCreatedInvite] = useState<SignupInvite | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyFailedId, setCopyFailedId] = useState<string | null>(null);
  const [invBusy, setInvBusy] = useState(false);

  // Direct create user state
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"user" | "admin">("user");
  const [newQuotaMb, setNewQuotaMb] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  // Per-user inline edit state (password reset / quota edit)
  const [editId, setEditId] = useState<number | null>(null);
  const [editQuotaMb, setEditQuotaMb] = useState("");
  const [editQuotaInitial, setEditQuotaInitial] = useState("");
  const [editPassword, setEditPassword] = useState("");
  const [editBusy, setEditBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const [uRes, iRes, shRes] = await Promise.all([
        api<{ items: AdminUser[] }>("GET", "/api/admin/users"),
        api<{ items: SignupInvite[] }>("GET", "/api/admin/signup-invites"),
        api<SelfHostSettings>("GET", "/api/admin/self-host-settings").catch(() => null),
      ]);
      setUsers(uRes.items);
      setInvites(iRes.items);
      if (shRes) {
        setSelfHost(shRes);
        setDefUserQuotaMb(bytesToMbInput(shRes.default_user_quota_bytes));
        setDefSpaceQuotaMb(bytesToMbInput(shRes.default_space_quota_bytes));
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function createInvite(e: FormEvent) {
    e.preventDefault();
    const parsed = parseQuotaInput(defaultQuotaMb);
    if (!parsed.ok) {
      setErr(tr("配额必须是非负数字（单位 MB），留空则使用注册时的新用户默认配额。"));
      return;
    }
    setInvBusy(true);
    setErr("");
    setNotice("");
    try {
      const r = await api<SignupInvite>("POST", "/api/admin/signup-invites", {
        hours,
        max_uses: maxUses,
        note: note.trim() || null,
        default_quota_bytes: parsed.value,
      });
      setCreatedInvite(r.url ? { ...r, url: workspaceEntryLink(r.url) } : r);
      setNote("");
      setDefaultQuotaMb("");
      await load();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setInvBusy(false);
    }
  }

  async function revokeInvite(inv: SignupInvite) {
    const key = `revoke:${inv.id}`;
    if (busyKey === key) return;
    setBusyKey(key);
    setErr("");
    try {
      await api("DELETE", `/api/admin/signup-invites/${inv.id}`);
      setCreatedInvite((cur) => (cur?.id === inv.id ? null : cur));
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  }

  async function copyUrl(text: string, id: string) {
    setCopyFailedId(null);
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
    } else {
      setCopyFailedId(id);
    }
  }

  async function createUser(e: FormEvent) {
    e.preventDefault();
    const cleanName = newUsername.trim();
    if (!USERNAME_RE.test(cleanName)) {
      setErr(tr("用户名需为 2–50 位字母、数字、点、下划线或连字符，且以字母或数字开头。"));
      return;
    }
    const parsed = parseQuotaInput(newQuotaMb);
    if (!parsed.ok) {
      setErr(tr("配额必须是非负数字（单位 MB），留空则使用全局默认配额。"));
      return;
    }
    setCreateBusy(true);
    setErr("");
    setNotice("");
    try {
      const u = await api<AdminUser>("POST", "/api/admin/users", {
        username: cleanName,
        password: newPassword,
        role: newRole,
        storage_quota_bytes: parsed.value,
      });
      setNotice(tr("已创建用户 {username}（工作区：{schema}）", { username: u.username, schema: u.tenant_schema }));
      setNewUsername("");
      setNewPassword("");
      setNewRole("user");
      setNewQuotaMb("");
      await load();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setCreateBusy(false);
    }
  }

  async function toggleDisable(u: AdminUser) {
    const key = `disable:${u.id}`;
    if (busyKey === key) return;
    const nextDisabled = !u.disabled;
    if (
      nextDisabled &&
      !(await confirmDialog({
        title: tr("停用账号「{username}」？", { username: u.username }),
        body: <p>{tr("停用后，该用户的网页会话、所有智能体令牌和下载链接将立即失效，但其独立工作区数据会保留。")}</p>,
        confirmLabel: tr("停用账号"),
        danger: true,
      }))
    ) {
      return;
    }
    setBusyKey(key);
    setErr("");
    setNotice("");
    try {
      await api<AdminUser>("PUT", `/api/admin/users/${u.id}`, { disabled: nextDisabled });
      setNotice(nextDisabled ? tr("已停用 {username}", { username: u.username }) : tr("已重新启用 {username}", { username: u.username }));
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  }

  async function toggleRole(u: AdminUser) {
    const key = `role:${u.id}`;
    if (busyKey === key) return;
    const nextRole = u.role === "admin" ? "user" : "admin";
    if (
      !(await confirmDialog({
        title: nextRole === "admin" ? tr("将「{username}」设为管理员？", { username: u.username }) : tr("取消「{username}」的管理员权限？", { username: u.username }),
        body: (
          <p>
            {nextRole === "admin"
              ? tr("管理员可以管理所有用户账号、注册邀请、暂存配置、IM 接入和系统状态。")
              : tr("取消后，该用户只能访问自己的独立工作区。")}
          </p>
        ),
        confirmLabel: tr("确认更改"),
      }))
    ) {
      return;
    }
    setBusyKey(key);
    setErr("");
    try {
      await api<AdminUser>("PUT", `/api/admin/users/${u.id}`, { role: nextRole });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  }

  async function saveEdit(u: AdminUser) {
    setEditBusy(true);
    setErr("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {};
      // Only send quota changes when the admin actually edited the quota input (prevents rounding surprises on password-only resets).
      if (editQuotaMb.trim() !== editQuotaInitial.trim()) {
        const parsed = parseQuotaInput(editQuotaMb);
        if (!parsed.ok) {
          setErr(tr("配额必须是非负数字（单位 MB），留空则使用全局默认配额。"));
          setEditBusy(false);
          return;
        }
        if (parsed.value === null) payload.clear_quota = true;
        else payload.storage_quota_bytes = parsed.value;
      }
      if (editPassword) {
        if (editPassword.length < 10 || editPassword.length > 500) {
          setErr(tr("新密码长度至少 10 位。"));
          setEditBusy(false);
          return;
        }
        payload.new_password = editPassword;
      }
      if (Object.keys(payload).length === 0) {
        setEditId(null);
        setEditBusy(false);
        return;
      }
      await api<AdminUser>("PUT", `/api/admin/users/${u.id}`, payload);
      setNotice(tr("已更新用户 {username}", { username: u.username }));
      setEditId(null);
      setEditPassword("");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setEditBusy(false);
    }
  }

  const inviteStateLabel = (s: SignupInvite["state"]) =>
    s === "open" ? tr("有效") : s === "used" ? tr("已用完") : s === "expired" ? tr("已过期") : tr("已撤销");

  async function saveDefaultQuotas(e: FormEvent) {
    e.preventDefault();
    const uParsed = parseQuotaInput(defUserQuotaMb.trim() || "0");
    const sParsed = parseQuotaInput(defSpaceQuotaMb.trim() || "0");
    if (!uParsed.ok || !sParsed.ok || uParsed.value === null || sParsed.value === null) {
      setErr(tr("默认配额必须为非负数字（单位 MB，0 表示不限）。"));
      return;
    }
    setSavingDefaults(true);
    setErr("");
    setNotice("");
    try {
      const updated = await api<SelfHostSettings>("PUT", "/api/admin/self-host-settings", {
        default_user_quota_bytes: uParsed.value,
        default_space_quota_bytes: sParsed.value,
      });
      setSelfHost(updated);
      setDefUserQuotaMb(bytesToMbInput(updated.default_user_quota_bytes));
      setDefSpaceQuotaMb(bytesToMbInput(updated.default_space_quota_bytes));
      setNotice(tr("已保存默认配额设置（立即对后续新受邀用户与新建共享空间生效）。"));
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setSavingDefaults(false);
    }
  }

  return (
    <div className="users-admin">
      <header className="settings-page-head">
        <div className="settings-head-title">
          <h3>{tr("用户管理与注册邀请")}</h3>
          <HelpLink topic="admin" anchor="users" label={tr("多用户隔离说明")} />
        </div>
      </header>

      {err && <div className="notice error-text small" role="alert">{err}</div>}
      {notice && <div className="notice small" role="status">{notice}</div>}

      <RegistrationPolicy />

      {selfHost && (
        <>
          <h4 className="settings-group-title">{tr("自部署入口、Google 登录与默认空间限额")}</h4>
          <section className="self-host-card">
            <div className="self-host-grid">
              <div className="self-host-kv">
                <div className="self-host-kv-head">
                  <strong>{tr("外部访问地址（PUBLIC_BASE_URL）")}</strong>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => copyUrl(selfHost.public_base_url, "sh-base")}
                  >
                    {copiedId === "sh-base" ? tr("已复制") : tr("复制")}
                  </button>
                </div>
                <span className="mono small">{selfHost.public_base_url}</span>
                <span className="muted small">
                  {tr("修改地址或端口请运行 ./scripts/setup.sh 或编辑 .env 中的 PUBLIC_BASE_URL / CONVAULT_PORT。")}
                </span>
              </div>

              <div className="self-host-kv">
                <div className="self-host-kv-head">
                  <strong>{tr("Google 登录（OAuth 2.0）")}</strong>
                  <span className={`tag ${selfHost.google_oauth.enabled ? "ok" : ""}`}>
                    {selfHost.google_oauth.enabled ? tr("已启用") : tr("未配置")}
                  </span>
                </div>
                <span className="muted small">{tr("Google Cloud Console 必填回调地址：")}</span>
                <div className="self-host-kv-head">
                  <span className="mono small" style={{ overflowWrap: "anywhere" }}>
                    {selfHost.google_oauth.callback_url}
                  </span>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => copyUrl(selfHost.google_oauth.callback_url, "sh-gcb")}
                  >
                    {copiedId === "sh-gcb" ? tr("已复制") : tr("复制回调")}
                  </button>
                </div>
                {!selfHost.google_oauth.enabled && (
                  <span className="muted small">
                    {tr("在 .env 中填入 GOOGLE_CLIENT_ID 与 GOOGLE_CLIENT_SECRET 后重启 app 即可开启。")}
                  </span>
                )}
              </div>
            </div>

            <form onSubmit={saveDefaultQuotas} className="narrow-form users-form">
              <div className="users-form-row">
                <label>
                  {tr("受邀新用户默认限额（MB，0 = 不限）")}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={defUserQuotaMb}
                    onChange={(e) => setDefUserQuotaMb(e.target.value)}
                    style={{ width: 170 }}
                  />
                </label>
                <label>
                  {tr("新建共享空间默认限额（MB，0 = 不限）")}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={defSpaceQuotaMb}
                    onChange={(e) => setDefSpaceQuotaMb(e.target.value)}
                    style={{ width: 180 }}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 10, alignItems: "center" }}>
                <button type="submit" className="btn primary small" disabled={savingDefaults}>
                  {savingDefaults ? tr("保存中…") : tr("保存默认限额")}
                </button>
                <span className="muted small">
                  {tr("管理员个人空间默认不限额；修改后无需重启容器立即生效。")}
                </span>
              </div>
            </form>
          </section>
        </>
      )}

      <h4 className="settings-group-title">{tr("生成注册邀请链接")}</h4>
      <section className="settings-group padded">
        <form onSubmit={createInvite} className="narrow-form users-form">
          <div className="users-form-row">
            <label>
              {tr("有效期")}
              <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                {INVITE_HOURS.map(([h, label]) => (
                  <option key={h} value={h}>{label}</option>
                ))}
              </select>
            </label>
            <label>
              {tr("可用次数")}
              <input
                type="number"
                min={1}
                max={20}
                value={maxUses}
                onChange={(e) => setMaxUses(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
                style={{ width: 92 }}
              />
            </label>
            <label>
              {tr("默认配额（MB；0 表示不限，留空使用注册时默认值）")}
              <input
                type="number"
                min={0}
                step="any"
                value={defaultQuotaMb}
                onChange={(e) => setDefaultQuotaMb(e.target.value)}
                placeholder={
                  selfHost && selfHost.default_user_quota_bytes > 0
                    ? formatBytes(selfHost.default_user_quota_bytes)
                    : tr("不限")
                }
                style={{ width: 130 }}
              />
            </label>
          </div>
          <label>
            {tr("备注（可选，例如受邀人姓名）")}
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder={tr("例如：张三 / 设计协作")} />
          </label>
          <div>
            <button className="btn primary" disabled={invBusy}>
              {invBusy ? tr("生成中…") : tr("生成邀请链接")}
            </button>
          </div>
        </form>

        {createdInvite?.url && (
          <div className="token-reveal">
            <p className="small" style={{ margin: "0 0 6px" }}>
              <strong>{tr("邀请链接已生成（仅显示一次，请立即复制发给受邀人）：")}</strong>
            </p>
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <code className="small token-reveal-code">{createdInvite.url}</code>
              <button
                type="button"
                className="btn small primary"
                onClick={() => copyUrl(createdInvite.url!, createdInvite.id)}
              >
                {copiedId === createdInvite.id ? tr("已复制") : tr("复制链接")}
              </button>
            </div>
            {copyFailedId === createdInvite.id && (
              <div className="error-text small" style={{ marginTop: 6 }}>{tr("无法自动复制，请手动选中上方链接复制。")}</div>
            )}
            <div style={{ marginTop: 10 }}>
              <QrCodeCard
                compact
                value={createdInvite.url}
                title={tr("扫码注册加入 Convault")}
                subtitle={tr("有效期至 {t}", { t: formatDateTime(createdInvite.expires_at) })}
              />
            </div>
          </div>
        )}
      </section>

      {invites.length > 0 && (
        <>
          <h4 className="settings-group-title">{tr("已有注册邀请")}</h4>
          <section className="settings-group">
            {invites.map((inv) => (
              <div key={inv.id} className="settings-row user-invite-row">
                <div className="settings-row-text">
                  <div className="user-row-head">
                    <span className={`pill ${inv.state === "open" ? "ok" : ""}`}>{inviteStateLabel(inv.state)}</span>
                    <span className="settings-row-title">
                      {inv.note ? inv.note : <span className="mono muted">{inv.id}</span>}
                    </span>
                  </div>
                  <span className="settings-row-sub tabular">
                    {tr("已用 {used}/{max}", { used: inv.use_count, max: inv.max_uses })}
                    {" · "}
                    {tr("截止 {at}", { at: formatDateTime(inv.expires_at) })}
                    {inv.default_quota_bytes != null &&
                      ` · ${inv.default_quota_bytes === 0 ? tr("配额：不限") : tr("配额 {v}", { v: formatBytes(inv.default_quota_bytes) })}`}
                  </span>
                </div>
                {inv.state === "open" && (
                  <button
                    type="button"
                    className="btn small danger"
                    disabled={busyKey === `revoke:${inv.id}`}
                    onClick={() => revokeInvite(inv)}
                  >
                    {tr("撤销")}
                  </button>
                )}
              </div>
            ))}
          </section>
        </>
      )}

      <h4 className="settings-group-title">{tr("用户列表（共 {n} 人）", { n: users.length })}</h4>
      <section className="settings-group">
        {loading && (
          <div className="settings-row">
            <span className="muted small">{tr("加载中…")}</span>
          </div>
        )}
        {!loading &&
          users.map((u) => {
            const isSelf = currentUserId != null && u.id === currentUserId;
            const isEditing = editId === u.id;
            const initial = (u.username || "?").slice(0, 1).toUpperCase();
            return (
              <div key={u.id} className={`user-admin-item${u.disabled ? " is-disabled" : ""}`}>
                <div className="user-admin-main">
                  <span className={`user-monogram${u.role === "admin" ? " is-admin" : ""}`} aria-hidden="true">
                    {initial}
                  </span>
                  <div className="settings-row-text">
                    <div className="user-row-head">
                      <strong className="user-admin-name">{u.username}</strong>
                      <span className={`pill ${u.role === "admin" ? "active" : ""}`}>
                        {u.role === "admin" ? tr("管理员") : tr("普通用户")}
                      </span>
                      {isSelf && <span className="pill">{tr("当前账号")}</span>}
                      {u.disabled && <span className="pill err">{tr("已停用")}</span>}
                      {u.status !== "active" && <span className="pill">{u.status}</span>}
                    </div>
                    <div className="settings-row-sub tabular">
                      {tr("工作区 {schema} · {convs} 个会话 · 附件 {bytes}", {
                        schema: u.tenant_schema,
                        convs: u.conversation_count ?? 0,
                        bytes: formatBytes(u.attachment_bytes ?? 0),
                      })}
                      {" · "}
                      {u.storage_quota_bytes == null
                        ? tr("配额：沿用全局")
                        : u.storage_quota_bytes === 0
                          ? tr("配额：不限")
                          : tr("配额：{v}", { v: formatBytes(u.storage_quota_bytes) })}
                      {" · "}
                      {tr("创建于 {at}", { at: formatDateTime(u.created_at) })}
                    </div>
                  </div>
                  <div className="user-admin-actions">
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        if (isEditing) {
                          setEditId(null);
                        } else {
                          const initQ = bytesToMbInput(u.storage_quota_bytes);
                          setEditId(u.id);
                          setEditQuotaMb(initQ);
                          setEditQuotaInitial(initQ);
                          setEditPassword("");
                        }
                      }}
                    >
                      {isEditing ? tr("取消编辑") : tr("配额 / 改密")}
                    </button>
                    {!isSelf && (
                      <>
                        <button
                          type="button"
                          className="btn small"
                          disabled={busyKey === `role:${u.id}`}
                          onClick={() => toggleRole(u)}
                        >
                          {u.role === "admin" ? tr("降为普通用户") : tr("设为管理员")}
                        </button>
                        <button
                          type="button"
                          className={`btn small ${u.disabled ? "" : "danger"}`}
                          disabled={busyKey === `disable:${u.id}`}
                          onClick={() => toggleDisable(u)}
                        >
                          {u.disabled ? tr("重新启用") : tr("停用")}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {isEditing && (
                  <div className="user-inline-editor">
                    <div className="narrow-form">
                      <label>
                        {tr("存储配额（MB；0 表示不限，留空表示沿用全局默认）")}
                        <input
                          type="number"
                          min={0}
                          step="any"
                          value={editQuotaMb}
                          onChange={(e) => setEditQuotaMb(e.target.value)}
                          placeholder={tr("沿用全局")}
                        />
                      </label>
                      <label>
                        {tr("重置密码（可选，至少 10 位；重置后将强制该用户重新登录）")}
                        <input
                          type="password"
                          value={editPassword}
                          onChange={(e) => setEditPassword(e.target.value)}
                          maxLength={500}
                          autoComplete="new-password"
                          placeholder={tr("留空则不修改密码")}
                        />
                      </label>
                      <div>
                        <button type="button" className="btn small primary" disabled={editBusy} onClick={() => saveEdit(u)}>
                          {editBusy ? tr("保存中…") : tr("保存更改")}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
      </section>

      <h4 className="settings-group-title">{tr("直接创建用户")}</h4>
      <section className="settings-group padded">
        <form onSubmit={createUser} className="narrow-form users-form">
          <label>
            {tr("用户名")}
            <input
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder={tr("2–50 位字母、数字、._-")}
              minLength={2}
              maxLength={50}
              autoComplete="off"
            />
          </label>
          <label>
            {tr("初始密码（至少 10 位）")}
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              minLength={10}
              maxLength={500}
              autoComplete="new-password"
            />
          </label>
          <div className="users-form-row">
            <label>
              {tr("角色")}
              <select value={newRole} onChange={(e) => setNewRole(e.target.value as "user" | "admin")}>
                <option value="user">{tr("普通用户")}</option>
                <option value="admin">{tr("管理员")}</option>
              </select>
            </label>
            <label>
              {tr("存储配额（MB，可选）")}
              <input
                type="number"
                min={0}
                step="any"
                value={newQuotaMb}
                onChange={(e) => setNewQuotaMb(e.target.value)}
                placeholder={tr("默认")}
                style={{ width: 130 }}
              />
            </label>
          </div>
          <div>
            <button className="btn primary" disabled={createBusy || newUsername.trim().length < 2 || newPassword.length < 10}>
              {createBusy ? tr("创建中…") : tr("创建用户")}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
