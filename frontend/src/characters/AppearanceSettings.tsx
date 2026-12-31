import { useEffect, useState } from "react";
import { api, ApiToken } from "../api";
import { localized, tk, tr } from "../i18n";
import HelpLink from "../components/HelpLink";
import { Character, colorSource, MOTION_LABEL, MOTION_STATES, type MotionState, normalizePreset, type Persona, PERSONAS, personaFor, personaLabel, presetColor, PRESETS, setAppearance, useAppearance } from "./Character";

const PRESET_NAME: Record<string, string> = localized({
  ink: tk("曜黑"),
  brown: tk("棕褐"),
  red: tk("绯红"),
  orange: tk("亮橙"),
  amber: tk("琥珀橙"),
  yellow: tk("明黄"),
  green: tk("翠绿"),
  teal: tk("青绿"),
  blue: tk("晴蓝"),
  purple: tk("亮紫"),
  pink: tk("品红"),
  indigo: tk("靛蓝"),
  plum: tk("梅紫"),
  gray: tk("中灰"),
});

/** Automatic / presets / custom, for every character (`follow` undefined) or one agent (`follow` set). */
export function ColorChoice({ value, onChange, label, follow }: { value: string | undefined; onChange: (v: string | undefined) => void; label: string; follow?: string }) {
  const normalized = value?.startsWith("p:") ? `p:${normalizePreset(value.slice(2))}` : value;
  const custom = normalized && normalized.startsWith("#") ? normalized : null;
  const [pick, setPick] = useState(custom ?? "#f69312");
  useEffect(() => {
    if (custom) setPick(custom);
  }, [custom]);
  const first = follow ?? tr("自动配色");
  return (
    <div className="color-choice">
      <div className="ink-options" role="radiogroup" aria-label={label}>
        <label className={`ink ink-auto${!normalized || normalized === "auto" ? " on" : ""}`} title={first}>
          <input type="radio" checked={!normalized || normalized === "auto"} onChange={() => onChange(undefined)} aria-label={first} />
          <span className="ink-dot" />
        </label>
        {PRESETS.map((p) => (
          <label key={p} className={`ink${normalized === `p:${p}` ? " on" : ""}`} title={PRESET_NAME[p]}>
            <input type="radio" checked={normalized === `p:${p}`} onChange={() => onChange(`p:${p}`)} aria-label={PRESET_NAME[p]} />
            <span className="ink-dot" style={{ background: presetColor(p) }} />
          </label>
        ))}
        <label className={`ink ink-custom${custom ? " on" : ""}`} title={tr("自定义颜色")}>
          <input type="color" value={pick} onChange={(e) => { setPick(e.target.value); onChange(e.target.value); }} aria-label={tr("自定义颜色")} />
        </label>
      </div>
      <p className="muted small">
        {!normalized || normalized === "auto" ? first : normalized.startsWith("p:") ? PRESET_NAME[normalized.slice(2)] : tr("自定义：{v}", { v: normalized })}
        {normalized && normalized !== "auto" && (
          <>
            {" · "}
            <button type="button" className="link-btn small" onClick={() => onChange(undefined)}>{follow ? tr("恢复为跟随全部角色") : tr("恢复默认配色")}</button>
          </>
        )}
      </p>
    </div>
  );
}

// Settings › 外观与角色 (2026-11-14). Appearance only, kept in this browser: theme, each agent's companion,
// one ink for all companions, how much they move. Access, permissions and capabilities live in 智能体访问令牌
// and never change here.
export default function AppearanceSettings() {
  const a = useAppearance();
  const [agents, setAgents] = useState<ApiToken[] | null>(null);
  const [who, setWho] = useState("");
  const [stage, setStage] = useState<MotionState>("idle");
  useEffect(() => {
    api<{ items: ApiToken[] }>("GET", "/api/tokens")
      .then((r) => {
        const live = r.items.filter((t) => t.active);
        setAgents(live);
        setWho((cur) => cur || live[0]?.id || "");
      })
      .catch(() => setAgents([]));
  }, []);
  const agent = agents?.find((t) => t.id === who) ?? null;
  const loading = agents === null;
  const chosen: Persona = agent ? personaFor("agent", agent.id, a) : "classic";
  const custom = !!(agent && a.agents[agent.id]);

  function choose(p: Persona) {
    if (!agent) return;
    setAppearance({ agents: { ...a.agents, [agent.id]: p } });
  }

  return (
    <div className="appearance">
      <header className="settings-page-head">
        <div className="settings-head-title">
          <h3>{tr("外观与角色")}</h3>
          <HelpLink topic="getting-started" anchor="appearance" label={tr("外观说明")} />
        </div>
      </header>

      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("主题")}</span>
          </div>
          <div className="seg-choice" role="radiogroup" aria-label={tr("主题")}>
            {(["system", "light", "dark"] as const).map((t) => (
              <label key={t} className={a.theme === t ? "on" : ""}>
                <input type="radio" name="theme" checked={a.theme === t} onChange={() => setAppearance({ theme: t })} />
                {t === "system" ? tr("跟随系统") : t === "light" ? tr("浅色") : tr("深色")}
              </label>
            ))}
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("动效")}</span>
          </div>
          <div className="seg-choice" role="radiogroup" aria-label={tr("动效")}>
            {(["full", "reduced", "off"] as const).map((m) => (
              <label key={m} className={a.motion === m ? "on" : ""}>
                <input type="radio" name="motion" checked={a.motion === m} onChange={() => setAppearance({ motion: m })} />
                {m === "full" ? tr("标准") : m === "reduced" ? tr("减少") : tr("关闭动效")}
              </label>
            ))}
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("对话 Markdown")}</span>
            <span className="muted small">{tr("仅影响本机显示，可在消息菜单中单独切换。")}</span>
          </div>
          <div className="seg-choice" role="radiogroup" aria-label={tr("对话 Markdown")}>
            {[false, true].map(raw => (
              <label key={String(raw)} className={!!a.rawMessages === raw ? "on" : ""}>
                <input type="radio" name="rawMessages" checked={!!a.rawMessages === raw} onChange={() => setAppearance({ rawMessages: raw })} />
                {raw ? tr("原文") : tr("自动排版")}
              </label>
            ))}
          </div>
        </div>
      </div>

      <section className="settings-section">
        <div className="settings-group-title">{tr("角色形象")}</div>
        <div className="settings-group padded">
          {loading && <p className="muted small" role="status">{tr("加载中…")}</p>}
          {agents && agents.length === 0 && <p className="muted small">{tr("还没有智能体令牌。")}</p>}
          {agents && agents.length > 0 && (
            <label className="field">
              <span>{tr("为哪个智能体选择")}</span>
              <select value={who} onChange={(e) => setWho(e.target.value)}>
                {agents.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="character-grid" role="radiogroup" aria-label={tr("角色形象")}>
            {PERSONAS.map((p) => (
              <label key={p} className={`character-option${chosen === p ? " on" : ""}`}>
                <input type="radio" name="persona" checked={chosen === p} disabled={!agent} onChange={() => choose(p)} aria-label={personaLabel(p)} />
                <Character persona={p} size={56} who={agent ? { kind: "agent", id: agent.id } : undefined} state={chosen === p ? stage : "idle"} live={chosen === p} priority={chosen === p ? 5 : 0} />
                <span className="character-name">{personaLabel(p)}</span>
              </label>
            ))}
          </div>
          {agent && (
            <p className="small">
              {custom ? tr("「{name}」使用你选的形象。", { name: agent.name }) : tr("「{name}」使用自动分配的形象。", { name: agent.name })}{" "}
              {custom && (
                <button
                  className="link-btn small"
                  onClick={() => {
                    const rest = { ...a.agents };
                    delete rest[agent.id];
                    setAppearance({ agents: rest });
                  }}
                >
                  {tr("恢复自动")}
                </button>
              )}
            </p>
          )}
          {agent && (
            <>
              <h4>{tr("「{name}」的颜色", { name: agent.name })}</h4>
              <ColorChoice
                label={tr("「{name}」的颜色", { name: agent.name })}
                follow={colorSource("agent", agent.id, { ...a, agentColors: {} }) === "auto" ? tr("跟随全部角色（自动配色）") : tr("跟随全部角色")}
                value={a.agentColors[agent.id]}
                onChange={(v) => {
                  const rest = { ...a.agentColors };
                  if (v) rest[agent.id] = v;
                  else delete rest[agent.id];
                  setAppearance({ agentColors: rest });
                }}
              />
            </>
          )}
          <h4>{tr("状态预览")}</h4>
          <div className="state-options" role="radiogroup" aria-label={tr("状态预览")}>
            {MOTION_STATES.map((st) => (
              <button key={st} className={`btn small${stage === st ? " primary" : ""}`} aria-pressed={stage === st} onClick={() => setStage(st)}>
                {MOTION_LABEL[st]}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-group-title">{tr("颜色 · 全部角色")}</div>
        <div className="settings-group padded">
          <ColorChoice label={tr("全部角色的颜色")} value={a.color === "auto" ? undefined : a.color} onChange={(v) => setAppearance({ color: v ?? "auto" })} />
        </div>
      </section>

      <div className="settings-group">
        <label className="settings-row" style={{ cursor: "pointer" }}>
          <span className="settings-row-text">
            <span className="settings-row-title">{tr("演示控制")}</span>
            <span className="settings-row-sub">{tr("在侧边栏显示动效预览工具")}</span>
          </span>
          <input type="checkbox" className="apple-switch" checked={a.demo} onChange={(e) => setAppearance({ demo: e.target.checked })} />
        </label>
      </div>
    </div>
  );
}
