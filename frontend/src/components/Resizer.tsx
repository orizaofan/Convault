import { KeyboardEvent, PointerEvent, useCallback, useEffect, useState } from "react";
import { tr } from "../i18n";

/** A pane width remembered in this browser only (localStorage), exposed as a CSS variable on :root.
 *  `limits()` is re-evaluated on window resize, so a remembered width is clamped when the window
 *  becomes smaller. Phones (≤ 760 px) ignore it: their panels are full screen. */
export function usePaneWidth(name: string, limits: () => { min: number; max: number; def: number }) {
  const key = `convault.width.${name}`;
  const read = () => {
    try {
      const v = Number(localStorage.getItem(key));
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  };
  const [saved, setSaved] = useState<number | null>(read);
  const [, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((t) => t + 1);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const { min, max, def } = limits();
  const width = Math.round(Math.min(Math.max(saved ?? def, min), Math.max(min, max)));
  useEffect(() => {
    document.documentElement.style.setProperty(`--${name}-w`, `${width}px`);
  }, [name, width]);
  const set = useCallback(
    (w: number | null) => {
      setSaved(w);
      try {
        if (w == null) localStorage.removeItem(key);
        else localStorage.setItem(key, String(Math.round(w)));
      } catch {
        /* per-device convenience only */
      }
    },
    [key],
  );
  return { width, min, max: Math.max(min, max), def, set };
}

/** The draggable, keyboard-operable boundary of a pane. `edge` is the side of the pane it sits on. */
export function Resizer({ pane, label, edge }: { pane: ReturnType<typeof usePaneWidth>; label: string; edge: "right" | "left" }) {
  const [dragging, setDragging] = useState(false);
  const dir = edge === "right" ? 1 : -1;
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = pane.width;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    document.body.classList.add("resizing");
    const move = (ev: globalThis.PointerEvent) => pane.set(Math.min(pane.max, Math.max(pane.min, startW + dir * (ev.clientX - startX))));
    const up = () => {
      setDragging(false);
      document.body.classList.remove("resizing");
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const stepPx = e.shiftKey ? 64 : 16;
    const grow = edge === "right" ? "ArrowRight" : "ArrowLeft";
    const shrink = edge === "right" ? "ArrowLeft" : "ArrowRight";
    let next: number | null | undefined;
    if (e.key === grow) next = pane.width + stepPx;
    else if (e.key === shrink) next = pane.width - stepPx;
    else if (e.key === "Home") next = pane.min;
    else if (e.key === "End") next = pane.max;
    else if (e.key === "Enter" || e.key === " ") next = null; // back to the default
    else return;
    e.preventDefault();
    pane.set(next == null ? null : Math.min(pane.max, Math.max(pane.min, next)));
  }
  return (
    <div
      className={`resizer ${edge}${dragging ? " dragging" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      aria-valuenow={pane.width}
      tabIndex={0}
      title={tr("{label}：拖动调整宽度，双击或按 Enter 恢复默认", { label })}
      onPointerDown={down}
      onDoubleClick={() => pane.set(null)}
      onKeyDown={key}
    />
  );
}
