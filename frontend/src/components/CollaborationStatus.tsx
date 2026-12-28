import { EvidenceChanges, RequestRevision } from './EvidenceChanges';
import { confirmResult } from '../confirmResult';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, getActiveSpaceId, type WorkSummary } from '../api';
import { matchesSynthesis, type CollaborationView } from '../collaboration';
import { subscribeEvents } from '../events';
import { tr } from '../i18n';
import { formatDateTime } from '../format';
import './Collaboration.css';

export default function CollaborationStatus({ item, summaryLinkShown, suspended, initial, renderPhase, readOnly, onChanged, onOpen, onRevise, onLocate }: {
  summaryLinkShown?: boolean;
  onLocate: (seq: number) => void;
  renderPhase: (branch: CollaborationView["branches"][number]) => React.ReactNode;
  item: WorkSummary; suspended: boolean; initial: CollaborationView; readOnly?: boolean; onChanged: () => void;
  onOpen?: (id: string) => void; onRevise: () => void;
}) {
  const id = item.work_item_id;
  const revision = useRef(0);
  const [view, setView] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [omitting, setOmitting] = useState(false);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [members, setMembers] = useState<{ user_id: number; username: string }[]>([]);
  const [reviewer, setReviewer] = useState('');
  const [reason, setReason] = useState('');
  useEffect(() => { setOmitting(false); setExcluded([]); setReason(''); setReviewer(''); setError(''); }, [id]);
  useEffect(() => {
    let active = true;
    setView(old => old.summary_work_item_id === initial.summary_work_item_id ? old : initial);
    const sid = getActiveSpaceId();
    if (sid) api<{ members: { user_id: number; username: string; role: string; disabled: boolean }[] }>('GET', `/api/spaces/${sid}`)
      .then(r => { if (active) setMembers(r.members.filter(m => m.role !== 'viewer' && !m.disabled)); })
      .catch(e => { if (active) setError(e.message); });
    let current = initial;
    function refresh() {
      const epoch = ++revision.current;
      api<CollaborationView>('GET', `/api/work-items/${id}/collaboration`)
        .then(v => {
          if (!active || epoch !== revision.current || !v) return;
          current = v;
          setView(v);
        })
        .catch(e => { if (active && epoch === revision.current) setError(e.message); });
    }
    refresh();
    // WorkPanel refreshes the selected task. Its siblings can change without
    // touching that task, so refresh just the collaboration for those events.
    let timer: number | undefined;
    const unsubscribe = subscribeEvents(ev => {
      const peer = ev.work_item_id;
      if (ev.conversation_id && ev.conversation_id !== current.summary.conversation_id) return;
      const corrected = ev.kind === 'message' && (ev.action === 'edited' || ev.action === 'deleted');
      if (!corrected && (ev.kind !== 'work' || ev.action === 'trace' || !peer || peer === id ||
          (peer !== current.summary_work_item_id && !current.branches.some(b => b.work_item_id === peer)))) return;
      if (timer === undefined) timer = window.setTimeout(() => {
        timer = undefined;
        refresh();
      }, 120);
    });
    return () => { active = false; window.clearTimeout(timer); unsubscribe(); };
  }, [id, initial]);
  async function action(path: string, body?: unknown) {
    if (busy) return false;
    ++revision.current;
    setBusy(true); setError('');
    try {
      const result = path === 'confirmation' ? await confirmResult(view) : await api<CollaborationView>('POST', `/api/work-items/${view.summary_work_item_id}/${path}`, body);
      ++revision.current;
      setView(result);
      setOmitting(false); setExcluded([]); setReason(''); onChanged();
      return true;
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 400) onChanged();
      return false;
    }
    finally { setBusy(false); }
  }
  const final = id === view.summary_work_item_id;
  const summary = final ? item : view.summary;
  const state = suspended || (final && !matchesSynthesis(item, view)) ? 'in_progress' : view.state;
  const canRevise = view.can_edit && !suspended && matchesSynthesis(item, view) &&
    view.summary.status === 'completed' && view.summary.latest_result_message_id &&
    !!view.summary.executor && !view.summary.outstanding_inputs;
  const retained = view.branches.filter(b => !view.omissions.some(o => o.work_item_id === b.work_item_id));
  const delivered = retained.filter(b => b.status === 'completed' && !b.outstanding_inputs).length;
  const selected = retained.filter(b => excluded.includes(b.work_item_id));
  // The synthesis still says pending while a source it needs has stopped.
  const stuck = state === 'in_progress' && !suspended ? Object.keys(view.stuck ?? {}).length : 0;
  const approval = view.can_confirm && state === 'pending_confirmation' &&
    <button className="btn primary small" disabled={busy} onClick={() => void action('confirmation')}>
      {busy ? tr('保存中…') : tr('确认采用这版成果')}
    </button>;
  return <section className="collaboration-status" aria-label={tr('协作与成果确认')}>
    <h5>{tr('协作与成果确认')}</h5>
    {!final && !summaryLinkShown && <button className="link-btn" onClick={() => onOpen?.(view.summary_work_item_id)}>{tr('查看汇总任务')}</button>}
    <p role="status">{summary.status === 'cancelled' ? tr('汇总任务已取消') :
      summary.status === 'failed' ? tr('汇总任务失败') :
      view.revision_request && summary.status === 'pending' ? tr('等待修订与汇总') :
      summary.status === 'waiting_for_user' ? tr('等你回答') : view.planning ? (summary.status === 'in_progress' ? tr('协调智能体正在安排分工') : tr('等待协调智能体安排分工')) : state === 'confirmed' ? tr('成果已确认采用') : state === 'needs_refresh' ? tr('成果依据已变化，需要更新汇总')
      : state === 'pending_confirmation' ? tr('最终成果待确认') : tr('协作进行中')}</p>
    {stuck > 0 && <p className="stuck-line">{tr('{n} 项分工卡住了，处理后才能继续汇总', { n: stuck })}</p>}
    <EvidenceChanges view={view} locate={onLocate} />
    {view.revision_request && <p className="revision-note small">
      <button type="button" className="link-btn" onClick={() => onLocate(view.revision_request!.seq)}>
        {tr("修改原因")} #{view.revision_request.seq}
      </button> {view.revision_request.reason}
    </p>}
    <p className="muted small">{tr('确认人：{name}', { name: view.reviewer_name })}</p>
    {view.planning && <p className="muted small">{view.candidates?.map(c => c.name).join(' · ')}</p>}
    {retained.length > 0 && <strong className="small">{tr('分工交付 {done}/{total}', { done: delivered, total: retained.length })}</strong>}
    <div className="collaboration-branches">{view.branches.map(b => <div key={b.work_item_id}>
      <button className="link-btn" onClick={() => onOpen?.(b.work_item_id)}>{b.title}</button>
      <span className="muted small">{b.executor?.name}</span>
      {renderPhase(b)}
      {b.latest_delivery && <button type="button" className="link-btn small branch-delivery"
        onClick={() => onLocate(b.latest_delivery!.seq)}>
        {tr('最新交付 · 第 {n} 轮', { n: b.latest_delivery.round })} #{b.latest_delivery.seq}
        {b.latest_delivery.filenames.length > 0 && ' · ' + b.latest_delivery.filenames.join(' · ')}
      </button>}
      {view.omissions.some(o => o.work_item_id === b.work_item_id) && <span className="muted small">{tr('本次汇总未采用')}</span>}
    </div>)}</div>
    {view.omissions.map(o => <p className="muted small" key={o.work_item_id}>{tr('未采用原因：{reason}', { reason: o.reason })}</p>)}
    {view.missing_branch_count > 0 && <p className="error-text">{tr('部分来源任务已不可用')}</p>}
    {final && !readOnly && <div className="row collaboration-actions">
      {canRevise ? <RequestRevision key={id} view={view} busy={busy} submit={body => action('collaboration/revision', body)}>
        {approval}
      </RequestRevision> : <>
        {approval}
        {view.summary.latest_result_message_id && <button className="btn small" disabled={busy} onClick={onRevise}>{tr('提出修改')}</button>}
      </>}
      {!view.planning && retained.length > 1 && view.can_edit && view.summary.status === 'pending' && <button className="btn small" onClick={() => setOmitting(v => !v)}>{tr('选择部分分支汇总')}</button>}
    </div>}
    {final && !readOnly && view.can_edit && members.length > 0 && <details data-panel-editing={reviewer && Number(reviewer) !== view.reviewer_user_id ? "true" : undefined}><summary>{tr('更换成果确认人')}</summary>
      <label className="field"><span>{tr('成果确认人')}</span><select disabled={busy} value={reviewer || view.reviewer_user_id} onChange={e => setReviewer(e.target.value)}>
        {!members.some(m => m.user_id === view.reviewer_user_id) && <option value={view.reviewer_user_id}>{view.reviewer_name}</option>}
        {members.map(m => <option key={m.user_id} value={m.user_id}>{m.username}</option>)}
      </select></label>
      <button className="btn small" disabled={busy || !reviewer || Number(reviewer) === view.reviewer_user_id} onClick={() => void action('collaboration/reviewer', { reviewer_user_id: Number(reviewer) })}>{tr('保存确认人')}</button>
    </details>}
    {omitting && final && !readOnly && !view.planning && view.can_edit && view.summary.status === 'pending' && retained.length > 1 && <fieldset disabled={busy}>
      <p className="muted small">{tr('勾选本次不采用的分支，至少保留一个来源。原分支任务会保留。')}</p>
      {retained.map(b => <label className="row small" key={b.work_item_id}>
        <input type="checkbox" disabled={selected.length >= retained.length - 1 && !excluded.includes(b.work_item_id)} checked={excluded.includes(b.work_item_id)} onChange={e => setExcluded(e.target.checked ? [...excluded, b.work_item_id] : excluded.filter(x => x !== b.work_item_id))} />{b.title}
      </label>)}
      <label className="field"><span>{tr('未采用原因')}</span><textarea rows={2} value={reason} maxLength={1000} onChange={e => setReason(e.target.value)} /></label>
      <button className="btn small" disabled={!reason.trim() || !selected.length || selected.length >= retained.length} onClick={() => void action('collaboration/omit', { branch_ids: selected.map(b => b.work_item_id), reason })}>{tr('保存汇总范围')}</button>
    </fieldset>}
    {view.confirmations.length > 0 && <details><summary>{tr('确认记录')}</summary>{view.confirmations.map((c, i) => <p className="muted small" key={i}>{c.name} · {formatDateTime(c.at)}</p>)}</details>}
    {error && <p className="error-text" role="alert">{error}</p>}
  </section>;
}
