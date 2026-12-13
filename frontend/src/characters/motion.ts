import type { WorkPhaseCode, WorkSummary } from "../api";
import type { MotionState } from "./Character";

// Text badges and companions choose the same task. Finished/ cancelled tasks are quiet.
const RANK: Partial<Record<WorkPhaseCode, number>> = {
  needs_answer: 0,
  executor_revoked: 1, executor_unavailable: 1, stalled: 1,
  failed: 2, unassigned: 2, waiting_capability: 2, waiting_executor: 2,
  additions_pending: 3, result_new: 4, running: 5,
  waiting_capacity: 6, waiting_claim: 6,
  owner_paused: 6, awaiting_agent_owner: 2, waiting_dependency: 6,
};
export const phaseOf = (w: WorkSummary): WorkPhaseCode | undefined => w.phase?.code ?? (w.status === "waiting_for_user" ? "needs_answer" : undefined);
export function dominantTask(tasks: WorkSummary[]): WorkSummary | null {
  let top: WorkSummary | null = null;
  for (const w of tasks) {
    const rank = RANK[phaseOf(w)!];
    if (rank !== undefined && (top === null || rank < RANK[phaseOf(top)!]!)) top = w;
  }
  return top;
}

const STATE: Record<WorkPhaseCode, MotionState> = {
  needs_answer: "doubt", additions_pending: "doubt",
  executor_revoked: "alert", executor_unavailable: "alert", stalled: "alert",
  failed: "alert", unassigned: "alert", waiting_capability: "alert", waiting_executor: "alert",
  waiting_capacity: "eclipse", waiting_claim: "eclipse",
  owner_paused: "idle", awaiting_agent_owner: "doubt", waiting_dependency: "eclipse",
  result_new: "notify", running: "orbit", delivered: "idle", cancelled: "idle",
};
export function taskMotion(w: WorkSummary): { state: MotionState; priority: number } {
  const code = phaseOf(w);
  const state = code ? STATE[code] : "idle";
  return { state, priority: state === "alert" || state === "doubt" ? 3 : state === "orbit" || state === "thinking" ? 2 : state === "idle" ? 0 : 1 };
}

/** Recorded phases only. Multiple distinct running executors express real parallel work. */
export function sidebarMotion(tasks: WorkSummary[]): { state: MotionState; priority: number } {
  const top = dominantTask(tasks);
  if (!top) return { state: "idle", priority: 0 };
  const motion = taskMotion(top);
  if (phaseOf(top) === "running") {
    const executors = new Set(tasks.filter(w => phaseOf(w) === "running" && w.executor).map(w => w.executor!.token_id));
    if (executors.size >= 2) return { state: "binary", priority: 2 };
  }
  return motion;
}

export type MotionGesture = "notify" | "burst";
/** Arrival gestures never conceal a question, failure or required user action. */
export function conversationMotion(tasks: WorkSummary[], gesture?: MotionGesture) {
  const motion = sidebarMotion(tasks);
  return gesture && motion.priority < (gesture === "burst" ? 3 : 2) ? { ...motion, state: gesture } : motion;
}
