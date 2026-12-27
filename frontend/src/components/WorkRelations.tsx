import { useEffect, useState } from "react";
import { api, WorkSummary } from "../api";
import { tr } from "../i18n";
import "./Organizations.css";

export type WorkRelation = { id: string; kind: string; source_work_item_id: string; title: string; source_status: string; source_result_id: string | null; source_result_seq: number | null; current_result_id: string | null; stale: boolean; blocked: boolean };
export default function WorkRelations({ id, cid, items, editable, onChanged, onLocate, onOpen }: { id: string; cid: string; items: WorkRelation[]; editable: boolean; onChanged: () => void; onLocate: (seq: number) => void; onOpen?: (id: string) => void }) {
  const [candidates, setCandidates] = useState<WorkSummary[]>([]);
  const [source, setSource] = useState("");
  const [kind, setKind] = useState("depends_on");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    if (editable) api<{ items: WorkSummary[] }>("GET", `/api/conversations/${cid}/work-items`).then(r => live && setCandidates(r.items.filter(w => w.work_item_id !== id))).catch(e => live && setError(String(e)));
    return () => { live = false; };
  }, [id, cid, editable, items]);
  async function run(fn: () => Promise<unknown>) { setBusy(true); setError(""); try { await fn(); setSource(""); onChanged(); } catch (e) { setError(String(e)); } finally { setBusy(false); } }
  const put = (sourceId: string, relation: string, resultId?: string | null) => api("PUT", `/api/work-items/${id}/links`, { source_work_item_id: sourceId, kind: relation, source_result_id: resultId });
  return <details className="work-fold organizations" open={items.some(r => r.blocked)}><summary>{tr("依赖与评审依据")}</summary><div className="work-fold-body">
    <p className="muted small">{tr("关联只限定领取条件，不会自动派单。评审依据更新后需要选择新结果。")}</p>
    {error && <p className="error" role="alert">{error}</p>}
    {items.map(r => <div key={r.id} className="org-row"><div className="org-grow">
      <button className="link-btn" onClick={() => onOpen?.(r.source_work_item_id)}>{r.kind === "review" ? tr("评审") : tr("依赖")} · {r.title}</button>
      <p className="small">{r.stale ? tr("评审依据已过期") : r.blocked ? tr("等待上游任务完成") : tr("领取条件已满足")}</p>
      {r.source_result_seq != null && <button className="link-btn" onClick={() => onLocate(r.source_result_seq!)}>{tr("查看评审依据")}</button>}
    </div>{editable && <>
      {r.kind === "review" && r.stale && r.current_result_id && <button className="btn small" disabled={busy} onClick={() => void run(() => put(r.source_work_item_id, "review", r.current_result_id))}>{tr("采用最新结果")}</button>}
      <button className="btn small" disabled={busy} onClick={() => void run(() => api("DELETE", `/api/work-items/${id}/links/${r.id}`))}>{tr("移除关联")}</button>
    </>}</div>)}
    {editable && <form className="org-row" data-panel-editing={source ? "true" : undefined} onSubmit={e => { e.preventDefault(); void run(() => put(source, kind, candidates.find(w => w.work_item_id === source)?.latest_result_message_id)); }}>
      <label className="field"><span>{tr("关联方式")}</span><select value={kind} onChange={e => { setKind(e.target.value); setSource(""); }}><option value="depends_on">{tr("依赖")}</option><option value="review">{tr("评审")}</option></select></label>
      <label className="field"><span>{tr("同一会话的任务")}</span><select value={source} onChange={e => setSource(e.target.value)} required><option value="">{tr("请选择")}</option>{candidates.filter(w => kind !== "review" || w.latest_result_message_id).map(w => <option key={w.work_item_id} value={w.work_item_id}>{w.title}</option>)}</select></label>
      <button className="btn small" disabled={busy || !source}>{tr("添加关联")}</button>
    </form>}
  </div></details>;
}
