import { useEffect, useState } from 'react';
import { api, getActiveSpaceId, type Executor } from '../api';
import { coordinatorFor, type CollaborationDraft } from '../collaboration';
import { tr } from '../i18n';
import './Collaboration.css';

interface Member { user_id: number; username: string; role: string; disabled?: boolean }

export function useTeamMembers(active: boolean) {
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const sid = getActiveSpaceId();
    if (!active || !sid) return;
    let live = true;
    setError("");
    api<{ members: typeof members }>('GET', `/api/spaces/${sid}`)
      .then(r => { if (live) setMembers(r.members ?? []); })
      .catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [active]);
  return { members, error };
}

export default function CollaborationPlan({ agents, team, ids, value, onChange }: {
  agents: Executor[]; team: ReturnType<typeof useTeamMembers>; ids: string[];
  value: CollaborationDraft; onChange: (v: CollaborationDraft) => void;
}) {
  const { error } = team;
  const members = team.members.filter(m => m.role !== 'viewer' && !m.disabled);
  const coordinator = coordinatorFor(ids, value);
  return <section className="collaboration-plan">
    <label className="row small"><input type="checkbox" checked={!!value.allowRework}
      onChange={e => onChange({ ...value, allowRework: e.target.checked })} />{tr('允许协调者将一项不合格的分工退回原执行者修改一次')}</label>
    <details><summary>{tr('调整协调与确认人（可选）')}</summary>
      <label className="field"><span>{tr('协调智能体')}</span><select aria-label={tr('协调智能体')} value={coordinator} onChange={e => onChange({ ...value, summaryExecutor: e.target.value })}>
        {ids.map(id => <option key={id} value={id}>{agents.find(a => a.token_id === id)?.name ?? id}</option>)}
      </select></label>
      {(members.length > 0 || value.reviewer != null) && <label className="field"><span>{tr('成果确认人')}</span><select aria-label={tr('成果确认人')} value={value.reviewer ?? ''} onChange={e => onChange({ ...value, reviewer: Number(e.target.value) || undefined })}>
        {value.reviewer != null && !members.some(m => m.user_id === value.reviewer) &&
          <option disabled value={value.reviewer}>{tr("请重新选择确认人")}</option>}
        <option value="">{tr('由我确认')}</option>{members.map(m => <option key={m.user_id} value={m.user_id}>{m.username}</option>)}
      </select></label>}
    </details>
    {error && <p className="error-text" role="alert">{error}</p>}
  </section>;
}
