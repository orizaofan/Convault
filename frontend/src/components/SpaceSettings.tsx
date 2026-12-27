import { KeyFacts } from "./KeyFacts";
import ProjectAgents from "./ProjectAgents";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, spaceHash, SpaceDetail, SpaceInviteItem, SpaceKind, SpaceMemberItem, SpaceRole, UserRole } from "../api";
import { formatBytes, formatDateTime } from "../format";
import { tr } from "../i18n";
import { confirmDialog, notify } from "./Dialog";
import Icon from "./Icon";
import { workspaceEntryLink } from "../qr";
import { QrCodeCard } from "./QrCode";
import UserAvatar from "./UserAvatar";

interface Props {
  showInvite?: boolean;
  spaceId: number;
  currentUserId: number | null;
  systemRole: UserRole;
  onSpacesChanged: () => void;
  onExitSpace: () => void;
}

function offerSummary(n: number) {
  return n ? tr("含 {n} 个可选智能体", { n }) : tr("仅工作区，不含智能体");
}

function roleLabel(role: SpaceRole | string | null | undefined): string {
  if (role === "external") return tr("外部成员");
  if (role === "owner") return tr("创建者");
  if (role === "admin") return tr("管理员");
  return role === "viewer" ? tr("只读成员") : tr("成员");
}

function inviteStateLabel(state: SpaceInviteItem["state"]): string {
  if (state === "open") return tr("有效");
  if (state === "used") return tr("已用完");
  if (state === "revoked") return tr("已撤销");
  return tr("已过期");
}

export default function SpaceSettings({ spaceId, systemRole, showInvite, currentUserId, onSpacesChanged, onExitSpace }: Props) {
  const [detail, setDetail] = useState<SpaceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Edit info form
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<SpaceKind>("project");
  const [maxMembers, setMaxMembers] = useState(8);
  const [savingInfo, setSavingInfo] = useState(false);

  // Add member form
  const [addUsername, setAddUsername] = useState("");
  const [addRole, setAddRole] = useState<"member" | "admin" | "viewer">("member");
  const [addingMember, setAddingMember] = useState(false);

  // Create invite form
  const [invRole, setInvRole] = useState<SpaceInviteItem["role"] | "">("");
  const [uses, setInvMaxUses] = useState<number | null>(null);
  const [signup, setSignup] = useState(false);
  const [invHours, setInvHours] = useState(168);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [latest, setLatest] = useState<{ url: string; secret: string; invite: SpaceInviteItem } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const d = await api<SpaceDetail>("GET", `/api/spaces/${spaceId}`);
      setDetail(d);
      setName(d.name);
      setDescription(d.description || "");
      setKind(d.kind ?? "project");
      setMaxMembers(d.max_members);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [spaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const invitationForm = useRef<HTMLFormElement>(null);
  const ready = !!detail;
  useEffect(() => {
    if (ready && showInvite) invitationForm.current?.scrollIntoView({ block: "center" });
  }, [ready, showInvite]);

  if (loading && !detail) {
    return <div className="settings-section"><p className="muted">{tr("正在加载空间信息…")}</p></div>;
  }
  if (error && !detail) {
    return (
      <div className="settings-section">
        <div className="notice-inline error" role="alert">{error}</div>
        <button type="button" className="btn small" onClick={() => void load()}>{tr("重试")}</button>
      </div>
    );
  }
  if (!detail) return null;

  const isOwner = detail.role === "owner";
  const privateRoom = detail.kind === "external_room";
  const group = detail.kind === "external_group";
  const chosenRole = invRole || (group ? "external" : privateRoom ? "viewer" : "member");
  const external = chosenRole === "external";
  const canManage = detail.can_manage;
  const isFull = detail.member_count >= detail.max_members;
  const ordinary = !group && !privateRoom && (chosenRole === "member" || chosenRole === "viewer");
  const seats = Math.max(1, detail.max_members - detail.member_count);
  const invMaxUses = ordinary ? Math.min(uses ?? seats, seats) : uses ?? 1;
  const canOfferSignup = ordinary && systemRole === "admin";

  async function saveInfo(e: FormEvent) {
    e.preventDefault();
    if (!detail || savingInfo) return;
    setSavingInfo(true);
    try {
      const updated = await api<SpaceDetail>("PATCH", `/api/spaces/${spaceId}`, {
        name: name.trim(),
        description: description.trim(),
        max_members: maxMembers,
        ...(isOwner && !privateRoom ? { kind } : {}),
      });
      setDetail(updated);
      onSpacesChanged();
      notify(tr("已保存项目空间信息"), "info");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSavingInfo(false);
    }
  }

  async function addMember(e: FormEvent) {
    e.preventDefault();
    if (!addUsername.trim() || addingMember || detail?.archived) return;
    setAddingMember(true);
    try {
      await api("POST", `/api/spaces/${spaceId}/members`, {
        username: addUsername.trim(),
        role: isOwner || addRole !== "admin" ? addRole : "member",
      });
      setAddUsername("");
      await load();
      onSpacesChanged();
      notify(tr("已添加成员"), "info");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setAddingMember(false);
    }
  }

  async function changeRole(m: SpaceMemberItem, nextRole: SpaceRole) {
    if (nextRole === m.role) return;
    if (nextRole === "owner") {
      const ok = await confirmDialog({
        title: tr("转让空间创建者？"),
        confirmLabel: tr("确认转让"),
        body: <p>{tr("将「{name}」的创建者身份转让给 {username}？转让后你将变为管理员。现有会话分享链接、会话邀请和项目管理员邀请将永久失效。", { name: detail?.name ?? "", username: m.username })}</p>,
      });
      if (!ok) return;
    }
    try {
      await api("PATCH", `/api/spaces/${spaceId}/members/${m.user_id}`, { role: nextRole });
      await load();
      onSpacesChanged();
      notify(nextRole === "owner" ? tr("已转让空间创建者身份") : tr("已更新成员角色"), "info");
    } catch (err) {
      notify((err as Error).message);
    }
  }

  async function removeMember(m: SpaceMemberItem) {
    const isSelf = m.user_id === currentUserId;
    const ok = await confirmDialog({
      title: isSelf ? tr("退出该项目空间？") : tr("移除成员 {username}？", { username: m.username }),
      confirmLabel: isSelf ? tr("确认退出") : tr("确认移除"),
      danger: true,
      body: (
        <p>
          {isSelf
            ? tr("退出后你将无法再访问此项目空间内的会话和文件，需要重新受邀才能加入。")
            : tr("移除后 {username} 将立即失去此项目空间的访问权限，其已发送的消息记录会保留。", { username: m.username })}
        </p>
      ),
    });
    if (!ok) return;
    try {
      await api("DELETE", `/api/spaces/${spaceId}/members/${m.user_id}`);
      onSpacesChanged();
      if (isSelf) {
        notify(tr("已退出项目空间"), "info");
        onExitSpace();
      } else {
        await load();
        notify(tr("已移除成员"), "info");
      }
    } catch (err) {
      notify((err as Error).message);
    }
  }

  async function createInvite(offer: boolean) {
    if (creatingInvite || detail?.archived) return;
    setCreatingInvite(true);
    setLatest(null);
    try {
      const res = await api<{ invite: SpaceInviteItem; secret: string; url: string }>(
        "POST",
        `/api/spaces/${spaceId}/invites`,
        {
          role: chosenRole,
          ...(canOfferSignup && signup ? { include_signup: true } : {}),
          offer_my_agents: external && offer,
          require_agents: external && offer,
          max_uses: invMaxUses,
          expires_in_hours: external ? 168 : invHours,
        },
      );
      setLatest({ ...res, url: workspaceEntryLink(res.url) });
      await load();
      notify(tr("已生成空间邀请链接"), "info");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setCreatingInvite(false);
    }
  }

  async function revokeInvite(inv: SpaceInviteItem) {
    if (inv.role === "external" && !await confirmDialog({
      title: tr("撤销此入组码？"),
      body: tr("立即停止领取，并收回此码关联的待接入授权。已接入的智能体、有效期和工作区内容不变。要停用已接入的智能体，请在「管理智能体」中终止本组共享。"),
      confirmLabel: tr("撤销入组码"), danger: true,
    })) return;
    try {
      await api("DELETE", `/api/spaces/${spaceId}/invites/${inv.id}`);
      setLatest(prev => prev?.invite.id === inv.id ? null : prev);
      await load();
      notify(tr("已撤销邀请链接"), "info");
    } catch (err) {
      notify((err as Error).message);
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify(tr("已复制邀请链接"), "info");
    } catch {
      notify(tr("没能复制：浏览器不允许访问剪贴板。可以选中文字后手动复制。"));
    }
  }

  async function toggleArchive() {
    if (!detail || savingInfo) return;
    const archived = !detail.archived;
    if (archived && !await confirmDialog({
      title: tr("归档项目"), confirmLabel: tr("归档"),
      body: <p>{tr("归档后成员和智能体只能查看内容。你可以随时恢复项目。")}</p>,
    })) return;
    setSavingInfo(true);
    try {
      const updated = await api<SpaceDetail>("PATCH", "/api/spaces/" + spaceId, { archived });
      setDetail(updated);
      onSpacesChanged();
      notify(archived ? tr("项目已归档，仅可查看") : tr("项目已恢复"), "info");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSavingInfo(false);
    }
  }

  async function deleteSpace() {
    if (!detail) return;
    const ok = await confirmDialog({
      title: tr("永久删除项目空间「{name}」？", { name: detail.name }),
      confirmLabel: tr("永久删除空间"),
      danger: true,
      body: (
        <>
          <p>{tr("此操作会永久删除该空间内的全部会话、消息、附件和空间智能体关联，所有成员都将失去访问权限，且无法恢复。")}</p>
          <p className="muted small">{tr("当前包含 {convs} 个会话，占用 {bytes}。", { convs: detail.conversation_count ?? 0, bytes: formatBytes(detail.attachment_bytes ?? 0) })}</p>
        </>
      ),
    });
    if (!ok) return;
    try {
      await api("DELETE", `/api/spaces/${spaceId}`);
      onSpacesChanged();
      notify(tr("已删除项目空间"), "info");
      onExitSpace();
    } catch (err) {
      notify((err as Error).message);
    }
  }

  const Management = privateRoom ? "details" : "div";
  return (
    <div className="settings-section space-settings">
      <div className="settings-header-row">
        <div>
          <h3 style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <span>{privateRoom ? detail.name : group ? tr("空间成员与设置") : tr("项目空间与成员")}</span>
            {detail.kind === "external_group" && <span className="tag ok">{tr("外部协作组")}</span>}
          </h3>
        </div>
        <span className="space-cap-pill">
          <Icon name="users" size={14} />
          {tr("{count} / {max} 人", { count: detail.member_count, max: detail.max_members })}
        </span>
      </div>

      {privateRoom && <div className="external-workspace">
        <p className="small muted">{isOwner
          ? tr("这是你的独立工作区。可以直接新建会话，或在下方选择智能体。")
          : tr("由 {name} 邀请你加入，工作区成员和已接入的智能体可读取这里的内容。", {
              name: detail.members.find(m => m.role === "owner")?.username || tr("创建者"),
            })}</p>
        <div className="share-actions">
          {!detail.archived && detail.role !== "viewer" &&
            <a className="btn primary" href={spaceHash("#/new", spaceId)}>{tr("新建会话")}</a>}
          <a className="btn" href={spaceHash("#/library", spaceId)}>{tr("全部文件")}</a>
        </div>
      </div>}

      {/* Overview metrics */}
      <div className="space-stats-grid">
        <div className="space-stat-card">
          <span className="muted small">{tr("我的身份")}</span>
          <strong>{privateRoom && isOwner ? tr("外部成员") : roleLabel(detail.role)}</strong>
        </div>
        <div className="space-stat-card">
          <span className="muted small">{tr("空间会话")}</span>
          <strong>{detail.conversation_count ?? 0}</strong>
        </div>
        <div className="space-stat-card">
          <span className="muted small">{tr("空间存储占用")}</span>
          <strong>
            {formatBytes(detail.attachment_bytes ?? 0)}
            {detail.storage_quota_bytes ? ` / ${formatBytes(detail.storage_quota_bytes)}` : ""}
          </strong>
        </div>
      </div>

      <ProjectAgents
        key={`${spaceId}:${detail.kind ?? "project"}`}
        spaceId={spaceId}
        spaceKind={detail.kind ?? "project"}
        archived={detail.archived}
        role={detail.role ?? "viewer"}
        onReinvite={group && canManage && !detail.archived && !creatingInvite ? () => {
          if (!external) {
            setInvRole("external");
            setLatest(null);
          }
          invitationForm.current?.scrollIntoView({ block: "center" });
          invitationForm.current?.querySelector("select")?.focus({ preventScroll: true });
        } : undefined}
      />
      <Management className={privateRoom ? "external-management" : undefined}>
      {privateRoom && <summary>{tr("成员与邀请")}</summary>}
      {/* Basic info */}
      {!privateRoom && <section className="card space-card">
        <h4>{tr("空间信息")}</h4>
        {canManage && !detail.archived ? (
          <form className="space-form" onSubmit={saveInfo}>
            <label className="field">
              <span>{tr("空间名称")}</span>
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
            </label>
            <label className="field">
              <span>{tr("空间简介")}</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder={tr("例如：Q3 产品研发与客户资料归档")} />
            </label>
            {isOwner && !privateRoom && (
              <label className="field">
                <span>{tr("协作模式")}</span>
                <select value={kind} onChange={(e) => { setKind(e.target.value as SpaceKind); setInvRole(""); setSignup(false); setInvMaxUses(null); setLatest(null); }}>
                  <option value="project">{tr("标准共享项目空间（Bot 默认长期有效）")}</option>
                  <option value="external_group">{tr("外部协作组（Bot 限时共享 + 支持续期 Key 延时）")}</option>
                </select>
              </label>
            )}
            <label className="field">
              <span>{tr("成员人数上限（最多 8 人）")}</span>
              <input
                type="number"
                min={Math.max(1, detail.member_count)}
                max={8}
                value={maxMembers}
                onChange={(e) => setMaxMembers(Number(e.target.value) || 8)}
              />
            </label>
            <div className="row">
              <button type="submit" className="btn primary small" disabled={savingInfo || !name.trim()}>
                {savingInfo ? tr("保存中…") : tr("保存信息")}
              </button>
            </div>
          </form>
        ) : (
          <div className="space-readonly-info">
            <div><strong>{detail.name}</strong></div>
            {detail.description && <p className="muted small">{detail.description}</p>}
            {detail.archived && <p className="muted small">{tr("项目已归档，仅可查看")}</p>}
          </div>
        )}
      </section>}

      {/* Members */}
      <section className="card space-card">
        <div className="space-card-head">
          <h4>{tr("空间成员（{count}/{max}）", { count: detail.member_count, max: detail.max_members })}</h4>
        </div>
        <div className="space-member-list">
          {detail.members.map((m) => {
            const isSelf = m.user_id === currentUserId;
            const canEditRole = isOwner && !isSelf && m.role !== "owner";
            const canRemove =
              (!isSelf && ((isOwner && m.role !== "owner") || (detail.role === "admin" && (m.role === "member" || m.role === "viewer")))) ||
              (isSelf && m.role !== "owner");
            return (
              <div key={m.user_id} className="space-member-row">
                <UserAvatar userId={m.user_id} name={m.username} avatarUrl={m.avatar_url} size={32} className="space-member-avatar" />
                <div className="space-member-meta">
                  <div className="space-member-name">
                    <strong>{m.username}</strong>
                    {isSelf && <span className="tag">{tr("我")}</span>}
                    <span className={`tag space-role-${m.role}`}>{privateRoom && m.role === "owner" ? tr("外部成员") : roleLabel(m.role)}</span>
                    {m.disabled && <span className="tag danger">{tr("已停用")}</span>}
                  </div>
                  <span className="muted small">{tr("加入于 {time}", { time: formatDateTime(m.joined_at) })}</span>
                </div>
                <div className="space-member-actions">
                  {canEditRole && !detail.archived && (
                    <select
                      aria-label={tr("调整 {username} 的角色", { username: m.username })}
                      value={m.role}
                      onChange={(e) => void changeRole(m, e.target.value as SpaceRole)}
                    >
                      <option value="viewer">{tr("只读成员")}</option>
                      <option value="member">{tr("成员")}</option>
                      {!privateRoom && <option value="admin">{tr("管理员")}</option>}
                      {!privateRoom && <option value="owner" disabled={m.disabled}>{tr("转让创建者…")}</option>}
                    </select>
                  )}
                  {canRemove && (
                    <button
                      type="button"
                      className="btn small danger ghost"
                      onClick={() => void removeMember(m)}
                    >
                      {isSelf ? tr("退出空间") : tr("移除")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {canManage && !detail.archived && !privateRoom && (
          <form className="space-add-member" onSubmit={addMember}>
            <input
              value={addUsername}
              onChange={(e) => setAddUsername(e.target.value)}
              placeholder={isFull ? tr("已达成员上限") : tr("输入现有成员用户名直接添加")}
              disabled={isFull || addingMember}
            />
            <select
              value={!isOwner && addRole === "admin" ? "member" : addRole}
              onChange={(e) => setAddRole(e.target.value as "member" | "admin" | "viewer")}
              disabled={isFull || addingMember}
              aria-label={tr("新成员角色")}
            >
              <option value="viewer">{tr("只读成员")}</option>
              <option value="member">{tr("成员")}</option>
              {isOwner && <option value="admin">{tr("管理员")}</option>}
            </select>
            <button type="submit" className="btn primary small" disabled={isFull || addingMember || !addUsername.trim()}>
              {addingMember ? tr("添加中…") : tr("添加成员")}
            </button>
          </form>
        )}
      </section>

      {/* Invites */}
      {canManage && (
        <section className="card space-card">
          <h4>{external ? tr("外部成员入组码") : tr("邀请链接")}</h4>
          {!external && <p className="muted small">{ordinary ? tr("同事可共用一个邀请链接。加入后可查看项目全部历史会话、附件与任务。") : tr("将邀请链接发给已注册的团队成员，对方打开即可一键加入（超过成员上限时会自动拦截）。")}</p>}
          {external && <KeyFacts items={[
            [tr("发给谁"), tr("已注册的外部成员。创建者和组内成员不能用原账号领取。")],
            !detail.archived && [tr("有效期"), tr("入组码 7 天内有效。")],
            !detail.archived && [tr("谁能看到"), tr("每人独立使用。组管理员和其他成员默认看不到会话与文件。")],
            !detail.archived && [tr("智能体"), tr("只含你在本组共享且可用的，首次接入可用 7 天。补邀保留原工作区和有效期，延长请发通用续期 Key。")],
          ]} />}
          {!detail.archived && (
            <form ref={invitationForm} className="space-invite-form" onSubmit={e => { e.preventDefault(); if (!external) void createInvite(false); }}>
              <select
                disabled={creatingInvite}
                value={chosenRole}
                onChange={(e) => {
                  setInvRole(e.target.value as SpaceInviteItem["role"]);
                  setSignup(false);
                  setInvMaxUses(null);
                  setLatest(null);
                }}
                aria-label={tr("邀请角色")}
              >
                {group && <option value="external">{tr("外部成员")}</option>}
                <option value="viewer">{tr("只读成员")}</option>
                <option value="member">{tr("成员")}</option>
                {isOwner && !privateRoom && <option value="admin">{tr("管理员")}</option>}
              </select>
              <select disabled={creatingInvite} value={invMaxUses} onChange={(e) => { setInvMaxUses(Number(e.target.value)); setLatest(null); }} aria-label={tr("可用人数")}>
                {(ordinary ? Array.from({ length: seats }, (_, i) => i + 1) : [1, 2, 3, 5, 7]).map((n) => (
                  <option key={n} value={n}>{tr("{n} 人可用", { n })}</option>
                ))}
              </select>
              {external ? <>
                <button type="button" className="btn primary small" disabled={creatingInvite} onClick={() => void createInvite(true)}>
                  {tr("生成含智能体的入组码")}
                </button>
                <button type="button" className="btn small" disabled={creatingInvite} onClick={() => void createInvite(false)}>
                  {tr("仅生成工作区入组码")}
                </button>
              </> : <>
                <select disabled={creatingInvite} value={invHours} onChange={e => { setInvHours(Number(e.target.value)); setLatest(null); }} aria-label={tr("有效期")}>
                  <option value={24}>{tr("24 小时")}</option>
                  <option value={168}>{tr("7 天")}</option>
                  <option value={720}>{tr("30 天")}</option>
                </select>
                {canOfferSignup && <label className="small">
                  <input type="checkbox" disabled={creatingInvite || isFull} checked={signup}
                    onChange={e => { setSignup(e.target.checked); setLatest(null); }} />
                  {tr("允许新同事用此链接注册（最多 {n} 个新账号）", { n: invMaxUses })}
                </label>}
                <button type="submit" className="btn primary small" disabled={creatingInvite || isFull}>
                  {creatingInvite ? tr("生成中…") : tr("生成邀请链接")}
                </button>
              </>}
            </form>
          )}

          {!external && !detail.archived && (group || privateRoom) && <p className="muted small">
            {tr("接受邀请的人可查看此空间全部历史会话和文件。请私下发送邀请。")}
          </p>}
          {latest && (
            <div className="space-invite-banner">
              <div className="small"><strong>{latest.invite.role === "external" ? tr("入组 Key（仅展示这一次）") : tr("邀请链接已生成（仅展示这一次）：")}</strong></div>
              {latest.invite.role === "external" && latest.invite.offered_agent_count != null &&
                <div className="small" role="status">{offerSummary(latest.invite.offered_agent_count)}</div>}
              {latest.invite.role === "external" && <p className="muted small">{tr("老成员领取新码也占一个名额。同一工作区重复领取同一码只计一次。")}</p>}
              <div className="space-invite-copy-row">
                <code className="mono small">{latest.invite.role === "external" ? latest.secret : latest.url}</code>
                <button type="button" className="btn small" onClick={() => void copyText(latest.invite.role === "external" ? latest.secret : latest.url)}>
                  <Icon name="copy" size={14} /> {tr("复制")}
                </button>
              </div>
              <div style={{ marginTop: 10 }}>
                <QrCodeCard
                  compact
                  value={latest.url}
                  title={tr("扫码加入空间 · {name}", { name: detail.name })}
                  subtitle={tr("用手机相机扫码。应用内打不开时，请复制链接到 Safari 或系统浏览器。")}
                />
              </div>
            </div>
          )}

          {detail.invites.length > 0 && (
            <div className="space-invite-list">
              {detail.invites.map((inv) => (
                <div key={inv.id} className="space-invite-row">
                  <div className="space-invite-meta">
                    <span className={`tag ${inv.state === "open" ? "ok" : ""}`}>{inviteStateLabel(inv.state)}</span>
                    <span className="tag">{roleLabel(inv.role)}</span>
                    {inv.include_signup && <span className="tag">{tr("含注册邀请")}</span>}
                    {inv.role === "external" && inv.offered_agent_count != null &&
                      <span className="small">{offerSummary(inv.offered_agent_count)}</span>}
                    {!!inv.pending_agent_count && <span className="small">{tr("{n} 项待接入", { n: inv.pending_agent_count })}</span>}
                    <span className="small">{tr("已用 {used}/{max}", { used: inv.use_count, max: inv.max_uses })}</span>
                    {inv.note && <span className="muted small">· {inv.note}</span>}
                    <span className="muted small">· {tr("截止 {time}", { time: formatDateTime(inv.expires_at) })}</span>
                  </div>
                  {inv.state !== "revoked" && (inv.state === "open" || !!inv.pending_agent_count) && (
                    <button type="button" className="btn small ghost danger" onClick={() => void revokeInvite(inv)}>
                      {inv.role === "external" ? tr("撤销入组码") : tr("撤销")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      </Management>
      {isOwner && <Management className={privateRoom ? "external-management" : undefined}>
        {privateRoom && <summary>{tr("工作区管理")}</summary>}
        <section className="card space-card">
          <div className="space-danger-row">
            <p className="muted small">{detail.archived ? tr("项目已归档，仅可查看") :
              tr("归档后成员和智能体只能查看内容。你可以随时恢复项目。")}</p>
            <button type="button" className="btn small" disabled={savingInfo} onClick={() => void toggleArchive()}>
              {detail.archived ? tr("恢复项目") : tr("归档项目")}
            </button>
          </div>
        </section>

      {/* Danger Zone */}
        <section className="card space-card space-danger-card">
          <h4>{tr("危险操作")}</h4>
          <div className="space-danger-row">
            <div>
              <strong>{tr("删除此项目空间")}</strong>
              <p className="muted small">{tr("永久删除此项目空间下的全部会话、附件和智能体令牌，无法恢复。")}</p>
            </div>
            <button type="button" className="btn danger small" onClick={() => void deleteSpace()}>
              <Icon name="trash" size={14} /> {tr("删除项目空间")}
            </button>
          </div>
        </section>
      </Management>}
    </div>
  );
}
