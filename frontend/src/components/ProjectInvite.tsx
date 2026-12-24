import { useEffect, useRef, useState } from "react";
import { api, ApiError, SpaceInviteItem, SpaceInvitePreview, SpaceSummary } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { workspaceEntryLink } from "../qr";
import Icon from "./Icon";
import { QrCodeCard } from "./QrCode";

type Link = { url: string; secret: string; invite: SpaceInviteItem };
type Props = { space: SpaceSummary; admin: boolean; open: boolean; close: () => void };

// Mounted inside the account/space keyed layout. Never persist a bearer link to disk.
export default function ProjectInvite({ space, admin, open, close }: Props) {
  const cached = useRef<Link | null>(null);
  const [link, setLink] = useState<Link | null>(null);
  const [role, setRole] = useState<"member" | "viewer">("member");
  const seats = Math.max(0, space.max_members - space.member_count);
  const [limit, setLimit] = useState(seats);
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const count = Math.min(limit || seats, seats);

  useEffect(() => {
    if (!open) return;
    const saved = cached.current;
    setError("");
    if (!saved) return;
    let current = true;
    setBusy(true);
    api<SpaceInvitePreview>("GET", "/api/space-invites/" + encodeURIComponent(saved.secret))
      .then(p => {
        if (!current) return;
        if (p.space_id !== space.id || p.role !== saved.invite.role || p.is_full || !p.uses_left) {
          cached.current = null;
          return;
        }
        setLink({ ...saved, invite: { ...saved.invite, include_signup: p.include_signup,
          uses_left: Math.min(p.uses_left, p.max_members - p.member_count) } });
      })
      .catch(err => {
        if (!current) return;
        if (err instanceof ApiError && [403, 404, 410].includes(err.status)) cached.current = null;
        else setError(err.message);
      })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [open, space.id, attempt]);

  if (!open) return null;

  function dismiss() {
    if (busy && !cached.current) return;
    setLink(null);
    setBusy(false);
    close();
  }

  async function generate() {
    if (busy || !count || cached.current) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<Link>("POST", "/api/spaces/" + space.id + "/invites", {
        role, max_uses: count, expires_in_hours: 168, include_signup: admin && signup,
      }, { timeoutMs: 15000 });
      cached.current = { ...result, url: workspaceEntryLink(result.url) };
      setLink(cached.current);
    } catch (err) {
      setError((err as Error).message);
    } finally { setBusy(false); }
  }

  const invite = link?.invite;
  return <div className="dialog-backdrop" onClick={dismiss}
    onKeyDown={e => { if (e.key === "Escape" && !e.nativeEvent.isComposing && !e.defaultPrevented) dismiss(); }}>
    <div className="dialog qr-modal" role="dialog" aria-modal="true" aria-label={tr("邀请同事")} onClick={e => e.stopPropagation()}>
      <div className="qr-modal-head">
        <h3>{tr("邀请同事加入「{name}」", { name: space.name })}</h3>
        <button type="button" autoFocus className="icon-btn" onClick={dismiss} aria-label={tr("关闭")}><Icon name="close" size={18} /></button>
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      {busy ? <p role="status">{tr("正在处理邀请…")}</p>
        : link && invite ? <>
          <QrCodeCard value={link.url} size={188} title={space.name}
            subtitle={tr("{role} · 还可加入 {n} 人 · 有效期至 {time}", {
              role: invite.role === "viewer" ? tr("只读成员") : tr("成员"), n: invite.uses_left, time: formatDateTime(invite.expires_at),
            })} />
          <p className="small muted">{invite.include_signup ? tr("此链接也可注册新账号，请仅发给受邀人。") : tr("已有账号的同事可共用此链接。")}</p>
          <a className="link-btn small" href={`#/w/${space.id}/settings/space/invite`} onClick={dismiss}>{tr("管理或撤销邀请")}</a>
        </> : cached.current ? <button className="btn" onClick={() => setAttempt(n => n + 1)}>{tr("重试")}</button>
          : !seats ? <p>{tr("该项目空间已满员（{max}/{max} 人），暂时无法加入。", { max: space.max_members })}</p>
            : <>
              <p className="small">{tr("一个链接可供多人加入，7 天有效。加入后可查看全部历史会话、附件与任务。")}</p>
              <div className="qr-inline-form">
                <select aria-label={tr("邀请角色")} value={role} onChange={e => setRole(e.target.value === "viewer" ? "viewer" : "member")}>
                  <option value="member">{tr("成员")}</option>
                  <option value="viewer">{tr("只读成员")}</option>
                </select>
                <select aria-label={tr("可用人数")} value={count} onChange={e => setLimit(Number(e.target.value))}>
                  {Array.from({ length: seats }, (_, i) => <option key={i} value={i + 1}>{tr("{n} 人可用", { n: i + 1 })}</option>)}
                </select>
              </div>
              {admin && <label className="small"><input type="checkbox" checked={signup} onChange={e => setSignup(e.target.checked)} />
                {tr("允许新同事用此链接注册（最多 {n} 个新账号）", { n: count })}</label>}
              <div className="dialog-actions">
                <button className="btn" onClick={dismiss}>{tr("稍后邀请")}</button>
                <button className="btn primary" onClick={() => void generate()}>{tr("生成邀请链接")}</button>
              </div>
            </>}
    </div>
  </div>;
}
