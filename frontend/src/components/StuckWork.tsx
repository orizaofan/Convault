import { useRef, useState } from "react";
import { api, type StuckInfo } from "../api";
import { uuid } from "../format";
import { localized, tk, tr } from "../i18n";
import { confirmDialog, notify } from "./Dialog";

const REASON: Record<StuckInfo["reason"], string> = localized({
  failed: tk("执行失败"),
  cancelled: tk("已取消"),
  question_expired: tk("提问超时未答"),
  interrupted: tk("执行中断"),
  unavailable: tk("执行者不可用"),
  unassigned: tk("未指定执行者"),
  declined: tk("执行者未接单"),
});

/** Why it stopped, and what is held up by it. */
export function stuckLine(s: StuckInfo) {
  const reason = REASON[s.reason] ?? tr("协作卡住了");
  return s.synthesis_title ? tr("{reason} ·「{title}」在等它", { reason, title: s.synthesis_title })
    : tr("{reason} · 整个协作在等它", { reason });
}

/** Asking the same executor again only helps when its previous attempt really ended. */
export const canRetry = (s: StuckInfo) => s.reason === "failed" || s.reason === "cancelled";

export function SkipBranch({ id, title, stuck, onDone }: {
  id: string; title: string; stuck: StuckInfo; onDone: () => void;
}) {
  if (!stuck.can_skip || !stuck.synthesis_id) return null;
  return <button type="button" className="btn small ghost" onClick={() => void confirmDialog({
    title: tr("跳过「{title}」？", { title }),
    body: <p>{tr("「{title}」将只汇总其余分工。这项任务和已有内容都会保留。", { title: stuck.synthesis_title ?? "" })}</p>,
    confirmLabel: tr("跳过这项分工"),
    busyLabel: tr("保存中…"),
    action: async () => {
      await api("POST", `/api/work-items/${stuck.synthesis_id}/collaboration/omit`, {
        branch_ids: [id], reason: tr("{reason}，本次汇总跳过", { reason: REASON[stuck.reason] ?? tr("协作卡住了") }),
      });
      onDone();
    },
  })}>{tr("跳过")}</button>;
}

/** Answers and executor choices need the open task, so the list links there for those. */
export function StuckRowActions({ id, title, stuck, href, onDone }: {
  id: string; title: string; stuck: StuckInfo; href: string; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const key = useRef<string>();
  async function retry() {
    if (busy) return;
    setBusy(true);
    key.current ??= uuid(); // a lost response is replayed, never dispatched twice
    try {
      await api("POST", `/api/work-items/${id}/continue`, { client_message_id: key.current });
      key.current = undefined;
      notify(tr("已重新派给原执行者"), "info");
      onDone();
    } catch (e) {
      notify(tr("未保存：{message}", { message: (e as Error).message }));
    } finally { setBusy(false); }
  }
  return <div className="stuck-actions">
    {canRetry(stuck)
      ? <button type="button" className="btn small" disabled={busy} onClick={() => void retry()}>{tr("重试")}</button>
      : <a className="btn small" href={href}>{stuck.reason === "question_expired" ? tr("补充回答")
        : stuck.reason === "interrupted" ? tr("去处理") : stuck.reason === "unassigned" ? tr("指定执行者") : tr("更换执行者")}</a>}
    <SkipBranch id={id} title={title} stuck={stuck} onDone={onDone} />
  </div>;
}
