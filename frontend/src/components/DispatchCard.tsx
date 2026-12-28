import { useRef } from "react";
import type { Message, WorkSummary } from "../api";
import { phaseOf, taskMotion } from "../characters/motion";
import { formatTime } from "../format";
import { tr } from "../i18n";
import { AgentAvatar } from "./Agent";
import { PhaseChip, liveProgress, phaseBadge, progressLine } from "./WorkPanel";

interface Dispatch {
  summary: WorkSummary;
  branches: WorkSummary[];
  records: Message[];
  coordinator?: string;
}

// One transaction writes the synthesis instruction, the branch instructions and,
// for automated plans, the coordinator's receipt. Never infer a batch from text,
// timing or sender names. Partial pages and records needing attention stay visible.
export function collectDispatches(messages: Message[], items: WorkSummary[]) {
  const byId = new Map(items.map(item => [item.work_item_id, item]));
  const batches = new Map<number, Dispatch>();
  messages.forEach((m, i) => {
    if (m.work?.kind !== "instruction") return;
    const summary = byId.get(m.work.work_item_id);
    if (!summary?.dispatch) return;
    const { branch_ids, planner_id } = summary.dispatch;
    if (branch_ids.length < 2 || branch_ids.length > 5) return;
    const ids = [summary.work_item_id, ...branch_ids];
    if (planner_id) ids.push(planner_id);
    const records = messages.slice(i, i + ids.length);
    // A plan repeats the same source references on every instruction. Show the
    // shared sources once, but keep divergent or missing sources in the stream.
    const references = m.quoted ?? [];
    if (references.some(q => q.deleted)) return;
    if (records.length !== ids.length || records.some((r, j) =>
      r.seq !== m.seq + j || r.conversation_id !== m.conversation_id ||
      r.work?.work_item_id !== ids[j] || r.work.kind !== (j > branch_ids.length ? "result" : "instruction") ||
      r.pinned || r.edited_at || r.attachments.length || r.deleted_attachment_count ||
      r.risk_signals?.length || r.work.risk_signals?.length || r.reply_to_message_id ||
      (j > branch_ids.length ? r.quoted?.length :
        (r.quoted?.length ?? 0) !== references.length ||
        r.quoted?.some((q, k) => q.deleted || q.message_id !== references[k].message_id))
    )) return;
    const branches: WorkSummary[] = [];
    for (const id of branch_ids) {
      const branch = byId.get(id);
      if (!branch || branch.parallel_group_id !== branch_ids[0]) return;
      branches.push(branch);
    }
    const receipt = records[records.length - 1];
    if (planner_id && receipt.source.kind !== "agent") return;
    const coordinator = planner_id ? receipt.source.sender?.token_name || tr("协调智能体") : undefined;
    const batch = { summary, branches, records, coordinator };
    for (const r of records) batches.set(r.seq, batch);
  });
  return batches;
}

const brief = (text: string) => {
  const line = text.replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, "").replace(/[*`]+/g, "").replace(/\s+/g, " ").trim();
  return line.length > 160 ? line.slice(0, 159) + "…" : line;
};

// What the agent itself recorded: its latest progress note, open question or delivered result, found by
// id. A record carrying a safety notice is read in the stream, beside that notice, never quoted here.
function branchNote(w: WorkSummary, messages: Message[], readOnly: boolean): { state: string | null; detail: string | null } {
  const code = phaseOf(w);
  if (code === "running") return { state: null, detail: liveProgress(w) || tr("已签收，等待首条进展") };
  const record = code === "needs_answer"
    ? messages.filter(m => m.work?.work_item_id === w.work_item_id && m.work.kind === "question").pop()
    : w.status === "completed" || w.status === "failed" ? messages.find(m => m.id === w.latest_result_message_id) : undefined;
  if (w.latest_delivery && w.latest_delivery.round > 1) {
    const latest = w.latest_delivery;
    return { state: phaseBadge(w, readOnly)[0], detail: [
      tr("最新交付 · 第 {n} 轮", { n: latest.round }) + " #" + latest.seq, ...latest.filenames,
    ].join(" · ") };
  }
  const flagged = record?.risk_signals?.length || record?.work?.risk_signals?.length;
  return { state: phaseBadge(w, readOnly)[0], detail: record && !flagged ? brief(record.text) || null : null };
}

function Branch({ w, messages, readOnly, onOpen }: {
  w: WorkSummary; messages: Message[]; readOnly: boolean; onOpen: (id: string, opener: HTMLElement) => void;
}) {
  const { state, detail } = branchNote(w, messages, readOnly);
  const note = [state, detail].filter(Boolean).join(" · ");
  // Only a change seen while the card is open moves. Opening a conversation replays nothing.
  const opened = useRef({ note, status: w.status });
  const motion = taskMotion(w);
  const tone = phaseBadge(w, readOnly)[1];
  return (
    <button type="button" className="dispatch-branch" title={progressLine(w, readOnly)}
      data-delivered={w.status === "completed" && opened.current.status !== "completed" ? "now" : undefined}
      onClick={e => onOpen(w.work_item_id, e.currentTarget)}>
      <span className="dispatch-avatar">
        {w.executor && <AgentAvatar seed={w.executor.token_id} size={30} state={motion.state} priority={motion.priority}
          live={phaseOf(w) === "running"} />}
      </span>
      <span className="dispatch-title">{w.title}</span>
      {/* The note already says every state but running, so the mark is not read out twice. */}
      <span className="dispatch-mark" aria-hidden={state ? true : undefined}><PhaseChip w={w} readOnly={readOnly} variant="card" /></span>
      <span className="dispatch-note">
        <bdi className="dispatch-agent">{w.executor?.name || tr("未指定执行者")}</bdi>
        <span key={note} className={note !== opened.current.note ? "dispatch-said fresh" : "dispatch-said"}>
          {state && <span className={`dispatch-state ${tone}`}>{state}</span>}
          {state && detail && " · "}
          {detail && <bdi>{detail}</bdi>}
        </span>
      </span>
    </button>
  );
}

export default function DispatchCard({ batch, messages, expanded, onToggle, onOpen, readOnly = false }: {
  readOnly?: boolean;
  batch: Dispatch;
  messages: Message[];
  expanded: boolean;
  onToggle: () => void;
  onOpen: (id: string, opener: HTMLElement) => void;
}) {
  const { records, branches, summary, coordinator } = batch;
  const first = records[0];
  const done = branches.filter(w => w.status === "completed").length;
  return (
    <section className="dispatch-card" id={expanded ? undefined : `msg-${first.seq}`} aria-label={tr("协作分工")}>
      <header>
        <strong>{coordinator
          ? tr("{name} 已分配 {n} 项任务", { name: coordinator, n: branches.length })
          : tr("已分配 {n} 项协作任务", { n: branches.length })}</strong>
        <span className="dispatch-count" role="status">
          {done < branches.length ? tr("已交付 {done}/{total}", { done, total: branches.length })
            : phaseOf(summary) === "running" ? tr("全部交付 · 正在汇总")
            : summary.status === "completed" ? tr("汇总已交付") : tr("全部交付")}
          <time>{formatTime(first.created_at)}</time>
        </span>
      </header>
      <div className="dispatch-track" aria-hidden="true">
        {branches.map(w => <i key={w.work_item_id} data-running={phaseOf(w) === "running" || undefined}
          className={w.status === "completed" ? "completed" : phaseBadge(w, readOnly)[1]} />)}
      </div>
      {!expanded && !!first.quoted?.length && <div className="dispatch-sources">
        {first.quoted.map(q => <button className="link-btn small" type="button" key={q.message_id} onClick={onToggle}>
          {tr("来源")} · {q.seq ? "#" + q.seq + " " : ""}{q.excerpt || q.speaker}
        </button>)}
      </div>}
      {branches.map(w => <Branch key={w.work_item_id} w={w} messages={messages} readOnly={readOnly} onOpen={onOpen} />)}
      <footer>
        <button type="button" className="link-btn" onClick={e => onOpen(summary.work_item_id, e.currentTarget)}>
          {tr("查看汇总任务")}
        </button>
        <button type="button" className="link-btn" aria-expanded={expanded} onClick={onToggle}>
          {expanded ? tr("收起原始记录") : tr("查看 {n} 条原始记录", { n: records.length })}
        </button>
      </footer>
    </section>
  );
}
