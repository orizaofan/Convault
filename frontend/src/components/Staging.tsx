import { useState } from "react";
import { api } from "../api";
import { formatBytes, formatDateTime } from "../format";
import { tr } from "../i18n";
import { useSingleAction } from "../useActionCooldown";
import HelpLink from "./HelpLink";
import Icon from "./Icon";
import { SettingsReadNotice, useSettingsRead } from "./SettingsRead";
import { deleteCopy, destination, offered, type Provider, STAGE_STATE } from "./stagingActions";

interface StagedRow {
  id: string;
  provider: string;
  object_name?: string;
  state: string;
  size_bytes: number;
  expires_at: string;
  delete_attempts: number;
  last_error: string | null;
  upload_error: string | null;
  overdue: boolean;
  deleted_at: string | null;
}

function DestinationRow({ provider: p }: { provider: Provider }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; detail: string } | null>(null);
  const test = useSingleAction(async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api<{ ok: boolean; detail: string }>("POST", `/api/staging/providers/${p.provider}/test`));
    } catch (err) {
      setResult({ ok: false, detail: (err as Error).message });
    } finally {
      setBusy(false);
    }
  });
  const methods = p.capabilities?.download_methods ?? [];
  return (
    <div className="settings-row stage-destination">
      <Icon name={p.provider === "local" ? "server" : "cloud"} size={20} />
      <div className="settings-row-text">
        <div className="settings-row-title">{destination(p.provider)}
          {p.configured && <span className="pill ok">{tr("已配置")}</span>}
        </div>
        {!p.configured ? <div className="error-text small">{tr("配置错误：{error}", { error: p.error || tr("请检查服务器配置") })}</div> :
          <div className="settings-row-sub">{methods.map(m => m === "proxy" ? tr("通过服务器下载") :
            m === "signed_url" ? tr("限时直链下载") : m).join(" · ")}</div>}
        <div role="status" className={result?.ok ? "settings-row-sub" : "small error-text"}>
          {result && (result.ok ? tr("访问测试通过") : tr("访问测试失败：{detail}", { detail: result.detail }))}
        </div>
      </div>
      {p.configured && <button className="btn small" disabled={busy} onClick={test}>{busy ? tr("测试中…") : tr("测试访问")}</button>}
    </div>
  );
}

export default function Staging() {
  const providers = useSettingsRead<{ items: Provider[] }>("/api/staging/providers");
  const copies = useSettingsRead<{ items: StagedRow[] }>("/api/staging");
  const locations = providers.data?.items.filter(offered);
  return (
    <div className="settings-page staging-page">
      <header className="settings-page-head">
        <div>
          <div className="settings-head-title">
            <h3>{tr("导出暂存")}</h3>
            <HelpLink topic="admin" anchor="staging" label={tr("导出暂存说明")} />
          </div>
          <p className="muted">{tr("通过限时链接下载副本。副本到期自动清理，原件保留在服务器上。")}</p>
        </div>
      </header>
      <h4 className="settings-group-title">{tr("暂存位置")}</h4>
      <SettingsReadNotice label={tr("暂存位置")} read={providers} />
      {locations && <section className="settings-group" aria-label={tr("暂存位置")}>
        {locations.map(p => <DestinationRow key={p.provider} provider={p} />)}
        {!locations.length && <div className="settings-row muted small">{tr("当前服务器未启用导出暂存。")}</div>}
      </section>}
      <h4 className="settings-group-title">{tr("暂存副本")}</h4>
      <SettingsReadNotice label={tr("暂存副本")} read={copies} />
      {copies.data && <section className="settings-group" aria-label={tr("暂存副本")}>
        {!copies.data.items.length && <div className="settings-row">
          <Icon name="archive" size={20} />
          <div className="settings-row-text">
            <div className="settings-row-title">{tr("暂无暂存副本")}</div>
            {locations?.some(p => p.configured) && <div className="settings-row-sub">{tr("生成导出包后，选择「暂存副本」设置保留时长。")}</div>}
          </div>
        </div>}
        {copies.data.items.map(r => (
          <div className="settings-row" key={r.id}>
            <div className="settings-row-text">
              <div className="settings-row-title" title={r.id}>{r.object_name || r.id}
                <span className={`pill ${r.overdue || r.upload_error || r.last_error ? "err" : r.state === "active" ? "ok" : ""}`}>
                  {STAGE_STATE[r.state] ?? r.state}
                </span>
              </div>
              <div className="settings-row-sub">{destination(r.provider)} · {formatBytes(r.size_bytes)} · {r.deleted_at
                ? tr("删除于 {time}", { time: formatDateTime(r.deleted_at) })
                : tr("到期于 {time}", { time: formatDateTime(r.expires_at) })}</div>
              {(r.upload_error || r.last_error || r.overdue) && <div className="small error-text">
                {r.upload_error && tr("上传：{upload_error} ", { upload_error: r.upload_error })}
                {r.last_error && tr("删除（{delete_attempts} 次）：{last_error} ", { delete_attempts: r.delete_attempts, last_error: r.last_error })}
                {r.overdue && tr("已逾期未删除")}
              </div>}
            </div>
            {r.state === "active" && <button className="link-btn danger" onClick={() => deleteCopy(r.id, copies.reload)}>{tr("删除副本")}</button>}
          </div>
        ))}
      </section>}
    </div>
  );
}
