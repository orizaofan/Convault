import type { ToolTraceItem, WorkStatus, WorkSummary } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";

// A trace event can reach the open inspector before the next list snapshot. Never
// reuse notification history from a previous assignment or from an unrelated event.
export function withLatestReceipt(w: WorkSummary, traces: ToolTraceItem[]): WorkSummary {
  const phase = w.phase;
  if (w.status !== "pending" || !w.executor ||
      (phase?.code !== "waiting_claim" && phase?.code !== "waiting_executor")) return w;
  const since = Date.parse(w.updated_at);
  const latest = phase.wake_receipt ? Date.parse(phase.wake_receipt.at) : 0;
  for (let i = traces.length - 1; i >= 0; i--) {
    const t = traces[i];
    if (t.source !== "webhook" || t.work_item_id !== w.work_item_id || t.token_id !== w.executor.token_id ||
        (t.conversation_id && t.conversation_id !== w.conversation_id) ||
        !["webhook:work_assigned", "webhook:work_answered", "webhook:manual"].includes(t.tool_name)) continue;
    const sent = typeof t.summary?.occurred_at === "string" ? t.summary.occurred_at : t.created_at;
    if (!(Date.parse(t.created_at) >= Math.max(since, latest) && Date.parse(sent) >= since)) continue;
    return { ...w, phase: { ...phase, wake_receipt: { ok: t.ok, at: t.created_at } } };
  }
  return w;
}

export function progressStamp(w: WorkSummary) {
  const ph = w.phase;
  return ph?.claimed_at && w.status === "in_progress"
    ? tr("第 {attempt} 次执行 · {time} 领取", { attempt: ph.attempt ?? 1, time: formatDateTime(ph.claimed_at) })
    : ph?.assessed_at && w.status === "pending" && ph.wake_receipt?.ok !== false
      ? tr("查看任务 · {time}", { time: formatDateTime(ph.assessed_at) })
    : ph?.wake_receipt && w.status === "pending"
      ? tr("通知回执 · {time}", { time: formatDateTime(ph.wake_receipt.at) })
      : null;
}

export type PhaseItem = Pick<WorkSummary, "status" | "phase" | "waiting"> & Partial<Pick<WorkSummary, "executor">>;
export type ProgressVariant = "mark" | "card" | "detail";

// Lists use just the status mark. Only the inspector shows milestone arcs.
// A pending notification stays hollow until a delivery receipt arrives.
export default function WorkProgress({ w, label, tone, variant = "mark" }: {
  w: PhaseItem; label: string; tone: WorkStatus; variant?: ProgressVariant;
}) {
  const detail = variant === "detail";
  const size = detail ? 21 : 14;
  const code = w.phase?.code;
  const unassigned = code === "unassigned" || (!code && !w.executor);
  const cancelled = w.status === "cancelled";
  const stage = cancelled ? 0 : w.status === "completed" ? 4
    : w.status === "pending" ? (unassigned ? 0 : 1)
    : w.status === "waiting_for_user" ? 2 : 3;
  const paused = tone === "waiting_for_user" || w.status === "waiting_for_user" || code === "owner_paused";
  const hollow = stage === 1 && !w.phase?.wake_receipt?.ok;
  // Stalled tasks can still have in_progress status. Only animate a confirmed run.
  const running = w.status === "in_progress" && code === "running";
  const badge = running && variant === "card";
  const color = stage === 4 && !paused ? "completed" : tone;
  const symbol = tone === "failed" ? "error" : paused ? "pause" : cancelled ? "cancel"
    : stage === 4 ? "check" : stage === 0 ? "empty" : hollow ? "hollow" : "dot";
  return (
    <span className={`work-status task-progress ${color}${badge ? " is-live" : ""}`} data-stage={stage} data-symbol={symbol}
      role="img" aria-label={label} title={label} data-phone-status={variant === "mark" ? label : undefined}>
      <svg className="task-orbit" data-activity={running ? (detail ? "spin" : "breathe") : undefined}
        width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none"
        stroke="currentColor" strokeWidth={detail ? 2 : 2.6} strokeLinecap="round" strokeLinejoin="round">
        {symbol === "empty" && <circle cx="12" cy="12" r={detail ? 9 : 6} strokeDasharray="1 5" />}
        {(symbol === "hollow" || symbol === "dot") && (detail ? (
          <>
            <circle cx="12" cy="12" r="8.5" opacity=".18" />
            <circle cx="12" cy="12" r="8.5" transform="rotate(-90 12 12)" pathLength="4" strokeDasharray={`${stage} 4`} />
            <circle cx={stage === 1 ? 20.5 : 3.5} cy="12" r="2.6" fill={hollow ? "var(--canvas)" : "currentColor"}
              strokeWidth={hollow ? 1.6 : 0} />
          </>
        ) : hollow ? (
          <circle cx="12" cy="12" r="4.5" strokeWidth="2" />
        ) : (
          <circle cx="12" cy="12" r={stage === 1 ? 3.5 : 6} fill="currentColor" stroke="none" />
        ))}
        {symbol === "pause" && <path d="M9 6v12m6-12v12" />}
        {symbol === "error" && <path d="M12 5v9m0 4v.5" strokeWidth="3.2" />}
        {symbol === "check" && <path d="m5 12 4.5 4.5L19 7" />}
        {symbol === "cancel" && <path d="M6 12h12" />}
      </svg>
      {badge ? tr("进行中") : <span className="sr-only">{label}</span>}
    </span>
  );
}
