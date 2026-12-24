import { useLayoutEffect, useRef } from "react";
import { getStorageUserId, scopedPrefix } from "./storageScope";

// Keep only a message anchor on this device. No content or scroll events go to the server.
type Anchor = { atBottom: true } | { atBottom: false; seq: number; messageId: string; offset: number };
const positions = new Map<string, Anchor>();
export function clearReadingPositions() { positions.clear(); }

export function useReadingPosition(conversationId: string) {
  const key = scopedPrefix("convault.reading.") + conversationId;
  const user = getStorageUserId();
  const timer = useRef<number>();
  function flush() {
    if (timer.current === undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    const anchor = positions.get(key);
    if (!anchor || user === null || user !== getStorageUserId()) return;
    try {
      if (anchor.atBottom) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(anchor));
    } catch { /* Keep the tab's in-memory anchor when storage is unavailable. */ }
  }
  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hide);
    return () => {
      flush();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [key]);
  function remember(anchor: Anchor) {
    if (anchor.atBottom && positions.get(key)?.atBottom) return;
    positions.set(key, anchor);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 300);
  }
  function restore(): Anchor | undefined {
    if (positions.has(key)) return positions.get(key);
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? "null");
      if (v?.atBottom === false && Number.isSafeInteger(v.seq) && v.seq > 0 &&
          typeof v.messageId === "string" && Number.isFinite(v.offset)) return v;
    } catch { /* Ignore an unreadable position. */ }
  }
  return { remember, restore };
}
