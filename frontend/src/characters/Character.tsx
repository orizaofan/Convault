import type { Conversation, WorkSummary } from "../api";
import { palette as AUTO_PRESETS, teamLooks, TeamLooks, type Finish } from "./ensemble";
import { useContext, useSyncExternalStore } from "react";
import { tk, localized } from "../i18n";
import { getStorageUserId, onStorageUserChange } from "../storageScope";

export const PERSONAS = ["auk", "visor", "koma", "slant", "duo", "port", "astra", "mote", "vex", "classic"] as const;
export type Persona = (typeof PERSONAS)[number];
export const PERSONA_NAME: Record<Persona, [string, string]> = {
  auk: ["AUK", "玄企"], // i18n-ignore: a proper name, the same in both languages
  visor: ["VISOR", "云镜"], // i18n-ignore: a proper name, the same in both languages
  koma: ["KOMA", "圭石"], // i18n-ignore: a proper name, the same in both languages
  slant: ["SLANT", "斜方"], // i18n-ignore: a proper name, the same in both languages
  duo: ["DUO", "偶核"], // i18n-ignore: a proper name, the same in both languages
  port: ["PORT", "门拱"], // i18n-ignore: a proper name, the same in both languages
  astra: ["ASTRA", "星蚀核"], // i18n-ignore: a proper name, the same in both languages
  mote: ["MOTE", "墨滴奇点"], // i18n-ignore: a proper name, the same in both languages
  vex: ["VEX", "折角星梭"], // i18n-ignore: a proper name, the same in both languages
  classic: ["CLASSIC", "正圆"], // i18n-ignore: a proper name, the same in both languages
};

export const MOTION_STATES = ["idle", "eclipse", "scan", "thinking", "orbit", "comet", "tool_lock", "binary", "speaking", "wink", "notify", "doubt", "alert", "burst"] as const;
export type MotionState = (typeof MOTION_STATES)[number];
/** What each expression is used for. Visual vocabulary only: the task's facts are always in text. */
export const MOTION_LABEL: Record<MotionState, string> = localized({
  idle: tk("静息"),
  eclipse: tk("安静值守"),
  scan: tk("阅读"),
  thinking: tk("思考"),
  orbit: tk("检索"),
  comet: tk("探索"),
  tool_lock: tk("执行"),
  binary: tk("并行工作"),
  speaking: tk("回应"),
  wink: tk("确认"),
  notify: tk("新消息"),
  doubt: tk("有疑问"),
  alert: tk("需要处理"),
  burst: tk("完成"),
});

// ---------------------------------------------------------------- preferences (this browser)

const KEY = "convault.appearance";
const appearanceKey = () => {
  const uid = getStorageUserId();
  return uid != null ? `${KEY}.u${uid}` : KEY;
};
export interface Appearance {
  agents: Record<string, Persona>; // agent token id -> chosen character (otherwise one derived from its id)
  conversations: Record<string, Persona>;
  color: string; // every character: "auto" (each identity its palette colour), "p:<preset>" or a custom "#rrggbb"
  agentColors: Record<string, string>; // agent token id -> "p:<preset>" or "#rrggbb", over `color`
  motion: "full" | "reduced" | "off";
  theme: "system" | "light" | "dark";
  rawMessages?: boolean;
  demo: boolean; // show 演示控制 › 预览动效 in the sidebar
}
const DEFAULTS: Appearance = { agents: {}, conversations: {}, color: "auto", agentColors: {}, motion: "full", theme: "system", demo: false };

/** Grok Bot-inspired vivid flat palette: 12 new swatches and two distinct legacy hues, each with [light, dark] variants. */
export const PALETTE: Record<string, [string, string]> = {
  ink: ["#111111", "#f2f2f5"],
  brown: ["#a16c3a", "#c88d55"],
  red: ["#fb2c40", "#ff5263"],
  orange: ["#fd6a10", "#ff8538"],
  amber: ["#f69312", "#ffa938"],
  yellow: ["#f5c400", "#ffd401"],
  green: ["#16c072", "#34d589"],
  teal: ["#15b8a3", "#36ceba"],
  blue: ["#1d86fd", "#4ca0ff"],
  purple: ["#9059fd", "#aa7eff"],
  pink: ["#f83498", "#ff5eb0"],
  indigo: ["#5766cf", "#a3b0f4"],
  plum: ["#8864b3", "#c3a6e5"],
  gray: ["#959595", "#adadb2"],
};
const LEGACY_PRESETS: Record<string, string> = {
  clay: "brown",
  olive: "green",
  ochre: "amber",
  rose: "red",
  harbor: "blue",
};
export const normalizePreset = (name: string): string => (PALETTE[name] ? name : LEGACY_PRESETS[name] ?? name);
export const PRESETS = Object.keys(PALETTE);
// Automatic identities cycle across Grok Bot's vivid chromatic hues; neutral ink/gray stay explicit choices.
let current: Appearance = read();
const listeners = new Set<() => void>();
function read(): Appearance {
  try {
    const uid = getStorageUserId();
    const scoped = localStorage.getItem(appearanceKey());
    if (scoped) {
      const v = JSON.parse(scoped);
      return v && typeof v === "object" ? { ...DEFAULTS, ...v, agentColors: { ...(v.agentColors ?? {}) } } : DEFAULTS;
    }
    // Only user 1 (legacy pre-multi-user admin) inherits the old unscoped appearance key.
    if (uid === 1) {
      const legacy = localStorage.getItem(KEY);
      if (legacy) {
        const v = JSON.parse(legacy);
        if (v && typeof v === "object") {
          return { ...DEFAULTS, ...v, agentColors: { ...(v.agentColors ?? {}) } };
        }
      }
    }
    return DEFAULTS;
  } catch {
    return DEFAULTS;
  }
}
export function setAppearance(patch: Partial<Appearance>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(appearanceKey(), JSON.stringify(current));
  } catch {
    /* kept for this tab */
  }
  applyInk();
  listeners.forEach((l) => l());
}
export function inheritAgentLook(from?: string, to?: string) {
  if (!from || !to || from === to) return;
  const { agents, agentColors } = current;
  const patch: Partial<Appearance> = {};
  if (agents[from] && !agents[to]) patch.agents = { ...agents, [to]: agents[from] };
  if (agentColors[from] && !agentColors[to]) patch.agentColors = { ...agentColors, [to]: agentColors[from] };
  if (patch.agents || patch.agentColors) setAppearance(patch);
}
onStorageUserChange(() => {
  preview = null;
  previewListeners.forEach((l) => l());
  current = read();
  applyInk();
  listeners.forEach((l) => l());
});
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useAppearance = () => useSyncExternalStore(subscribe, () => current);
function syncThemeColor() {
  const meta = document.getElementById("theme-color-meta") as HTMLMetaElement | null;
  document.getElementById("theme-color-dark")?.remove();
  if (!meta) return;
  const dark = current.theme === "dark" || (current.theme === "system" && systemDark);
  meta.content = dark ? "#141416" : "#f2f2f5";
}
function applyInk() {
  const root = document.documentElement;
  if (current.theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", current.theme);
  syncThemeColor();
}
// The system theme can change while the page is open: colours follow it. The query is read once and then
// kept from its change events: in Chromium, reading .matches (as every animation frame would) between a
// system change and the browser's own check swallows that change event (measured 2026-11-14: 0 of 10 events
// reached a query read every frame, 10 of 10 an unread one).
const darkQuery = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
let systemDark = !!darkQuery?.matches;
applyInk();
darkQuery?.addEventListener("change", (e) => {
  systemDark = e.matches;
  syncThemeColor();
  current = { ...current };
  listeners.forEach((l) => l());
});
const isDark = () => current.theme === "dark" || (current.theme === "system" && systemDark);

export function hash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** The character for an agent (token id) or a conversation: the user's choice, else one derived from the id. */
export function personaFor(kind: "agent" | "conversation", id: string, a: Appearance = current): Persona {
  const chosen = kind === "agent" ? a.agents[id] : a.conversations[id];
  return chosen && PERSONAS.includes(chosen) ? chosen : PERSONAS[hash(id) % PERSONAS.length];
}

// ---------------------------------------------------------------- colour

type RGB = [number, number, number];
const hexRgb = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;
function rgbHsl([r, g, b]: RGB): RGB {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}
function hslRgb([h, s, l]: RGB): RGB {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r + m, g + m, b + m];
}
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** A setting value ("p:<preset>" or "#rrggbb") as a colour for this theme. A custom colour keeps its hue and
 *  saturation; only its lightness is kept in a range that reads on the theme's background. */
function themed(value: string, dark: boolean): string {
  if (value.startsWith("p:")) {
    const p = normalizePreset(value.slice(2));
    if (PALETTE[p]) return PALETTE[p][dark ? 1 : 0];
  }
  if (!/^#[0-9a-f]{6}$/i.test(value)) return PALETTE.amber[dark ? 1 : 0];
  const [h, s, l] = rgbHsl(hexRgb(value));
  const rgb = hslRgb([h, s, dark ? clamp(l, 0.58, 0.8) : clamp(l, 0.22, 0.52)]);
  return "#" + rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
}
/** Where an identity's colour comes from, for Settings to say so. */
export function colorSource(kind: "agent" | "conversation", id: string, a: Appearance = current): "agent" | "all" | "auto" {
  if (kind === "agent" && a.agentColors[id]) return "agent";
  return a.color === "auto" ? "auto" : "all";
}
/** The base colour of an agent (token id) or a conversation in the current theme. */
export function colorFor(kind: "agent" | "conversation", id: string, a: Appearance = current): string {
  const v = (kind === "agent" && a.agentColors[id]) || (a.color !== "auto" ? a.color : `p:${AUTO_PRESETS[hash(`tone:${id}`) % AUTO_PRESETS.length]}`);
  return themed(v, isDark());
}
export const presetColor = (name: string) => PALETTE[normalizePreset(name)][isDark() ? 1 : 0];

// ---------------------------------------------------------------- demo preview (never task state)

let preview: { target: string; state: MotionState } | null = null;
const previewListeners = new Set<() => void>();
/** 演示控制 › 预览动效: show one state on one conversation's character. Changes nothing else. */
export function setMotionPreview(p: typeof preview) {
  preview = p;
  previewListeners.forEach((l) => l());
}
export const useMotionPreview = () =>
  useSyncExternalStore(
    (l) => {
      previewListeners.add(l);
      return () => previewListeners.delete(l);
    },
    () => preview,
  );

export type Identity = { kind: "agent" | "conversation"; id: string };
export function memberLooks(a: Appearance, members: string[], work: WorkSummary[] = []) {
  return teamLooks(work, id => {
    const preferred = a.agentColors[id] || a.color;
    return preferred.startsWith("p:") ? normalizePreset(preferred.slice(2))
      : AUTO_PRESETS[hash(`tone:${id}`) % AUTO_PRESETS.length];
  },
    id => colorSource("agent", id, a) !== "auto", members);
}

/** Spread new neighbours over the palette, but keep known faces on reordering. */
export function suggestConversationLooks(rows: Conversation[], previous: Conversation[]) {
  const known = new Map(previous.map(c => [c.id, c.suggestedFinish]));
  let last: Finish | undefined;
  return rows.map((row, i) => {
    if (row.avatar_token_ids?.length || row.last_message?.token_id) {
      last = undefined;
      return row;
    }
    let finish = known.get(row.id);
    if (!finish) {
      const next = known.get(rows[i + 1]?.id);
      let n = hash(row.id) % AUTO_PRESETS.length;
      while (AUTO_PRESETS[n] === last || AUTO_PRESETS[n] === next) n = (n + 1) % AUTO_PRESETS.length;
      finish = AUTO_PRESETS[n];
    }
    last = finish;
    return { ...row, suggestedFinish: finish };
  });
}

type Digit = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type Action = Exclude<`${0 | 1 | 2 | 3}${Digit}`, "00"> | "40";
type BadgeProps = {
  persona?: Persona;
  previewFinish?: Finish;
  action?: Action;
  state?: MotionState;
  size?: number;
  live?: boolean;
  ambient?: boolean;
  priority?: number;
  label?: string;
  who?: Identity;
};

const marks = [
  "M7 16 12 7l5 9M9 13h6", "M6 9l6 7 6-7", "M8 7v10m8-10-6 5 6 5",
  "M7 15 12 9m0 6 5-6", "M7 9h6v6H7zM16 9v6", "M8 17V7h5a3 3 0 0 1 0 6H8",
  "M12 6v12M6 12h12M8 8l8 8m0-8-8 8", "M6 16V8l6 6 6-6v8",
  "M8 8l8 8M8 16l8-8", "M16 9a5 5 0 1 0 0 6",
];

export function Character({ persona: explicit, previewFinish, action, state = "idle", size = 40, label, who, live }: BadgeProps) {
  const prefs = useAppearance();
  const team = useContext(TeamLooks);
  const persona = explicit ?? (who ? personaFor(who.kind, who.id, prefs) : "classic");
  const finish = previewFinish ?? (who?.kind === "agent" ? team.get(who.id) : undefined);
  const base = finish && who && colorSource(who.kind, who.id, prefs) === "auto"
    ? presetColor(finish) : colorFor(who?.kind ?? "conversation", who?.id ?? persona, prefs);
  const ink = rgbHsl(hexRgb(base))[2] > 0.63 ? "#152234" : "white";
  const signal = state !== "idle" || (action && action !== "01");
  const active = live && prefs.motion === "full" && signal;
  return (
    <svg className={`character persona-${persona}`} width={size} height={size} viewBox="0 0 24 24"
      role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}
      focusable="false" data-state={state} data-action={action}>
      <rect x="1" y="1" width="22" height="22" rx="7" fill={base} />
      <path d={marks[PERSONAS.indexOf(persona)]} stroke={ink} strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round" fill="none" />
      {signal && <circle className={active ? "badge-active" : undefined}
        cx="20" cy="20" r="3" stroke={ink} fill={base} />}
    </svg>
  );
}
export const personaLabel = (p: Persona) => PERSONA_NAME[p].join(" · ");
