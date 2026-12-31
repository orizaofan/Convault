import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Conversation, ToolTraceItem, WorkCache, WorkOverview, WorkSummary } from "../api";
import { beats, observe, taskKey, traceBeat, type Beat, type Cue, type Cues, type Observation } from "./motion";
import { useAppearance } from "./Character";

const Events = createContext<Cues>(new Map());
const Report = createContext<(id: string, cue: Cue) => void>(() => {});
export const useCues = () => useContext(Events);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const makeCue = (key: string, beat: Beat): Cue => ({ key, beat, until: performance.now() + beats[beat][1] });

// Separate coincident speech in one parallel group. Text, phase and every
// other type of gesture are immediate. Use the existing shared expiry timer.
const reportGap = 160;
const nextTick = (cue: Cue) => cue.deferred ? cue.until - beats.progress[1] : cue.until;

// One clock per signed-in workspace. All representations of a task receive
// the same edge. Mounting a new row never starts or extends its animation.
export function PlushMotion({ cache, conversations, loaded, children }: {
  cache: WorkCache; conversations: Conversation[]; loaded: ReadonlySet<string>; children: ReactNode;
}) {
  const { motion } = useAppearance();
  const previous = useRef(new Map<string, Observation>());
  const opened = useRef(loaded);
  const deliveries = useRef(new Set<string>());
  const messages = useRef(new Map<string, number>());
  const [events, setEvents] = useState<Cues>(new Map());
  const report = useCallback((id: string, cue: Cue) => {
    if (document.hidden || reduced.matches || motion === "off") return;
    setEvents(old => new Map(old).set(id, cue));
  }, [motion]);

  useLayoutEffect(() => {
    const next = new Map<string, Observation>();
    const changes = new Map<string, Cue>();
    for (const { item: w } of Object.values(cache)) {
      const id = w.work_item_id;
      const before = previous.current.get(id);
      const transition = observe(w, before);
      next.set(id, transition.next);
      const result = w.latest_result_message_id;
      const replay = transition.beat === "delivery" && result && deliveries.current.has(result);
      if (result) deliveries.current.add(result);
      if (transition.beat && !replay && (before || opened.current.has(w.conversation_id))) {
        changes.set(id, makeCue(transition.next.key, transition.beat));
      }
    }
    previous.current = next;
    opened.current = loaded;
    const muted = document.hidden || reduced.matches || motion === "off";
    setEvents(old => {
      const updated = new Map(old);
      for (const [id, event] of old) {
        if (event.beat !== "message" && next.get(id)?.key !== event.key) updated.delete(id);
      }
      if (!muted) for (const [id, cue] of changes) {
        let until = cue.until;
        const group = cache[id]?.item.parallel_group_id;
        if (group && cue.beat === "progress" && motion === "full") {
          // SSE may deliver the two reports in adjacent refreshes.
          for (const [other, prior] of updated) {
            if (other !== id && prior.beat === "progress" && cache[other]?.item.parallel_group_id === group)
              until = Math.max(until, prior.until + reportGap);
          }
        }
        updated.set(id, until === cue.until ? cue : { ...cue, until, deferred: true });
      }
      if (!muted && changes.size) return updated;
      return updated.size === old.size ? old : updated;
    });
  }, [cache, loaded, motion]);

  useLayoutEffect(() => {
    const next = new Map<string, number>();
    for (const c of conversations) {
      const last = c.last_message;
      const seq = last?.seq ?? c.last_seq;
      const before = messages.current.get(c.id);
      next.set(c.id, seq);
      if (before !== undefined && seq > before && !c.archived && last && !last.work_kind && last.speaker_kind !== "user") {
        report("msg:" + c.id, makeCue(String(seq), "message"));
      }
    }
    messages.current = next;
    setEvents(old => {
      const obsolete = [...old].filter(([id, cue]) =>
        cue.beat === "message" && String(next.get(id.slice(4))) !== cue.key);
      if (!obsolete.length) return old;
      const updated = new Map(old);
      for (const [id] of obsolete) updated.delete(id);
      return updated;
    });
  }, [conversations, report]);

  useEffect(() => {
    if (!events.size) return;
    const clear = () => {
      if (document.hidden || reduced.matches || motion === "off") setEvents(new Map());
    };
    clear();
    const end = Math.min(...Array.from(events.values(), nextTick));
    const timer = setTimeout(() => {
      const now = performance.now();
      setEvents(old => {
        const current = new Map<string, Cue>();
        for (const [id, cue] of old) {
          if (cue.until <= now) continue;
          current.set(id, cue.deferred && nextTick(cue) <= now ? { ...cue, deferred: false } : cue);
        }
        return current;
      });
    }, Math.max(1, Math.ceil(end - performance.now())));
    document.addEventListener("visibilitychange", clear);
    reduced.addEventListener("change", clear);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", clear);
      reduced.removeEventListener("change", clear);
    };
  }, [events, motion]);

  return <Report.Provider value={report}><Events.Provider value={events}>{children}</Events.Provider></Report.Provider>;
}

// Only the open inspector already reads traces. Its first response (including
// an empty one) establishes a baseline. Never infer activity from another run.
export function useTraceMotion(overview: WorkOverview | null, traces: ToolTraceItem[] | null) {
  const report = useContext(Report);
  const last = useRef<{ task: string; ids: Set<ToolTraceItem["id"]> }>();
  useEffect(() => {
    if (!overview || !traces) {
      last.current = undefined;
      return;
    }
    const w: WorkSummary = overview.work_item;
    const run = overview.current_run;
    const before = last.current;
    last.current = { task: w.work_item_id, ids: new Set(traces.map(t => t.id)) };
    if (!before || before.task !== w.work_item_id || w.phase?.code !== "running" ||
        w.status !== "in_progress" || !run || run.status !== "active" || run.lease_expired || !w.executor ||
        (w.phase.attempt != null && w.phase.attempt !== run.attempt) ||
        (w.phase.claimed_at && w.phase.claimed_at !== run.claimed_at)) return;
    for (let i = traces.length - 1; i >= 0; i--) {
      const t = traces[i];
      if (before.ids.has(t.id)) break;
      if (t.work_item_id !== w.work_item_id || t.conversation_id !== w.conversation_id ||
          t.token_id !== w.executor.token_id || t.run_id !== run.run_id || t.source === "webhook") continue;
      const beat = traceBeat(t);
      if (beat) {
        report(w.work_item_id, makeCue(taskKey(w), t.ok ? beat : "rejected"));
        break;
      }
    }
  }, [overview, traces, report]);
}
