// Interface language: 简体中文 and English (2026-11).
//
// The Chinese text is the message key (it is what the code already said), and en.ts maps it to English:
//   t("已复制会话 ID：{id}", { id })        placeholders in braces; numbers are formatted for the locale
//   en: { "{n} 个会话": { one: "{n} conversation", other: "{n} conversations" } }   plural forms by {n}
//   en: "{a} {a|file|files} · {b} {b|link|links}"   several counts in one text: each noun's forms in place
// Only interface text goes through t(); people's and agents' records (messages, titles, names, files)
// are shown as stored, never translated.
//
// Chinese needs no table, so en.ts is a separate chunk: main.tsx loads it before the first render of an
// English interface, setLocale() before switching, and a language picker before tIn(lang) needs it.
//
// Preference: an explicit choice is kept in this browser (localStorage "cv_lang") and wins; otherwise
// the browser's preferred languages decide (first supported one), with English for anything else.
// Recipient pages served by the server (share links, invitations) keep their own choice (cookie
// cv_guest_lang), so the owner's preference never decides a recipient's language.
import { useSyncExternalStore } from "react";
import type { Entry } from "./en";

export type Locale = "zh" | "en";
export const LOCALES: [Locale, string][] = [
  ["zh", "简体中文"], // i18n-ignore (language names are shown in their own language)
  ["en", "English"],
];
const KEY = "cv_lang";

export function detectLocale(langs: readonly string[] = typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language]): Locale {
  for (const l of langs) {
    if (/^zh\b/i.test(l)) return "zh";
    if (/^en\b/i.test(l)) return "en";
  }
  return "en";
}

function stored(): Locale | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === "zh" || v === "en" ? v : null;
  } catch {
    return null;
  }
}

let current: Locale = stored() ?? detectLocale();
let wanted: Locale = current; // the latest choice, while its texts are still loading
let english: Record<string, Entry> | null = null;
let loading: Promise<void> | null = null;

/** Make a language's texts available to t() / tIn(). Rejects when they cannot be fetched. A later
 *  call tries again, but browsers that remember a failed import (Chrome 151 does) need a page reload. */
export function loadLocale(l: Locale): Promise<void> {
  if (l === "zh" || english) return Promise.resolve();
  loading ??= import("./en").then(
    (m) => {
      english = m.EN;
    },
    (e) => {
      loading = null;
      throw e;
    },
  );
  return loading;
}

const listeners = new Set<() => void>();

function applyDocument() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = current === "zh" ? "zh-CN" : "en";
}
applyDocument();

/** Before mounting React, use Chinese if the English chunk is unavailable. Leave
 *  the stored preference intact so a reload can retry the requested language. */
export async function initializeLocale(): Promise<void> {
  try {
    await loadLocale(current);
  } catch (e) {
    console.warn("i18n: could not load", current, e);
    current = wanted = "zh";
    applyDocument();
  }
}

export const locale = () => current;
export const intlLocale = () => (current === "zh" ? "zh-CN" : "en");

/** An explicit choice: kept in this browser and applied at once, without reloading the page (drafts,
 *  selected files, uploads and the reading position stay as they are). If its texts cannot be loaded the
 *  interface stays as it is, and the choice applies from the next page load. */
export async function setLocale(l: Locale): Promise<void> {
  wanted = l;
  try {
    localStorage.setItem(KEY, l);
  } catch {
    /* private mode: the choice lasts for this page */
  }
  try {
    await loadLocale(l);
  } catch (e) {
    console.warn("i18n: could not load", l, e);
    if (wanted === l) wanted = current;
    return;
  }
  if (wanted !== l || l === current) return; // a newer choice won while this one was loading
  current = l;
  applyDocument();
  listeners.forEach((f) => f());
}

/** Re-render on a language switch (used once at the top of each app; children re-render with it). */
export function useLocale(): Locale {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => current,
  );
}

const missing = new Set<string>();
const num = (v: number, lang: Locale) => new Intl.NumberFormat(lang === "zh" ? "zh-CN" : "en").format(v);

export function t(zh: string, vars?: Record<string, string | number | boolean | null | undefined>): string {
  return tIn(current, zh, vars);
}

/** t() in a given language: for text chosen separately from the interface (copyable agent instructions). */
export function tIn(lang: Locale, zh: string, vars?: Record<string, string | number | boolean | null | undefined>): string {
  let e: Entry | undefined = lang === "zh" ? zh : english?.[zh];
  if (e === undefined) {
    if (import.meta.env.DEV && english && !missing.has(zh)) {
      missing.add(zh);
      console.warn("i18n: no English for", JSON.stringify(zh));
    }
    e = zh;
  }
  // Plural forms follow {n}, or else the first number among the placeholders.
  const count = vars ? (typeof vars.n === "number" ? vars.n : Object.values(vars).find((v) => typeof v === "number")) : undefined;
  let s = typeof e === "string" ? e : new Intl.PluralRules(lang === "zh" ? "zh-CN" : "en").select(Number(count)) === "one" ? e.one : e.other;
  // An English text with several counts says each noun's form in place: "{n} {n|file|files}".
  if (vars) s = s.replace(/\{(\w+)\|([^|}]*)\|([^}]*)\}/g, (m, k: string, one: string, other: string) => (k in vars ? (new Intl.PluralRules(lang === "zh" ? "zh-CN" : "en").select(Number(vars[k])) === "one" ? one : other) : m));
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? (typeof vars[k] === "number" ? num(vars[k] as number, lang) : vars[k] === false || vars[k] == null ? "" : String(vars[k])) : m));
  return s;
}

/** Server messages written as "中文 / English" (most validation errors): the part for this language. */
export function localizeServerText(msg: string): string {
  const i = msg.indexOf(" / ");
  if (i < 0) return msg;
  const zhPart = msg.slice(0, i);
  const enPart = msg.slice(i + 3);
  const cjk = /[一-鿿]/;
  if (!cjk.test(zhPart) || cjk.test(enPart.slice(0, 20))) return msg; // not that shape
  return current === "zh" ? zhPart : enPart;
}

/** A module-level constant's text: registered as a key, kept as written (Chinese); translate where it is
 *  shown with t(value). Module constants are evaluated once, so they cannot call t() themselves. */
export const tk = (zh: string): string => zh;

/** The same as t(); the name used inside components, where `t` is often a local variable (a token). */
export const tr = t;

const CJK = /[一-鿿]/;
const proxies = new WeakMap<object, unknown>();

/** A module-level table of interface text (labels by key, [value, label] lists): reading a Chinese string
 *  from it returns the current language's text, so lookups, .map() and .find() follow the language. The
 *  same table always gives the same proxy; nested arrays are proxies too (compare their contents, not ===). */
export function localized<T extends object>(table: T): T {
  const hit = proxies.get(table);
  if (hit) return hit as T;
  const p = new Proxy(table, {
    get(target, key, recv) {
      const v = Reflect.get(target, key, recv);
      if (typeof v === "string" && CJK.test(v)) return t(v);
      if (v && typeof v === "object") return localized(v as object);
      return v;
    },
  });
  proxies.set(table, p);
  return p;
}

/** Labels the server writes when it reads (not stored records): "你" (the owner) and "智能体" (an agent
 *  without a recorded name) in list previews and forwarded-message cards. Real names pass through. */
export function speakerLabel(name: string | null | undefined): string {
  if (name === "你") return t("你"); // i18n-ignore
  if (name === "智能体") return t("智能体"); // i18n-ignore
  return name ?? "";
}
