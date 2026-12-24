import { useEffect, useState } from "react";
import { api, ApiError, SpaceInvitePreview, SpaceSummary } from "../api";
import { formatDateTime } from "../format";
import { tk, tr } from "../i18n";
import Icon from "./Icon";
import Login, { LoginResult } from "./Login";

interface Props {
  secret: string;
  targetConvId?: string;
  authed: boolean;
  username?: string;
  spaces: SpaceSummary[] | null;
  onLogout: () => Promise<void>;
  onLogin: (u: LoginResult) => void;
  onJoined: (space: SpaceSummary, targetConvId?: string) => void;
}

export default function SpaceJoinView({ secret, targetConvId, authed, username, spaces, onLogout, onLogin, onJoined }: Props) {
  const [preview, setPreview] = useState<SpaceInvitePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [retryable, setRetryable] = useState(false);
  const [joining, setJoining] = useState(false);
  const [conflictAccount, setConflictAccount] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  // A slow workspace list must not prevent a valid invitation from opening.
  const [waited, setWaited] = useState(false);
  const checkingSpaces = authed && preview?.role === "external" && spaces === null;
  useEffect(() => {
    if (!checkingSpaces) return;
    const timer = window.setTimeout(() => setWaited(true), 2000);
    return () => window.clearTimeout(timer);
  }, [checkingSpaces]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setRetryable(false);
    setError("");
    api<SpaceInvitePreview>("GET", `/api/space-invites/${encodeURIComponent(secret)}`)
      .then((p) => {
        if (active) setPreview(p);
      })
      .catch((e) => {
        if (!active) return;
        setGone(e instanceof ApiError && e.status === 410);
        setRetryable(e instanceof ApiError && (e.status === 0 || e.status >= 500 || e.status === 408));
        setError((e as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [secret, attempt]);

  async function accept() {
    if (joining || !preview) return;
    setJoining(true);
    setError("");
    try {
      const res = await api<{ already_member: boolean; space: SpaceSummary }>(
        "POST",
        `/api/space-invites/${encodeURIComponent(secret)}/accept`,
        { space_id: preview.space_id },
      );
      onJoined(res.space, preview?.role === "external" ? undefined : targetConvId);
    } catch (e) {
      // Membership may have changed since the space list was loaded.
      if (e instanceof ApiError && e.status === 400 && e.data?.detail === tk("已是共享空间成员，无法通过外部邀请切换身份")) {
        setConflictAccount(username ?? null);
      } else if (e instanceof ApiError && e.status === 410 && e.data?.detail !== tk("独立工作区暂不可用")) {
        setGone(true);
        setPreview(null);
      } else {
        setError((e as Error).message);
      }
      setJoining(false);
    }
  }

  if (loading || (checkingSpaces && !waited)) {
    return <div className="splash" role="status">{tr("正在验证空间邀请…")}</div>;
  }

  if (!preview) {
    return (
      <div className="auth-wrap">
        <div className="auth-card space-join-card">
          <h2>{retryable ? tr("暂时无法验证邀请") : tr("邀请链接不可用")}</h2>
          <p className="muted">{gone ? tr("邀请已失效或名额已用完。如果已加入，请用加入时的账号打开空间；还未加入，请向邀请人索取新链接。") : error || tr("该邀请链接可能已过期、被撤销或已用完。")}</p>
          {gone && authed && spaces?.filter(s => s.kind === "external_room" && s.role === "owner").map(s => (
            <a key={s.id} className="btn" href={`#/w/${s.id}/settings/space`}>{tr("我的工作区 · {name}", { name: s.name })}</a>
          ))}
          {retryable && <button type="button" className="btn primary" onClick={() => setAttempt(n => n + 1)}>{tr("重试")}</button>}
          <a className={retryable ? "link-btn small" : "btn primary"} href="#/">{tr("返回 Convault")}</a>
        </div>
      </div>
    );
  }

  if (!authed) {
    return (
      <div className="space-join-auth">
        <div className="space-join-banner">
          <Icon name="users" size={18} />
          <span>{preview.role === "external" ? tr("登录后加入「{name}」，创建独立工作区", { name: preview.space_name }) : tr("登录后即可加入项目空间「{name}」（{count}/{max} 人）", { name: preview.space_name, count: preview.member_count, max: preview.max_members })}</span>
        </div>
        {preview.include_signup && <p className="small">{tr("已有账号请登录，新同事可以直接创建账号。")}</p>}
        <Login
          onLogin={onLogin}
          signupInvite={preview.include_signup ? secret : undefined}
          nextHash={`/#/space-join/${encodeURIComponent(secret)}${targetConvId ? `?conv=${encodeURIComponent(targetConvId)}` : ""}`}
        />
      </div>
    );
  }

  if (preview.role === "external" && (spaces?.some(s => s.id === preview.space_id) || conflictAccount === username)) {
    return (
      <div className="auth-wrap">
        <div className="auth-card space-join-card">
          <h2>{tr("你已是该协作组的内部成员")}</h2>
          <div className="space-join-name">{preview.space_name}</div>
          <p>{tr("账号 {username} 可直接进入协作组。要创建独立工作区，请换用未加入本组的账号。", { username: username || "" })}</p>
          <a className="btn primary block" href={`#/w/${preview.space_id}/`}>{tr("进入已有协作组")}</a>
          <button type="button" className="btn block" onClick={() => void onLogout()}>{tr("退出并用其他账号加入")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card space-join-card">
        <div className="space-join-icon" aria-hidden>
          <Icon name="users" size={26} />
        </div>
        <h2>{preview.space_kind === "external_group" ? tr("受邀加入外部协作组") : tr("受邀加入项目空间")}</h2>
        <div className="space-join-name">{preview.space_name}</div>
        {preview.space_description && <p className="muted small">{preview.space_description}</p>}
        <p>{preview.role === "external"
          ? tr("已加入本组？将沿用原工作区，新增智能体需你确认接入。组管理员和其他成员默认无法查看内容。你邀请的人和接入的智能体可读取历史会话和文件。")
          : tr("加入后可查看项目全部历史会话、附件与任务。")}</p>
        <div className="space-join-meta">
          {preview.space_kind === "external_group" && <span className="tag ok">{tr("外部协作组")}</span>}
          <span className="tag">{preview.role === "external" ? tr("外部成员") : preview.role === "viewer" ? tr("只读成员") : preview.role === "admin" ? tr("管理员") : tr("成员")}</span>
          {preview.role !== "external" && <span className="tag">{tr("{count} / {max} 人", { count: preview.member_count, max: preview.max_members })}</span>}
        </div>
        {preview.role === "external" && <p className="muted small">{tr("确认领取会占用此码的一个名额。已有工作区将继续使用，智能体有效期不变。")}</p>}
        {preview.note && <p className="muted small">{tr("备注：{note}", { note: preview.note })}</p>}
        <p className="muted small">{tr("当前账号：{username} · 链接有效期至 {time}", { username: username || "", time: formatDateTime(preview.expires_at) })}</p>
        {error && <div className="error-text small" role="alert">{error}</div>}
        {preview.is_full ? (
          <div className="notice-inline error" role="alert">
            {tr("该项目空间已满员（{max}/{max} 人），暂时无法加入。", { max: preview.max_members })}
          </div>
        ) : (
          <button type="button" className="btn primary block" onClick={() => void accept()} disabled={joining}>
            {joining ? tr("加入中…") : preview.role === "external" ? tr("进入独立工作区") : targetConvId ? tr("加入并打开会话") : tr("加入项目空间")}
          </button>
        )}
        <a className="link-btn small" href="#/">{tr("暂不加入，返回我的空间")}</a>
      </div>
    </div>
  );
}
