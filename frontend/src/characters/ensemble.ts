import { createContext } from "react";
import type { Conversation, WorkSummary } from "../api";

export const palette = ["amber", "blue", "green", "purple", "orange", "teal", "red", "pink"];
export type Finish = string;
export const TeamLooks = createContext<ReadonlyMap<string, Finish>>(new Map());

export function conversationMembers(conv: Conversation | null, tasks: WorkSummary[]) {
  const ids = new Set(conv?.avatar_token_ids);
  for (const w of tasks) {
    if (w.executor && w.status !== "cancelled" && (!conv?.avatar_token_ids || w.status !== "completed"))
      ids.add(w.executor.token_id);
  }
  const last = conv?.last_message;
  if (!ids.size && last?.speaker_kind === "agent" && last.token_id) ids.add(last.token_id);
  return [...ids].sort();
}

// Assign by identity across all surfaces in this conversation. Newer groups
// have first choice. Neither progress timestamps nor the API row order matter.
export function teamLooks(work: WorkSummary[], preferred: (id: string) => Finish, pinned: (id: string) => boolean,
  members: string[] = []) {
  const groups = new Map<string, Set<string>>();
  for (const w of [...work].sort((a, b) => b.created_at.localeCompare(a.created_at) ||
    a.work_item_id.localeCompare(b.work_item_id))) {
    if (!w.parallel_group_id || !w.executor) continue;
    const ids = groups.get(w.parallel_group_id) ?? new Set<string>();
    ids.add(w.executor.token_id);
    groups.set(w.parallel_group_id, ids);
  }
  const assigned = new Map<string, Finish>();
  for (const ids of [new Set(members), ...groups.values()]) {
    if (ids.size < 2) continue;
    const used = new Set<Finish>();
    const order = [...ids].sort();
    for (const id of order) {
      if (pinned(id)) assigned.set(id, preferred(id));
      const known = assigned.get(id);
      if (known) used.add(known);
    }
    for (const id of order) {
      const tone = preferred(id);
      if (!assigned.has(id) && !used.has(tone)) {
        assigned.set(id, tone);
        used.add(tone);
      }
    }
    for (const id of order) {
      if (assigned.has(id)) continue;
      const finish = palette.find(f => !used.has(f)) ?? preferred(id);
      assigned.set(id, finish);
      used.add(finish);
    }
  }
  return assigned;
}
