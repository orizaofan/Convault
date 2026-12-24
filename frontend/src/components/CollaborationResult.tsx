import { EvidenceChanges } from "./EvidenceChanges";
import { confirmResult } from "../confirmResult";
import { useEffect, useRef, useState } from "react";
import { api, receiptUnknown, type Message, type WorkSummary } from "../api";
import { matchesSynthesis, type CollaborationView } from "../collaboration";
import { tr } from "../i18n";
import { useSingleAction } from "../useActionCooldown";
import "./Collaboration.css";

// Only fold consecutive, plain, current branch results with their actual summary
// on this page. Preserve the original messages for selection and deep links.
export function collectResults(messages: Message[], items: WorkSummary[]) {
  const work = new Map(items.map(w => [w.work_item_id, w]));
  const finals = new Map<string, WorkSummary>();
  const groups = new Map<number, Message[]>();
  let latest: WorkSummary | undefined;
  for (let i = 0; i < messages.length; ++i) {
    const m = messages[i];
    if (m.work?.kind !== "result") continue;
    const final = work.get(m.work.work_item_id);
    if (!final?.dispatch || final.latest_result_message_id !== m.id) continue;
    latest = final;
    finals.set(m.id, final);
    const ids = final.dispatch.branch_ids;
    if (ids.length < 2 || ids.length > 5 || i < ids.length || final.status !== "completed" || final.outstanding_inputs) continue;
    const rows = messages.slice(i - ids.length, i);
    const pending = new Set(ids);
    if (!rows.every((r, j) => {
      if (r.seq !== m.seq - ids.length + j || r.conversation_id !== m.conversation_id ||
          r.source.kind !== "agent" || r.work?.kind !== "result" || r.attachments.length || r.pinned ||
          r.edited_at || r.deleted_attachment_count || r.risk_signals?.length || r.work.risk_signals?.length ||
          r.quoted?.length || r.reply_to_message_id || r.summary || r.summary_requested_at || r.forward || r.requirement_brief) return false;
      const w = work.get(r.work.work_item_id);
      return w?.latest_result_message_id === r.id && w.status === "completed" && !w.outstanding_inputs &&
        w.parallel_group_id === ids[0] && pending.delete(w.work_item_id);
    })) continue;
    for (const row of rows) groups.set(row.seq, rows);
  }
  return { finals, groups, latest };
}

export function useCurrentResult(item: WorkSummary | undefined, revision: number, readOnly: boolean, onChanged: () => void) {
  const [view, setView] = useState<CollaborationView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  const path = item ? `/api/work-items/${item.work_item_id}` : "";
  useEffect(() => {
    if (busy || !path) return;
    const request = ++epoch.current;
    api<CollaborationView>("GET", path + "/collaboration")
      .then(v => { if (request === epoch.current) setView(v); })
      .catch(error => {
        if (request !== epoch.current) return;
        setView(old => receiptUnknown(error) && old?.state === "confirmed" ? old : undefined);
      });
    return () => { ++epoch.current; };
  }, [path, item?.updated_at, item?.latest_result_message_id, item?.status, item?.outstanding_inputs, revision, busy]);
  const current = item && view && matchesSynthesis(item, view) ? view : undefined;
  const confirm = useSingleAction(async () => {
    if (!item || readOnly || !current?.can_confirm || current.state !== "pending_confirmation") return;
    ++epoch.current;
    setBusy(true);
    setError("");
    try {
      const result = await confirmResult(current);
      setView(result);
      onChanged();
    } catch (e) {
      setView(undefined);
      setError((e as Error).message);
    } finally { setBusy(false); }
  });
  return { current, busy, error, confirm, readOnly };
}

export function CollaborationResult({ item, onOpen, onLocate, result }: {
  onLocate: (seq: number) => void;
  item: WorkSummary; onOpen: (id: string, opener: HTMLElement) => void; result: ReturnType<typeof useCurrentResult>;
}) {
  const { current, busy, error, confirm, readOnly } = result;
  const retained = current?.branches.filter(b => !current.omissions.some(o => b.work_item_id === o.work_item_id)) ?? [];
  const done = retained.filter(b => b.status === "completed" && !b.outstanding_inputs).length;
  return <section className="synthesis-info" aria-label={tr("协作与成果确认")}>
    {current && <>
      <strong role="status" className={current.state === "needs_refresh" ? "error-text" : ""}>
        {current.revision_request && current.summary.status === "pending" ? tr("等待修订与汇总") :
          current.state === "confirmed" ? tr("成果已确认采用") :
          current.state === "needs_refresh" ? tr("成果依据已变化，需要更新汇总") :
          current.state === "pending_confirmation" ? tr("最终成果待确认") : tr("协作进行中")}
      </strong>
      <EvidenceChanges view={current} locate={onLocate} />
      <span>{current.omissions.length
        ? tr("共 {all} 项分工 · 纳入汇总的分工已交付 {done}/{total}", { all: current.branches.length, done, total: retained.length })
        : tr("分工交付 {done}/{total}", { done, total: retained.length })}</span>
      <span>{tr("确认人：{name}", { name: current.reviewer_name })}</span>
      {current.omissions.length > 0 && <span className="tag warn">{tr("{n} 项未采用", { n: current.branches.length - retained.length })}</span>}
    </>}
    <button type="button" className="link-btn" onClick={e => onOpen(item.work_item_id, e.currentTarget)}>{tr("查看汇总任务")}</button>
    {!readOnly && current?.can_confirm && current.state === "pending_confirmation" &&
      <button type="button" className="btn primary small" disabled={busy} onClick={() => void confirm()}>
        {busy ? tr("保存中…") : tr("确认采用这版成果")}
      </button>}
    {error && current?.state !== "confirmed" && <span role="alert" className="error-text">{error}</span>}
  </section>;
}
