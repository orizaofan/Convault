import { Fragment, useMemo, useState } from "react";
import { ToolTraceItem } from "../api";
import { AgentAvatar } from "./Agent";
import Icon from "./Icon";
import { formatDuration, formatTraceTime, SOURCE_LABEL, summaryChips, toolLabel, TraceDetailPanel } from "./TraceRow";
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

const GAP_THRESHOLD_MS = 1500;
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
        if (gapBeforeMs >= GAP_THRESHOLD_MS) {
          gapKind = prev.item.source === "webhook" && r.item.source !== "webhook" ? "wake" : "think";
        }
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

    const totalErrs = sorted.filter((x) => !x.ok).length;
    const totalToolMs = raw.reduce((acc, r) => acc + r.durMs, 0);

    return {
      spans,
      t0,
      totalMs,
      compressed,
      totalToolMs,
      totalErrs,
      agents: [...agentMap.values()],
    };
  }, [items, compact]);

  if (!computed) return null;

  const { spans, totalMs, compressed, totalErrs, agents } = computed;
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
                    <span className="wf-agent-count muted">{ag.calls}</span>
                  </span>
                </Fragment>
              ))}
            </div>
          )}
          <div className="wf-meta muted small">
            <span>{tr("{n} 步", { n: spans.length })}</span>
            {totalMs > 0 && <span>· {tr("跨度 {v}", { v: formatDuration(totalMs) })}</span>}
            {totalErrs > 0 && <span className="tag err">{tr("{n} 失败", { n: totalErrs })}</span>}
          </div>
        </div>
      )}

      {/* Time ruler (wide waterfall only; compact uses clean vertical timeline) */}
      {!compact && totalMs > 0 && (
        <div className="wf-axis-row" aria-hidden="true">
          <div className="wf-axis-label muted small">{tr("调用步骤")}</div>
          <div className="wf-axis">
            {ticks.map((frac, i) => (
              <span
                key={i}
                className={`wf-tick mono muted ${i === ticks.length - 1 ? "last" : i === 0 ? "first" : ""}`}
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
          const chips = summaryChips(item.summary);
          const dur = formatDuration(item.duration_ms);
          const action = toolLabel(item.tool_name);
          const open = selectedId === item.id;
          const tone = item.ok ? item.source : "err";

          if (compact) {
            return (
              <Fragment key={item.id}>
                {sp.gapKind && (
                  <div className={`wf-gap wf-gap-${sp.gapKind}`}>
                    <span className="wf-gap-pill">
                      {sp.gapKind === "wake"
                        ? tr("唤醒响应 {v}", { v: formatDuration(sp.gapBeforeMs) })
                        : tr("思考 / 等待 {v}", { v: formatDuration(sp.gapBeforeMs) })}
                    </span>
                  </div>
                )}
                <div className={`trace-row wf-row wf-step ${item.ok ? "" : "trace-err"} ${open ? "wf-open" : ""}`}>
                  <div
                    className="wf-step-btn"
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    onClick={() => setSelectedId(open ? null : item.id)}
                    onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setSelectedId(open ? null : item.id))}
                  >
                    <span className={`wf-dot wf-dot-${tone}`} aria-hidden="true" />
                    <div className="wf-step-body">
                      <div className="wf-step-top">
                        {action ? <span className="wf-action">{action}</span> : (
                          <code className="wf-action trace-tool" title={item.tool_name}>{item.tool_name}</code>
                        )}
                        <span className="wf-step-dur mono muted">{dur || formatTraceTime(item.created_at)}</span>
                        <Icon name="chevron" size={13} className="wf-step-chev muted" />
                      </div>
                      <div className="wf-step-sub">
                        <span className={`tag trace-src trace-src-${item.source}`}>
                          {SOURCE_LABEL[item.source] ?? item.source}
                        </span>
                        {action && <code className="trace-tool">{item.tool_name}</code>}
                        {!item.ok && (
                          <span className="tag err wf-err-tag">
                            {item.error_code ? `${tr("失败")} · ${item.error_code}` : tr("失败")}
                          </span>
                        )}
                        {multiAgent && item.token_name && (
                          <span className="wf-sub-actor muted">· {item.token_name}</span>
                        )}
                      </div>
                      {sp.durMs > 0 && (
                        <div className="wf-micro-track" aria-hidden="true">
                          <span className={`wf-bar wf-bar-${tone}`} style={{ width: `${sp.widthPct}%` }} />
                        </div>
                      )}
                      {chips.length > 0 && (
                        <div className="trace-chips wf-chips">
                          {chips.map((c, i) => (
                            <span key={i} className="trace-chip">{c}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  {!item.ok && item.error_message && (
                    <div className="trace-error-msg small">{item.error_message}</div>
                  )}
                  {open && <TraceDetailPanel item={item} offsetMs={sp.offsetMs} />}
                </div>
              </Fragment>
            );
          }

          return (
            <Fragment key={item.id}>
              {sp.gapKind && (
                <div className={`wf-gap wf-gap-${sp.gapKind}`}>
                  <span className="wf-gap-line" aria-hidden="true" />
                  <span className="wf-gap-text muted">
                    {sp.gapKind === "wake"
                      ? tr("唤醒响应 {v}", { v: formatDuration(sp.gapBeforeMs) })
                      : tr("思考 / 等待 {v}", { v: formatDuration(sp.gapBeforeMs) })}
                  </span>
                  <span className="wf-gap-line" aria-hidden="true" />
                </div>
              )}
              <div className={`trace-row wf-row ${item.ok ? "" : "trace-err"} ${open ? "wf-open" : ""}`}>
                <div
                  className="wf-grid"
                  role="button"
                  tabIndex={0}
                  aria-expanded={open}
                  onClick={() => setSelectedId(open ? null : item.id)}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setSelectedId(open ? null : item.id))}
                >
                  {/* Left: actor + tool */}
                  <div className="wf-label-col">
                    <span className={`wf-dot wf-dot-${tone}`} aria-hidden="true" />
                    {item.token_id && (
                      <span className="wf-actor" title={item.token_name ?? item.token_id}>
                        <AgentAvatar seed={item.token_id} size={18} />
                        <span className="wf-actor-name">{item.token_name ?? item.token_id}</span>
                      </span>
                    )}
                    <span className={`tag trace-src trace-src-${item.source}`}>
                      {SOURCE_LABEL[item.source] ?? item.source}
                    </span>
                    <div className="wf-title-stack">
                      {action && <span className="wf-action">{action}</span>}
                      <code className="trace-tool" title={item.tool_name}>{item.tool_name}</code>
                    </div>
                    {!item.ok && (
                      <span className="tag err wf-err-tag">
                        {item.error_code ? `${tr("失败")} · ${item.error_code}` : tr("失败")}
                      </span>
                    )}
                  </div>

                  {/* Right: waterfall timeline track + bar */}
                  <div className="wf-track-col">
                    {totalMs > 0 && sp.offsetMs !== undefined && (
                      <div className="wf-track" aria-hidden="true">
                        <span className="wf-gridline" style={{ left: "25%" }} />
                        <span className="wf-gridline" style={{ left: "50%" }} />
                        <span className="wf-gridline" style={{ left: "75%" }} />
                        {sp.durMs > 0 ? (
                          <span
                            className={`wf-bar wf-bar-${tone}`}
                            style={{ left: `${sp.leftPct}%`, width: `${sp.widthPct}%` }}
                            title={`${item.tool_name} (${dur})`}
                          />
                        ) : (
                          <span className={`wf-instant wf-dot wf-dot-${tone}`} style={{ left: `clamp(4px, ${sp.leftPct}%, 100% - 4px)` }} />
                        )}
                      </div>
                    )}
                    <div className="trace-chips wf-chips">
                      {chips.map((c, i) => (
                        <span key={i} className="trace-chip">{c}</span>
                      ))}
                      <span className="wf-bar-dur mono muted">{dur || formatTraceTime(item.created_at)}</span>
                    </div>
                  </div>
                </div>

                {!item.ok && item.error_message && (
                  <div className="trace-error-msg small">{item.error_message}</div>
                )}

                {open && <TraceDetailPanel item={item} offsetMs={sp.offsetMs} />}
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Clickable Agent Call Overview Strip for global Settings -> Tool Trace.
 * Shows each active agent with Avatar, call count, error count, avg latency, and source breakdown.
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
        mcp: number;
        webhook: number;
        agent: number;
      }
    >();
    for (const it of items) {
      if (!it.token_id) continue;
      let a = map.get(it.token_id);
      if (!a) {
        a = { id: it.token_id, name: it.token_name ?? it.token_id, calls: 0, errors: 0, durSum: 0, durCount: 0, mcp: 0, webhook: 0, agent: 0 };
        map.set(it.token_id, a);
      }
      a.calls += 1;
      if (!it.ok) a.errors += 1;
      if (it.duration_ms != null) {
        a.durSum += it.duration_ms;
        a.durCount += 1;
      }
      if (it.source === "mcp") a.mcp += 1;
      else if (it.source === "webhook") a.webhook += 1;
      else if (it.source === "agent") a.agent += 1;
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
            className={`trace-agent-card ${active ? "active" : ""} ${ag.errors > 0 ? "has-err" : ""}`}
            aria-pressed={active}
            onClick={() => onSelectToken(active ? "" : ag.id)}
          >
            <AgentAvatar seed={ag.id} size={28} />
            <div className="trace-agent-info">
              <div className="trace-agent-top">
                <span className="trace-agent-title">{ag.name}</span>
                {ag.errors > 0 && <span className="tag err">{tr("{n} 失败", { n: ag.errors })}</span>}
              </div>
              <div className="trace-agent-meta muted small">
                <span>{tr("{n} 次调用", { n: ag.calls })}</span>
                {avg !== null && <span>· {tr("均 {v}", { v: formatDuration(avg) })}</span>}
              </div>
              <div className="trace-agent-dots">
                {ag.webhook > 0 && <span className="wf-src-pill wf-pill-webhook">Webhook {ag.webhook}</span>}
                {ag.mcp > 0 && <span className="wf-src-pill wf-pill-mcp">MCP {ag.mcp}</span>}
                {ag.agent > 0 && <span className="wf-src-pill wf-pill-agent">Agent {ag.agent}</span>}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
