import { canRetry, SkipBranch, stuckLine } from "./StuckWork";
import { observeResults } from "./visibleResults";
import { useContinueTasks } from "./ContinueTasks";
import { useLatestRefresh } from "../useLatestRefresh";
import { useActionCooldown, useSingleAction } from "../useActionCooldown";
import { RouteVisible } from "../layout";
import DispatchReview from "./DispatchReview";
import CollaborationPlan, { useTeamMembers } from "./CollaborationPlan";
import CollaborationStatus from "./CollaborationStatus";
import { validCollaboration } from "../collaboration";
import WorkRelations from "./WorkRelations";
import { useContext, useId, KeyboardEvent, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, getActiveSpaceId, Message, ToolTraceItem, ToolTraceResponse, WorkAction, WorkEntry, WorkFile, WorkMaterial, WorkOverview, WorkPhase, WorkStatus, WorkSummary, WorkRead, url } from "../api";
import { formatBytes, formatDateTime, listTime, uuid } from "../format";
import { confirmDialog, notify } from "./Dialog";
import FileBadge from "./FileBadge";
import QuestionOptions from "./QuestionOptions";
import { HelpButton } from "./FeatureHelp";
import Icon from "./Icon";
import ConversationPanel from "./ConversationPanel";
import ListMotion from "./ListMotion";
import Menu from "./Menu";
import Clamp from "./Clamp";
import { RunnerSetup } from "./RunnerSetup";
import { recommendTeam } from "../recommendTeam";
import { TaskAvatar, AgentPicker, AgentOptions, canDispatch, useExecutors, presenceText } from "./Agent";
import { highestRiskSeverity, RiskSignalCallout, severityTagClass } from "./RiskSignals";
import { tr, tk, localized, localizeServerText } from "../i18n";
import { getStorageUserId, scopedPrefix } from "../storageScope";
import { readDraftEntry, writeDraft } from "../drafts";
import type { WorkDraft } from "../newWorkDraft";
import { useTraceMotion } from "../characters/PlushMotion";
import { dominantTask, phaseOf } from "../characters/motion";
import ScheduleSection from "./ScheduleSection";
import LiveNote, { LastContact, waitingForProgress } from "./LiveNote";
import WorkProgress, { type PhaseItem, type ProgressVariant, progressStamp, withLatestReceipt } from "./WorkProgress";
import TraceWaterfall from "./TraceWaterfall";
import { isSseLive, subscribeEvents } from "../events";

export const STATUS_LABEL: Record<WorkStatus, string> = localized({
  pending: tk("待领取"),
  in_progress: tk("进行中"),
  waiting_for_user: tk("等你回答"),
  completed: tk("已交付"), // the executor delivered; whether it is right is the user's call
  failed: tk("失败"),
  cancelled: tk("已取消"),
});
export const KIND_LABEL: Record<string, string> = localized({
  instruction: tk("任务指令"),
  follow_up: tk("补充要求"),
  decision: tk("已确认"),
  answer: tk("回答"),
  question: tk("执行者提问"),
  result: tk("执行结果"),
});
const RUN_LABEL: Record<string, string> = localized({
  active: tk("进行中"),
  waiting: tk("已提问"),
  completed: tk("已完成"),
  failed: tk("失败"),
  interrupted: tk("已中断"),
  released: tk("已主动让出"),
  superseded: tk("已结束（取消或改派）"),
});
export const isOpen = (s: WorkStatus) => s === "pending" || s === "in_progress" || s === "waiting_for_user";

export type WorkListState = "loading" | "ready" | { error: string };

interface Props {
  locateAlert: ReactNode;
  conversationId: string;
  isPrivate?: boolean;
  canWake: boolean;
  readOnly?: boolean;
  archived?: boolean;
  items: WorkSummary[];
  listState: WorkListState;
  onRetryList: () => void;
  selected: string | null;
  draft: WorkDraft | null;
  creating: boolean;
  onBackFromCreate: () => void;
  onOpenDraft: () => void;
  submitting: boolean;
  createError: string;
  uploadsBlocked?: boolean;
  uploadSection?: ReactNode;
  onCreate: (recommended?: WorkDraft) => void;
  attach: Message[]; // picked with 添加到任务: sent as materials with the next input
  onAttach: (m: Message[] | ((current: Message[]) => Message[])) => void;
  onSelect: (id: string | null) => void;
  onOpenFile?: (attachmentId: string, nav?: string[]) => void;
  onDraft: (d: WorkDraft | null) => void;
  continuing: string[];
  setContinuing: React.Dispatch<React.SetStateAction<string[]>>;
  onWorkUpdated: WorkRead;
  onChanged: () => void; // reload the list (and the stream: inputs are messages)
  onLocate: (seq: number) => void;
  onReplyQuestion?: (workId: string) => void; // 在对话中回答: bind the conversation's composer to the open question
  onChooseOption?: (workId: string, questionId: string, label: string) => Promise<void>;
  onClose: () => void;
}

function who(e: WorkEntry): string {
  if (e.by.kind === "token") return e.by.token_name ?? tr("智能体");
  if (e.by.kind === "im") return e.by.provider;
  return tr("你");
}

const CAP_ZH: Record<string, string> = localized({ text: tk("文本处理"), python: "Python", node: "Node.js", image: tk("图像处理"), pdf: tk("PDF 处理"), ocr: tk("文字识别"), browser: tk("浏览器"), video: tk("视频处理"), audio: tk("音频处理"), compile: tk("编译"), gpu: "GPU", network: tk("联网") });

/** A pending task the assigned executor cannot take (it declined, or does not report what the task needs). */
function waitingLine(wt: NonNullable<WorkOverview["work_item"]["waiting"]>, name: string): string {
  const missing = (wt.missing ?? []).map((c) => CAP_ZH[c] ?? c);
  const head = missing.length ? tr("等待具备{v}能力的执行者。", { v: missing.join(tr("、")) }) : tr("{v}暂时不能处理：{reason}", { v: name || tr("执行者"), reason: wt.reason });
  return tr("{head}{v}你可以换一个执行者，或修改要求。", { head, v: name ? tr("{name}没有领取，任务仍指派给它；", { name }) : "" });
}

/** What is going on, for the user (the MCP overview's next_actions are written for agents). */
function statusLine(ov: WorkOverview, w: WorkSummary, readOnly: boolean): string {
  const name = w.executor?.name ? tr("「{name}」", { name: w.executor.name }) : "";
  const r = ov.current_run;
  const late = ov.not_yet_incorporated_seqs.length;
  const round = ov.latest_result?.round ?? ov.results.length;
  if (w.phase) {
    if (w.phase.code === "waiting_executor" && w.phase.executor_presence !== "connected" && !w.phase.wake_receipt && !getActiveSpaceId()) {
      const n = w.executor?.name ?? tr("执行者");
      return tr("等待 {n} 连接，连接后开始处理。", { n });
    }
    // The user is looking at the result now. Opening it does not mean accepting it.
    const shown = w.phase.code === "result_new" ? { ...w, phase: { ...w.phase, code: "delivered" as const } } : w;
    const line = progressLine(shown, readOnly, round);
    return w.phase.code === "running" && late ? line + " " + tr("有 {late} 条补充尚未被采纳。", { late }) : line;
  }
  switch (w.status) {
    case "pending":
      if (readOnly) return phaseBadge(w, true)[0];
      if (w.waiting && w.waiting.code !== "awaiting_agent_owner") return waitingLine(w.waiting, name);
      return name ? tr("等待{name}领取。", { name }) : tr("还没有指定执行者：在下方选择执行者后「继续」。");
    case "in_progress":
      if (r?.lease_expired) return tr("{name}自 {v} 起没有心跳，可能已中断。执行者可以重新领取（它会被告知上次的操作结果未知），你也可以取消。", { name, v: formatDateTime(r.heartbeat_at) });
      return tr("{name}正在执行（第 {v} 次，最近心跳 {v2}）。{v3}", { name, v: r?.attempt ?? 1, v2: formatDateTime(r?.heartbeat_at), v3: late ? tr("有 {late} 条补充尚未被采纳。", { late }) : "" });
    case "waiting_for_user":
      return readOnly ? tr("等待成员回答") : tr("执行者在等你回答下面的问题。");
    case "completed":
      return late
        ? tr("这一轮已完成；还有 {late} 条补充要求待处理。", { late })
        : tr("已完成。需要修改时，在下方写明要求并「继续」，之前的结果会保留。");
    case "failed":
      return tr("执行失败，原因见结果。可以补充说明后「继续」，或换一个执行者。");
    case "cancelled":
      return tr("已取消。写明要求后「继续」即可重新开始。");
  }
}

export function StatusChip({ status }: { status: WorkStatus }) {
  const live = status === "in_progress";
  return (
    <span className={`work-status ${status}${live ? " is-live" : ""}`}>
      {live && <span className="live-dot" aria-hidden />}
      {STATUS_LABEL[status]}
    </span>
  );
}

// Where a task stands (services/work.py phase), in a few words, and the one thing to do next.
const PHASE: Record<WorkPhase["code"], [string, WorkStatus]> = localized({
  needs_answer: [tk("等你回答"), "waiting_for_user"],
  additions_pending: [tk("补充待处理"), "waiting_for_user"],
  result_new: [tk("新结果"), "in_progress"],
  delivered: [tk("已交付"), "completed"],
  failed: [tk("失败"), "failed"],
  running: [tk("进行中"), "in_progress"],
  stalled: [tk("可能已中断"), "failed"],
  executor_revoked: [tk("执行者已失去权限"), "failed"],
  unassigned: [tk("未指定执行者"), "pending"],
  waiting_capability: [tk("缺少能力"), "pending"],
  owner_paused: [tk("已暂停接新任务"), "pending"],
  awaiting_agent_owner: [tk("待持有者放行"), "pending"],
  waiting_dependency: [tk("等待依赖或评审依据"), "pending"],
  executor_unavailable: [tk("执行者不可用"), "failed"],
  waiting_capacity: [tk("排队中"), "pending"],
  waiting_executor: [tk("执行端未连接"), "pending"],
  waiting_claim: [tk("待领取"), "pending"],
  cancelled: [tk("已取消"), "cancelled"],
});
export const ACTION_LABEL: Record<WorkAction, string> = localized({
  answer: tk("回答"),
  approve_execution: tk("去放行"),
  continue_additions: tk("处理补充"),
  open_result: tk("查看结果"),
  continue: tk("继续"),
  follow: tk("查看"),
  change_executor: tk("换执行者"),
  assign_executor: tk("指定执行者"),
  setup_executor: tk("查看原因"),
});

export function needsMyApproval(w: PhaseItem, readOnly = false) {
  if (readOnly || w.status !== "pending") return false;
  const gate = w.waiting?.code === "awaiting_agent_owner" ? w.waiting :
    w.phase?.code === "awaiting_agent_owner" ? w.phase : null;
  return gate?.owner_user_id != null && gate.owner_user_id === getStorageUserId();
}

function declined(w: PhaseItem) {
  return w.phase?.code === "waiting_capability" && w.waiting?.code === "declined";
}

export function phaseBadge(w: PhaseItem, readOnly: boolean): [string, WorkStatus] {
  const ph = w.phase;
  if (needsMyApproval(w, readOnly)) return [tr("需要你放行"), "waiting_for_user"];
  if (w.status === "waiting_for_user" && readOnly) return [tr("等待成员回答"), "pending"];
  if (!ph || !Array.isArray(PHASE[ph.code])) return [STATUS_LABEL[w.status], w.status];
  if (ph.code === "waiting_claim" || ph.code === "waiting_executor") {
    if (ph.assessed_at && ph.wake_receipt?.ok !== false) return [tr("已查看 · 待领取"), "pending"];
    if (ph.wake_receipt) return ph.wake_receipt.ok
      ? [tr("通知已送达 · 待领取"), "pending"] : [tr("唤醒失败 · 待领取"), "failed"];
  }
  if (declined(w)) return [tr("执行者已拒单"), readOnly ? "pending" : "waiting_for_user"];
  if (ph.code === "waiting_executor" && ph.executor_presence === "connected") return [tr("已连接 · 待领取"), "pending"];
  if (ph.code === "running" && ph.claimed_at) return [tr("已领取 · 进行中"), "in_progress"];
  if (ph.code === "waiting_capacity") return [tr("名额已满 · 排队中"), "pending"];
  return PHASE[ph.code];
}

// The panel sorts a conversation's tasks the way 继续工作 does: what needs the reader first.
type TaskGroup = "attention" | "active" | "done";
const TASK_GROUPS = Object.entries(localized({
  attention: tk("需要处理"), active: tk("进行中与等待"), done: tk("已完成的任务"),
})) as [TaskGroup, string][];
function taskGroup(w: WorkSummary, readOnly: boolean): TaskGroup {
  const [, tone] = phaseBadge(w, readOnly);
  if (tone === "waiting_for_user" || tone === "failed" || w.phase?.code === "result_new" || w.outstanding_inputs) return "attention";
  return w.status === "completed" ? "done" : "active";
}

export function PhaseChip({ w, readOnly = false, variant }: {
  w: PhaseItem; readOnly?: boolean; variant?: ProgressVariant | "list";
}) {
  // Completed history is still accessible, but a read delivery needs no list badge.
  if (variant === "list" && w.status === "completed" &&
      (!w.phase || (w.phase.code === "delivered" && !w.phase.new_result))) return null;
  const [label, tone] = phaseBadge(w, readOnly);
  return <WorkProgress w={w} label={label} tone={tone} variant={variant === "list" ? "mark" : variant} />;
}

/** The inspector's status, mark and words together. Both fade in when the status changes while it is open. */
function DetailPhase({ w, readOnly }: { w: PhaseItem; readOnly?: boolean }) {
  const [label] = phaseBadge(w, !!readOnly);
  const opened = useRef(label);
  const changed = useRef(false);
  if (label !== opened.current) changed.current = true;
  return (
    <span key={label} className="detail-phase" data-changed={changed.current || undefined}>
      <PhaseChip w={w} readOnly={readOnly} variant="detail" />
    </span>
  );
}

// A conversation with tasks shows one status in lists (2026-11-14, QA-01): the most actionable one, in the
// words the task inspector and 继续工作 use, never a raw in_progress. A question comes first, then an
// executor that cannot go on, then other things to act on; activity last. Delivered and cancelled tasks
// show nothing.

export interface ConversationStatus {
  item: WorkSummary;
  /** A sentence for the tooltip and screen readers. */
  line: string;
  tone: "attention" | "result" | "running" | "waiting";
  /** Other tasks really being worked on (phase running), so they stay discoverable under an attention state. */
  alsoRunning: number;
}
export function conversationStatus(tasks: WorkSummary[], readOnly = false): ConversationStatus | null {
  const top = dominantTask(tasks);
  if (!top) return null;
  const code = phaseOf(top);
  if (!code || !Array.isArray(PHASE[code])) return null;
  const running = new Set(tasks.filter((w) => w.work_item_id !== top!.work_item_id && phaseOf(w) === "running").map((w) => w.work_item_id)).size;
  const waiting = !needsMyApproval(top, readOnly) && (
    code === "waiting_capacity" || code === "owner_paused" || code === "waiting_dependency" ||
    code === "awaiting_agent_owner" || (code === "waiting_claim" && top.phase?.wake_receipt?.ok !== false) ||
    (code === "waiting_executor" && top.phase?.wake_receipt?.ok === true)
  );
  return {
    item: top,
    line: progressLine(top, readOnly),
    tone: code === "running" ? "running" : code === "result_new" ? "result" : waiting || readOnly ? "waiting" : "attention",
    alsoRunning: running,
  };
}

export function liveProgress(w: WorkSummary) {
  return w.status === "in_progress" && w.phase?.code === "running" && w.excerpt?.kind === "progress"
    ? w.excerpt.text : null;
}

/** One sentence for the user. The executor's delivery is never presented as the user's acceptance. */
export function progressLine(w: WorkSummary, readOnly = false, round: number | null | undefined = w.excerpt?.round): string {
  const ph = w.phase;
  if (!ph) return phaseBadge(w, readOnly)[0];
  const executor = w.executor?.name;
  const name = executor ? tr("「{executor}」", { executor }) : tr("执行者");
  if (ph.code === "awaiting_agent_owner" || w.waiting?.code === "awaiting_agent_owner") {
    const reason = w.waiting?.reason || ph.reason;
    return needsMyApproval(w, readOnly)
      ? tr("{name}正等待你确认放行（{reason}）。放行后本地执行端将按完整能力处理。", {
          name, reason: reason ? localizeServerText(reason) : tr("已启用持有者放行策略"),
        })
      : tr("等待{name}的持有者确认放行后开始执行。", { name });
  }
  if (ph.code === "waiting_executor" || ph.code === "waiting_claim") {
    const n = executor ?? tr("执行者");
    if (ph.assessed_at && ph.wake_receipt?.ok !== false) return tr("「{n}」已查看任务，等待领取。", { n });
    if (ph.wake_receipt) return ph.wake_receipt.ok
      ? tr("「{n}」的唤醒通知已送达，等待执行端领取任务。", { n })
      : tr("「{n}」唤醒失败，尚未领取任务。", { n });
    if (ph.code === "waiting_claim" && (ph.executor_wake === "webhook" || w.executor?.has_webhook))
      return tr("等待「{n}」的唤醒回执或任务领取。", { n });
  }
  const nth = round ? tr("第 {round} 轮", { round }) : "";
  switch (ph.code) {
    case "needs_answer":
      if (readOnly) return tr("{name}正在等待可编辑此项目的成员回答。", { name });
      return ph.question_expires_at
        ? tr("{name}在等你回答问题（期限：{time}）。", { name, time: formatDateTime(ph.question_expires_at) })
        : tr("{name}在等你回答问题。", { name });
    case "additions_pending":
      return tr("{v}已交付，还有 {outstanding_inputs} 条补充没处理。", { v: nth || tr("这一轮"), outstanding_inputs: ph.outstanding_inputs });
    // The round is part of the sentence, not a label pasted into it (English needs "the round 3 result").
    case "result_new":
      return round ? tr("{name}交付了第 {round} 轮结果，你还没看过。", { name, round }) : tr("{name}交付了结果，你还没看过。", { name });
    case "delivered":
      if (readOnly) return tr("{name}已交付结果。", { name });
      return round
        ? tr("{name}已交付第 {round} 轮结果。需要修改就写明要求并继续，之前的结果都会保留。", { name, round })
        : tr("{name}已交付结果。需要修改就写明要求并继续，之前的结果都会保留。", { name });
    case "failed":
      if (readOnly) return tr("{name}报告执行失败。", { name });
      return tr("{name}报告执行失败。可以补充说明后继续，或换一个执行者。", { name });
    case "running":
      return tr("{name}正在执行{v}。", { name, v: ph.heartbeat_at ? tr("，最近心跳 {v}", { v: formatDateTime(ph.heartbeat_at) }) : "" });
    case "stalled":
      if (readOnly) return tr("{name}停止报告进展，等待执行者重新领取。", { name });
      return tr("{name}{v}没有心跳，可能已中断。它可以重新领取，你也可以换执行者。", { name, v: ph.heartbeat_at ? tr("自 {v} 起", { v: formatDateTime(ph.heartbeat_at) }) : "" });
    case "executor_revoked":
      if (readOnly) return tr("执行者已失去权限");
      return tr("{name}的访问权限已被吊销或过期，无法继续这次执行。请换执行者，或取消任务。", { name });
    case "unassigned":
      return tr("还没有指定执行者。");
    case "waiting_capability": {
      if (declined(w)) {
        const reason = w.waiting?.reason || ph.reason;
        return reason ? tr("{name}已拒单，原因是{reason}", { name, reason }) : tr("执行者已拒单");
      }
      const missing = (ph.missing ?? []).map((c) => CAP_ZH[c] ?? c);
      return missing.length ? tr("等待具备{v}能力的执行者；{name}没有这项能力。", { v: missing.join(tr("、")), name }) : tr("{name}暂时不能处理：{v}", { name, v: ph.reason ?? "" });
    }
    case "owner_paused":
      return tr("持有者已暂停接新任务，可在「我的智能体」恢复。");
    case "waiting_dependency":
      return tr("等待上游任务完成，或更新已过期的评审依据。");
    case "executor_unavailable":
      if (readOnly) return tr("执行者不可用");
      return tr("{name}的令牌已吊销或过期，请换一个执行者。", { name });
    case "waiting_capacity":
      return tr("{name}正在处理别的任务，等待空出执行名额。", { name });
    case "waiting_executor":
      if (ph.executor_presence === "connected") {
        if (getActiveSpaceId()) return tr("等待{name}领取任务。是否接单由持有者决定。", { name });
        return tr("{name}最近连接过，暂无近期执行状态，正在等待领取任务。", { name });
      }
      if (getActiveSpaceId()) return tr("等待{name}连接执行端。是否接单由持有者决定。", { name });
      return tr("已指派给{name}，它{v}；它的电脑上定时运行起来之后，任务才会开始。", { name, v: presenceText(ph.executor_presence, ph.executor_last_poll_at) });
    case "waiting_claim":
      if (getActiveSpaceId()) return tr("等待{name}领取任务。是否接单由持有者决定。", { name });
      return tr("等待{name}下次轮询时领取（{v}）。", { name, v: presenceText(ph.executor_presence, ph.executor_last_poll_at) });
    case "cancelled":
      return readOnly ? tr("已取消") : tr("已取消。写明要求后继续即可重新开始。");
  }
}

function FileRow({ f, onOpen, nav }: { f: WorkFile; onOpen?: (id: string, nav?: string[]) => void; nav?: string[] }) {
  const body = (
    <>
      {f.preview && f.preview !== "video" ? (
        <img className="work-file-thumb" src={url(`/api/attachments/${f.attachment_id}/thumbnail`)} alt="" loading="lazy" />
      ) : (
        <FileBadge name={f.original_name} mime={f.mime} video={f.preview === "video"} />
      )}
      <span className="work-file-name">{f.original_name}</span>
      <span className="work-file-meta">
        <span>{formatBytes(f.size_bytes)}</span>
        {f.revision?.revises_attachment_id && <span className="tag">{tr("新版本")}</span>}
        {f.role === "generated" && <span className="tag generated">{tr("生成")}</span>}
      </span>
    </>
  );
  return (
    <div className="work-file-wrap">
      {onOpen ? (
        <button className="work-file" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(f.attachment_id, nav); }} title={tr("预览")}>
          {body}
        </button>
      ) : (
        <a className="work-file" href={url(`/api/attachments/${f.attachment_id}/content`)} download={f.original_name}>
          {body}
        </a>
      )}
      <a className="icon-btn work-file-dl" href={url(`/api/attachments/${f.attachment_id}/content`)} download={f.original_name} aria-label={tr("下载 {original_name}", { original_name: f.original_name })} title={tr("下载原文件")}>
        <Icon name="download" size={18} />
      </a>
    </div>
  );
}

function SeqLinks({ seqs, onLocate }: { seqs: number[]; onLocate: (seq: number) => void }) {
  return (
    <>
      {seqs.map((q, i) => (
        <span key={q}>
          {i > 0 && tr("、")}
          <button className="link-btn small" onClick={() => onLocate(q)} title={tr("在会话中定位")}>
            #{q}
          </button>
        </span>
      ))}
    </>
  );
}

/** Each file once (by attachment id); where it came from and which inputs referenced it stay as quiet links. */
function Materials({ items, onLocate, onOpen }: { items: WorkMaterial[]; onLocate: (seq: number) => void; onOpen?: (id: string) => void }) {
  const files = items.filter((m): m is Extract<WorkMaterial, { type: "attachment"; available: true }> => m.type === "attachment" && m.available);
  // A message whose files are listed is already reachable from them (出自 #n); its excerpt is not repeated.
  const fileSeqs = new Set(files.map((f) => f.in_message?.seq));
  const notes = items.filter((m): m is Extract<WorkMaterial, { type: "message"; available: true }> => m.type === "message" && m.available && !!m.text_excerpt && !fileSeqs.has(m.seq));
  const gone = items.filter((m): m is Extract<WorkMaterial, { available: false }> => !m.available);
  return (
    <>
      {files.map((f) => (
        <div key={f.attachment_id} className="work-material-file">
          <FileRow f={f} onOpen={onOpen} />
          {(f.in_message || f.referenced_in.length > 0) && (
            <div className="work-material-src muted small">
              {f.in_message && (
                <>
                  {tr("出自")} <SeqLinks seqs={[f.in_message.seq]} onLocate={onLocate} />
                </>
              )}
              {f.referenced_in.length > 0 && (
                <>
                  {f.in_message ? " · " : ""}{tr("被")} <SeqLinks seqs={f.referenced_in} onLocate={onLocate} /> {tr("引用")}
                </>
              )}
            </div>
          )}
        </div>
      ))}
      {notes.map((m) => (
        <div key={m.id} className="work-material">
          <SeqLinks seqs={[m.seq]} onLocate={onLocate} /> <span className="work-excerpt">{m.text_excerpt}</span>
        </div>
      ))}
      {gone.map((m) => (
        <div key={m.id} className="work-material gone">{tr("{v}已被删除", { v: m.type === "message" ? tr("消息") : tr("文件") })}</div>
      ))}
    </>
  );
}

function CreateForm({ uploadSection, uploadsBlocked, conversationId, isPrivate, draft, onDraft, submitting, createError, onCreate }: Pick<Props, "uploadSection" | "uploadsBlocked" | "conversationId" | "isPrivate" | "onDraft" | "submitting" | "createError" | "onCreate"> & { draft: WorkDraft }) {
  const { title, instructions, executor } = draft;
  const directory = useExecutors(conversationId);
  const team = useTeamMembers(!!draft.executors);
  const agents = directory.list ?? [];
  const grantPrivate = draft.grantPrivate === true;
  const automatic = !!draft.executors && !!draft.collaboration?.automatic;
  const suggestion = draft.executors && draft.suggestTeam ? recommendTeam(instructions, agents) : null;
  const executors = suggestion?.ids ?? draft.executors;
  const collaboration = suggestion && draft.collaboration
    ? { ...draft.collaboration, summaryExecutor: suggestion.coordinator } : draft.collaboration;
  const pinned = { ...draft, executors, collaboration, suggestTeam: false };
  const short = suggestion && suggestion.ids.length < (suggestion.count ?? 2);
  const selected = executors ?? (executor ? [executor] : []);
  const picked = selected.flatMap(id => agents.filter(a => a.token_id === id));
  const stale = !!directory.list && (picked.length !== selected.length || picked.some(a =>
    !canDispatch(a) || (!a.has_access && draft.grantTokenIds && !draft.grantTokenIds.includes(a.token_id))));
  const needsGrant = isPrivate && !getActiveSpaceId() && picked.some(a => !a.has_access);
  const reviewer = team.members.find(m => m.user_id === collaboration?.reviewer && m.role !== "viewer" && !m.disabled);
  const missingReviewer = collaboration?.reviewer != null && !reviewer;
  const valid = !uploadsBlocked && (!selected.length || !!directory.list) && !stale && !(needsGrant && !grantPrivate) && !missingReviewer &&
    (!executors || (executors.length >= 2 && executors.length <= 5 && !short &&
      (!automatic || instructions.length <= 9000) && validCollaboration(executors, collaboration)));

  const mode = !executors ? "single" : collaboration ? "team" : "parallel";
  const previousPlan = useRef<WorkDraft["collaboration"]>(undefined);
  function changeMode(next: typeof mode) {
    if (next === mode) return;
    if (collaboration) previousPlan.current = collaboration;
    if (next === "single") {
      onDraft({ ...draft, executor: executors?.[0] ?? "", executors: undefined, collaboration: undefined,
        suggestTeam: false, grantPrivate: false, grantTokenIds: draft.grantTokenIds?.filter(t => t === executors?.[0]) });
      return;
    }
    // Switching delivery method keeps the people the sender just reviewed.
    const ids = executors ?? (executor ? [executor] : []);
    onDraft({ ...draft, grantPrivate: false, executor: "", executors: ids,
      suggestTeam: next === "team" && !ids.length,
      grantTokenIds: draft.grantTokenIds ?? picked.filter(a => !a.has_access).map(a => a.token_id),
      collaboration: next === "team" ? previousPlan.current ?? {
        automatic: true, branches: {}, summaryExecutor: "", summaryInstructions: "",
      } : undefined });
  }

  function selectAgent(id: string) {
    if (!executors) return onDraft({ ...draft, executor: id, grantPrivate: false, grantTokenIds: agents.some(a => a.token_id === id && !a.has_access) ? [id] : [] });
    const remove = executors.includes(id);
    const next = remove ? executors.filter(x => x !== id) : [...executors, id];
    const grants = (draft.grantTokenIds ?? executors.filter(t => agents.some(a => a.token_id === t && !a.has_access)))
      .filter(t => next.includes(t));
    if (!remove && agents.some(a => a.token_id === id && !a.has_access)) grants.push(id);
    onDraft({ ...pinned, executors: next, grantPrivate: false, grantTokenIds: grants });
  }

  function submit() {
    // A successful write can lose its response. Reloading may now show granted access.
    // Preserve the original participant list for an unchanged request.
    const grants = draft.grantTokenIds ?? picked.filter(a => !a.has_access).map(a => a.token_id);
    const needsUpdate = !!suggestion || JSON.stringify(grants) !== JSON.stringify(draft.grantTokenIds ?? []);
    if (draft.awaitingReceipt && !submitting && !uploadsBlocked) return onCreate();
    if (valid && !submitting && instructions.trim()) onCreate(needsUpdate ? { ...pinned, grantTokenIds: grants, grantPrivate: needsGrant && grantPrivate } : undefined);
  }
  function onCreateKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }
  return (
    <fieldset className="work-create" disabled={submitting}>
      {draft.awaitingReceipt && <div role="status" className="small">
        {tr("尚未收到派单回执。可原样重试，或先核对任务列表。继续编辑后再次提交会创建新任务。")}
      </div>}
      <fieldset className="work-draft-fields" disabled={draft.awaitingReceipt}>
      <div className="dispatch-modes" role="group" aria-label={tr("派单方式")}>
        <button type="button" aria-pressed={mode === "single"} onClick={() => changeMode("single")}>{tr("交给一位")}</button>
        <button type="button" aria-pressed={mode === "team"} onClick={() => changeMode("team")}>{tr("分工汇总")}</button>
        <button type="button" aria-pressed={mode === "parallel"} onClick={() => changeMode("parallel")}>{tr("独立作答")}</button>
      </div>
      {executors && <p className="dispatch-hint">{collaboration
        ? tr("由一位智能体分配工作，收齐结果后汇总给确认人。")
        : tr("每位智能体各交一份结果，互不等待。")}</p>}
      <label className="field">
        <span>{tr("要做什么")}</span>
        <textarea autoFocus aria-label={tr("要做什么")} rows={3} maxLength={automatic ? 9000 : undefined} value={instructions} onChange={(e) => onDraft({ ...draft, instructions: e.target.value })} onKeyDown={onCreateKey} placeholder={tr("说明目标和要求。")} />
      </label>
      <label className="row small">
        <input type="checkbox" checked={!!draft.attachmentRequired}
          onChange={e => onDraft({ ...draft, attachmentRequired: e.target.checked })} />
        {mode === "parallel" ? tr("每份结果都必须附文件") : tr("最终结果必须附文件")}
      </label>
      {!automatic && <label className="field">
        <span>{tr("任务名称")}</span>
        <input aria-label={tr("任务名称")} value={title} placeholder={tr("可选，默认使用目标的第一行")} maxLength={200}
          onChange={(e) => onDraft({ ...draft, title: e.target.value })} />
      </label>}
      {(!automatic || draft.materials.length > 0) && <div className="field">
        <span>{tr("资料")}</span>
        {draft.materials.length === 0 && <div className="muted small">{tr("未选择资料")}</div>}
        {draft.materials.map((m) => (
          <div key={m.id} className="work-material">
            <span>#{m.seq}</span> <span className="work-excerpt">{m.excerpt || tr("{n} 个附件", { n: m.attachments })}</span>
            {m.attachments > 0 && <span className="muted small"> {tr("· {n} 个文件", { n: m.attachments })}</span>}
            <button className="icon-btn" aria-label={tr("移除资料 #{seq}", { seq: m.seq })} onClick={() => onDraft({ ...draft, materials: draft.materials.filter((x) => x.id !== m.id) })}>
              <Icon name="close" size={14} />
            </button>
          </div>
        ))}
      </div>}
      {executors && !!agents.length && <div className="team-pick">
        <div className="team-head">
          <strong>{suggestion ? tr("推荐人选") : tr("已选团队")} · {executors.length}/5</strong>
          {suggestion ? <button type="button" className="link-btn" onClick={() => onDraft(pinned)}>{tr("调整人选")}</button>
            : <button type="button" className="link-btn" onClick={() => {
              directory.refresh();
              onDraft({ ...draft, executors: [], grantPrivate: false, grantTokenIds: [], suggestTeam: true });
            }}>{tr("重新推荐")}</button>}
        </div>
        {suggestion && (!instructions.trim() || short) && <span role="status" className="small muted">
          {!instructions.trim() ? tr("填写目标后推荐人选，也可以手动选择。")
            : tr("有授权且近期轮询或已配置 Webhook 的空闲人选不足 {n} 位，请手动调整。", { n: suggestion.count ?? 2 })}
        </span>}
      </div>}
      {automatic && instructions.length > 9000 && <span role="alert" className="small error-text">{tr("协作目标请控制在 9000 字以内。")}</span>}
      <AgentOptions
        directory={directory}
        showAccessNote={false}
        owners={team.members}
        suggested={suggestion && !short ? suggestion.reasons : undefined}
        conversationId={conversationId}
        isPrivate={isPrivate}
        grantPrivate={grantPrivate}
        onGrantPrivateChange={(v) => onDraft({ ...draft, grantPrivate: v })}
        value={executor}
        ids={executors}
        onChange={selectAgent}
        label={tr("执行者")}
        keepLabel={tr("暂不指定")}
      />
      {executors && collaboration && <CollaborationPlan agents={agents} team={team} ids={executors}
        value={collaboration} onChange={value => onDraft({ ...pinned, collaboration: value })} />}
      {uploadSection}
      {stale && <div role="alert" className="small error-text">{tr("有参与者不可用或授权已变化，请移除后重新选择。")}</div>}
      {missingReviewer && <div role="alert" className="small error-text">{tr("请重新选择确认人")}</div>}
      {!stale && !missingReviewer && <DispatchReview draft={pinned} agents={picked} isPrivate={!!isPrivate} reviewer={reviewer?.username} />}
      </fieldset>
      {createError && <div className="error-text small" role="alert">{createError}</div>}
      <div className="row">
        <button className="btn primary small" onClick={submit} disabled={submitting || (draft.awaitingReceipt ? uploadsBlocked : !valid || !instructions.trim())}>
          {submitting ? tr("创建中…") : draft.awaitingReceipt ? tr("原样重试") : picked.some(a => !a.has_access) ? (automatic ? tr("授权并开始协作") : tr("授权并派单")) : automatic ? tr("开始协作") : executors ? tr("并行指派") : tr("创建任务")}
        </button>
        {draft.awaitingReceipt
          ? <button className="btn small" disabled={submitting}
              onClick={() => onDraft({ ...draft, awaitingReceipt: false, grantPrivate: false })}>
              {tr("已核对，继续编辑")}</button>
          : <button className="btn small" onClick={() => onDraft(null)} disabled={submitting}>{tr("取消")}</button>}
        {executors && executors.length < 2
          ? <span className="muted small">{tr("请至少选择两位执行者")}</span>
          : <span className="muted small work-key-hint">{tr("Ctrl+Enter 创建")}</span>}
      </div>
    </fieldset>
  );
}

function InputEntry({ e, pending, onLocate }: { e: WorkEntry; pending: boolean; onLocate: (seq: number) => void }) {
  return (
    <div className="work-entry">
      <div className="work-entry-head">
        <span className="work-kind">{KIND_LABEL[e.kind]}</span>
        <span className="muted small">
          {who(e)} · {formatDateTime(e.created_at)}
        </span>
        {pending ? (
          <span className="tag warn" title={tr("当前或最近一次执行开始后才添加，尚未被执行者采纳")}>{tr("未纳入")}</span>
        ) : e.incorporated ? (
          <span className="tag ok">{tr("已纳入")}</span>
        ) : null}
        <button className="link-btn small" onClick={() => onLocate(e.seq)}>
          #{e.seq}
        </button>
      </div>
      <Clamp className="work-text" text={e.text} lines={4} phonePreview={e.kind === "instruction" ? "instruction" : undefined} />
    </div>
  );
}

function ResultEntry({ r, onLocate, onOpen, latest }: { r: WorkEntry; latest?: boolean; onLocate: (seq: number) => void; onOpen?: (id: string, nav?: string[]) => void }) {
  const roundNav = r.files && r.files.length > 1 ? r.files.map((x) => x.attachment_id) : undefined;
  return (
    <div className="work-entry is-result">
      <div className="work-entry-head">
        {r.round && <span className="work-kind">{tr("第 {round} 轮", { round: r.round })}</span>}
        <span className="muted small">
          {who(r)} · {formatDateTime(r.created_at)}
        </span>
        <button className="link-btn small" onClick={() => onLocate(r.seq)} aria-label={tr("在会话中查看 #{seq}", { seq: r.seq })}>{tr("在会话中查看")}</button>
      </div>
      <Clamp className="work-text" text={r.text} lines={3} phonePreview={latest ? "result" : undefined} />
      {((r.handled_seqs?.length ?? 0) > 0 || (r.sources?.length ?? 0) > 0) && (
        <div className="muted small work-round-src">
          {(r.handled_seqs?.length ?? 0) > 0 && (
            <>
              {tr("处理了")} <SeqLinks seqs={r.handled_seqs!} onLocate={onLocate} />
            </>
          )}
          {(r.sources?.length ?? 0) > 0 && (
            <>
              {(r.handled_seqs?.length ?? 0) > 0 ? " · " : ""}{tr("基于")}{" "}
              {r.sources!.map((s, i) => (
                <span key={s.attachment_id}>
                  {i > 0 && tr("、")}
                  {s.available && onOpen ? (
                    <button className="link-btn small" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(s.attachment_id); }}>
                      {s.original_name}
                    </button>
                  ) : (
                    tr("已删除的文件")
                  )}
                </span>
              ))}
            </>
          )}
        </div>
      )}
      {r.files?.map((f) => (
        <FileRow key={f.attachment_id} f={f} onOpen={onOpen} nav={roundNav} />
      ))}
      {r.details && (
        <details className="msg-details">
          <summary>{tr("详情")}</summary>
          <div className="msg-details-text">{r.details}</div>
        </details>
      )}
    </div>
  );
}

// What is being typed for a task: polling, switching tasks, closing the panel and reloading the page keep
// it (drafts.ts); sending clears it.
type TaskRequest = { key: string; signature: string; action: "inputs" | "continue" };
type TaskDraft = { text: string; decision: boolean; attachmentRequired?: boolean; retry?: TaskRequest };

// Phases where the task cannot move until the user changes something about the executor.
const BLOCKED = ["waiting_executor", "executor_unavailable", "executor_revoked", "waiting_capability", "unassigned", "stalled"];

function Detail({ canWake, readOnly, isPrivate, id, summary, synthesis, conversationId, attach, onAttach, onChanged, onWorkUpdated, continuing, setContinuing, onLocate, onOpen, onOpenTask, onReplyQuestion, onChooseOption }: { canWake: boolean; readOnly?: boolean; isPrivate?: boolean; id: string; summary?: WorkSummary; synthesis?: WorkSummary; conversationId: string; attach: Message[]; onAttach: (m: Message[] | ((current: Message[]) => Message[])) => void; onChanged: () => void; onWorkUpdated: WorkRead; continuing: Props["continuing"]; setContinuing: Props["setContinuing"]; onLocate: (seq: number) => void; onOpenTask: (id: string) => void; onOpen?: (id: string) => void; onReplyQuestion?: Props["onReplyQuestion"]; onChooseOption?: Props["onChooseOption"] }) {
  const routeVisible = useContext(RouteVisible);
  const [detail, setOv] = useState<WorkOverview | null>(null);
  const ov = detail && summary ? { ...detail, work_item: { ...detail.work_item, ...summary } } : detail;
  const [error, setError] = useState("");
  // Detail is keyed by task. Only acknowledge the exact version this editor sent.
  const draftKey = `task:${id}`;
  const [initial] = useState(() => readDraftEntry<TaskDraft>(draftKey));
  const revision = useRef(initial?.revision);
  const retry = useRef(initial?.value.retry);
  const [text, setTextState] = useState(initial?.value.text ?? "");
  const [attachmentRequired, setAttachmentRequired] = useState(initial?.value.attachmentRequired);
  const [decision, setDecisionState] = useState(initial?.value.decision ?? false);
  // null: just the next step; compose: the text box; switch: choose another executor; help: how to connect it.
  const [mode, setMode] = useState<null | "compose" | "switch" | "help">(() => (initial?.value.text ? "compose" : null));
  const [executor, setExecutor] = useState("");
  const [busy, setBusy] = useState(false);
  const req = useRef(0);
  const box = useRef<HTMLTextAreaElement>(null);

  function editDraft(next: TaskDraft) {
    retry.current = undefined;
    revision.current = writeDraft(draftKey, next.text || next.decision || next.attachmentRequired != null ? next : null) ?? undefined;
  }
  function setText(v: string) {
    setTextState(v);
    editDraft({ text: v, decision, attachmentRequired });
  }
  function setDecision(v: boolean) {
    setDecisionState(v);
    editDraft({ text, decision: v, attachmentRequired });
  }

  const [tracePage, setTraces] = useState<ToolTraceItem[] | null>(null);
  useTraceMotion(ov, tracePage);
  const traces = tracePage ?? [];
  const traceReq = useRef(0);
  const refreshDetail = useLatestRefresh();

  async function loadTraces() {
    const n = ++traceReq.current;
    try {
      const r = await api<ToolTraceResponse>("GET", `/api/work-items/${id}/traces?limit=80&latest=true`);
      if (n === traceReq.current) setTraces(r.items);
    } catch {
      /* non-fatal */
    }
  }

  async function load() {
    const n = ++req.current;
    const requestedAt = performance.now();
    try {
      const r = await api<WorkOverview>("GET", `/api/work-items/${id}`, undefined, { timeoutMs: 15000 });
      if (n !== req.current) return;
      if (r.work_item?.work_item_id !== id || r.work_item.conversation_id !== conversationId) {
        throw new Error(tr("此任务不属于当前会话。"));
      }
      setOv(r);
      onWorkUpdated([r.work_item], requestedAt);
      setError("");
      void loadTraces();
    } catch (e) {
      if (n === req.current) setError((e as Error).message);
    }
  }
  useEffect(() => {
    setOv(null);
    setTraces(null);
    // Coalesce passive refreshes. A slow first read must not be discarded
    // by every subsequent poll. Explicit writes still force a fresh read.
    const refresh = () => void refreshDetail(load);
    refresh();
    // Another device may have answered, continued or opened a result: refresh on return. Only the
    // overview is replaced; what is being typed below stays as it is.
    let lastPoll = Date.now();
    const t = setInterval(() => {
      if (document.hidden) return;
      const gap = isSseLive() ? 30000 : 10000;
      if (Date.now() - lastPoll >= gap - 400) {
        lastPoll = Date.now();
        refresh();
      }
    }, 5000);
    const onVisible = () => {
      if (!document.hidden) {
        lastPoll = Date.now();
        refresh();
      }
    };
    let sseTimer: number | undefined;
    let needLoad = false;
    let needTraces = false;
    const unsub = subscribeEvents((ev) => {
      if (ev.kind === "work" && (!ev.work_item_id || ev.work_item_id === id)) {
        if (ev.action === "trace") needTraces = true;
        else needLoad = true;
        // A stream of trace notifications must never postpone a progress update.
        if (sseTimer !== undefined) return;
        sseTimer = window.setTimeout(() => {
          sseTimer = undefined;
          const doLoad = needLoad;
          const doTraces = needTraces;
          needLoad = false;
          needTraces = false;
          lastPoll = Date.now();
          if (doLoad) refresh();
          else if (doTraces) loadTraces();
        }, ev.action === "progress" || ev.action === "claimed" ? 0 : 120);
      }
    });
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      req.current++;
      traceReq.current++;
      clearInterval(t);
      clearTimeout(sseTimer);
      unsub();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  // A newer conversation snapshot refreshes the selected detail too, without resetting its draft.
  useEffect(() => {
    if (detail && summary && (summary.updated_at !== detail.work_item.updated_at || summary.phase?.code !== detail.work_item.phase?.code || summary.latest_result_message_id !== detail.work_item.latest_result_message_id)) void refreshDetail(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary?.updated_at, summary?.phase?.code, summary?.latest_result_message_id]);
  // Showing the latest result marks it seen on every device. That is all it means: not accepted.
  const [progressOpen, setProgressOpen] = useState(false);
  // Splitting the work closes the coordinator's planning task, while the work itself has only begun: its
  // progress and result are on the synthesis task. Whoever watched the planning is taken there.
  const planned = synthesis ?? (ov?.collaboration?.summary?.dispatch?.planner_id === id ? ov.collaboration.summary : undefined);
  const watchedPlanning = useRef(false);
  useEffect(() => {
    if (!planned) {
      if (detail?.collaboration?.planning && isOpen(detail.work_item.status)) watchedPlanning.current = true;
    } else if (watchedPlanning.current && mode === null && !text.trim() && !attach.length) {
      watchedPlanning.current = false;
      onOpenTask(planned.work_item_id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planned?.work_item_id, detail]);
  const progressId = useId();
  const { markSeen } = useContinueTasks();
  const latestId = ov?.latest_result?.message_id;
  const resultBody = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = resultBody.current;
    const root = node?.closest<HTMLElement>(".side-panel");
    if (!routeVisible || !root || !node || !ov || !latestId ||
        latestId !== ov.work_item.latest_result_message_id || !ov.work_item.phase?.new_result) return;
    return observeResults(root, [node], () => markSeen(ov.work_item));
  }, [latestId, ov?.work_item.latest_result_message_id, ov?.work_item.phase?.new_result, routeVisible, mode, markSeen]);
  const [switchTo, setSwitchTo] = useState("");
  const [grantExecutor, setGrantExecutor] = useState(false);
  const [grantSwitch, setGrantSwitch] = useState(false);
  const [confirmExecutor, setConfirmExecutor] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const wakeGate = useActionCooldown();
  const wakeWait = wakeGate.label(ov?.work_item.executor?.token_id ?? "");
  const [waking, setWaking] = useState(false);
  useEffect(() => {
    if (mode === "compose") box.current?.focus({ preventScroll: true });
  }, [mode]);

  const wakeExecutor = useSingleAction(async () => {
    if (!canWake || !ov?.work_item.executor?.token_id || waking || wakeWait) return;
    setWaking(true);
    try {
      const r = await wakeGate.post<{ ok: boolean; status: number; error: string | null }>(
        ov.work_item.executor.token_id,
        `/api/tokens/${ov.work_item.executor.token_id}/wake`,
        { conversation_id: conversationId, work_item_id: id },
      );
      if (r.ok) notify(tr("已通过 Webhook 唤醒「{name}」（HTTP {status}）", { name: ov.work_item.executor.name ?? tr("执行者"), status: r.status }), "info");
      else notify(tr("唤醒失败：{err}", { err: r.error || `HTTP ${r.status}` }));
    } catch (e) {
      notify(tr("唤醒失败：{err}", { err: (e as Error).message }));
    } finally {
      setWaking(false);
    }
  });

  const inFlight = useRef(false);
  const actionRetry = useRef<TaskRequest>();
  // Reassigning or resuming without text must not consume an unrelated draft.
  function continueTask(body: Record<string, unknown>) {
    return run(async () => {
      const signature = JSON.stringify(body);
      if (actionRetry.current?.signature !== signature) {
        actionRetry.current = { action: "continue", signature, key: uuid() };
      }
      const result = await api<WorkOverview>("POST", `/api/work-items/${id}/continue`, { ...body, client_message_id: actionRetry.current.key });
      actionRetry.current = undefined;
      return result;
    }, false);
  }

  /** Resolves true when the change was saved; on failure the error is shown and false is returned. */
  async function run(fn: () => Promise<WorkOverview | { work_item: WorkSummary } | void>, consumesDraft = true): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    const reviewId = ov?.collaboration?.summary_work_item_id;
    if (reviewId) setContinuing(ids => [...ids, reviewId]);
    const scope = scopedPrefix("convault.draft.");
    const submitted = revision.current;
    const sentRequest = retry.current;
    setBusy(true);
    setError("");
    try {
      const saved = await fn();
      if (scope !== scopedPrefix("convault.draft.")) return true;
      // Publish the write response before a slow refresh can leave a previous
      // round actionable. Invalidate reads started before the write completed.
      if (saved?.work_item?.work_item_id === id) {
        ++req.current;
        if ("results" in saved) setOv(saved);
        onWorkUpdated([saved.work_item], performance.now());
      }
      if (consumesDraft) {
        if (submitted && readDraftEntry(draftKey, scope)?.revision === submitted) {
          writeDraft(draftKey, null, undefined, scope);
        }
        if (retry.current === sentRequest && revision.current === submitted) {
          retry.current = undefined;
          revision.current = undefined;
          setTextState("");
          setDecisionState(false);
          setAttachmentRequired(undefined);
          setMode(null);
        }
        if (attach.length) onAttach(current => current.filter(m => !attach.includes(m)));
      }
      // A complete overview is already usable. Refresh in the background so
      // a slow GET doesn't keep the new round's controls locked.
      if (saved?.work_item?.work_item_id === id && "results" in saved) void load();
      else await load();
      onChanged();
      return true;
    } catch (e) {
      setError(tr("未保存：{message}", { message: (e as Error).message }));
      return false;
    } finally {
      if (reviewId) setContinuing(ids => ids.filter((_, i) => i !== ids.indexOf(reviewId)));
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (!ov) {
    if (error) return (
      <div className="inline-alert" role="alert">
        <span>{error}</span>
        <button type="button" className="btn small" onClick={() => {
          setError("");
          void refreshDetail(load);
        }}>{tr("重试")}</button>
      </div>
    );
    // The signed-in list already has a scoped title and status. Keep the
    // actual result, read receipt observer and all actions behind the overview.
    return (
      <div className="work-pending" data-phone-part="task-pending" data-task-id={summary?.work_item_id} role="status">
        {summary && <div className="work-heading">
          <h4 data-phone-preview="title">{summary.title}</h4>
          <span className="muted small">{[summary.executor?.name, phaseBadge(summary, !!readOnly)[0]].filter(Boolean).join(" · ")}</span>
        </div>}
        <span className="muted small">{tr("正在加载任务详情…")}</span>
      </div>
    );
  }
  const w = withLatestReceipt(ov.work_item, traces);
  const activity = liveProgress(w);
  const open = isOpen(w.status);
  const asking = w.status === "waiting_for_user" && !!ov.open_question;
  const awaitingOwner = w.status === "pending" && (w.phase?.code === "awaiting_agent_owner" || w.waiting?.code === "awaiting_agent_owner");
  const canOwnerApprove = needsMyApproval(w, readOnly);
  const blocked = open && !asking && !awaitingOwner && BLOCKED.includes(w.phase?.code ?? "") && !w.phase?.wake_receipt?.ok;
  const stuck = readOnly ? undefined : ov.stuck;
  const lastQuestion = ov.questions?.[ov.questions.length - 1];
  const stamp = progressStamp(w);
  const pending = new Set(ov.not_yet_incorporated_seqs);
  const outstanding = ov.instructions.filter((e) => pending.has(e.seq));
  const latest = ov.latest_result ?? ov.results[ov.results.length - 1] ?? null;
  const older = [...ov.results].reverse().filter((r) => r.message_id !== latest?.message_id);
  const resultFiles = new Set((latest?.files ?? []).map((f) => f.attachment_id));
  const materials = ov.materials.filter((m) => !(m.type === "attachment" && m.available && resultFiles.has(m.attachment_id)));
  // A question is answered in the conversation (one composer, bound to it there), never in a second form
  // here; while it is open, nothing else is written to the task from this panel.
  const composing = mode === "compose" && !asking && !planned;
  const nowLine = planned ? tr("分工已安排好。进度和最终成果在汇总任务里。") : statusLine(ov, w, !!readOnly);
  const kind = decision ? "decision" : "follow_up";
  const earlierAnswer = asking && !!text.trim();

  function submitPrimary() {
    if (busy || inFlight.current) return;
    if (attach.some(m => m.requirement_brief && m.requirement_brief.status !== "locked")) {
      setError(tr("所选要求单尚未确认锁定，请先完成确认后再派单"));
      return;
    }
    // Preserve the version selected by the user; never silently fetch and approve a newer brief.
    const materials = {
      ...(attachmentRequired == null ? {} : { attachment_required: attachmentRequired }),
      material_ids: attach.map(m => m.id),
      requirement_evidence: Object.fromEntries(attach
        .filter(m => m.requirement_brief?.evidence)
        .map(m => [m.id, m.requirement_brief!.evidence!])),
    };
    if ((!text.trim() && (open || !executor)) || (!open && grantExecutor && !confirmExecutor)) return;
    const action = open ? "inputs" : "continue";
    // A successful continue with a lost response can turn a closed task into an
    // open one. Never silently turn the same draft into a new follow-up.
    if (retry.current && retry.current.action !== action) {
      setError(tr("任务状态已变化，请核对已提交的内容。要重新发送，请先编辑要求。"));
      return;
    }
    const path = `/api/work-items/${id}/${action}`;
    const body = open
      ? { kind, text, ...materials }
      : { text: text || null, ...materials, executor_token_id: executor || null, grant_access: grantExecutor && confirmExecutor, ...(isPrivate && grantExecutor && confirmExecutor ? { grant_private: true } : {}) };
    const signature = JSON.stringify([path, body]);
    if (retry.current?.signature !== signature) {
      retry.current = { action, signature, key: uuid() };
      // Keep the retry key through a reload without replacing another tab's edits.
      if (revision.current && readDraftEntry(draftKey)?.revision === revision.current) {
        revision.current = writeDraft(draftKey, { text, decision, attachmentRequired, retry: retry.current }) ?? revision.current;
      }
    }
    const client_message_id = retry.current.key;
    void run(() => api("POST", path, { ...body, client_message_id }));
  }

  function onInputKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submitPrimary();
    }
  }

  function cancelTask() {
    confirmDialog({
      title: tr("取消任务「{title}」？", { title: w.title }),
      danger: true,
      cancelLabel: tr("保留任务"),
      confirmLabel: tr("确认取消任务"),
      busyLabel: tr("取消中…"),
      body: <p>{tr("执行者正在进行的尝试将不能再写入结果。指令、资料和已有结果都会保留，之后可以「继续」。")}</p>,
      action: async () => {
        await api("POST", `/api/work-items/${id}/cancel`, {});
        await load();
        onChanged();
      },
    });
  }

  if (mode === "help") {
    return (
      <div className="work-detail">
        <button className="link-btn" onClick={() => setMode(null)}>{tr("‹ 返回任务")}</button>
        <h4 className="work-help-title">{tr("连接 {v}", { v: w.executor?.name ?? tr("执行端") })}</h4>
        <p className="work-now">{tr("执行端在它自己的电脑上定时运行，向 Convault 领取任务。Convault 不能远程启动它；在那台电脑上按下面的步骤设置一次即可。")}</p>
        <RunnerSetup />
      </div>
    );
  }

  return (
    <div className="work-detail" data-phone-part="task-detail" data-task-id={w.work_item_id}>
      {/* 1. What is happening */}
      <header className="work-head">
        <div className="work-title-row">
          <TaskAvatar work={w} size={36} boost={8} />
          <div className="work-heading">
            <h4 data-phone-preview="title">{w.title}</h4>
            <div className="work-subline">
              <button type="button" className="progress-trigger" aria-expanded={progressOpen} aria-controls={progressId}
                aria-label={tr("任务进展") + " · " + phaseBadge(planned ?? w, !!readOnly)[0]} title={nowLine}
                onClick={() => setProgressOpen(value => !value)}
                onKeyDown={e => {
                  if (progressOpen && e.key === "Escape") {
                    e.stopPropagation();
                    setProgressOpen(false);
                  }
                }}>
                <DetailPhase w={planned ?? w} readOnly={readOnly} />
              </button>
              {w.executor && <span className="muted small">{w.executor.name ?? tr("执行者")}</span>}
            </div>
          </div>
          {!readOnly && open && (
            <Menu
              label={tr("任务操作")}
              className="work-more"
              items={[
                ...(asking ? [] : [{ label: w.executor ? tr("更换执行者") : tr("指定执行者"), onSelect: () => setMode("switch") }]),
                { label: tr("取消任务"), danger: true, onSelect: cancelTask },
              ]}
            >
              <Icon name="more" size={18} />
            </Menu>
          )}
        </div>
      </header>
      {!progressOpen && !planned && declined(w) && <div className="small work-activity" role="status">{nowLine}</div>}
      {!progressOpen && w.status === "in_progress" && w.phase?.code === "running" && (
        <div className="muted small work-activity" role="status">
          <LiveNote text={activity || waitingForProgress(w)} />
          <LastContact key={activity} at={w.phase.heartbeat_at} />
        </div>
      )}
      <div id={progressId} className="work-next work-status-card" hidden={!progressOpen} role="status">
        <p className="work-now">{nowLine}</p>
        {stamp && <p className="small muted">{stamp}</p>}
        {activity && <p className="muted small work-progress">{tr("进展：{progress}", { progress: activity })}</p>}
        {w.next_step && <p className="muted small">{tr("下一步：{next_step}", { next_step: w.next_step })}</p>}
      </div>
      {w.status === "in_progress" && w.handoff_request && (
        <p className="muted small">
          {tr("正在通知当前设备收尾交接，完成后将自动改派给「{name}」（截止 {time}）。", {
            name: w.handoff_request.to_token_name ?? w.handoff_request.to_token_id,
            time: formatDateTime(w.handoff_request.deadline_at),
          })}
          {!readOnly && (
            <>
              {" "}
              <button
                className="link-btn small"
                disabled={busy}
                onClick={() =>
                  confirmDialog({
                    title: tr("立即强制改派？"),
                    confirmLabel: tr("立即改派"),
                    busyLabel: tr("改派中…"),
                    body: (
                      <p>
                        {tr("不再等待当前设备收尾，立即结束第 {attempt} 次尝试并改派给「{name}」。", {
                          attempt: ov.current_run?.attempt ?? 1,
                          name: w.handoff_request?.to_token_name ?? w.handoff_request?.to_token_id,
                        })}
                      </p>
                    ),
                    action: async () => {
                      await continueTask({ executor_token_id: w.handoff_request!.to_token_id });
                    },
                  })
                }
              >
                {tr("立即切换")}
              </button>
            </>
          )}
        </p>
      )}
      <RiskSignalCallout signals={w.risk_signals} />

      {/* 2. What I can do next */}
      {asking && (
        <section className="work-question" aria-label={tr("执行者的问题")}>
          <div className="work-kind">{tr("{v}问：", { v: who(ov.open_question!) })}</div>
          <Clamp className="work-text" text={ov.open_question!.text} lines={8} phonePreview="question" />
          {!!ov.open_question!.options?.length && <QuestionOptions key={ov.open_question!.message_id} options={ov.open_question!.options}
            onChoose={readOnly || !onChooseOption ? undefined : label => onChooseOption(id, ov.open_question!.message_id, label)} />}
          {(w.phase?.question_expires_at || ov.open_question?.expires_at) && (
            <p className="muted small">
              {tr("回答期限：{time}（超时未答将自动取消）", {
                time: formatDateTime((w.phase?.question_expires_at || ov.open_question?.expires_at)!),
              })}
            </p>
          )}
          <div className="row">
            {!readOnly && <button className={`btn small${ov.open_question!.options?.length ? "" : " primary"}`} onClick={() => onReplyQuestion?.(id)} disabled={!onReplyQuestion}>
              <Icon name="reply" size={14} /> {ov.open_question!.options?.length ? tr("自己写回答") : tr("在对话中回答")}
            </button>}
            <button className="link-btn small" onClick={() => onLocate(ov.open_question!.seq)}>{tr("查看原消息")}</button>
          </div>
          {earlierAnswer && <p className="muted small">{tr("这里还有一份没发出的回答，在对话中回答时会带过去。")}</p>}
        </section>
      )}
      {stuck && (
        <section className="work-stuck" aria-label={tr("协作卡住了")}>
          <strong role="status">{stuckLine(stuck)}</strong>
          {stuck.reason === "question_expired" && lastQuestion &&
            <Clamp className="work-text" text={lastQuestion.text} lines={8} phonePreview="question" />}
          {!composing && mode !== "switch" && <div className="row">
            {stuck.reason === "question_expired" && <button className="btn primary small" onClick={() => setMode("compose")}>{tr("补充回答")}</button>}
            {canRetry(stuck) && <button className="btn primary small" disabled={busy} onClick={() => void continueTask({})}>{tr("重试")}</button>}
            {stuck.reason === "interrupted" && canWake && w.executor?.has_webhook && (
              <button className="btn primary small" disabled={waking || !!wakeWait} onClick={wakeExecutor}>
                {waking ? tr("唤醒中…") : wakeWait || tr("立即唤醒")}
              </button>
            )}
            <button className="btn small" onClick={() => setMode("switch")}>{w.executor ? tr("更换执行者") : tr("指定执行者")}</button>
            {stuck.reason !== "question_expired" && <button className="btn small" onClick={() => setMode("compose")}>{tr("补充要求")}</button>}
            <SkipBranch id={id} title={w.title} stuck={stuck} onDone={() => { void load(); onChanged(); }} />
          </div>}
        </section>
      )}
      {planned && (
        <div className="row work-cta">
          <button className="btn primary small" onClick={() => onOpenTask(planned.work_item_id)}>{tr("查看汇总任务")}</button>
        </div>
      )}
      {!stuck && !readOnly && !planned && !composing && mode !== "switch" && !asking && (
        <div className="row work-cta">
          {blocked && (
            <>
              {canWake && w.executor?.has_webhook && (
                <button className="btn primary small" disabled={waking || !!wakeWait} onClick={wakeExecutor}>
                  {waking ? tr("唤醒中…") : wakeWait || tr("立即唤醒")}
                </button>
              )}
              <button className={`btn small${canWake && w.executor?.has_webhook ? "" : " primary"}`} onClick={() => setMode("switch")}>
                {w.executor ? tr("更换执行者") : tr("指定执行者")}
              </button>
              {w.phase?.code === "waiting_executor" && (
                <button className="btn small" onClick={() => setMode("help")}>{tr("连接帮助")}</button>
              )}
              <button className="btn small ghost" onClick={() => setMode("compose")}>{tr("补充要求")}</button>
            </>
          )}
          {open && !blocked && (
            <>
              {canOwnerApprove && (
                <button
                  className="btn primary small"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await api("POST", `/api/work-items/${id}/owner-approve`, {});
                    }, false)
                  }
                >
                  {tr("放行执行")}
                </button>
              )}
              {!awaitingOwner && canWake && w.executor?.has_webhook && w.phase?.code !== "running" && (
                <button className="btn small" disabled={waking || !!wakeWait} onClick={wakeExecutor}>
                  {waking ? tr("唤醒中…") : wakeWait || tr("立即唤醒")}
                </button>
              )}
              <button className="btn small" onClick={() => setMode("compose")}>{tr("补充要求")}</button>
              {w.executor && !w.handoff_request && (
                <button className="btn small ghost" onClick={() => setMode("switch")}>
                  {w.status === "in_progress" ? tr("换设备接力") : tr("更换执行者")}
                </button>
              )}
            </>
          )}
          {!open && outstanding.length > 0 && (
            <button className="btn primary small" disabled={busy} onClick={() => continueTask({})}>{tr("继续处理补充")}</button>
          )}
          {!open && (
            <button className={`btn small${outstanding.length ? "" : " primary"}`} onClick={() => setMode("compose")}>
              {outstanding.length ? tr("再写要求") : latest ? tr("基于第 {n} 轮继续…", { n: latest.round ?? ov.results.length }) : tr("继续…")}
            </button>
          )}
        </div>
      )}
      {!readOnly && composing && (
        <section aria-label={open ? tr("补充要求") : tr("继续这项任务")} className="work-actions">
          <textarea
            ref={box}
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onInputKey}
            aria-label={open ? tr("补充说明") : tr("后续要求")}
            placeholder={open ? tr("新的要求，执行者下次会看到") : tr("接下来要做什么（之前的结果会保留）")}
          />
          {open && (
            <label className="work-decision small">
              <input type="checkbox" className="apple-switch" checked={decision} onChange={(e) => setDecision(e.target.checked)} />
              <span>{tr("记为已确认的决定")}</span>
            </label>
          )}
          <label className="work-decision small">
            <input type="checkbox" className="apple-switch" checked={attachmentRequired ?? !!w.attachment_required}
              onChange={e => {
                setAttachmentRequired(e.target.checked);
                editDraft({ text, decision, attachmentRequired: e.target.checked });
              }} />
            <span>{tr("最终结果必须附文件")}</span>
          </label>
          {attach.map((m) => (
            <div key={m.id} className="work-material">
              <span>#{m.seq}</span> <span className="work-excerpt">{m.text ? m.text.slice(0, 80) : tr("{n} 个附件", { n: m.attachments.length })}</span>
              <button className="icon-btn" aria-label={tr("移除资料 #{seq}", { seq: m.seq })} onClick={() => onAttach(attach.filter((x) => x.id !== m.id))}>
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
          {!open && (
            <details className="work-switch-inline" open={!w.executor || !!executor}>
              <summary>{w.executor ? tr("由「{name}」继续 · 换一个", { name: w.executor.name }) : tr("选择执行者")}</summary>
              <AgentPicker conversationId={conversationId} isPrivate={isPrivate} grantPrivate={confirmExecutor} onGrantPrivateChange={setConfirmExecutor} value={executor} onChange={(id, grant) => { setExecutor(id); setGrantExecutor(!!grant); setConfirmExecutor(false); }} label={tr("执行者")} keepLabel={w.executor ? tr("沿用「{name}」", { name: w.executor.name }) : tr("暂不指定")} exclude={w.executor?.token_id} />
            </details>
          )}
          {error && <div className="error-text small" role="alert">{error}</div>}
          <div className="row">
            <button className="btn primary small" disabled={busy || (!open && grantExecutor && !confirmExecutor) || (open ? !text.trim() : !text.trim() && !executor)} onClick={submitPrimary}>
              {open ? tr("添加") : latest ? tr("基于第 {n} 轮继续", { n: latest.round ?? ov.results.length }) : tr("继续")}
            </button>
            <button className="btn small ghost" onClick={() => setMode(null)} disabled={busy}>{tr("收起")}</button>
            <span className="muted small">{tr("Ctrl+Enter 发送")}</span>
          </div>
        </section>
      )}
      {!readOnly && mode === "switch" && (() => {
        const liveRunning = w.status === "in_progress" && !!ov.current_run && !ov.current_run.lease_expired;
        return (
          <section className="work-switch" aria-label={tr("更换执行者")}>
            <AgentPicker conversationId={conversationId} isPrivate={isPrivate} grantPrivate={confirmSwitch} onGrantPrivateChange={setConfirmSwitch} value={switchTo} onChange={(id, grant) => { setSwitchTo(id); setGrantSwitch(!!grant); setConfirmSwitch(false); }} label={w.executor ? tr("改派给") : tr("指定给")} keepLabel={tr("不更换")} exclude={w.executor?.token_id} />
            {liveRunning && (
              <p className="muted small">
                {tr("优先通知当前设备推送 Git 分支并留存坐标，释放后自动唤醒新设备（2 分钟未响应则自动接管）。")}
              </p>
            )}
            {error && <div className="error-text small" role="alert">{error}</div>}
            <div className="row">
              {liveRunning ? (
                <>
                  <button
                    className="btn primary small"
                    disabled={busy || (grantSwitch && !confirmSwitch) || !switchTo || switchTo === w.executor?.token_id}
                    onClick={() => {
                      void run(() => api("POST", `/api/work-items/${id}/handoff-request`, { executor_token_id: switchTo, grant_access: grantSwitch && confirmSwitch, ...(isPrivate && grantSwitch && confirmSwitch ? { grant_private: true } : {}) }), false).then((ok) => {
                        if (!ok) return;
                        setSwitchTo("");
                        setMode(null);
                      });
                    }}
                  >
                    {tr("通知交接并改派")}
                  </button>
                  <button
                    className="btn small"
                    disabled={busy || (grantSwitch && !confirmSwitch) || !switchTo || switchTo === w.executor?.token_id}
                    onClick={() => {
                      confirmDialog({
                        title: tr("改派正在执行的任务？"),
                        confirmLabel: tr("改派"),
                        busyLabel: tr("改派中…"),
                        body: <p>{tr("「{name}」的第 {attempt} 次尝试会立即结束，之后它提交的内容不会被采用。要求、资料和已有结果都保留，新的执行者会从这里接着做。", { name: w.executor?.name, attempt: ov.current_run?.attempt })}</p>,
                        action: () =>
                          continueTask({ executor_token_id: switchTo, grant_access: grantSwitch && confirmSwitch, ...(isPrivate && grantSwitch && confirmSwitch ? { grant_private: true } : {}) }).then((ok) => {
                            if (!ok) return;
                            setSwitchTo("");
                            setMode(null);
                          }),
                      });
                    }}
                  >
                    {tr("立即强制改派")}
                  </button>
                </>
              ) : (
                <button
                  className="btn primary small"
                  disabled={busy || (grantSwitch && !confirmSwitch) || !switchTo || switchTo === w.executor?.token_id}
                  onClick={() => {
                    void continueTask({ executor_token_id: switchTo, grant_access: grantSwitch && confirmSwitch, ...(isPrivate && grantSwitch && confirmSwitch ? { grant_private: true } : {}) }).then((ok) => {
                      if (!ok) return;
                      setSwitchTo("");
                      setMode(null);
                    });
                  }}
                >
                  {w.executor ? tr("改派") : tr("指定")}
                </button>
              )}
              <button className="btn small ghost" onClick={() => setMode(null)}>{tr("收起")}</button>
            </div>
          </section>
        );
      })()}
      {!composing && error && <div className="error-text small" role="alert">{error}</div>}

      {!composing && w.attachment_required && <p className="small">{tr("最终结果必须附文件")}</p>}
      {/* 3. Where the result and the materials are */}
      {latest && (
        <section aria-label={planned ? tr("分工安排") : tr("最新结果")} className="work-sec">
          <h5>
            {planned ? tr("分工安排") : tr("最新结果")}{w.phase?.new_result && latest.message_id === w.latest_result_message_id && <span className="tag accent"> {tr("新")}</span>}
          </h5>
          <div ref={resultBody}>
            <ResultEntry latest r={latest} onLocate={onLocate} onOpen={onOpen} />
          </div>
        </section>
      )}
      {outstanding.length > 0 && (
        <section aria-label={tr("还没处理的补充")} className="work-sec">
          <h5>{tr("还没处理的补充（{n}）", { n: outstanding.length })}</h5>
          {outstanding.map((e) => (
            <InputEntry key={e.message_id} e={e} pending onLocate={onLocate} />
          ))}
        </section>
      )}
      {materials.length > 0 && (
        <section aria-label={tr("资料")} className="work-sec">
          <h5>{tr("资料")}</h5>
          <Materials items={materials} onLocate={onLocate} onOpen={onOpen} />
        </section>
      )}

      {ov.collaboration && <CollaborationStatus item={w} summaryLinkShown={planned?.work_item_id === ov.collaboration.summary_work_item_id} onLocate={onLocate} suspended={continuing.includes(ov.collaboration.summary_work_item_id)}
        renderPhase={branch => <PhaseChip w={branch} readOnly={readOnly} />} initial={ov.collaboration} readOnly={readOnly} onOpen={onOpenTask}
        onChanged={() => { void load(); onChanged(); }} onRevise={() => setMode("compose")} />}
      <WorkRelations id={id} cid={conversationId} items={ov.relationships ?? []} editable={!readOnly && ov.collaboration?.summary_work_item_id !== id && ["pending", "completed", "failed", "cancelled"].includes(w.status)} onChanged={() => { void load(); onChanged(); }} onLocate={onLocate} onOpen={onOpenTask} />
      {ov.runs.some(r => r.dependency_basis?.some(b => b.stale)) && <p className="notice-inline">{tr("已有执行轮次引用的上游结果已变化，请结合该轮记录查看。")}</p>}
      {ov.instructions.length > outstanding.length && (
        <details className="work-earlier work-reqs work-fold">
          <summary>
            <span>{outstanding.length ? tr("其他要求") : tr("要求与补充")}</span>
            <span className="work-fold-count">{ov.instructions.length - outstanding.length}</span>
          </summary>
          <div className="work-fold-body">
            {ov.instructions
              .filter((e) => !pending.has(e.seq))
              .map((e) => (
                <InputEntry key={e.message_id} e={e} pending={false} onLocate={onLocate} />
              ))}
          </div>
        </details>
      )}
      {older.length > 0 && (
        <details className="work-earlier work-fold">
          <summary>
            <span>{tr("之前的结果（{n}）", { n: older.length })}</span>
          </summary>
          <div className="work-fold-body">
            {older.map((r) => (
              <ResultEntry key={r.message_id} r={r} onLocate={onLocate} onOpen={onOpen} />
            ))}
          </div>
        </details>
      )}
      {(ov.resume?.handoff_note || handoffLine(ov)) && (
        <details className="work-earlier work-fold" open={Boolean(ov.resume?.handoff_note?.git && ov.resume.handoff_note.current)}>
          <summary>
            <span>{tr("交接说明")}</span>
          </summary>
          <div className="work-fold-body">
            {handoffLine(ov) && <p className="muted small">{handoffLine(ov)}</p>}
            {ov.resume?.handoff_note && <HandoffNote n={ov.resume.handoff_note} />}
          </div>
        </details>
      )}
      {ov.runs.length > 0 && (
        <details className="work-runs work-fold">
          <summary>
            <span>{tr("执行记录（{n}）", { n: ov.runs.length })}</span>
          </summary>
          <div className="work-fold-body">
            {ov.runs.map((r) => (
              <div key={r.run_id} className="work-run">
                <div>{tr("第 {attempt} 次 · {v} · {v2} {v3}", { attempt: r.attempt, v: r.executor?.name ?? "?", v2: RUN_LABEL[r.status], v3: r.lease_expired && tr(" · 已无心跳") })}</div>
                <div className="muted small">{tr("领取 {v} · 最近心跳 {v2} {v3} · 采纳到 #{inputs_through_seq}", { v: formatDateTime(r.claimed_at), v2: formatDateTime(r.heartbeat_at), v3: r.finished_at && tr(" · 结束 {v}", { v: formatDateTime(r.finished_at) }), inputs_through_seq: r.inputs_through_seq })}</div>
                {r.progress && <div className="small work-text">{r.progress}</div>}
                {r.session_hint && <div className="muted small">{tr("执行者报告的会话：{session_hint}", { session_hint: r.session_hint })}</div>}
              </div>
            ))}
          </div>
        </details>
      )}
      {traces.length > 0 && (() => {
        const errCount = traces.filter((t) => !t.ok).length;
        return (
          <details className="work-runs work-traces work-fold">
            <summary>
              <span>{tr("执行轨迹（{n}）", { n: traces.length })}</span>
              {errCount > 0 && <span className="tag err">{tr("{n} 失败", { n: errCount })}</span>}
            </summary>
            <div className="work-fold-body">
              <TraceWaterfall items={traces} compact />
            </div>
          </details>
        );
      })()}
    </div>
  );
}

/** One quiet line: what the next agent will find, from the records (no handoff needed). */
function handoffLine(ov: WorkOverview): string | null {
  const r = ov.resume;
  if (!r || !isOpen(ov.work_item.status) && r.outstanding.not_yet_incorporated_seqs.length === 0) return null;
  const parts: string[] = [];
  if (r.latest_result) parts.push(tr("最新结果（第 {round} 轮）", { round: r.latest_result.round }));
  const n = r.outstanding.not_yet_incorporated_seqs.length;
  if (n) parts.push(tr("{n} 条未处理的补充", { n }));
  if (!parts.length) return null;
  return tr("{v}已记录在这里，换一个执行者也能直接接着做。", { v: parts.join(tr("和")) });
}

function HandoffNote({ n }: { n: NonNullable<NonNullable<WorkOverview["resume"]>["handoff_note"]> }) {
  const list = (label: string, xs: { text: string }[]) =>
    xs.length > 0 && (
      <div className="small">
        <div className="muted">{label}</div>
        <ul>
          {xs.map((x, i) => (
            <li key={i}>{x.text}</li>
          ))}
        </ul>
      </div>
    );
  const hasGit = Boolean(n.git && (n.git.repo || n.git.branch || n.git.commit || n.git.pr_url));
  return (
    <details className="work-runs" open={hasGit && n.current}>
      <summary>
        {tr("交接说明 ·")} {n.written_by.token_name} · {formatDateTime(n.written_at)}
        {!n.current && <span className="tag warn"> {tr("可能已过时")}</span>}
      </summary>
      {!n.current && <div className="muted small">{tr("之后又有了新的要求、结果或来源改动；以任务记录为准。")}</div>}
      {hasGit && n.git && (
        <div className="small">
          <div className="muted">{tr("Git 坐标")}</div>
          <div>
            <code>
              {[
                n.git.repo,
                n.git.branch ? `${n.git.repo ? ":" : ""}${n.git.branch}` : "",
                n.git.commit ? `@${n.git.commit.slice(0, 12)}` : "",
              ].filter(Boolean).join("")}
            </code>
            {n.git.pr_url && n.git.pr_url.startsWith("https://") && (
              <>
                {" · "}
                <a href={n.git.pr_url} target="_blank" rel="noopener noreferrer">{tr("查看 PR")}</a>
              </>
            )}
          </div>
        </div>
      )}
      {list(tr("事实（有来源）"), n.facts)}
      {list(tr("你的决定"), n.decisions)}
      {list(tr("执行者的建议"), n.suggestions)}
      {n.next_step && <div className="small">{tr("下一步：{next_step}", { next_step: n.next_step })}</div>}
    </details>
  );
}

export default function WorkPanel({ conversationId, isPrivate, canWake, readOnly, archived, items, listState, onRetryList, selected, draft: savedDraft, creating, onBackFromCreate, onOpenDraft, submitting, createError, onCreate, uploadSection, uploadsBlocked, attach, onAttach, onSelect, onDraft, onChanged, onWorkUpdated, continuing, setContinuing, onLocate, onClose, onOpenFile, onReplyQuestion, onChooseOption, locateAlert }: Props) {
  const groupId = items.find(w => w.work_item_id === selected)?.parallel_group_id;
  const body = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const previousTask = useRef(selected);
  const draft = !readOnly && creating ? savedDraft : null;
  useLayoutEffect(() => {
    const previous = previousTask.current;
    previousTask.current = selected;
    // The list row or Back button can disappear while it holds keyboard focus.
    if (creating || document.activeElement !== document.body) return;
    const row = previous && body.current?.querySelector<HTMLButtonElement>(`[data-work-id="${CSS.escape(previous)}"]`);
    const target = selected ? back.current : row || body.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    (target ?? close.current)?.focus();
  }, [selected, creating, listState]);
  const title = draft ? tr("新建任务") : selected ? tr("任务") : tr("任务");
  return (
    <ConversationPanel
      onSwipeClose={draft || selected ? undefined : onClose}
      onEdgeBack={!draft && selected ? () => onSelect(null) : undefined}
      className="work-panel"
      phonePart="tasks"
      label={tr("任务")}
      notice={locateAlert}
    >
      <div className="panel-head">
        {(selected || draft) && (
          <button ref={back} className="icon-btn" onClick={() => (draft ? onBackFromCreate() : onSelect(null))} aria-label={tr("返回任务列表")}>
            <Icon name="back" size={18} />
          </button>
        )}
        <h3>{title}</h3>
        <HelpButton topic="tasks" />
        <button ref={close} className="icon-btn" onClick={onClose} aria-label={tr("关闭任务面板")} title={tr("关闭（Esc）")}>
          <Icon name="close" size={18} />
        </button>
      </div>
      <div ref={body} className="panel-body">
        {!draft && groupId && <nav className="parallel-nav" aria-label={tr("并行指派")}>
          <strong>{tr("并行指派")}</strong>
          {items.filter(w => w.parallel_group_id === groupId).map(w =>
            <button key={w.work_item_id} className="btn small" aria-current={selected === w.work_item_id}
              onClick={() => onSelect(w.work_item_id)}><PhaseChip w={w} readOnly={readOnly} variant="list" /> {w.executor?.name ?? tr("执行者")}</button>)}
        </nav>}
        {draft ? (
          <CreateForm uploadsBlocked={uploadsBlocked} uploadSection={uploadSection} conversationId={conversationId} isPrivate={isPrivate} draft={draft} onDraft={onDraft} submitting={submitting} createError={createError} onCreate={onCreate} />
        ) : selected ? (
          <Detail continuing={continuing} setContinuing={setContinuing} canWake={canWake} readOnly={readOnly} isPrivate={isPrivate} key={selected} id={selected} summary={items.find(w => w.work_item_id === selected)} synthesis={items.find(w => w.dispatch?.planner_id === selected)} conversationId={conversationId} attach={attach} onAttach={onAttach} onChanged={onChanged} onWorkUpdated={onWorkUpdated} onLocate={onLocate} onOpen={onOpenFile} onOpenTask={onSelect} onReplyQuestion={onReplyQuestion} onChooseOption={onChooseOption} />
        ) : (
          <>
            <div className="row">
              {!archived && (
                <button className="btn small" onClick={onOpenDraft}>
                  <Icon name={savedDraft ? "edit" : "plus"} size={15} /> {savedDraft ? tr("继续编辑任务草稿") : tr("新建任务")}
                </button>
              )}
            </div>
            {typeof listState === "object" && (
              <div className="inline-alert" role="alert">
                <span>{tr("加载失败：{error}", { error: listState.error })}</span>
                <button className="btn small" onClick={onRetryList}>{tr("重试")}</button>
              </div>
            )}
            {items.length === 0 && listState === "loading" && <div className="muted small work-empty" role="status">{tr("加载中…")}</div>}
            {items.length === 0 && listState === "ready" && (
              <div className="muted small work-empty">{tr("这个会话还没有任务。")}</div>
            )}
            {items.length > 0 && (() => {
              const viewOnly = !!readOnly;
              const visibleItems = items.filter((w) => w.status !== "cancelled");
              const cancelledItems = items.filter((w) => w.status === "cancelled");
              const renderRow = (w: WorkSummary) => {
                const [state, tone] = phaseBadge(w, viewOnly);
                const progress = liveProgress(w);
                return (
                  <button key={w.work_item_id} className="work-row" data-work-id={w.work_item_id} data-motion-id={w.work_item_id} data-motion-state={state} onClick={() => onSelect(w.work_item_id)}>
                    <PhaseChip w={w} readOnly={readOnly} variant="list" />
                    <span className="work-row-title">{w.title}</span>
                    <time className="work-row-time" dateTime={w.updated_at} title={formatDateTime(w.updated_at)}>{listTime(w.updated_at)}</time>
                    {progress && <span className="work-row-progress">{progress}</span>}
                    <span className="work-row-sub">
                      <TaskAvatar work={w} size={20} />
                      <span className="muted">
                        {/* The mark already names the state for screen readers. */}
                        {taskGroup(w, viewOnly) !== "done" && !progress && <><span className={`work-row-state ${tone}`} aria-hidden="true">{state}</span> · </>}
                        {w.parallel_group_id && <>{tr("并行指派")} · </>}{w.executor?.name ?? tr("未指定执行者")}
                      </span>
                      {w.risk_signals && w.risk_signals.length > 0 && (
                        <span className={severityTagClass(highestRiskSeverity(w.risk_signals) ?? "info")}>
                          {tr("提醒 {n}", { n: w.risk_signals.length })}
                        </span>
                      )}
                    </span>
                  </button>
                );
              };
              const groups = TASK_GROUPS.map(([key, label]) => ({ key, label, items: visibleItems.filter(w => taskGroup(w, viewOnly) === key) }))
                .filter(g => g.items.length > 0);
              return (
                <>
                  {visibleItems.length > 0 ? (
                    <ListMotion container={body} scope={conversationId} signature={groups.map(g => g.key + ":" + g.items.map(w => w.work_item_id + phaseBadge(w, viewOnly)[0]).join()).join("|")}>
                      {groups.map(g => (
                        <section key={g.key} className="work-group" data-section={g.key} aria-label={g.label}>
                          <h3 className="work-group-head">{g.label}<span className="task-section-count"> · {g.items.length}</span></h3>
                          {g.items.map(renderRow)}
                        </section>
                      ))}
                    </ListMotion>
                  ) : (
                    listState === "ready" && (
                      <div className="muted small work-empty">{tr("当前没有进行中或已完成的任务。")}</div>
                    )
                  )}
                  {cancelledItems.length > 0 && (
                    <details className="panel-fold">
                      <summary>{tr("已取消的任务（{n}）", { n: cancelledItems.length })}</summary>
                      {cancelledItems.map(renderRow)}
                    </details>
                  )}
                </>
              );
            })()}
            <ScheduleSection
              conversationId={conversationId}
              archived={archived}
              canManage={canWake}
              onSelectWork={(wid) => onSelect(wid)}
              onChanged={onChanged}
            />
          </>
        )}
      </div>
    </ConversationPanel>
  );
}
