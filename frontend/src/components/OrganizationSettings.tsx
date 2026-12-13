import { Profile } from "./AgentProfile";
import { FormEvent, useEffect, useState } from "react";
import { api, OrgInviteItem, Permission } from "../api";
import { formatDateTime } from "../format";
import { tr, tk } from "../i18n";
import { confirmDialog, notify } from "./Dialog";
import Icon from "./Icon";
import { workspaceEntryLink } from "../qr";
import { QrCodeCard, QrScannerModal } from "./QrCode";
import UserAvatar from "./UserAvatar";
import "./Organizations.css";

export type OrgSummary = { id: number; name: string; role: string };
export type SharedAgent = { profile?: import("../api").AgentBio; id: number; name: string; owner_user_id: number; mine: boolean; active: boolean; permissions: Permission[] };
export type OrgDetail = OrgSummary & {
  members: { user_id: number; username: string; avatar_url?: string | null; role: string }[];
  agents: SharedAgent[];
  projects: { id: number; name: string; role?: string; archived?: boolean }[];
  invites?: OrgInviteItem[];
};
type OwnAgent = { token_id: string; name: string; permissions: Permission[] };
export const SHARED_SPACE_NOTE = tk("加入共享空间后，可读取该空间全部会话、发送消息和文件、执行分配给自己的任务。");
export const SHARED_UPGRADE_NOTE = tk("有效的旧令牌保留原访问范围。已吊销的令牌不会恢复。旧版单会话邀请需重建，未经持有者确认的智能体需重新加入。");

export default function OrganizationSettings({ currentUserId }: { currentUserId: number | null }) {
  const [orgs, setOrgs] = useState<OrgSummary[]>([]);
  const [selected, setSelected] = useState(0);
  const [detail, setDetail] = useState<OrgDetail | null>(null);
  const [own, setOwn] = useState<OwnAgent[]>([]);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [role, setRole] = useState("member");
  const [token, setToken] = useState("");
  const [invRole, setInvRole] = useState<"member" | "admin">("member");
  const [invMaxUses, setInvMaxUses] = useState(5);
  const [invHours, setInvHours] = useState(168);
  const [invNote, setInvNote] = useState("");
  const [latestInvite, setLatestInvite] = useState<{ organizationId: number; inviteId: string; url: string; expiresAt: string } | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.all([api<{ items: OrgSummary[] }>("GET", "/api/organizations"), api<{ items: OwnAgent[] }>("GET", "/api/organizations/available-agents")])
      .then(([o, a]) => {
        if (!live) return;
        setOrgs(o.items);
        setOwn(a.items);
        setSelected((cur) => (cur && o.items.some((x) => x.id === cur) ? cur : o.items[0]?.id ?? 0));
      })
      .catch((e) => live && setError((e as Error).message));
    return () => { live = false; };
  }, [version]);
  useEffect(() => {
    setLatestInvite(null);
  }, [selected]);
  useEffect(() => {
    let live = true;
    setDetail(null); setRole("member"); setToken("");
    if (selected) api<OrgDetail>("GET", `/api/organizations/${selected}`).then(d => live && setDetail(d)).catch(e => live && setError((e as Error).message));
    return () => { live = false; };
  }, [selected, version]);
  async function run(action: () => Promise<unknown>, okMsg?: string) {
    setBusy(true); setError("");
    try { await action(); refresh(v => v + 1); if (okMsg) notify(okMsg, "info"); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function createOrgInvite(e: FormEvent) {
    e.preventDefault();
    if (!selected || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<{ invite: OrgInviteItem; secret: string; url: string }>(
        "POST",
        `/api/organizations/${selected}/invites`,
        {
          role: detail?.role === "owner" ? invRole : "member",
          max_uses: invMaxUses,
          expires_in_hours: invHours,
          note: invNote.trim(),
        },
      );
      setLatestInvite({ organizationId: selected, inviteId: res.invite.id, url: workspaceEntryLink(res.url), expiresAt: res.invite.expires_at });
      setInvNote("");
      refresh((v) => v + 1);
      notify(tr("已生成组织邀请链接与二维码"), "info");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function changeMemberRole(userId: number, usernameVal: string, nextRole: string) {
    if (!selected || busy) return;
    if (nextRole === "owner") {
      const ok = await confirmDialog({
        title: tr("转让组织负责人？"),
        confirmLabel: tr("确认转让"),
        body: tr("将组织「{org}」的负责人身份转让给 {user}？转让后你将变为管理员，现有管理员级邀请链接将自动失效。", {
          org: detail?.name ?? "",
          user: usernameVal,
        }),
      });
      if (!ok) return;
    }
    await run(() => api("PATCH", `/api/organizations/${selected}/members/${userId}`, { role: nextRole }));
  }

  const manage = detail?.role === "owner" || detail?.role === "admin";
  return <div className="settings-section organizations">
    <div className="settings-page-head">
      <div>
        <h3>{tr("工作组织")}</h3>
        <p className="muted">{tr("组织用于协作成员和智能体名录。持有者可在「我的智能体」直接选择参与空间，无需先加入组织。")}</p>
        <p className="small"><a href="#/settings/agents">{tr("管理我的智能体")}</a></p>
      </div>
      <button type="button" className="btn small" onClick={() => setScanOpen(true)}>
        <Icon name="scan" size={15} /> {tr("扫码加入")}
      </button>
    </div>
    <QrScannerModal open={scanOpen} onClose={() => setScanOpen(false)} />
    {error && <p role="alert" className="error-text small">{error}</p>}
    <section className="card org-card">
      {orgs.length > 0 && (
        <>
          <label className="field"><span>{tr("选择组织")}</span><select aria-label={tr("选择组织")} value={selected} onChange={e => setSelected(Number(e.target.value))}>
            {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select></label>
          <details style={{ marginTop: 8 }}>
            <summary className="small">{tr("+ 新建另一个组织")}</summary>
            <form className="org-row" style={{ marginTop: 8 }} onSubmit={e => { e.preventDefault(); void run(async () => { const o = await api<OrgSummary>("POST", "/api/organizations", { name }); setSelected(o.id); setName(""); }, tr("已创建组织")); }}>
              <label className="field"><span>{tr("组织名称")}</span><input required maxLength={120} value={name} onChange={e => setName(e.target.value)} /></label>
              <button disabled={busy || !name.trim()} className="btn primary">{tr("创建组织")}</button>
            </form>
          </details>
        </>
      )}
      {orgs.length === 0 && (
        <form className="org-row" onSubmit={e => { e.preventDefault(); void run(async () => { const o = await api<OrgSummary>("POST", "/api/organizations", { name }); setSelected(o.id); setName(""); }, tr("已创建组织")); }}>
          <label className="field"><span>{tr("组织名称")}</span><input required maxLength={120} value={name} onChange={e => setName(e.target.value)} /></label>
          <button disabled={busy || !name.trim()} className="btn primary">{tr("创建组织")}</button>
        </form>
      )}
    </section>
    {detail && <>
      <section className="card org-card"><h4>{tr("组织成员")}</h4>
        <p className="muted small">{tr("成员可共享自己的智能体。加入组织不会自动加入项目。")}</p>
        {detail.members.map(m => <div className="org-item-row" key={m.user_id}><UserAvatar userId={m.user_id} name={m.username} avatarUrl={m.avatar_url} size={26} /><span className="org-grow">{m.username} · {m.role === "owner" ? tr("负责人") : m.role === "admin" ? tr("管理员") : tr("成员")}</span>
          {detail.role === "owner" && m.user_id !== currentUserId && m.role !== "owner" && (
            <select
              aria-label={tr("调整 {user} 的组织角色", { user: m.username })}
              value={m.role}
              disabled={busy}
              onChange={(e) => void changeMemberRole(m.user_id, m.username, e.target.value)}
            >
              <option value="member">{tr("成员")}</option>
              <option value="admin">{tr("管理员")}</option>
              <option value="owner">{tr("转让负责人…")}</option>
            </select>
          )}
          {m.role !== "owner" && (m.user_id === currentUserId || manage && (m.role !== "admin" || detail.role === "owner")) && <button className="btn small" disabled={busy} onClick={async () => {
            if (await confirmDialog({ title: tr("移出组织"), body: tr("会同时撤销该成员的组织项目访问权，以及其共享智能体的项目授权。"), confirmLabel: tr("确认移出"), danger: true }))
              void run(async () => { await api("DELETE", `/api/organizations/${selected}/members/${m.user_id}`); if (m.user_id === currentUserId) setSelected(0); });
          }}>{m.user_id === currentUserId ? tr("退出组织") : tr("移出")}</button>}
        </div>)}
        {manage && <form className="org-row" onSubmit={e => { e.preventDefault(); void run(async () => { await api("POST", `/api/organizations/${selected}/members`, { username, role }); setUsername(""); }); }}>
          <label className="field"><span>{tr("用户名")}</span><input required value={username} onChange={e => setUsername(e.target.value)} /></label>
          <label className="field"><span>{tr("角色")}</span><select value={role} onChange={e => setRole(e.target.value)}><option value="member">{tr("成员")}</option>{detail.role === "owner" && <option value="admin">{tr("管理员")}</option>}</select></label>
          <button className="btn" disabled={busy}>{tr("添加成员")}</button>
        </form>}
      </section>
      {manage && (
        <section className="card org-card">
          <h4>{tr("邀请链接与二维码")}</h4>
          <p className="muted small">{tr("生成组织邀请二维码，团队成员扫码即可一键加入本工作组织。")}</p>
          <form className="org-row" onSubmit={(e) => void createOrgInvite(e)}>
            <label className="field">
              <span>{tr("角色")}</span>
              <select value={detail.role === "owner" ? invRole : "member"} onChange={(e) => setInvRole(e.target.value as "member" | "admin")}>
                <option value="member">{tr("成员")}</option>
                {detail.role === "owner" && <option value="admin">{tr("管理员")}</option>}
              </select>
            </label>
            <label className="field">
              <span>{tr("可用人数")}</span>
              <select value={invMaxUses} onChange={(e) => setInvMaxUses(Number(e.target.value))}>
                {[1, 5, 10, 25].map((n) => (
                  <option key={n} value={n}>{tr("{n} 人可用", { n })}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>{tr("有效期")}</span>
              <select value={invHours} onChange={(e) => setInvHours(Number(e.target.value))}>
                <option value={24}>{tr("24 小时")}</option>
                <option value={168}>{tr("7 天")}</option>
                <option value={720}>{tr("30 天")}</option>
              </select>
            </label>
            <label className="field">
              <span>{tr("备注（可选）")}</span>
              <input value={invNote} onChange={(e) => setInvNote(e.target.value)} maxLength={200} placeholder={tr("例如：算法协作组")} />
            </label>
            <button type="submit" className="btn primary" disabled={busy}>
              <Icon name="qr" size={15} /> {busy ? tr("生成中…") : tr("生成邀请二维码")}
            </button>
          </form>
          {latestInvite && latestInvite.organizationId === selected && detail.invites?.some(inv => inv.id === latestInvite.inviteId && inv.state === "open") && (
            <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="row" style={{ gap: 8, alignItems: "center" }}>
                <div className="copy-box mono small" style={{ flex: 1, margin: 0 }}>{latestInvite.url}</div>
                <button
                  type="button"
                  className="btn small"
                  onClick={() =>
                    navigator.clipboard?.writeText(latestInvite.url).then(
                      () => notify(tr("已复制组织邀请链接"), "info"),
                      () => notify(tr("浏览器未允许访问剪贴板，请手动复制。")),
                    )
                  }
                >
                  <Icon name="copy" size={14} /> {tr("复制链接")}
                </button>
              </div>
              <QrCodeCard
                compact
                value={latestInvite.url}
                title={tr("扫码加入组织 · {name}", { name: detail.name })}
                subtitle={tr("有效期至 {t}", { t: formatDateTime(latestInvite.expiresAt) })}
              />
            </div>
          )}
          {(detail.invites?.length ?? 0) > 0 && (
            <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 6 }}>
              {detail.invites!.map((inv) => (
                <div key={inv.id} className="org-item-row small">
                  <span className="org-grow">
                    <span className={`tag ${inv.state === "open" ? "ok" : ""}`}>
                      {inv.state === "open" ? tr("可用") : inv.state === "used" ? tr("已用完") : inv.state === "revoked" ? tr("已撤销") : tr("已过期")}
                    </span>{" "}
                    {inv.role === "admin" ? tr("管理员") : tr("成员")} · {tr("已用 {used}/{max}", { used: inv.use_count, max: inv.max_uses })}
                    {inv.note ? ` · ${inv.note}` : ""} · {tr("截止 {time}", { time: formatDateTime(inv.expires_at) })}
                  </span>
                  {inv.state === "open" && (
                    <button
                      type="button"
                      className="btn small danger ghost"
                      disabled={busy}
                      onClick={() => void run(() => api("DELETE", `/api/organizations/${selected}/invites/${inv.id}`))}
                    >
                      {tr("撤销")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      <section className="card org-card"><h4>{tr("共享的智能体")}</h4>
        <p className="muted small">{tr(SHARED_SPACE_NOTE)}</p>
        {detail.agents.length === 0 && <p className="muted small">{tr("还没有共享智能体")}</p>}
        {detail.agents.map(a => <div className="org-item-row" key={a.id}><div className="org-grow"><span>{a.name}<small className="muted"> · {a.active ? tr("可用") : tr("原令牌不可用")}</small></span><Profile bio={a.profile} /></div>
          {(a.mine || manage) && <button className="btn small" disabled={busy} onClick={async () => {
            if (await confirmDialog({ title: tr("停止共享智能体"), body: tr("所有组织项目中的授权都会撤销，原来的个人连接仍保留。"), confirmLabel: tr("停止共享"), danger: true }))
              void run(() => api("DELETE", `/api/organizations/${selected}/agents/${a.id}`));
          }}>{tr("停止共享")}</button>}
        </div>)}
        <form className="org-row org-share-form" onSubmit={e => { e.preventDefault(); void run(async () => { await api("POST", `/api/organizations/${selected}/agents`, { token_id: token }); setToken(""); }); }}>
          <label className="field"><span>{tr("选择我的已有智能体")}</span><select aria-label={tr("选择我的已有智能体")} required value={token} onChange={e => setToken(e.target.value)}>
            <option value="">{tr("请选择")}</option>{own.map(a => <option key={a.token_id} value={a.token_id}>{a.name}</option>)}
          </select></label>
          <button className="btn primary" disabled={busy || !token}>{tr("共享给组织")}</button>
        </form>
      </section>
      {detail.projects.length > 0 && (
        <section className="card org-card">
          <h4>{tr("关联的项目空间")}</h4>
          <p className="muted small">{tr("仅展示你已加入的组织关联项目；仅组织管理员或负责人可将自己创建的项目关联到组织。")}</p>
          {detail.projects.map((proj) => (
            <div className="org-item-row" key={proj.id}>
              <span className="org-grow">
                {proj.name}
                {proj.archived ? ` · ${tr("已归档")}` : ""}
              </span>
              {(detail.role === "owner" || proj.role === "owner") && (
                <button
                  type="button"
                  className="btn small"
                  disabled={busy}
                  onClick={async () => {
                    if (
                      await confirmDialog({
                        title: tr("解除项目与组织的关联？"),
                        confirmLabel: tr("解除关联"),
                        danger: true,
                        body: tr("解除后，通过本组织授权进入「{name}」的共享智能体将立即失效；项目自身的会话、文件与原有成员均保留。", {
                          name: proj.name,
                        }),
                      })
                    ) {
                      void run(() => api("DELETE", `/api/organizations/${selected}/projects/${proj.id}`));
                    }
                  }}
                >
                  {tr("解除关联")}
                </button>
              )}
            </div>
          ))}
        </section>
      )}
    </>}
  </div>;
}
