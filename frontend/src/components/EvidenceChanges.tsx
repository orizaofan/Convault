import { useState } from "react";
import type { CollaborationView, EvidenceChange } from "../collaboration";
import { tr } from "../i18n";
import { uuid } from "../format";

// Keep a changed fraction or percentage together. Otherwise show both source excerpts.
function comparison(before: string, after: string) {
  const values = /\d+(?:[.,]\d+)*(?:\s*\/\s*\d+(?:[.,]\d+)*)?[%％]?/g;
  const old = before.match(values) ?? [];
  const next = after.match(values) ?? [];
  const changed = old.flatMap((v, i) => v !== next[i] ? [i] : []);
  if (old.length === next.length && changed.length === 1 &&
      before.replace(values, "#") === after.replace(values, "#")) {
    const i = changed[0];
    return [old[i], next[i]];
  }
  return [before, after];
}

function Change({ change, label, locate }: { change: EvidenceChange; label: string; locate: (seq: number) => void }) {
  const c = change;
  const values = c.before != null && c.after != null ? comparison(c.before, c.after) : null;
  return <div className="source-change">
    <div className="source-line">
      <span>{label}</span>
      {c.seq != null && <button type="button" className="link-btn" onClick={() => locate(c.seq!)}>
        {tr("查看原消息")} #{c.seq}
      </button>}
    </div>
    {values ? <div className="source-diff">
      <del>{values[0] || tr("无文字")}</del><span aria-hidden>→</span><ins>{values[1] || tr("无文字")}</ins>
    </div> : <span>{c.removed ? tr("来源已不可用") : c.files_changed ? tr("附件已变化") :
      c.previous_seq !== c.seq ? tr("分工已重新交付") : tr("原文已更新，请核对最新版本。")}</span>}
  </div>;
}

export function EvidenceChanges({ view, locate }: { view: CollaborationView; locate: (seq: number) => void }) {
  const changes = view.changes ?? [];
  if (!changes.length) return null;
  const rows = changes.map((c, i) => {
    const branch = view.branches.find(b => b.work_item_id === c.branch_id);
    const label = branch?.title ?? (c.kind === "summary" ? tr("汇总") : c.kind === "input" ? tr("任务要求") : tr("资料"));
    return <Change key={i} change={c} label={label} locate={locate} />;
  });
  return <div className="source-changes" role="group" aria-label={tr("依据变化")}>
    {rows.slice(0, 2)}
    {rows.length > 2 && <details><summary>{tr("另有 {n} 处变化", { n: rows.length - 2 })}</summary>{rows.slice(2)}</details>}
  </div>;
}

interface RevisionDraft {
  result: string; evidence: string; target: string; reason: string; key: string;
}

export function RequestRevision({ view, busy, submit, children }: {
  children: React.ReactNode;
  view: CollaborationView; busy: boolean; submit: (data: object) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<RevisionDraft>();
  const available = view.branches.filter(b => b.status === "completed" && !b.outstanding_inputs && b.executor &&
    !view.omissions.some(o => o.work_item_id === b.work_item_id));
  const result = view.summary.latest_result_message_id!;
  const lead = view.summary.executor?.name ?? view.summary_title;
  if (!draft) return <>{children}<button type="button" className="btn small" disabled={busy} onClick={() => {
    const affected = available.filter(b => view.changes?.some(c => c.branch_id === b.work_item_id));
    setDraft({ result, evidence: view.evidence, key: uuid(), reason: "",
      target: affected.length === 1 ? affected[0].work_item_id : "" });
  }}>{tr("指定返工")}</button></>;
  const selected = available.find(b => b.work_item_id === draft.target);
  const stale = result !== draft.result || view.evidence !== draft.evidence || (!!draft.target && !selected);
  async function send(revision: RevisionDraft) {
    if (busy || stale || !revision.reason.trim()) return;
    const saved = await submit({ result_message_id: revision.result, evidence_token: revision.evidence,
      branch_id: revision.target || null, reason: revision.reason.trim(), client_message_id: revision.key });
    if (saved) setDraft(undefined);
  }
  return <fieldset className="revision-request" disabled={busy}>
    <label className="field"><span>{tr("返工范围")}</span>
      <select value={draft.target} onChange={e => setDraft({ ...draft, target: e.target.value, key: uuid() })}>
        <option value="">{tr("仅更新汇总")} · {lead}</option>
        {available.map(b => <option key={b.work_item_id} value={b.work_item_id}>{b.title} · {b.executor?.name}</option>)}
      </select>
    </label>
    <p className="muted small">{selected
      ? tr("由{name}修改，交付后由{lead}重新汇总。其他分工保持不变。", { name: selected.executor?.name ?? selected.title, lead })
      : tr("沿用已有分工结果，由{name}重新汇总。", { name: lead })}</p>
    <label className="field"><span>{tr("修改原因")}</span>
      <textarea rows={2} autoFocus maxLength={1000} value={draft.reason}
        onChange={e => setDraft({ ...draft, reason: e.target.value, key: uuid() })} />
    </label>
    {stale && <p role="alert" className="error-text">{tr("成果或依据已变化，请重新核对。")}</p>}
    <div className="row">
      <button type="button" className="btn primary small" disabled={stale || !draft.reason.trim()}
        onClick={() => void send(draft)}>{busy ? tr("保存中…") : tr("提交返工")}</button>
      <button type="button" className="btn small" onClick={() => setDraft(undefined)}>{tr("取消")}</button>
    </div>
  </fieldset>;
}
