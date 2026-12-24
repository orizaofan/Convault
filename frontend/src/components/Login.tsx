import { BrandMark } from "./Brand";
import { useSingleAction } from "../useActionCooldown";
import { useEffect, useState } from "react";
import { api, url, UserRole } from "../api";
import { tr } from "../i18n";
import GoogleAuthButton, { useGoogleAuthNotice } from "./GoogleAuthButton";
import { useLoginCaptcha } from "./LoginCaptcha";
import LangSwitch from "./LangSwitch";
import { QrScannerModal } from "./QrCode";

export interface LoginResult {
  user_id: number;
  username: string;
  role: UserRole;
  avatar_url?: string | null;
  onboarding_pending?: boolean;
  bot_risk_ack?: boolean;
}

export default function Login({
  onLogin,
  signupInvite,
  nextHash = "/#/",
}: {
  onLogin: (user: LoginResult) => void;
  signupInvite?: string;
  nextHash?: string;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [requireInvite, setRequireInvite] = useState(true);
  const googleNotice = useGoogleAuthNotice();
  const captcha = useLoginCaptcha(username, busy, setError);

  useEffect(() => {
    let alive = true;
    api<{ google?: boolean; require_invite?: boolean }>("GET", "/api/auth/providers")
      .then((r) => {
        if (alive) {
          setGoogleEnabled(Boolean(r?.google));
          setRequireInvite(r?.require_invite !== false);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const submit = useSingleAction(async () => {
    if (busy || captcha.blocked || !username.trim() || !password) return;
    setBusy(true);
    setError("");
    googleNotice.clearError();
    try {
      const r = await captcha.login(password);
      onLogin(r);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  });

  const shownError = error || googleNotice.error;
  const googleStartHref = url(`/api/auth/google/start?mode=login&next=${encodeURIComponent(nextHash)}`);

  return (
    <div className="login-page">
      <LangSwitch className="login-lang" />
      <form className="login-card" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <header className="login-brand">
          <BrandMark size={46} />
          <div>
            <h1>Convault</h1>
            <p className="muted">{tr("智能会话空间")}</p>
          </div>
        </header>
        {googleEnabled && (
          <>
            <GoogleAuthButton href={googleStartHref} label={tr("使用 Google 登录")} />
            <div className="auth-divider"><span>{tr("或使用账号密码")}</span></div>
          </>
        )}
        <label>
          {tr("用户名")}
          <input disabled={busy || captcha.refreshing} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus={!googleEnabled} />
        </label>
        <label>
          {tr("密码")}
          <input type="password" disabled={busy} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        {captcha.field}
        {shownError && <div className="error-text" role="alert">{shownError}</div>}
        <button className="btn primary" disabled={busy || captcha.blocked || !username.trim() || !password}>
          {busy ? tr("登录中…") : captcha.retry || tr("登录")}
        </button>
        {requireInvite && signupInvite && <a className="link-btn small" href={"#/join/" + encodeURIComponent(signupInvite)}>{tr("创建账号")}</a>}
        {!requireInvite && (
          <a className="link-btn small" href={nextHash === "/#/" ? "#/register" : `#/register?next=${encodeURIComponent(nextHash)}`}>{tr("创建账号")}</a>
        )}
        {nextHash === "/#/" && (
          <button type="button" className="link-btn" disabled={busy} onClick={() => setJoinOpen(true)}>
            {tr("扫码或输入入组 Key")}
          </button>
        )}
      </form>
      {joinOpen && <QrScannerModal open onClose={() => setJoinOpen(false)} />}
    </div>
  );
}
