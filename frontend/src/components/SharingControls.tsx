import { useContext, useEffect, useState } from "react";
import { RouteVisible } from "../layout";
import { api } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { confirmDialog, notify } from "./Dialog";
import "./SharingControls.css";

export function useShareRefresh(enabled = true, interval = 12000) {
  const visible = useContext(RouteVisible);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!visible || !enabled) return;
    const refresh = () => { if (!document.hidden) setTick(t => t + 1); };
    const timer = window.setInterval(refresh, interval);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [visible, enabled, interval]);
  return tick;
}

export const periods = [1, 7, 30];

export function confirmStopGroup(name: string) {
  return confirmDialog({
    title: tr("终止「{name}」在本组的共享？", { name }),
    body: tr("本组和通过本组接入的所有独立工作区都会立即停用该智能体。原入组码不能再接入它。重新共享需发新码，成员确认后沿用原到期日。其他组不受影响。"),
    danger: true, confirmLabel: tr("终止本组共享"),
  });
}

export function SharingControls({ spaceId, agentId, name, expires, expired, busy, run, externalGroup }: {
  externalGroup?: boolean;
  spaceId: number;
  agentId: string;
  name: string;
  expires?: string | null;
  expired?: boolean;
  busy: boolean;
  run: (fn: () => Promise<unknown>, okMsg?: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);

  async function change(mode: "extend" | "limit" | "unlimited" | "expire_now", days?: number) {
    const stop = mode === "expire_now";
    if (mode !== "extend") {
      const title = stop ? (externalGroup ? tr("仅结束本组的使用期？") : tr("立即结束共享？")) : mode === "limit" ? tr("改为限时共享？") : tr("改为长期共享？");
      const message = stop && externalGroup
        ? tr("仅本组立即到期，已接入的独立工作区仍按各自期限使用。如需全部停用，请选择「终止本组共享」。")
        : stop ? tr("「{name}」将立即失去空间访问权限，执行中的任务需重新领取。未使用的 Key 仍可重新激活共享。", { name })
        : mode === "limit"
          ? tr("「{name}」当前长期有效。确认后将在 {time} 到期。", { name, time: formatDateTime(new Date(Date.now() + days! * 86400000).toISOString()) })
          : tr("「{name}」将持续访问本空间，已兑换的时长不再单独计算。", { name });
      if (!await confirmDialog({ title, body: message, danger: stop, confirmLabel: stop ? (externalGroup ? tr("仅本组到期") : tr("立即到期")) : tr("确认更改") })) return;
    }
    await run(async () => {
      const r = await api<{ expires_at: string | null }>("PATCH", `/api/spaces/${spaceId}/participants/${agentId}`, {
        duration_mode: mode, expected_expires_at: expires ?? undefined,
        ...(days ? { duration_unit: "day", duration_value: days } : {}),
      });
      setOpen(false);
      notify(stop ? tr("共享已到期") : r.expires_at ? tr("有效期至 {time}", { time: formatDateTime(r.expires_at) }) : tr("长期有效"), "info");
    });
  }

  return <div className="share-controls">
    <button type="button" className="btn small" disabled={busy} aria-expanded={open} onClick={() => setOpen(!open)}>
      {expires ? tr("调整时限") : tr("改为限时共享")}
    </button>
    {open && <div className="share-actions share-inset">
      <span className="small muted">{expires && !expired ? tr("在当前期限上增加") : tr("从现在起共享")}</span>
      {periods.map(n => <button key={n} type="button" className="btn small" disabled={busy}
        onClick={() => void change(expires ? "extend" : "limit", n)}>{tr("{n} 天", { n })}</button>)}
      {expires && <>
        <button className="btn small ghost" type="button" disabled={busy} onClick={() => void change("unlimited")}>{tr("改为长期共享")}</button>
        {!expired && <button className="btn small danger ghost" type="button" disabled={busy} onClick={() => void change("expire_now")}>{externalGroup ? tr("仅本组到期") : tr("立即到期")}</button>}
      </>}
    </div>}
  </div>;
}
