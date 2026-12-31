import { useId, useState } from "react";
import { tr } from "../i18n";
import Icon from "../components/Icon";
import { Character, PERSONAS, personaLabel, setAppearance, useAppearance, type Persona } from "./Character";
import { ColorChoice } from "./AppearanceSettings";

type Target = { id: string; name: string; linkedIds?: string[] };

function AgentChoice({ agent }: { agent: Target }) {
  const a = useAppearance();
  const group = useId();
  const ids = [agent.id, ...(agent.linkedIds ?? [])];
  function update<T extends string>(values: Record<string, T>, value?: T) {
    const next = { ...values };
    for (const id of ids) {
      if (value) next[id] = value;
      else delete next[id];
    }
    return next;
  }
  const select = (value?: Persona) => setAppearance({ agents: update(a.agents, value) });
  return <>
    <h4 id={group}>{tr("「{name}」的颜色与造型", { name: agent.name })}</h4>
    <div className="character-grid" role="radiogroup" aria-labelledby={group}>
      {PERSONAS.map(p => (
        <label key={p} className={a.agents[agent.id] === p ? "character-option on" : "character-option"}>
          <input type="radio" name={group} checked={a.agents[agent.id] === p} onChange={() => select(p)} />
          <Character persona={p} size={36} who={{ kind: "agent", id: agent.id }} />
          <span className="character-name">{personaLabel(p)}</span>
        </label>
      ))}
    </div>
    {a.agents[agent.id] && <button type="button" className="link-btn small" onClick={() => select()}>{tr("恢复自动")}</button>}
    <ColorChoice label={tr("「{name}」的颜色", { name: agent.name })} follow={tr("跟随全部角色")}
      value={a.agentColors[agent.id]} onChange={v => setAppearance({ agentColors: update(a.agentColors, v) })} />
  </>;
}

/** Inline, device-local customization. The active selection never changes task recipients. */
export function ChangeLook({ agent }: { agent: Target }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return <div className="change-look">
    <button type="button" className="link-btn small" aria-expanded={open} aria-controls={panel}
      onClick={() => setOpen(v => !v)}>
      <Icon name="palette" size={16} />{open ? tr("收起形象") : tr("换形象")}
    </button>
    <div id={panel} hidden={!open}>
      {open && <>
        <AgentChoice agent={agent} />
        <p className="small muted">{agent.linkedIds?.length
          ? tr("仅在本机生效，同时应用到你和该智能体共同加入的有效空间。")
          : tr("仅在本机生效，不影响其他人的显示。")}</p>
      </>}
    </div>
  </div>;
}
