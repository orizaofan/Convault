import { useEffect, useState, useLayoutEffect, useRef } from "react";
import { api, OrgInvitePreview } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import Icon from "./Icon";
import Login, { LoginResult } from "./Login";

interface Props {
  secret: string;
  authed: boolean;
  username?: string;
  onLogin: (u: LoginResult) => void;
  onJoined: (org: { id: number; name: string; role: string }) => void;
}

export default function OrgJoinView({ secret, authed, username, onLogin, onJoined }: Props) {
  const [preview, setPreview] = useState<OrgInvitePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [joining, setJoining] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    api<OrgInvitePreview>("GET", `/api/org-invites/${encodeURIComponent(secret)}`)
      .then((p) => {
        if (active) setPreview(p);
      })
      .catch((e) => {
        if (active) setError((e as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [secret]);

  async function accept() {
    if (joining || loading || !preview) return;
    const route = window.location.hash;
    setJoining(true);
    setError("");
    try {
      const res = await api<{ already_member: boolean; organization: { id: number; name: string; role: string } }>(
        "POST",
        `/api/org-invites/${encodeURIComponent(secret)}/accept`,
      );
      if (mounted.current && window.location.hash === route) onJoined(res.organization);
    } catch (e) {
      setError((e as Error).message);
      setJoining(false);
    }
  }

  if (loading) {
    return <div className="splash" role="status">{tr("正在验证组织邀请…")}</div>;
  }

  if (!preview) {
    return (
      <div className="auth-wrap">
        <div className="auth-card space-join-card">
          <h2>{tr("邀请链接不可用")}</h2>
          <p className="muted">{error || tr("该邀请链接可能已过期、被撤销或已用完。")}</p>
          <a className="btn primary" href="#/">{tr("返回 Convault")}</a>
        </div>
      </div>
    );
  }

  if (!authed) {
    return (
      <div className="space-join-auth">
        <div className="space-join-banner">
          <Icon name="users" size={18} />
          <span>
            {tr("登录后即可加入工作组织「{name}」（{count}/{max} 人）", {
              name: preview.organization_name,
              count: preview.member_count,
              max: preview.max_members,
            })}
          </span>
        </div>
        <Login onLogin={onLogin} nextHash={`/#/org-join/${encodeURIComponent(secret)}`} />
      </div>
    );
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card space-join-card">
        <div className="space-join-icon" aria-hidden>
          <Icon name="users" size={26} />
        </div>
        <h2>{tr("受邀加入工作组织")}</h2>
        <div className="space-join-name">{preview.organization_name}</div>
        <p>{tr("加入后可与组织成员协作，并共享或使用组织内的智能体名录。")}</p>
        <div className="space-join-meta">
          <span className="tag">{preview.role === "admin" ? tr("管理员") : tr("成员")}</span>
          <span className="tag">{tr("{count} / {max} 人", { count: preview.member_count, max: preview.max_members })}</span>
        </div>
        {preview.note && <p className="muted small">{tr("备注：{note}", { note: preview.note })}</p>}
        <p className="muted small">
          {tr("当前账号：{username} · 链接有效期至 {time}", {
            username: username || "",
            time: formatDateTime(preview.expires_at),
          })}
        </p>
        {error && <div className="error-text small" role="alert">{error}</div>}
        {preview.is_full ? (
          <div className="notice-inline error" role="alert">
            {tr("该组织已满员（{max}/{max} 人），暂时无法加入。", { max: preview.max_members })}
          </div>
        ) : (
          <button type="button" className="btn primary block" onClick={() => void accept()} disabled={joining}>
            {joining ? tr("加入中…") : tr("加入工作组织")}
          </button>
        )}
        <a className="link-btn small" href="#/">{tr("暂不加入，返回我的空间")}</a>
      </div>
    </div>
  );
}
