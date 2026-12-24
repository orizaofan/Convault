import type { Message, WorkSummary } from "../api";
import { formatTime } from "../format";
import { tr } from "../i18n";
import { AgentAvatar } from "./Agent";
import { PhaseChip } from "./WorkPanel";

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

export default function DispatchCard({ batch, expanded, onToggle, onOpen, readOnly }: {
  readOnly?: boolean;
  batch: Dispatch;
  expanded: boolean;
  onToggle: () => void;
  onOpen: (id: string, opener: HTMLElement) => void;
}) {
  const { records, branches, summary, coordinator } = batch;
  const first = records[0];
  return (
    <section className="dispatch-card" id={expanded ? undefined : `msg-${first.seq}`} aria-label={tr("协作分工")}>
      <header>
        <strong>{coordinator
          ? tr("{name} 已分配 {n} 项任务", { name: coordinator, n: branches.length })
          : tr("已分配 {n} 项协作任务", { n: branches.length })}</strong>
        <time>{formatTime(first.created_at)}</time>
      </header>
      {!expanded && !!first.quoted?.length && <div className="dispatch-sources">
        {first.quoted.map(q => <button className="link-btn small" type="button" key={q.message_id} onClick={onToggle}>
          {tr("来源")} · {q.seq ? "#" + q.seq + " " : ""}{q.excerpt || q.speaker}
        </button>)}
      </div>}
      {branches.map(item => (
        <button key={item.work_item_id} type="button" className="dispatch-branch"
          onClick={e => onOpen(item.work_item_id, e.currentTarget)}>
          <span className="dispatch-agent">
            {item.executor && <AgentAvatar seed={item.executor.token_id} size={18} />}
            <bdi title={item.executor?.name ?? undefined}>{item.executor?.name || tr("未指定执行者")}</bdi>
          </span>
          <span className="dispatch-title" title={item.title}>{item.title}</span>
          <PhaseChip w={item} readOnly={readOnly} />
        </button>
      ))}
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
