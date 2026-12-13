import Brand from "./Brand";
import { useSingleAction } from "../useActionCooldown";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, SignupInvitePreview, UserRole } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import GoogleAuthButton, { useGoogleAuthNotice } from "./GoogleAuthButton";
import LangSwitch from "./LangSwitch";
import { useLoginCaptcha } from "./LoginCaptcha";
import type { LoginResult } from "./Login";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,49}$/;

export default function JoinView({
  secret,
  currentUsername,
  onLogout,
  onJoined,
  nextHash = "/#/",
}: {
  nextHash?: string;
  secret: string;
  currentUsername?: string;
  onLogout?: () => Promise<void> | void;
  onJoined: (user: LoginResult) => void;
}) {
  const [preview, setPreview] = useState<SignupInvitePreview | null>(null);
  const [openOptions, setOpenOptions] = useState<{ google: boolean; require_invite: boolean } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [createdPending, setCreatedPending] = useState(false);
  const googleNotice = useGoogleAuthNotice();
  const mountedRef = useRef(true);
  const captcha = useLoginCaptcha(username, busy, setError);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError("");
    setPreview(null);
    setOpenOptions(null);
    setError("");
    setCreatedPending(false);
    if (!secret) {
      api<{ google?: boolean; require_invite?: boolean }>("GET", "/api/auth/providers")
        .then((r) => {
          if (alive) setOpenOptions({ google: Boolean(r?.google), require_invite: r?.require_invite !== false });
        })
        .catch((err) => {
          if (alive) setLoadError((err as Error).message);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
      return () => {
        alive = false;
      };
    }
    api<SignupInvitePreview>("GET", `/api/auth/signup-invites/${encodeURIComponent(secret)}`)
      .then((p) => {
        if (alive) setPreview(p);
      })
      .catch((err) => {
        if (alive) setLoadError((err as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [secret]);

  async function pollLogin(pw: string): Promise<boolean> {
    setProvisioning(true);
    setError("");
    for (let i = 0; i < 20; i++) {
      if (!mountedRef.current) return false;
      await sleep(750);
      if (!mountedRef.current) return false;
      try {
        const logged = await captcha.login(pw);
        if (!mountedRef.current) return false;
        window.location.hash = nextHash.slice(1);
        onJoined(logged);
        return true;
      } catch (pollErr) {
        if (pollErr instanceof ApiError && pollErr.status === 409) continue;
        throw pollErr;
      }
    }
    if (mountedRef.current) {
      setError(tr("账号已创建，工作区仍在初始化中，请稍后点击重试登录或返回登录页。"));
    }
    return false;
  }

  const submit = useSingleAction(async () => {
    if (busy || captcha.blocked) return;
    const u = username.trim();
    if (createdPending) {
      setBusy(true);
      try {
        await pollLogin(password);
      } catch (err) {
        if (mountedRef.current) setError((err as Error).message);
      } finally {
        if (mountedRef.current) {
          setBusy(false);
          setProvisioning(false);
        }
      }
      return;
    }
    if (!USERNAME_RE.test(u)) {
      setError(tr("用户名需为 2–50 位字母、数字、点、下划线或连字符，且以字母或数字开头。"));
      return;
    }
    if (password.length < 10 || password.length > 500) {
      setError(tr("密码长度至少 10 位。"));
      return;
    }
    if (password !== confirmPw) {
      setError(tr("两次输入的密码不一致。"));
      return;
    }
    setBusy(true);
    setError("");
    googleNotice.clearError();
    try {
      const r = await api<{
        status: string;
        user_id: number;
        username: string;
        role: UserRole;
        avatar_url?: string | null;
        onboarding_pending?: boolean;
        bot_risk_ack?: boolean;
      }>("POST", "/api/auth/register", {
        invite: secret,
        username: u,
        password,
      });
      if (!mountedRef.current) return;
      if (r.status === "active") {
        window.location.hash = nextHash.slice(1);
        onJoined({
          user_id: r.user_id,
          username: r.username,
          role: r.role,
          avatar_url: r.avatar_url,
          onboarding_pending: r.onboarding_pending ?? true,
          bot_risk_ack: r.bot_risk_ack ?? false,
        });
        return;
      }
      setCreatedPending(true);
      await pollLogin(password);
    } catch (err) {
      if (mountedRef.current) setError((err as Error).message);
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setProvisioning(false);
      }
    }
  });

  const stateMessage = (s: SignupInvitePreview["state"]) =>
    s === "expired"
      ? tr("该注册邀请已过期，请联系管理员重新生成。")
      : s === "revoked"
        ? tr("该注册邀请已被撤销。")
        : tr("该注册邀请已达到最大使用次数。");

  return (
    <div className="login-page">
      <LangSwitch className="login-lang" />
      <form className="login-card" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <Brand />
        <h1>{secret ? tr("受邀注册") : tr("创建账号")}</h1>
        <p className="muted">{tr("创建独立的个人工作区，所有资料与其他用户严格隔离。")}</p>

        {currentUsername && (
          <>
            <div className="error-text small">
              {tr("你当前已登录为 {username}。如需注册新账号，请先退出当前登录。", { username: currentUsername })}
            </div>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              {onLogout && (
                <button type="button" className="btn primary" onClick={() => onLogout()}>
                  {tr("退出当前登录")}
                </button>
              )}
              <a className="btn" href={nextHash.slice(1)}>{tr("返回会话")}</a>
            </div>
          </>
        )}

        {loading && <p className="muted small">{tr("正在校验邀请链接…")}</p>}

        {!loading && loadError && (
          <>
            <div className="error-text">{loadError}</div>
            <a className="btn" href={nextHash.slice(1)}>{tr("返回登录")}</a>
          </>
        )}

        {!loading && !loadError && secret && preview && preview.state !== "open" && (
          <>
            <div className="error-text">{stateMessage(preview.state)}</div>
            <a className="btn" href={nextHash.slice(1)}>{tr("返回登录")}</a>
          </>
        )}

        {!loading && !loadError && !secret && openOptions && openOptions.require_invite && (
          <>
            <div className="error-text">{tr("当前未开放自助注册，请联系管理员获取注册邀请链接。")}</div>
            <a className="btn" href={nextHash.slice(1)}>{tr("返回登录")}</a>
          </>
        )}

        {!loading && !loadError && (secret ? preview?.state === "open" : openOptions?.require_invite === false) && !currentUsername && (
          <>
            {preview?.note && <p className="small">{tr("备注：{note}", { note: preview.note })}</p>}
            {preview && (
              <p className="muted small">
                {tr("剩余可用 {n} 次 · 有效期至 {at}", { n: preview.uses_left, at: formatDateTime(preview.expires_at) })}
              </p>
            )}
            {(preview?.google_enabled || (!secret && openOptions?.google)) && !createdPending && (
              <>
                <GoogleAuthButton
                  post={{ path: "/api/auth/google/register", body: { invite: secret, username: username.trim(), next: nextHash } }}
                  label={tr("使用 Google 免密注册并进入")}
                />
                <div className="auth-divider"><span>{tr("或设置用户名与密码")}</span></div>
              </>
            )}
            <label>
              {tr("用户名")}
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={tr("2–50 位字母、数字、._-")}
                minLength={2}
                maxLength={50}
                autoComplete="username"
                autoFocus
                disabled={busy || createdPending}
              />
            </label>
            <label>
              {tr("密码（至少 10 位）")}
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={10}
                maxLength={500}
                autoComplete="new-password"
                disabled={busy || createdPending}
              />
            </label>
            {!createdPending && (
              <label>
                {tr("确认密码")}
                <input
                  type="password"
                  value={confirmPw}
                  onChange={(e) => setConfirmPw(e.target.value)}
                  minLength={10}
                  maxLength={500}
                  autoComplete="new-password"
                  disabled={busy}
                />
              </label>
            )}
            {createdPending && captcha.field}
            {(error || googleNotice.error) && <div className="error-text">{error || googleNotice.error}</div>}
            <button
              className="btn primary"
              disabled={busy || captcha.blocked || (!createdPending && (username.trim().length < 2 || password.length < 10 || !confirmPw))}
            >
              {provisioning
                ? tr("正在初始化独立工作区…")
                : createdPending
                  ? captcha.retry || tr("重试登录")
                  : busy
                    ? tr("创建中…")
                    : tr("创建账号并进入")}
            </button>
            <a className="link-btn small" href={nextHash.slice(1)}>{tr("已有账号？返回登录")}</a>
          </>
        )}
      </form>
    </div>
  );
}
