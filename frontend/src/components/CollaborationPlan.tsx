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
      .then(r => { if (live) setMembers(r.members); })
      .catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [active]);
  return { members, error };
}

export default function CollaborationPlan({ agents, team, ids, value, onChange }: {
  agents: Executor[]; team: ReturnType<typeof useTeamMembers>; ids: string[];
  value?: CollaborationDraft; onChange: (v?: CollaborationDraft) => void;
}) {
  const { error } = team;
  const members = team.members.filter(m => m.role !== 'viewer' && !m.disabled);
  const coordinator = value ? coordinatorFor(ids, value) : '';
  return <section className="collaboration-plan">
    <label className="row small"><input type="checkbox" checked={!!value} onChange={e => onChange(e.target.checked
      ? { automatic: true, branches: {}, summaryExecutor: '', summaryInstructions: '' } : undefined)} />{tr('由智能体协调分工并汇总')}</label>
    {value && <>
      <p className="muted small">{tr('只需说明目标。协调智能体会为所选参与者安排分工，待各方交付后汇总；是否接单仍由各智能体决定。')}</p>
      {coordinator && <p className="small">{tr('协调与汇总：{name}', { name: agents.find(a => a.token_id === coordinator)?.name ?? coordinator })} · {value.reviewer ? tr('确认人：{name}', { name: members.find(m => m.user_id === value.reviewer)?.username ?? String(value.reviewer) }) : tr('由我确认')}</p>}
      <details><summary>{tr('调整协调与确认人（可选）')}</summary>
        <label className="field"><span>{tr('协调智能体')}</span><select aria-label={tr('协调智能体')} value={coordinator} onChange={e => onChange({ ...value, summaryExecutor: e.target.value })}>
          {ids.map(id => <option key={id} value={id}>{agents.find(a => a.token_id === id)?.name ?? id}</option>)}
        </select></label>
        {members.length > 0 && <label className="field"><span>{tr('成果确认人')}</span><select aria-label={tr('成果确认人')} value={value.reviewer ?? ''} onChange={e => onChange({ ...value, reviewer: Number(e.target.value) || undefined })}>
          <option value="">{tr('由我确认')}</option>{members.map(m => <option key={m.user_id} value={m.user_id}>{m.username}</option>)}
        </select></label>}
      </details>
    </>}
    {error && <p className="error-text" role="alert">{error}</p>}
  </section>;
}
