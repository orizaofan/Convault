// Per-user browser storage namespace & cross-tab auth sync so shared browsers never mix drafts,
// resumable uploads, panel states, notifications, or appearance preferences across accounts.

let activeUserId: number | null = null;
let activeSpaceId: number | null = null;
const userListeners = new Set<(uid: number | null) => void>();

export const AUTH_SYNC_KEY = "convault.auth-sync";

export function getStorageUserId(): number | null {
  return activeUserId;
}

export function setStorageUserId(uid: number | null): void {
  if (activeUserId === uid) return;
  activeUserId = uid;
  if (uid == null) activeSpaceId = null;
  for (const fn of userListeners) fn(uid);
}

export function getStorageSpaceId(): number | null {
  return activeSpaceId;
}

export function setStorageSpaceId(sid: number | null): void {
  activeSpaceId = sid;
}

export function onStorageUserChange(fn: (uid: number | null) => void): () => void {
  userListeners.add(fn);
  return () => userListeners.delete(fn);
}

export function scopedPrefix(base: string): string {
  if (activeUserId == null) return base;
  return activeSpaceId != null ? `${base}u${activeUserId}.s${activeSpaceId}.` : `${base}u${activeUserId}.`;
}

/** Notify other open tabs on this origin when a user signs in or out. */
export function broadcastAuthChange(kind: "login" | "logout", userId: number | null): void {
  try {
    localStorage.setItem(AUTH_SYNC_KEY, JSON.stringify({ kind, userId, at: Date.now(), nonce: Math.random() }));
  } catch {
    /* blocked storage */
  }
}

/** Clear the signing-out user's browser state on sign-out or session expiration (401). */
export function clearUserBrowserStorage(): void {
  if (activeUserId == null) return;
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(`convault.collection.u${activeUserId}.`) ||
          key.startsWith(`convault.board.u${activeUserId}.`) || key.startsWith(`convault.visits.u${activeUserId}.`)) sessionStorage.removeItem(key);
    }
  } catch { /* Session storage may be unavailable. */ }
  try {
    const prefixes = ["convault.draft.", "convault.upload.", "convault.context-open.", "convault.reading."];
    const currentPrefixes = prefixes.map((p) => `${p}u${activeUserId}.`);
    for (const key of Object.keys(localStorage)) {
      const matchCurrent = currentPrefixes.some((p) => key.startsWith(p));
      const matchLegacy = prefixes.some((p) => key.startsWith(p) && !/^u\d+\./.test(key.slice(p.length)));
      if (matchCurrent || matchLegacy) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    /* blocked storage */
  }
}

/** Drop any pending Web Share Target payload held in the service worker. */
export function clearServiceWorkerShare(): void {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    if (navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "CLEAR_SHARE" });
      return;
    }
    navigator.serviceWorker.ready
      .then((reg) => reg.active?.postMessage({ type: "CLEAR_SHARE" }))
      .catch(() => {});
  } catch {
    /* ignore */
  }
}
