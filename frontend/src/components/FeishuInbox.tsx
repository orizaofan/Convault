import { useState } from "react";
import { api } from "../api";
import { tr } from "../i18n";

type Connection = { id: string; provider: string; enabled?: boolean; feishu_private?: boolean; private_notifications?: boolean; notification_secret_present?: boolean; private_inbox?: string; webhook_url?: string };

export default function FeishuInbox({ connections, reload }: {connections: Connection[]; reload: () => void}) {
  const [secret,setSecret] = useState("");
  const [code,setCode] = useState("");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const c = connections.find(x => x.provider === "feishu" && x.feishu_private !== false);
  async function run(fn:()=>Promise<unknown>) {
    setError(""); setBusy(true);
    try { await fn(); reload(); }
    catch(e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return <details className="card" style={{padding:16,overflowWrap:"anywhere"}}>
    <summary>{tr("飞书私密收件箱")}</summary>
    <p className="muted small">{tr("绑定后只保存你私发或转发给机器人的单条文本。发送 /unbind 可停止接收。")}</p>
    {error && <p role="alert">{error}</p>}
    {!c ? <form autoComplete="off" onSubmit={e=>{
      e.preventDefault();
      const data=Object.fromEntries(new FormData(e.currentTarget));
      void run(()=>api("POST","/api/im/feishu",data));
    }}>
      <label className="field">App ID<input name="app_id" required pattern="cli_[a-zA-Z0-9]+" /></label>
      <label className="field">Encrypt Key<input type="password" autoComplete="new-password" required minLength={16} name="encrypt_key"/></label>
      <label className="field">Verification Token<input type="password" autoComplete="new-password" required minLength={16} name="verification_token"/></label>
      <button className="btn primary" disabled={busy}>{tr("保存飞书配置")}</button>
    </form> : <>
      <p className="small">{tr("事件订阅地址")} <code>{c.webhook_url}</code></p>
      {c.private_inbox ? <>
        <div className="field">
          <p className="muted small">{tr('可开启收件回执、待回答、待验收和验收完成通知，仅发送给绑定的本人。通知只含状态与登录链接。')}</p>
          {!c.private_notifications && <label className="field">App Secret<input type="password" autoComplete="new-password" value={secret} onChange={e => setSecret(e.target.value)} /></label>}
          <button className="btn small" disabled={busy || (!c.private_notifications && !c.notification_secret_present && secret.length < 16)} onClick={() => void run(async () => {
            await api('PUT', `/api/im/feishu/${c.id}/notifications`, {enabled: !c.private_notifications, ...(secret ? {app_secret: secret} : {})});
            setSecret('');
          })}>{c.private_notifications ? tr('停止飞书通知') : tr('开启飞书通知')}</button>
        </div>
        <a href={`#/c/${c.private_inbox}`}>{tr("打开收件箱")}</a>{" "}
        <button className="btn small" disabled={busy} onClick={()=>void run(async()=>{
          await api("DELETE",`/api/im/feishu/${c.id}/pair`);setCode("");
        })}>{tr("解除飞书绑定")}</button>
      </> : <>
        <button className="btn" disabled={busy || !c.enabled} onClick={()=>void run(async()=>{
          setCode((await api<{code:string}>("POST",`/api/im/feishu/${c.id}/pair`)).code);
        })}>{tr("生成一次性绑定码")}</button>{" "}
        <button className="btn" onClick={reload}>{tr("刷新")}</button>
        {code && <p>{tr("15 分钟内私发给机器人，请勿分享")} <code style={{userSelect:"all"}}>{code}</code></p>}
      </>}
    </>}
  </details>;
}
