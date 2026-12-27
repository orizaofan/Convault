import { KeyboardEvent, ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import Icon from "./Icon";
import { tr } from "../i18n";

// One confirmation dialog and a short stack of notices for the whole app, in place of the
// browser's confirm() and alert(): same look as the rest of the interface, the safe choice focused
// for destructive actions, Escape cancels, and focus returns to where it was.

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Run on confirm while the dialog shows `busyLabel`; a thrown error is shown in the dialog,
   *  which stays open (nothing was changed), so the user can retry or cancel. */
  action?: () => Promise<void>;
  busyLabel?: string;
}

interface Notice {
  id: number;
  text: string;
  tone: "error" | "info";
}

type Open = ConfirmOptions & { resolve: (ok: boolean) => void; returnTo: HTMLElement | null; busy?: boolean; error?: string };
let dialog: Open | null = null;
let notices: Notice[] = [];
let nextId = 1;
const noticeCleanups = new Map<number, () => void>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Clear any open modal dialog and pending toast notices on sign-out / 401 so they never leak to the next user. */
export function clearDialogsAndNotices(): void {
  const prev = dialog;
  dialog = null;
  notices = [];
  for (const cleanup of noticeCleanups.values()) cleanup();
  noticeCleanups.clear();
  emit();
  prev?.resolve(false);
}

/** Resolves true when the user confirms; false on cancel, Escape or a click outside. */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  dialog?.resolve(false);
  return new Promise((resolve) => {
    dialog = { ...opts, resolve, returnTo: document.activeElement as HTMLElement | null };
    emit();
  });
}

/** A notice at the bottom of the screen; errors stay a little longer and can be closed. */
export function notify(text: string, tone: Notice["tone"] = "error", signal?: AbortSignal) {
  if (signal?.aborted) return;
  const n = { id: nextId++, text, tone };
  if (notices.length === 3) {
    const oldest = notices[0].id;
    noticeCleanups.get(oldest)?.();
    noticeCleanups.delete(oldest);
  }
  notices = [...notices.slice(-2), n];
  const close = () => dismiss(n.id);
  const timer = window.setTimeout(close, tone === "error" ? 10000 : 4000);
  signal?.addEventListener("abort", close);
  noticeCleanups.set(n.id, () => {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", close);
  });
  emit();
}

function dismiss(id: number) {
  noticeCleanups.get(id)?.();
  noticeCleanups.delete(id);
  notices = notices.filter((n) => n.id !== id);
  emit();
}

async function confirmed() {
  const d = dialog;
  if (!d || d.busy) return;
  if (!d.action) return close(true);
  dialog = { ...d, busy: true, error: undefined };
  emit();
  try {
    await d.action();
  } catch (e) {
    if (dialog?.resolve === d.resolve) {
      dialog = { ...dialog, busy: false, error: (e as Error).message };
      emit();
    }
    return;
  }
  if (dialog?.resolve === d.resolve) close(true);
}

function close(ok: boolean) {
  const d = dialog;
  if (!d || (d.busy && !ok)) return;
  dialog = null;
  emit();
  d.resolve(ok);
  requestAnimationFrame(() => d.returnTo?.isConnected && d.returnTo.focus({ preventScroll: true }));
}

export function DialogHost() {
  const d = useSyncExternalStore(subscribe, () => dialog);
  const list = useSyncExternalStore(subscribe, () => notices);
  const box = useRef<HTMLDivElement>(null);

  const opened = d?.resolve;
  useEffect(() => {
    if (!opened) return;
    box.current?.querySelector<HTMLButtonElement>(dialog?.danger ? ".dialog-cancel" : ".dialog-confirm")?.focus({ preventScroll: true });
  }, [opened]);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // a drawer or the image viewer underneath stays open
      close(false);
    } else if (e.key === "Tab") {
      const f = [...(box.current?.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea") ?? [])];
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey ? i <= 0 : i === f.length - 1) {
        e.preventDefault();
        f[e.shiftKey ? f.length - 1 : 0]?.focus();
      }
    }
  }

  return (
    <>
      {d && (
        <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close(false)}>
          <div
            ref={box}
            className={`dialog ${d.danger ? "danger" : ""}`}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="dialog-title"
            aria-describedby={d.body ? "dialog-body" : undefined}
            onKeyDown={onKey}
          >
            <h2 id="dialog-title">{d.title}</h2>
            {d.body && (
              <div id="dialog-body" className="dialog-body">
                {d.body}
              </div>
            )}
            {d.error && (
              <div className="dialog-error" role="alert">
                {d.error}
              </div>
            )}
            <div className="dialog-actions">
              <button className="btn dialog-cancel" onClick={() => close(false)} disabled={d.busy}>
                {d.cancelLabel ?? tr("取消")}
              </button>
              <button className={`btn dialog-confirm ${d.danger ? "danger-solid" : "primary"}`} onClick={confirmed} disabled={d.busy}>
                {d.busy ? d.busyLabel ?? tr("处理中…") : d.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="notices" aria-live="polite">
        {list.map((n) => (
          <div key={n.id} className={`notice-toast ${n.tone}`} role={n.tone === "error" ? "alert" : "status"}>
            {n.tone === "error" && <Icon name="alert" size={16} />}
            <span>{n.text}</span>
            <button className="icon-btn" onClick={() => dismiss(n.id)} aria-label={tr("关闭提示")}>
              <Icon name="close" size={14} />
            </button>
          </div>
        ))}
      </div>
    </>
  );
}
