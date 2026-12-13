import { useSyncExternalStore } from "react";
import { BASE, DESIGN_PREVIEW } from "./api";

export interface SharedPayload {
  title: string;
  text: string;
  url: string;
  files: File[];
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const installListeners = new Set<() => void>();

function notifyInstall() {
  installListeners.forEach((fn) => fn());
}

let registered = false;

/** Register `/sw.js` (Web Share Target + PWA installability, zero offline cache) and listen for install prompt. */
export function registerPwa(): void {
  if (registered || typeof window === "undefined" || DESIGN_PREVIEW) return;
  registered = true;

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    notifyInstall();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notifyInstall();
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register(`${BASE}/sw.js`, { scope: `${BASE}/` }).catch(() => {
      /* non-HTTPS local dev or restricted webview: silently skip */
    });
  }
}

export function useInstallPrompt(): { canInstall: boolean; promptInstall: () => Promise<boolean> } {
  const canInstall = useSyncExternalStore(
    (cb) => {
      installListeners.add(cb);
      return () => installListeners.delete(cb);
    },
    () => deferredPrompt !== null,
  );

  async function promptInstall(): Promise<boolean> {
    const p = deferredPrompt;
    if (!p) return false;
    deferredPrompt = null;
    notifyInstall();
    try {
      await p.prompt();
      const choice = await p.userChoice;
      return choice.outcome === "accepted";
    } catch {
      return false;
    }
  }

  return { canInstall, promptInstall };
}

async function consumeFromSw(shareId: string | null): Promise<SharedPayload | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  // Only an active worker could have received the share POST. Waiting for a future
  // registration would leave the form loading if installation is blocked or fails.
  let worker: ServiceWorker | null | undefined;
  try {
    const workers = navigator.serviceWorker;
    worker = workers.controller ?? (await workers.getRegistration())?.active;
  } catch {
    return null;
  }
  if (!worker) return null;
  return new Promise<SharedPayload | null>((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(null), 1200);
    channel.port1.onmessage = (ev) => {
      window.clearTimeout(timer);
      const s = ev.data?.share;
      if (s && (s.title || s.text || s.url || (Array.isArray(s.files) && s.files.length > 0))) {
        resolve({
          title: String(s.title ?? ""),
          text: String(s.text ?? ""),
          url: String(s.url ?? ""),
          files: Array.isArray(s.files) ? (s.files as File[]) : [],
        });
      } else {
        resolve(null);
      }
    };
    try {
      worker.postMessage({ type: "CONSUME_SHARE", shareId }, [channel.port2]);
    } catch {
      window.clearTimeout(timer);
      resolve(null);
    }
  });
}

/** Retrieve shared data from the Service Worker (`POST /share-target`) or fallback query string (`#/share?...`). */
export async function consumeSharedPayload(queryString: string): Promise<SharedPayload | null> {
  const p = new URLSearchParams(queryString.replace(/^\?/, ""));
  const swShare = await consumeFromSw(p.get("share_id"));
  if (swShare) return swShare;
  const title = (p.get("title") ?? "").trim();
  const text = (p.get("text") ?? "").trim();
  const sharedUrl = (p.get("url") ?? "").trim();
  if (!title && !text && !sharedUrl) return null;
  return { title, text, url: sharedUrl, files: [] };
}
