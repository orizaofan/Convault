import { useSyncExternalStore } from "react";
import { ownsMenuEntry } from "../components/useMobileBack";
import { HELP_TOPIC_ORDER, type HelpTopicId } from "./types";

// Let a screen finish updating its source URL before pushing a drawer entry.
export const BEFORE_HELP = "convault:before-help";

export type HelpDrawerTarget = HelpTopicId | "index";

export interface HelpDrawerState {
  topic: HelpDrawerTarget;
  anchor?: string;
  fromUrl?: boolean;
  nonce: number;
}

type HelpLocation = Pick<HelpDrawerState, "topic" | "anchor">;

const LEGACY_TOPIC_MAP = {
  index: { topic: "index" },
  conversations: { topic: "getting-started", anchor: "overview" },
  search: { topic: "admin", anchor: "search" },
  files: { topic: "admin", anchor: "content-index" },
  tasks: { topic: "work-items" },
  sharing: { topic: "sharing" },
  agents: { topic: "tokens" },
  steward: { topic: "steward" },
  schedules: { topic: "work-items", anchor: "schedules" },
  settings: { topic: "admin" },
} satisfies Record<string, HelpLocation>;

export type LegacyHelpTopic = Exclude<keyof typeof LEGACY_TOPIC_MAP, "index">;

export function resolveHelpParam(raw: string): HelpLocation {
  if (Object.prototype.hasOwnProperty.call(LEGACY_TOPIC_MAP, raw)) {
    return LEGACY_TOPIC_MAP[raw as keyof typeof LEGACY_TOPIC_MAP];
  }
  const [t, anchor] = raw.split("#");
  if (HELP_TOPIC_ORDER.includes(t as HelpTopicId)) return { topic: t as HelpTopicId, anchor: anchor || undefined };
  return { topic: "index" };
}

let state: HelpDrawerState | null = null;
const listeners = new Set<() => void>();
let seq = 0;

function emit() {
  listeners.forEach((l) => l());
}

export function openHelp(topic: HelpDrawerTarget, anchor?: string, opts?: { syncUrl?: boolean }) {
  const fromUrl = opts?.syncUrl ?? !!state?.fromUrl;
  if (fromUrl && typeof window !== "undefined") {
    if (!state) window.dispatchEvent(new Event(BEFORE_HELP));
    const url = new URL(window.location.href);
    const alreadyOpen = url.searchParams.has("help");
    url.searchParams.set("help", anchor ? `${topic}#${anchor}` : topic);
    if (alreadyOpen) window.history.replaceState(window.history.state, "", url);
    else if (ownsMenuEntry()) {
      const entry = { ...window.history.state, convaultHelp: true };
      delete entry.cvLayer;
      window.history.replaceState(entry, "", url);
    } else window.history.pushState({ ...window.history.state, convaultHelp: true }, "", url);
  }
  state = { topic, anchor, fromUrl, nonce: ++seq };
  emit();
}

export function closeHelp() {
  if (!state) return;
  const wasFromUrl = state.fromUrl;
  state = null;
  if (wasFromUrl && typeof window !== "undefined" && new URL(window.location.href).searchParams.has("help")) {
    if (window.history.state?.convaultHelp) {
      window.history.back();
    } else {
      const url = new URL(window.location.href);
      url.searchParams.delete("help");
      window.history.replaceState(window.history.state, "", url);
    }
  }
  emit();
}

/** Open a manual without racing the link's hash change against history.back(). */
export function openFullHelp(url: URL) {
  if (!state?.fromUrl || !history.state?.convaultHelp) {
    // Inline help or a direct ?help= link: keep the source as the Back destination.
    closeHelp();
    location.hash = url.hash;
    return;
  }

  // Replace only the entry pushed by openHelp. The router computes the new return
  // trail from the source hash when notified of this same-document navigation.
  const oldURL = location.href;
  const entry = { ...history.state };
  delete entry.convaultHelp;
  delete entry.convaultReturnTrail;
  history.replaceState(entry, "", url);
  state = null;
  emit();
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: url.href }));
}

export function syncHelpFromUrl() {
  if (typeof window === "undefined") return;
  const raw = new URLSearchParams(window.location.search).get("help");
  if (raw !== null) {
    state = { ...resolveHelpParam(raw), fromUrl: true, nonce: ++seq };
  } else if (state?.fromUrl) {
    state = null;
  }
  emit();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useHelpDrawer(): HelpDrawerState | null {
  return useSyncExternalStore(subscribe, () => state);
}
