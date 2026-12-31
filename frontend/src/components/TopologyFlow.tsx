import type { CollaborationView } from "../collaboration";
import SlidingGroup from "./SlidingGroup";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  canAssignMachine,
  ConversationTopology,
  WorkSummary,
  TopologyBranch,
  TopologyMachine,
  TopologyMachineState,
  TopologyTaskGroup,
} from "../api";
import { AgentAvatar, TaskAvatar } from "./Agent";
import { useCues } from "../characters/PlushMotion";
import Icon from "./Icon";
import { PhaseChip } from "./WorkPanel";
import { localized, tk, tr } from "../i18n";
import { usePhone } from "../layout";
import "./TopologyFlow.css";

const MACHINE_STATE_LABEL: Record<TopologyMachineState, string> = localized({
  executing: tk("执行中"),
  stalled: tk("心跳中断"),
  waiting_user: tk("等你回答"),
  ready: tk("空闲就绪"),
  standby: tk("待命"),
  busy_elsewhere: tk("他处忙碌"),
  paused: tk("已暂停"),
  observer: tk("仅读取"),
  unavailable: tk("不可用"),
});

const CAP_SHORT: Record<string, string> = localized({
  text: tk("文本"),
  python: "Python",
  node: "Node",
  image: tk("图像"),
  pdf: "PDF",
  ocr: "OCR",
  browser: tk("浏览器"),
  video: tk("视频"),
  audio: tk("音频"),
  compile: tk("编译"),
  gpu: "GPU",
  network: tk("联网"),
});

function branchRunning(b: TopologyBranch): boolean {
  return b.phase ? b.phase.code === "running" : b.status === "in_progress" && !b.lease_expired;
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(44, Math.abs(x2 - x1) * 0.48);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

const groupStart = 344;
const groupStride = 356;

function computeGroupDepths(groups: TopologyTaskGroup[]): Map<string, number> {
  const byId = new Map(groups.map((g) => [g.group_id, g]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  function depthOf(id: string): number {
    if (memo.has(id)) return memo.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const g = byId.get(id);
    let d = 0;
    if (g) {
      for (const lnk of g.links) {
        if (byId.has(lnk.source_group_id)) {
          d = Math.max(d, depthOf(lnk.source_group_id) + 1);
        }
      }
    }
    visiting.delete(id);
    memo.set(id, Math.min(d, 4));
    return memo.get(id)!;
  }

  for (const g of groups) depthOf(g.group_id);
  return memo;
}

// The card grid and SVG share the same measurements, including the 1px card border.
const inset = 11;
const headerHeight = 20;
const headerGap = 8;
const rowHeight = 42;
const rowGap = 4;
const firstRowTop = inset + headerHeight + headerGap;
const rowStep = rowHeight + rowGap;
const singleHeight = 106;

function isMulti(g: TopologyTaskGroup): boolean {
  return g.is_parallel || g.branches.length > 1;
}

function groupCardHeight(g: TopologyTaskGroup): number {
  if (!isMulti(g)) return singleHeight;
  return firstRowTop + g.branches.length * rowStep - rowGap + inset;
}

function branchRowCenterY(cardTop: number, g: TopologyTaskGroup, branchIdx: number): number {
  return cardTop + (isMulti(g) ? firstRowTop + branchIdx * rowStep + rowHeight / 2 : singleHeight / 2);
}

function machineSubline(m: TopologyMachine): string {
  if (m.role_kind === "observer") {
    return tr("协作与会话读取");
  }
  const used = m.running_here + m.running_elsewhere;
  const parts: string[] = [tr("槽位 {used}/{max}", { used, max: Math.max(1, m.max_concurrent) })];
  if (m.host_label) parts.push(m.host_label);
  else if (m.has_webhook) parts.push("Webhook");
  else if (m.presence === "polling") parts.push(tr("轮询在线"));
  if (m.capabilities.length > 0) {
    parts.push(m.capabilities.slice(0, 3).map((c) => CAP_SHORT[c] ?? c).join(" · "));
  }
  return parts.join(" · ");
}

interface Props {
  topology: ConversationTopology | null;
  work: WorkSummary[];
  currentResult?: CollaborationView;
  loading: boolean;
  readOnly?: boolean;
  canGrantAgents?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onSelectWork: (workItemId: string) => void;
  onReplyQuestion?: (workItemId: string) => void;
  onDispatchMachines?: (tokenIds: string[]) => void;
  onOpenGrantPanel?: () => void;
}

export default function TopologyFlow({
  topology,
  work,
  currentResult,
  loading,
  readOnly = false,
  canGrantAgents = false,
  onClose,
  onRefresh,
  onSelectWork,
  onReplyQuestion,
  onDispatchMachines,
  onOpenGrantPanel,
}: Props) {
  const phone = usePhone();
  const viewport = useRef<HTMLDivElement>(null);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [selectedTokens, setSelectedTokens] = useState<string[]>([]);
  const [hoverToken, setHoverToken] = useState<string | null>(null);
  const [hoverGroup, setHoverGroup] = useState<string | null>(null);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  const counts = topology?.counts;
  const machines = topology?.machines ?? [];
  const allGroups = topology?.task_groups ?? [];

  const byTask = useMemo(() => new Map(work.map(w => [w.work_item_id, w])), [work]);
  const cues = useCues();
  // Branches don't carry the result ID needed to play a delivery exactly once.
  const branchMotion = (branch: TopologyBranch) => {
    const item = byTask.get(branch.work_item_id);
    return item && item.status === branch.status && item.executor?.token_id === branch.executor?.token_id &&
      item.phase?.code === branch.phase?.code && item.phase?.attempt === branch.phase?.attempt ? item : branch;
  };
  const historyOnly = allGroups.length > 0 && !allGroups.some(g => g.open);
  const stages = useMemo(() => {
    const labels = new Map<string, string>();
    for (const item of work) {
      if (!item.dispatch) continue;
      labels.set(item.work_item_id, tr("最终汇总"));
      if (item.dispatch.planner_id) labels.set(item.dispatch.planner_id, tr("准备分工"));
    }
    return labels;
  }, [work]);

  const visibleGroups = useMemo(() => {
    if (showAllTasks) return allGroups;
    const open = allGroups.filter((g) => g.open);
    if (open.length === 0) {
      const recent = new Set([...allGroups].sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "")).slice(0, 6));
      return allGroups.filter(g => recent.has(g));
    }
    // Keep upstream dependencies of open groups visible so DAG links stay connected
    const keepIds = new Set(open.map((g) => g.group_id));
    const byId = new Map(allGroups.map((g) => [g.group_id, g]));
    const pending = [...open];
    while (pending.length) {
      for (const lnk of pending.pop()!.links) {
        if (keepIds.has(lnk.source_group_id)) continue;
        keepIds.add(lnk.source_group_id);
        const source = byId.get(lnk.source_group_id);
        if (source) pending.push(source);
      }
    }
    return allGroups.filter((g) => keepIds.has(g.group_id));
  }, [allGroups, showAllTasks]);

  const validSelected = useMemo(() => {
    const allowed = new Set(
      machines
        .filter(canAssignMachine)
        .map((m) => m.token_id),
    );
    return selectedTokens.filter((id) => allowed.has(id));
  }, [machines, selectedTokens]);

  function toggleSelectMachine(tokenId: string) {
    setSelectedTokens((prev) => {
      if (prev.includes(tokenId)) return prev.filter((x) => x !== tokenId);
      if (prev.length >= 5) return prev;
      return [...prev, tokenId];
    });
  }

  // Compute deterministic coordinates for SVG Bezier edges & HTML node cards
  const layout = useMemo(() => {
    const TOP_PAD = 48;
    const BOTTOM_PAD = 24;
    const MACHINE_X = 24;
    const MACHINE_W = 274;
    const MACHINE_H = 70;
    const MACHINE_GAP = 10;

    if (visibleGroups.length === 0) {
      // Mindmap Hub mode: Conversation Hub (left) -> Callable Machines (right)
      const HUB_X = 24;
      const HUB_W = 220;
      const HUB_H = 96;
      const M_COL_X = 326;
      const mTotalH = machines.length > 0 ? machines.length * MACHINE_H + (machines.length - 1) * MACHINE_GAP : HUB_H;
      const bodyH = Math.max(HUB_H, mTotalH);
      const canvasH = TOP_PAD + bodyH + BOTTOM_PAD;
      const canvasW = machines.length > 0 ? M_COL_X + MACHINE_W + 28 : HUB_X + HUB_W + 28;
      const hubTop = TOP_PAD + Math.round((bodyH - HUB_H) / 2);
      const mStartTop = TOP_PAD + Math.round((bodyH - mTotalH) / 2);

      const mPos = new Map<string, { x: number; y: number; w: number; h: number }>();
      machines.forEach((m, idx) => {
        mPos.set(m.token_id, {
          x: M_COL_X,
          y: mStartTop + idx * (MACHINE_H + MACHINE_GAP),
          w: MACHINE_W,
          h: MACHINE_H,
        });
      });

      return {
        mode: "hub" as const,
        canvasW,
        canvasH,
        hub: { x: HUB_X, y: hubTop, w: HUB_W, h: HUB_H },
        mPos,
        gPos: new Map<string, { x: number; y: number; w: number; h: number; depth: number }>(),
        maxDepth: 0,
      };
    }

    // Execution & Dependency Flow mode: Machines (col 0) -> Task Groups (cols 1..D)
    const GROUP_W = 264;
    const GROUP_GAP = 14;

    const depths = computeGroupDepths(visibleGroups);
    const cols = new Map<number, TopologyTaskGroup[]>();
    let maxDepth = 0;
    for (const g of visibleGroups) {
      const d = depths.get(g.group_id) ?? 0;
      maxDepth = Math.max(maxDepth, d);
      const arr = cols.get(d) ?? [];
      arr.push(g);
      cols.set(d, arr);
    }

    const mTotalH = machines.length > 0 ? machines.length * MACHINE_H + (machines.length - 1) * MACHINE_GAP : 80;
    const colHeights = new Map<number, number>();
    for (const [d, arr] of cols.entries()) {
      const h = arr.reduce((acc, g) => acc + groupCardHeight(g), 0) + Math.max(0, arr.length - 1) * GROUP_GAP;
      colHeights.set(d, h);
    }
    const maxColH = Math.max(mTotalH, ...Array.from(colHeights.values()), 110);
    const canvasH = TOP_PAD + maxColH + BOTTOM_PAD;
    const canvasW = groupStart + maxDepth * groupStride + GROUP_W + 28;

    const mStartTop = TOP_PAD + Math.round((maxColH - mTotalH) / 2);
    const mPos = new Map<string, { x: number; y: number; w: number; h: number }>();
    machines.forEach((m, idx) => {
      mPos.set(m.token_id, {
        x: MACHINE_X,
        y: mStartTop + idx * (MACHINE_H + MACHINE_GAP),
        w: MACHINE_W,
        h: MACHINE_H,
      });
    });

    const gPos = new Map<string, { x: number; y: number; w: number; h: number; depth: number }>();
    for (const [d, arr] of cols.entries()) {
      const colH = colHeights.get(d) ?? 0;
      let curY = TOP_PAD + Math.round((maxColH - colH) / 2);
      const colX = groupStart + d * groupStride;
      for (const g of arr) {
        const gh = groupCardHeight(g);
        gPos.set(g.group_id, { x: colX, y: curY, w: GROUP_W, h: gh, depth: d });
        curY += gh + GROUP_GAP;
      }
    }

    // Downstream assignments need a clear lane past every earlier task column.
    // Columns are centered, so only the tallest preceding one sets the bounds.
    const lanes = [];
    let tallest = 0;
    for (let d = 0; d <= maxDepth; d++) {
      lanes.push({
        above: TOP_PAD + Math.floor((maxColH - tallest) / 2) - 12,
        below: TOP_PAD + Math.ceil((maxColH + tallest) / 2) + 12,
      });
      tallest = Math.max(tallest, colHeights.get(d) ?? 0);
    }

    return {
      mode: "flow" as const,
      lanes,
      canvasW,
      canvasH,
      hub: null,
      mPos,
      gPos,
      maxDepth,
    };
  }, [machines, visibleGroups]);

  // Keep the graph freely pannable after the initial focus, including during SSE refreshes.
  const focusGroup = useMemo(() => {
    const priority = (g: TopologyTaskGroup) => !g.open ? 0 : g.dominant_status === "waiting_for_user" ? 3 :
      g.dominant_status === "in_progress" ? 2 : 1;
    return [...visibleGroups].sort((a, b) => priority(b) - priority(a) ||
      (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))[0];
  }, [visibleGroups]);
  function centerTask() {
    const el = viewport.current;
    const box = focusGroup && layout.gPos.get(focusGroup.group_id);
    if (!el || !box || !el.clientWidth) return;
    el.scrollLeft = (box.x + box.w / 2) * zoom - el.clientWidth / 2;
    el.scrollTop = box.y * zoom - Math.max(16, (el.clientHeight - box.h * zoom) / 2);
  }
  const focused = useRef("");
  useLayoutEffect(() => {
    if (!phone || !focusGroup) { focused.current = ""; return; }
    const key = [topology?.conversation.id, historyOnly, showAllTasks].join("/");
    if (key === focused.current || !viewport.current?.clientWidth) return;
    centerTask();
    focused.current = key;
  });

  // Connected highlight sets for hover exploration
  const focusState = useMemo(() => {
    if (!hoverToken && !hoverGroup) return null;
    const activeTokens = new Set<string>();
    const activeGroups = new Set<string>();
    if (hoverToken) {
      activeTokens.add(hoverToken);
      for (const g of visibleGroups) {
        if (g.branches.some((b) => b.executor?.token_id === hoverToken)) {
          activeGroups.add(g.group_id);
        }
      }
    }
    if (hoverGroup) {
      activeGroups.add(hoverGroup);
      const target = visibleGroups.find((g) => g.group_id === hoverGroup);
      if (target) {
        for (const b of target.branches) {
          if (b.executor?.token_id) activeTokens.add(b.executor.token_id);
        }
        for (const lnk of target.links) activeGroups.add(lnk.source_group_id);
      }
      for (const g of visibleGroups) {
        if (g.links.some((lnk) => lnk.source_group_id === hoverGroup)) {
          activeGroups.add(g.group_id);
        }
      }
    }
    return { activeTokens, activeGroups };
  }, [hoverToken, hoverGroup, visibleGroups]);

  function leaveOverlayForTarget() {
    if (fullscreen) setFullscreen(false);
  }

  function openBranch(b: TopologyBranch) {
    leaveOverlayForTarget();
    if (b.status === "waiting_for_user" && onReplyQuestion) {
      onReplyQuestion(b.work_item_id);
      return;
    }
    onSelectWork(b.work_item_id);
  }

  const refreshButton = (
    <button type="button" className="icon-btn" onClick={onRefresh}
      title={tr("刷新拓扑状态")} aria-label={tr("刷新拓扑状态")}>
      <Icon name="refresh" size={15} />
    </button>
  );
  const shellContent = (
    <section
      className={`topo-shell stage${fullscreen ? " fullscreen" : ""}`}
      aria-label={tr("会话机器与任务执行拓扑图")}
    >
      <div className="topo-toolbar">
        <div className="topo-metrics">
          <span className="topo-metric">
            <Icon name="agent" size={13} />
            <span>{tr("可调用机器")}</span>
            <strong>{counts?.callable_machines ?? 0}</strong>
          </span>
          <span className={`topo-metric${(counts?.executing_machines ?? 0) > 0 ? " live" : ""}`}>
            <span>{tr("执行中")}</span>
            <strong>{counts?.executing_machines ?? 0}</strong>
          </span>
          <span className="topo-metric">
            <span>{tr("空闲就绪")}</span>
            <strong>{counts?.ready_machines ?? 0}</strong>
          </span>
          {(counts?.parallel_active_groups ?? 0) > 0 && (
            <span className="topo-metric parallel">
              <Icon name="flow" size={13} />
              <span>{tr("多机并行任务")}</span>
              <strong>{counts?.parallel_active_groups}</strong>
            </span>
          )}
          {(counts?.observer_agents ?? 0) > 0 && (
            <span className="topo-metric">
              <span>{tr("协作只读")}</span>
              <strong>{counts?.observer_agents}</strong>
            </span>
          )}
          {phone && refreshButton}
        </div>

        <div className="topo-controls">
          {!readOnly && validSelected.length > 0 && onDispatchMachines && (
            <button
              type="button"
              className="btn primary small"
              onClick={() => {
                const ids = [...validSelected];
                setSelectedTokens([]);
                leaveOverlayForTarget();
                onDispatchMachines(ids);
              }}
            >
              {validSelected.length >= 2
                ? tr("并行派发（{n} 台机器）", { n: validSelected.length })
                : tr("指派给所选机器")}
            </button>
          )}
          {historyOnly && allGroups.length <= 6 && <span className="small muted">{tr("历史任务（{n}）", { n: allGroups.length })}</span>}
          {(!historyOnly || allGroups.length > 6) && (counts?.total_groups ?? 0) > (counts?.open_groups ?? 0) && (
            <SlidingGroup className="topo-seg" label={tr("任务筛选")} selected={showAllTasks ? 1 : 0}>
              <button
                type="button"
                className={!showAllTasks ? "active" : ""}
                aria-pressed={!showAllTasks}
                onClick={() => setShowAllTasks(false)}
              >
                {historyOnly ? tr("最近（{n}）", { n: Math.min(allGroups.length, 6) })
                  : tr("活跃（{n}）", { n: counts?.open_groups ?? 0 })}
              </button>
              <button
                type="button"
                className={showAllTasks ? "active" : ""}
                aria-pressed={showAllTasks}
                onClick={() => setShowAllTasks(true)}
              >
                {tr("全部（{n}）", { n: counts?.total_groups ?? 0 })}
              </button>
            </SlidingGroup>
          )}
          {phone && focusGroup && <div className="topo-jumps">
            <button type="button" className="btn small" onClick={centerTask}>{historyOnly ? tr("最近任务") : tr("当前任务")}</button>
            {machines.length > 0 && <button type="button" className="btn small" onClick={() => {
              const el = viewport.current;
              if (el) {
                el.scrollLeft = 0;
                el.scrollTop = (layout.mPos.get(machines[0].token_id)?.y ?? 0) * zoom - 46;
              }
            }}>{tr("机器池")}</button>}
          </div>}
          <div className="topo-seg" role="group" aria-label={tr("画布缩放")}>
            <button type="button" onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}>−</button>
            <button type="button" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
            <button type="button" onClick={() => setZoom((z) => Math.min(1.3, +(z + 0.15).toFixed(2)))}>+</button>
          </div>
          {!phone && refreshButton}
          {!phone && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setFullscreen((v) => !v);
                setZoom(1);
              }}
              title={fullscreen ? tr("退出全屏") : tr("放大全屏查看")}
              aria-label={fullscreen ? tr("退出全屏") : tr("放大全屏查看")}
            >
              <Icon name="expand" size={15} />
            </button>
          )}
          {!phone && (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setFullscreen(false);
                onClose();
              }}
            >
              {tr("返回对话")}
            </button>
          )}
        </div>
      </div>

      <div ref={viewport} className="topo-viewport">
        {loading && !topology ? (
          <div style={{ padding: "32px 20px", textAlign: "center" }} className="muted small">
            {tr("正在加载会话机器与任务拓扑…")}
          </div>
        ) : (
          <div
            className="topo-stage"
            style={{
              width: Math.round(layout.canvasW * zoom),
              height: Math.round(layout.canvasH * zoom),
            }}
          >
            <div
              style={{
                width: layout.canvasW,
                height: layout.canvasH,
                transform: zoom !== 1 ? `scale(${zoom})` : undefined,
                transformOrigin: "top left",
                position: "relative",
              }}
            >
              {/* Column Headers */}
              {layout.mode === "hub" ? (
                <>
                  <div className="topo-col-label" style={{ left: 24 }}>{tr("当前会话")}</div>
                  {machines.length > 0 && (
                    <div className="topo-col-label" style={{ left: 326 }}>{tr("已接入机器与智能体")}</div>
                  )}
                </>
              ) : (
                <>
                  <div className="topo-col-label" style={{ left: 24 }}>{tr("机器池（点击勾选可并行指派）")}</div>
                  <div className="topo-col-label" style={{ left: groupStart }}>{tr("任务执行流与并行分支")}</div>
                  {layout.maxDepth > 0 && (
                    <div className="topo-col-label" style={{ left: groupStart + groupStride }}>{tr("下游依赖 / 评审任务")}</div>
                  )}
                </>
              )}

              {/* SVG Bezier Connector Layer */}
              <svg className="topo-svg" width={layout.canvasW} height={layout.canvasH} aria-hidden="true">
                <defs>
                  <marker id="topo-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
                  </marker>
                </defs>

                {layout.mode === "hub" && layout.hub && machines.map((m) => {
                  const mp = layout.mPos.get(m.token_id);
                  if (!mp) return null;
                  const x1 = layout.hub!.x + layout.hub!.w;
                  const y1 = layout.hub!.y + layout.hub!.h / 2;
                  const x2 = mp.x;
                  const y2 = mp.y + mp.h / 2;
                  const dimmed = focusState && !focusState.activeTokens.has(m.token_id);
                  return (
                    <path
                      key={`hub-${m.token_id}`}
                      d={bezierPath(x1, y1, x2, y2)}
                      className={`topo-edge-base ${m.state === "ready" ? "ready" : ""}${dimmed ? " topo-dimmed" : ""}`}
                    />
                  );
                })}

                {layout.mode === "flow" && visibleGroups.map((g) => {
                  const gp = layout.gPos.get(g.group_id);
                  if (!gp) return null;
                  return g.branches.map((b, bIdx) => {
                    const tid = b.executor?.token_id;
                    if (!tid) return null;
                    const mp = layout.mPos.get(tid);
                    if (!mp) return null;
                    const x1 = mp.x + mp.w;
                    const y1 = mp.y + mp.h / 2;
                    const x2 = gp.x;
                    const y2 = branchRowCenterY(gp.y, g, bIdx);
                    const dimmed =
                      focusState &&
                      !(focusState.activeTokens.has(tid) && focusState.activeGroups.has(g.group_id));
                    let d = bezierPath(x1, y1, x2, y2);
                    if (gp.depth > 0) {
                      const { above, below } = layout.lanes[gp.depth];
                      const lane = y1 + y2 < above + below ? above : below;
                      d = bezierPath(x1, y1, groupStart, lane)
                        + ` H ${x2 - 68} C ${x2 - 24} ${lane}, ${x2 - 44} ${y2}, ${x2} ${y2}`;
                    }
                    return (
                      <g key={`run-${b.work_item_id}`} className={dimmed ? "topo-dimmed" : undefined}>
                        <path d={d} className={`topo-edge-base ${b.status}`} />
                        {branchRunning(b) && (
                          <path d={d} className="topo-edge-pulse" />
                        )}
                      </g>
                    );
                  });
                })}

                {layout.mode === "flow" && visibleGroups.map((g) => {
                  const targetPos = layout.gPos.get(g.group_id);
                  if (!targetPos) return null;
                  return g.links.map((lnk) => {
                    const srcPos = layout.gPos.get(lnk.source_group_id);
                    if (!srcPos) return null;
                    const x1 = srcPos.x + srcPos.w;
                    const y1 = srcPos.y + srcPos.h / 2;
                    const x2 = targetPos.x;
                    const y2 = targetPos.y + targetPos.h / 2;
                    const dimmed =
                      focusState &&
                      !(focusState.activeGroups.has(g.group_id) && focusState.activeGroups.has(lnk.source_group_id));
                    return (
                      <path
                        key={`dep-${g.group_id}-${lnk.id}`}
                        d={bezierPath(x1, y1, x2, y2)}
                        style={{ color: lnk.blocked || lnk.stale ? "var(--warn)" : "var(--accent-text)" }}
                        markerEnd="url(#topo-arrow)"
                        className={`topo-dep-edge${lnk.blocked || lnk.stale ? " blocked" : ""}${dimmed ? " topo-dimmed" : ""}`}
                      />
                    );
                  });
                })}
              </svg>

              {/* Dependency Midpoint Pills */}
              {layout.mode === "flow" && visibleGroups.map((g) => {
                const targetPos = layout.gPos.get(g.group_id);
                if (!targetPos) return null;
                return g.links.map((lnk) => {
                  const srcPos = layout.gPos.get(lnk.source_group_id);
                  if (!srcPos) return null;
                  const mx = (srcPos.x + srcPos.w + targetPos.x) / 2;
                  const my = (srcPos.y + srcPos.h / 2 + targetPos.y + targetPos.h / 2) / 2;
                  return (
                    <span
                      key={`pill-${g.group_id}-${lnk.id}`}
                      className={`topo-dep-pill${lnk.blocked || lnk.stale ? " blocked" : ""}`}
                      style={{ left: mx, top: my }}
                    >
                      {lnk.kind === "review" ? tr("评审依据") : tr("前置依赖")}
                    </span>
                  );
                });
              })}

              {/* Conversation Hub Node (when no tasks exist yet) */}
              {layout.mode === "hub" && layout.hub && (
                <div
                  className="topo-hub-node"
                  style={{
                    left: layout.hub.x,
                    top: layout.hub.y,
                    width: layout.hub.w,
                    height: layout.hub.h,
                  }}
                >
                  <div className="topo-hub-title">{topology?.conversation.title || tr("当前会话")}</div>
                  <div className="topo-hub-sub">
                    {(counts?.callable_machines ?? 0) > 0
                      ? tr("{n} 台机器可调用 · {ready} 台在线就绪", {
                          n: counts?.callable_machines ?? 0,
                          ready: counts?.ready_machines ?? 0,
                        })
                      : tr("当前暂无已授权的执行机器")}
                  </div>
                </div>
              )}

              {/* Machine Nodes */}
              {machines.map((m) => {
                const mp = layout.mPos.get(m.token_id);
                if (!mp) return null;
                // Only borrow a specific gesture when it unambiguously matches the node.
                const active = m.active_work_ids?.length === 1 ? byTask.get(m.active_work_ids[0]) : undefined;
                const finishing = (m.state === "ready" || m.state === "standby") && !m.running_here
                  ? work.find(w => w.executor?.token_id === m.token_id && w.status === "completed" &&
                      cues.get(w.work_item_id)?.beat === "delivery") : undefined;
                const current = active?.executor?.token_id === m.token_id &&
                  ((m.state === "executing" && active.phase?.code === "running") ||
                   (m.state === "waiting_user" && active.status === "waiting_for_user")) ? active : finishing;
                const canPick = !readOnly && !!onDispatchMachines && canAssignMachine(m);
                const checked = validSelected.includes(m.token_id);
                const dimmed = focusState && !focusState.activeTokens.has(m.token_id);
                return (
                  <div
                    key={m.token_id}
                    className={`topo-machine-node ${m.state}${checked ? " selected" : ""}${dimmed ? " topo-dimmed" : ""}`}
                    style={{ left: mp.x, top: mp.y, width: mp.w, height: mp.h }}
                    onMouseEnter={() => setHoverToken(m.token_id)}
                    onMouseLeave={() => setHoverToken(null)}
                  >
                    {canPick && (
                      <input
                        type="checkbox"
                        className="topo-machine-check"
                        checked={checked}
                        onChange={() => toggleSelectMachine(m.token_id)}
                        aria-label={tr("选择机器 {name}", { name: m.name })}
                      />
                    )}
                    {current ? <TaskAvatar work={current} size={44} boost={14} /> : <AgentAvatar
                      seed={m.token_id}
                      size={44}
                      state={m.state === "executing" ? "orbit" : m.state === "waiting_user" ? "doubt" : m.state === "stalled" ? "alert" : "idle"}
                      live={m.state === "executing" || m.state === "waiting_user"} priority={16}
                    />}
                    <div className="topo-machine-body">
                      <div className="topo-machine-top">
                        <span className="topo-machine-name" title={m.name}>{m.name}</span>
                        <span className={`topo-state-badge ${m.state}`}>
                          {MACHINE_STATE_LABEL[m.state]}
                        </span>
                      </div>
                      <div className="topo-machine-sub" title={machineSubline(m)}>
                        {machineSubline(m)}
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Task & Parallel Hub Nodes */}
              {layout.mode === "flow" && visibleGroups.map((g) => {
                const gp = layout.gPos.get(g.group_id);
                if (!gp) return null;
                const dimmed = focusState && !focusState.activeGroups.has(g.group_id);
                const multi = isMulti(g);
                const primaryBranch = g.branches[0];
                const resultState = currentResult && primaryBranch &&
                  currentResult.summary_work_item_id === primaryBranch.work_item_id &&
                  currentResult.summary.status === primaryBranch.status &&
                  currentResult.summary.updated_at === primaryBranch.updated_at ? currentResult.state : undefined;
                const stage = primaryBranch && stages.get(primaryBranch.work_item_id);
                const label = stage ? stage + " · " + g.title : g.title;
                return (
                  <div
                    key={g.group_id}
                    className={`topo-group-node ${g.dominant_status}${!multi ? " is-clickable" : ""}${dimmed ? " topo-dimmed" : ""}`}
                    style={{
                      left: gp.x, top: gp.y, width: gp.w, height: gp.h,
                      paddingBlock: inset - 1,
                      gap: multi ? headerGap : undefined,
                    }}
                    role={!multi && primaryBranch ? "button" : undefined}
                    tabIndex={!multi && primaryBranch ? 0 : undefined}
                    onMouseEnter={() => setHoverGroup(g.group_id)}
                    onMouseLeave={() => setHoverGroup(null)}
                    onFocus={() => setHoverGroup(g.group_id)}
                    onBlur={() => setHoverGroup(null)}
                    onClick={!multi && primaryBranch ? () => openBranch(primaryBranch) : undefined}
                    onKeyDown={!multi && primaryBranch ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openBranch(primaryBranch);
                      }
                    } : undefined}
                  >
                    <div className="topo-group-head" style={{ height: multi ? headerHeight : undefined }}>
                      <span className="topo-group-title" title={label}>{label}</span>
                      {multi ? (
                        <span className="topo-parallel-pill">
                          {g.executing_machine_count >= 2
                            ? tr("{n} 台并行中", { n: g.executing_machine_count })
                            : g.executing_machine_count === 1
                              ? tr("1/{total} 台执行中", { total: g.total_branch_count })
                              : tr("并行 {done}/{total}", {
                                  done: g.completed_branch_count,
                                  total: g.total_branch_count,
                                })}
                        </span>
                      ) : (
                        resultState === "confirmed" ? <span className="tag ok">{tr("已确认")}</span> :
                        resultState === "needs_refresh" ? <span className="tag warn">{tr("需更新")}</span> :
                        resultState === "pending_confirmation" ? <span className="tag">{tr("待确认")}</span> :
                        primaryBranch && <PhaseChip w={primaryBranch} readOnly={readOnly} />
                      )}
                    </div>

                    {multi ? (
                      <div className="topo-branches" style={{ gap: rowGap }}>
                        {g.branches.map((b) => (
                          <button
                            key={b.work_item_id}
                            type="button"
                            className="topo-branch-row"
                            style={{ height: rowHeight }}
                            onClick={(e) => {
                              e.stopPropagation();
                              openBranch(b);
                            }}
                          >
                            {b.executor ? (
                              <TaskAvatar work={branchMotion(b)} size={32} boost={10} />
                            ) : (
                              <Icon name="task" size={13} />
                            )}
                            <span className="topo-branch-name" title={b.executor?.name ?? undefined}>
                              {b.executor?.name ?? tr("未指定执行者")}
                            </span>
                            <PhaseChip w={b} readOnly={readOnly} />
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="topo-group-meta">
                        <span title={primaryBranch?.executor?.name ?? undefined}>
                          {primaryBranch?.executor?.name ?? tr("未指定执行者")}
                          {primaryBranch?.attempt ? ` · ${tr("第 {n} 次", { n: primaryBranch.attempt })}` : ""}
                        </span>
                        <span style={{ color: "var(--accent-text)", fontWeight: 500 }}>
                          {primaryBranch?.status === "waiting_for_user" ? tr("去回答 →") : tr("详情 →")}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="topo-foot">
        <span>
          {!readOnly && onDispatchMachines
            ? tr("提示：勾选左侧 2–5 台机器可一键发起多机并行任务；点击任意任务节点可查看轨迹与详情。")
            : tr("点击任意任务节点可打开详情与执行轨迹。")}
        </span>
        {!readOnly && canGrantAgents && onOpenGrantPanel && (counts?.ungranted_executors ?? 0) > 0 && (
          <button
            type="button"
            className="link-btn small"
            onClick={() => {
              leaveOverlayForTarget();
              onOpenGrantPanel();
            }}
          >
            {tr("另有 {n} 台机器未授权至此会话，去授权 →", { n: counts?.ungranted_executors ?? 0 })}
          </button>
        )}
        {!readOnly && canGrantAgents && onOpenGrantPanel && (counts?.callable_machines ?? 0) === 0 && (counts?.ungranted_executors ?? 0) === 0 && (
          <button
            type="button"
            className="link-btn small"
            onClick={() => {
              leaveOverlayForTarget();
              onOpenGrantPanel();
            }}
          >
            {tr("接入或授权智能体 →")}
          </button>
        )}
      </div>
    </section>
  );

  if (fullscreen) {
    return (
      <>
        <div
          className="topo-backdrop"
          onClick={() => setFullscreen(false)}
          aria-hidden="true"
        />
        {shellContent}
      </>
    );
  }

  return <div className="topo-stage-wrap">{shellContent}</div>;
}
