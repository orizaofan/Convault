import { Fragment, useMemo, useState } from "react";
import { ToolTraceItem } from "../api";
import { AgentAvatar } from "./Agent";
import { formatDuration, TraceDetailPanel, TraceStep } from "./TraceRow";
import { tr } from "../i18n";

interface SpanRow {
  item: ToolTraceItem;
  durMs: number;
  leftPct: number;
  widthPct: number;
  offsetMs?: number;
  gapBeforeMs: number;
  gapKind: "wake" | "think" | null;
}

interface AgentFlowNode {
  id: string;
  name: string;
  calls: number;
  errors: number;
  sources: Set<string>;
}

// Shorter pauses are only the normal rhythm between two calls. How fast an agent wakes is always worth showing.
const PAUSE_MS = 5000;
const WAKE_MS = 1500;
// Compress multi-minute / multi-day idle gaps in visual bar projection so multi-round tasks
// remain readable instead of collapsing all spans into 0% and 100%. Real gap durations are
// always displayed verbatim on the gap divider and header.
const MAX_VISUAL_GAP_MS = 12_000;

export function traceRange(items: ToolTraceItem[]) {
  let t0 = Infinity;
  let tEnd = -Infinity;
  for (const item of items) {
    const end = Date.parse(item.created_at);
    if (!Number.isFinite(end)) continue;
    t0 = Math.min(t0, end - Math.max(0, item.duration_ms ?? 0));
    tEnd = Math.max(tEnd, end);
  }
  return Number.isFinite(t0) ? { t0, totalMs: tEnd - t0 } : { t0: 0, totalMs: 0 };
}

/**
 * Execution trace timeline:
 * - Compact mode (inside WorkPanel side sheet): clean vertical step timeline with subtle
 *   inline latency bar, human-readable action labels first, and progressive disclosure.
 * - Wide mode (Settings › Tool Trace): horizontal waterfall chart with time ruler.
 */
export default function TraceWaterfall({
  items,
  compact = false,
  showAgentsHeader = true,
}: {
  items: ToolTraceItem[];
  compact?: boolean;
  showAgentsHeader?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<ToolTraceItem["id"] | null>(null);

  const computed = useMemo(() => {
    if (!items.length) return null;
    // Keep undated events visible without placing them on the time axis.
    const sorted = [...items].sort((a, b) => {
      const ta = Date.parse(a.created_at);
      const tb = Date.parse(b.created_at);
      if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : 1;
      if (Number.isFinite(ta) && ta !== tb) return ta - tb;
      return typeof a.id === "number" && typeof b.id === "number"
        ? a.id - b.id
        : String(a.id).localeCompare(String(b.id));
    });

    const raw = sorted.map((item) => {
      const endMs = Date.parse(item.created_at);
      const durMs = Math.max(0, item.duration_ms ?? 0);
      const startMs = endMs - durMs;
      return { item, startMs, endMs, durMs };
    });

    const { t0, totalMs } = traceRange(items);

    let compressed = false;
    let savedMs = 0;
    const projected = raw.map((r, idx) => {
      let gapBeforeMs = 0;
      let gapKind: "wake" | "think" | null = null;
      const hasTime = Number.isFinite(r.endMs);
      if (idx > 0 && hasTime) {
        const prev = raw[idx - 1];
        gapBeforeMs = r.startMs - prev.endMs;
        const woken = prev.item.source === "webhook" && r.item.source !== "webhook";
        if (gapBeforeMs >= (woken ? WAKE_MS : PAUSE_MS)) gapKind = woken ? "wake" : "think";
        if (gapBeforeMs > MAX_VISUAL_GAP_MS) {
          savedMs += gapBeforeMs - MAX_VISUAL_GAP_MS;
          compressed = true;
        }
      }
      const vStart = hasTime ? Math.max(0, r.startMs - t0 - savedMs) : 0;
      const vEnd = hasTime ? vStart + r.durMs : 0;
      return { ...r, vStart, vEnd, offsetMs: hasTime ? r.endMs - t0 : undefined, gapBeforeMs, gapKind };
    });
    const visualTotalMs = Math.max(1, ...projected.map((p) => p.vEnd));
    const maxStepDur = Math.max(1, ...raw.map((r) => r.durMs));

    const spans: SpanRow[] = projected.map((p) => {
      let leftPct = (p.vStart / visualTotalMs) * 100;
      const widthPct = p.durMs === 0 ? 0 : compact
        ? (p.durMs / maxStepDur) * 100
        : Math.max((p.durMs / visualTotalMs) * 100, 2.2);
      if (!compact && leftPct + widthPct > 100) {
        leftPct = Math.max(0, 100 - widthPct);
      }
      return {
        item: p.item,
        durMs: p.durMs,
        leftPct: compact ? 0 : leftPct,
        widthPct: Math.min(100, widthPct),
        offsetMs: p.offsetMs,
        gapBeforeMs: p.gapBeforeMs,
        gapKind: p.gapKind,
      };
    });

    const agentMap = new Map<string, AgentFlowNode>();
    for (const r of sorted) {
      if (!r.token_id) continue;
      let node = agentMap.get(r.token_id);
      if (!node) {
        node = {
          id: r.token_id,
          name: r.token_name ?? r.token_id,
          calls: 0,
          errors: 0,
          sources: new Set(),
        };
        agentMap.set(r.token_id, node);
      }
      node.calls += 1;
      if (!r.ok) node.errors += 1;
      node.sources.add(r.source);
    }

    const totalToolMs = raw.reduce((acc, r) => acc + r.durMs, 0);

    return {
      spans,
      t0,
      totalMs,
      compressed,
      totalToolMs,
      agents: [...agentMap.values()],
    };
  }, [items, compact]);

  if (!computed) return null;

  const { spans, totalMs, compressed, agents } = computed;
  const ticks = compressed ? [0, 1] : [0, 0.25, 0.5, 0.75, 1];
  const multiAgent = agents.length > 1;

  return (
    <div className={`wf-wrap ${compact ? "wf-compact" : "wf-wide"}`}>
      {/* Top summary & agent invocation chain */}
      {showAgentsHeader && (
        <div className="wf-head">
          {agents.length > 0 && (
            <div className="wf-agents" aria-label={tr("参与智能体")}>
              {agents.map((ag, idx) => (
                <Fragment key={ag.id}>
                  {idx > 0 && <span className="wf-chain-arrow muted" aria-hidden="true">→</span>}
                  <span className={`wf-agent-chip ${ag.errors > 0 ? "has-err" : ""}`}>
                    <AgentAvatar seed={ag.id} size={18} />
                    <span className="wf-agent-name">{ag.name}</span>

                  </span>
                </Fragment>
              ))}
            </div>
          )}
          <div className="wf-meta">
            <span>{tr("{n} 步", { n: spans.length })}</span>
            {totalMs > 0 && <span>{tr("共 {v}", { v: formatDuration(totalMs) })}</span>}
          </div>
        </div>
      )}

      {/* Time ruler (wide waterfall only; compact uses clean vertical timeline) */}
      {!compact && totalMs > 0 && (
        <div className="wf-axis-row" aria-hidden="true">
          <div className="wf-axis-label">{tr("调用步骤")}</div>
          <div className="wf-axis">
            {ticks.map((frac, i) => (
              <span
                key={i}
                className={`wf-tick ${i === ticks.length - 1 ? "last" : i === 0 ? "first" : ""}`}
                style={{ left: `${frac * 100}%` }}
              >
                {frac === 0 ? "0" : `+${formatDuration(totalMs * frac)}`}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Steps */}
      <div className="wf-rows">
        {spans.map((sp) => {
          const { item } = sp;
          const open = selectedId === item.id;
          const toggle = () => setSelectedId(open ? null : item.id);
          const gap = sp.gapKind && (
            <div className="wf-gap">
              {sp.gapKind === "wake"
                ? tr("唤醒后 {v} 响应", { v: formatDuration(sp.gapBeforeMs) })
                : tr("间隔 {v}", { v: formatDuration(sp.gapBeforeMs) })}
            </div>
          );

          if (compact) {
            return (
              <Fragment key={item.id}>
                {gap}
                <TraceStep item={item} className="wf-step-btn" open={open} onToggle={toggle}
                  actor={multiAgent ? item.token_name : null}>
                  <TraceDetailPanel item={item} offsetMs={sp.offsetMs} />
                </TraceStep>
              </Fragment>
            );
          }

          const tone = item.ok ? item.source : "err";
          return (
            <Fragment key={item.id}>
              {gap}
              <TraceStep item={item} className="wf-grid" open={open} onToggle={toggle}
                actor={multiAgent ? item.token_name : null}
                chart={totalMs > 0 && sp.offsetMs !== undefined && (
                  <span className="wf-track" aria-hidden="true">
                    {sp.durMs > 0 ? (
                      <span className={`wf-bar wf-bar-${tone}`} style={{ left: `${sp.leftPct}%`, width: `${sp.widthPct}%` }} />
                    ) : (
                      <span className={`wf-instant wf-dot wf-dot-${tone}`} style={{ left: `clamp(4px, ${sp.leftPct}%, 100% - 4px)` }} />
                    )}
                  </span>
                )}>
                <TraceDetailPanel item={item} offsetMs={sp.offsetMs} />
              </TraceStep>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Clickable Agent Call Overview Strip for global Settings -> Tool Trace.
 * Shows each active agent with its call count, errors and average time.
 */
export function AgentCallStrip({
  items,
  selectedTokenId,
  onSelectToken,
}: {
  items: ToolTraceItem[];
  selectedTokenId: string;
  onSelectToken: (tokenId: string) => void;
}) {
  const agents = useMemo(() => {
    const map = new Map<
      string,
      {
        id: string;
        name: string;
        calls: number;
        errors: number;
        durSum: number;
        durCount: number;
      }
    >();
    for (const it of items) {
      if (!it.token_id) continue;
      let a = map.get(it.token_id);
      if (!a) {
        a = { id: it.token_id, name: it.token_name ?? it.token_id, calls: 0, errors: 0, durSum: 0, durCount: 0 };
        map.set(it.token_id, a);
      }
      a.calls += 1;
      if (!it.ok) a.errors += 1;
      if (it.duration_ms != null) {
        a.durSum += it.duration_ms;
        a.durCount += 1;
      }
    }
    return [...map.values()].sort((a, b) => b.calls - a.calls);
  }, [items]);

  if (!agents.length) return null;

  return (
    <div className="trace-agents-strip" role="group" aria-label={tr("按智能体快速筛选")}>
      {agents.map((ag) => {
        const active = selectedTokenId === ag.id;
        const avg = ag.durCount ? Math.round(ag.durSum / ag.durCount) : null;
        return (
          <button
            key={ag.id}
            type="button"
            className={`trace-agent-card ${active ? "active" : ""}`}
            aria-pressed={active}
            onClick={() => onSelectToken(active ? "" : ag.id)}
          >
            <AgentAvatar seed={ag.id} size={28} />
            <div className="trace-agent-info">
              <div className="trace-agent-top">
                <span className="trace-agent-title">{ag.name}</span>
                {ag.errors > 0 && <span className="tag err">{tr("{n} 失败", { n: ag.errors })}</span>}
              </div>
              <div className="trace-agent-meta">
                <span>{tr("{n} 次调用", { n: ag.calls })}</span>
                {avg !== null && <span>{tr("均 {v}", { v: formatDuration(avg) })}</span>}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
