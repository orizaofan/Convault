import type { ToolTraceItem, TopologyBranch, WorkPhaseCode, WorkSummary } from "../api";
import type { Action, MotionState } from "./Character";

// Text badges and companions choose the same task. Finished/ cancelled tasks are quiet.
const RANK: Partial<Record<WorkPhaseCode, number>> = {
  needs_answer: 0,
  executor_revoked: 1, executor_unavailable: 1, stalled: 1,
  failed: 2, unassigned: 2, waiting_capability: 2, waiting_executor: 2,
  additions_pending: 3, result_new: 4, running: 5,
  waiting_capacity: 6, waiting_claim: 6,
  owner_paused: 6, awaiting_agent_owner: 2, waiting_dependency: 6,
};
type Task = WorkSummary | TopologyBranch;
export const phaseOf = (w: Task): WorkPhaseCode | undefined => w.phase?.code ?? (w.status === "waiting_for_user" ? "needs_answer" : undefined);
export function dominantTask(tasks: WorkSummary[]): WorkSummary | null {
  let top: WorkSummary | null = null;
  let best = Infinity;
  for (const w of tasks) {
    const rank = RANK[phaseOf(w)!];
    if (rank === undefined || rank > best) continue;
    // The header and sidebar can receive the same set in different orders.
    if (top && rank === best && (w.updated_at < top.updated_at ||
        (w.updated_at === top.updated_at && w.work_item_id >= top.work_item_id))) continue;
    top = w;
    best = rank;
  }
  return top;
}

// Keep the semantic state stable for badges and previews. Several phases can
// share a state but express it differently. A still pose costs no loop slot.
export type Motion = { state: MotionState; action?: Action; startedAt?: number; live: boolean; priority: number };
const quiet: Motion = { state: "idle", live: false, priority: 0 };
const waiting: Motion = { state: "eclipse", live: true, priority: 1 };
const blocked: Motion = { state: "alert", live: false, priority: 3 };
const question: Motion = { state: "doubt", live: true, priority: 3 };
const phases: Record<WorkPhaseCode, Motion> = {
  needs_answer: question,
  awaiting_agent_owner: { ...question, action: "04" },
  additions_pending: { ...question, action: "21", live: false },
  failed: { ...blocked, action: "31" },
  stalled: { ...blocked, action: "18" },
  executor_revoked: { ...blocked, action: "28" },
  executor_unavailable: { ...blocked, action: "08" },
  unassigned: { ...blocked, action: "04" },
  waiting_capability: blocked,
  waiting_executor: { ...blocked, action: "32" },
  waiting_capacity: { ...waiting, action: "19" },
  waiting_claim: waiting,
  waiting_dependency: { ...waiting, action: "11" },
  owner_paused: { ...quiet, action: "40" },
  running: { state: "orbit", live: true, priority: 2 },
  result_new: { state: "notify", live: false, priority: 1 },
  delivered: quiet, cancelled: quiet,
};

export function taskMotion(w: Task): Motion {
  const code = phaseOf(w);
  if (code === "running" && w.status !== "in_progress") return quiet;
  if (code === "waiting_claim" || code === "waiting_executor") {
    if (w.phase?.wake_receipt) return w.phase.wake_receipt.ok ? waiting : { ...blocked, action: "18" };
    if (w.phase?.executor_presence === "connected") return waiting;
  }
  if (code === "waiting_capability" && "waiting" in w && w.waiting?.code === "declined")
    return { ...blocked, action: "28" };
  if (!code && "lease_expired" in w && w.status === "in_progress")
    return w.lease_expired ? phases.stalled : phases.running;
  return (code && phases[code]) || quiet;
}

// Action IDs and durations in milliseconds for task events.
// A transient may change the pose, never the recorded business phase.
export const beats = {
  received: ["26", 2860], rejected: ["18", 3020], claimed: ["05", 2920],
  progress: ["16", 2600], delivery: ["30", 2840], answered: ["27", 2640],
  read: ["21", 3440], search: ["35", 3020], focus: ["36", 3680],
  message: ["17", 2600], failed: ["31", 3350], stalled: ["18", 3020],
} as const;
export type Beat = keyof typeof beats;
export type Cue = { beat: Beat; key: string; until: number; deferred?: boolean };
export type Cues = ReadonlyMap<string, Cue>;
export function taskKey(w: Task): string {
  const phase = phaseOf(w);
  // A visible result can be marked read almost immediately. Let the same
  // delivery finish its gesture, but cancel on a retry, reassignment or error.
  const stage = phase === "result_new" ? "delivered" : phase;
  const version = stage === "delivered" && "latest_result_message_id" in w
    ? w.latest_result_message_id : w.phase?.claimed_at;
  return [w.executor?.token_id, stage, w.phase?.attempt, version].join("|");
}

export function withCue(w: Task, cue?: Cue): Motion {
  const base = taskMotion(w);
  if (!cue || cue.deferred || cue.key !== taskKey(w)) return base;
  const startedAt = cue.until - beats[cue.beat][1];
  if (cue.beat === "delivery") return { startedAt, state: "burst", live: true, priority: 5 };
  return { ...base, startedAt, action: beats[cue.beat][0], live: true, priority: 4 };
}

// Remember optional fields across partial inspector/list snapshots. Heartbeats,
// elapsed time and free-form note contents never select a fictional activity.
export interface Observation {
  key: string; phase?: WorkPhaseCode; result?: string | null; receipt?: string; progress?: string;
}
export function observe(w: WorkSummary, previous?: Observation): { next: Observation; beat?: Beat } {
  const phase = phaseOf(w);
  const key = taskKey(w);
  const receipt = w.phase?.wake_receipt;
  const progress = w.excerpt?.kind === "progress" ? w.excerpt.text : undefined;
  const same = previous?.key === key;
  const next = { key, phase, result: w.latest_result_message_id ?? previous?.result,
    receipt: receipt?.at ?? previous?.receipt, progress: progress ?? (same ? previous?.progress : undefined) };
  let beat: Beat | undefined;
  const completed = phase === "result_new" || (phase === "delivered" && previous?.phase === "running");
  if (completed && w.status === "completed" && next.result && next.result !== previous?.result) beat = "delivery";
  else if (previous) {
    if (phase === "running" && w.status === "in_progress") {
      if (!same) beat = "claimed";
      else if (progress && progress !== previous.progress) beat = "progress";
    } else if ((phase === "waiting_claim" || phase === "waiting_executor") && receipt && (!previous.receipt || receipt.at > previous.receipt))
      beat = receipt.ok ? "received" : "rejected";
    else if (phase === "waiting_claim" && previous.phase === "needs_answer") beat = "answered";
    else if ((phase === "failed" || phase === "stalled") && !same) beat = phase;
  }
  return { next, beat };
}

export function traceBeat(t: ToolTraceItem): Beat | undefined {
  switch (t.tool_name) {
    case "read_work_history": case "search_content": case "search_messages": return "search";
    case "read_work_attachment": case "read_attachment": case "get_messages": return "read";
    case "write_handoff_note": case "submit_collaboration_plan": case "complete_attachment_upload": return "focus";
    default: return undefined;
  }
}

/** Strong blockers win. Parallel work requires distinct, confirmed executors. */
export function conversationMotion(tasks: WorkSummary[], cues: Cues, message?: Cue): Motion {
  const top = dominantTask(tasks);
  const base = top ? withCue(top, cues.get(top.work_item_id)) : { ...quiet, live: true };
  if (top && taskMotion(top).priority >= 3) return base;
  if (tasks.some(w => cues.get(w.work_item_id)?.beat === "delivery" && withCue(w, cues.get(w.work_item_id)).state === "burst"))
    return { state: "burst", live: true, priority: 5 };
  if (top && taskMotion(top).state === "orbit") {
    const executors = new Set(tasks.filter(w => taskMotion(w).state === "orbit" && w.executor).map(w => w.executor!.token_id));
    if (executors.size >= 2) return { state: "binary", live: true, priority: 2 };
  }
  if (message && base.priority < 2) return { state: "notify", live: true, priority: 3 };
  return base;
}
