// Shared SSE client (/api/events) + opt-in desktop browser notifications.
// Falls back smoothly to relaxed polling when disconnected; never stores or caches private data.

import { url } from "./api";
import { getStorageUserId } from "./storageScope";

export interface ChangeEvent {
  kind: "conversation" | "message" | "work" | string;
  conversation_id?: string;
  seq?: number;
  work_item_id?: string;
  action?: string;
}

type Listener = (ev: ChangeEvent) => void;

const listeners = new Set<Listener>();
let source: EventSource | null = null;
let live = false;
let enabled = false;
let retryTimer: number | null = null;
let retryMs = 1500;
let onReconnectCheck: (() => void) | null = null;

export function setSseReconnectHandler(fn: (() => void) | null): void {
  onReconnectCheck = fn;
}

function clearRetry() {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function connect() {
  if (!enabled || source || typeof EventSource === "undefined") return;
  clearRetry();
  try {
    const es = new EventSource(url("/api/events"), { withCredentials: true });
    source = es;
    es.onopen = () => {
      live = true;
      retryMs = 1500;
    };
    es.addEventListener("change", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as ChangeEvent;
        for (const fn of listeners) fn(parsed);
      } catch {
        /* ignore malformed event */
      }
    });
    es.onerror = () => {
      live = false;
      es.close();
      if (source === es) source = null;
      if (enabled) {
        onReconnectCheck?.();
        clearRetry();
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          connect();
        }, retryMs);
        retryMs = Math.min(retryMs * 2, 20000);
      }
    };
  } catch {
    live = false;
    source = null;
  }
}

export function startEvents(): void {
  if (enabled) return;
  enabled = true;
  connect();
}

export function stopEvents(): void {
  enabled = false;
  live = false;
  retryMs = 1500;
  clearRetry();
  if (source) {
    source.close();
    source = null;
  }
}

/** Reconnect the SSE stream (e.g. after switching between personal workspace and a shared space). */
export function restartEvents(): void {
  if (!enabled) return;
  live = false;
  retryMs = 1500;
  clearRetry();
  if (source) {
    source.close();
    source = null;
  }
  connect();
}

export function subscribeEvents(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function isSseLive(): boolean {
  return live;
}

// Opt-in desktop notifications when the tab is hidden (scoped per user, never auto-prompted).
const NOTIFY_KEY_PREFIX = "convault.desktop-notify.";
function notifyKey(): string | null {
  const uid = getStorageUserId();
  return uid != null ? `${NOTIFY_KEY_PREFIX}u${uid}` : null;
}

export function notificationsSupported(): boolean {
  return typeof Notification !== "undefined";
}

export function desktopNotifyEnabled(): boolean {
  if (!notificationsSupported()) return false;
  const k = notifyKey();
  if (!k) return false;
  try {
    return localStorage.getItem(k) === "1" && Notification.permission === "granted";
  } catch {
    return false;
  }
}

export async function toggleDesktopNotify(): Promise<{ enabled: boolean; denied: boolean }> {
  if (!notificationsSupported()) return { enabled: false, denied: false };
  const k = notifyKey();
  if (!k) return { enabled: false, denied: false };
  if (desktopNotifyEnabled()) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
    return { enabled: false, denied: false };
  }
  let perm = Notification.permission;
  if (perm === "default") {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = "denied";
    }
  }
  if (perm === "granted") {
    try {
      localStorage.setItem(k, "1");
    } catch {
      /* ignore */
    }
    return { enabled: true, denied: false };
  }
  return { enabled: false, denied: perm === "denied" };
}

export function notifyDesktop(title: string, body: string, hash?: string): Notification | undefined {
  if (!document.hidden || !desktopNotifyEnabled()) return;
  try {
    const n = new Notification(title, { body, icon: `${import.meta.env.BASE_URL}icon-192.png`, tag: "convault-attention" });
    n.onclick = () => {
      window.focus();
      if (hash) window.location.hash = hash;
      n.close();
    };
    return n;
  } catch {
    /* ignore browser restriction */
  }
}
