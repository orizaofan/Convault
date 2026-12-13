// Unsent work kept in this browser, so that a reload, a crash or a closed tab does not lose it (2026-11-14):
// the composer's text, a task's answer and the messages picked as its materials, files uploaded but not sent
// yet. localStorage only, one entry per key: nothing leaves the browser. Sending clears the entry, signing
// out clears them all, and entries untouched for 30 days are dropped.
import { uuid } from "./format";
import { getStorageUserId, scopedPrefix } from "./storageScope";

const BASE_PREFIX = "convault.draft.";
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const prefix = () => scopedPrefix(BASE_PREFIX);

interface Entry {
  at: number;
  revision?: string;
  v: unknown;
}

/** Keep the value and its version from the same storage read, including older unversioned entries. */
export function readDraftEntry<T>(key: string, scopePrefix = prefix()): { value: T; revision: string } | null {
  const full = scopePrefix + key;
  try {
    const raw = localStorage.getItem(full);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Entry;
    if (!entry || typeof entry.at !== "number" || Date.now() - entry.at > MAX_AGE_MS) {
      localStorage.removeItem(full);
      return null;
    }
    return { value: entry.v as T, revision: entry.revision ?? raw };
  } catch {
    return null;
  }
}

export function readDraft<T>(key: string, scopePrefix = prefix()): T | null {
  return readDraftEntry<T>(key, scopePrefix)?.value ?? null;
}

/** Storage events are delivered to the other open tabs, not the tab that made the edit. */
export function onExternalDraftChange(key: string, update: () => void): () => void {
  const full = prefix() + key;
  const changed = (event: StorageEvent) => {
    if (event.key === null || event.key === full) update();
  };
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}

/** Return the version this editor wrote. null, "" or an empty list removes the entry. */
export function writeDraft(key: string, value: unknown, onStorageError?: () => void, scopePrefix = prefix()): string | null {
  const full = scopePrefix + key;
  try {
    const empty = value == null || value === "" || (Array.isArray(value) && !value.length);
    const revision = empty ? null : uuid();
    if (revision === null) localStorage.removeItem(full);
    else localStorage.setItem(full, JSON.stringify({ at: Date.now(), revision, v: value } satisfies Entry));
    window.dispatchEvent(new Event("convault:drafts"));
    return revision;
  } catch {
    onStorageError?.();
    return null; // full or blocked storage: the draft is still kept for the life of the tab
  }
}

/** Apply this editor's changes without replacing items staged by another tab. */
export function updateDraftList<T>(key: string, previous: T[], next: T[], identify: (item: T) => string, scopePrefix = prefix()): void {
  const stored = new Map((readDraft<T[]>(key, scopePrefix) ?? []).map(item => [identify(item), item]));
  const before = new Map(previous.map(item => [identify(item), item]));
  const after = new Set(next.map(identify));
  for (const [id, item] of before) {
    if (!after.has(id) && JSON.stringify(stored.get(id)) === JSON.stringify(item)) stored.delete(id);
  }
  for (const item of next) {
    const id = identify(item);
    if (JSON.stringify(before.get(id)) !== JSON.stringify(item)) stored.set(id, item);
  }
  writeDraft(key, [...stored.values()], undefined, scopePrefix);
}

/** One-line preview of any unsent draft or staged attachment for a conversation, or null. */
export function conversationDraftPreview(conversationId: string): { text: string; stagedFiles: number } | null {
  const msg = readDraft<string>(`message:${conversationId}`);
  const aside = readDraft<string>(`aside:${conversationId}`);
  const uploads = readDraft<unknown[]>(`uploads:${conversationId}`);
  const stagedFiles = Array.isArray(uploads)
    ? uploads.filter((x) => x && typeof x === "object" && !!(x as { attachment?: unknown }).attachment).length
    : 0;
  const raw = (msg && msg.trim()) || (aside && aside.trim()) || "";
  if (!raw && stagedFiles === 0) return null;
  return { text: raw.replace(/\s+/g, " ").slice(0, 80), stagedFiles };
}

function allUserDraftKeys(): string[] {
  const uid = getStorageUserId();
  if (uid == null) return [];
  const userPrefix = `${BASE_PREFIX}u${uid}.`;
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(userPrefix));
  } catch {
    return [];
  }
}

function readRawDraftValue(fullKey: string): unknown {
  try {
    const raw = localStorage.getItem(fullKey);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Entry;
    if (!entry || typeof entry.at !== "number" || Date.now() - entry.at > MAX_AGE_MS) {
      localStorage.removeItem(fullKey);
      return null;
    }
    return entry.v;
  } catch {
    return null;
  }
}

/** Whether unsent text, selected task materials or a staged attachment is stored in this
 *  browser across personal and shared spaces of the signed-in user. */
export function hasStoredDrafts(): boolean {
  for (const full of allUserDraftKeys()) {
    // Strip `convault.draft.u<uid>.` and optional `s<spaceId>.` prefix to get logical key.
    const rest = full.replace(/^convault\.draft\.u\d+\.(?:s\d+\.)?/, "");
    const v = readRawDraftValue(full);
    if (rest.startsWith("new-work:") && v) return true;
    if (rest.startsWith("materials:") && Array.isArray(v) && v.length > 0) return true;
    if ((rest.startsWith("message:") || rest.startsWith("aside:") || rest.startsWith("answer:")) && typeof v === "string" && v.trim() !== "") return true;
    if (rest.startsWith("task:") && v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string" && (v as { text: string }).text.trim() !== "") return true;
    if (rest.startsWith("uploads:") && Array.isArray(v) && v.some((x) => x && typeof x === "object" && !!(x as { attachment?: unknown }).attachment)) return true;
  }
  return false;
}

/** Signing out: nothing typed in this account stays in the browser. */
export function clearDrafts(): void {
  for (const k of allUserDraftKeys()) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event("convault:drafts"));
}

// Old entries go when the app starts (reading one also drops it).
try {
  for (const full of Object.keys(localStorage)) {
    if (!full.startsWith(BASE_PREFIX)) continue;
    const raw = localStorage.getItem(full);
    if (!raw) continue;
    const e = JSON.parse(raw) as Entry;
    if (!e || typeof e.at !== "number" || Date.now() - e.at > MAX_AGE_MS) localStorage.removeItem(full);
  }
} catch {
  /* ignore */
}
