import { useLayoutEffect, useRef, type TouchEvent as ReactTouch } from "react";
import { isPhone, viewportZoomed } from "./layout";

type Swipe = {
  direction: "left" | "right" | "down" | "horizontal";
  threshold: number;
  travel: number;
  accept?: (origin: Element) => boolean;
  commit: (sign: number) => void;
};

const selected = () => !!window.getSelection()?.toString();

// Only a single, active contact installs listeners. No document-wide scroll
// interception while idle. A gesture belongs to its starting row until release.
export function usePhoneSwipe(key: string, options: Swipe | null) {
  const cancel = useRef<(() => void) | null>(null);
  const enabled = options !== null;
  useLayoutEffect(() => () => cancel.current?.(), [key, enabled, options?.direction]);

  if (!options) return undefined;
  const swipe = options;
  return (event: ReactTouch<HTMLElement>) => {
    cancel.current?.();
    if (!isPhone() || event.touches.length !== 1 || viewportZoomed() || selected()) return;
    const root = event.currentTarget;
    const origin = event.target;
    if (!(origin instanceof Element) || !root.contains(origin)) return; // portals own their gestures
    const { clientX: x, clientY: y, identifier } = event.touches[0];
    if (x < 28 || x > window.innerWidth - 28 || (swipe.accept && !swipe.accept(origin))) return;

    const vertical = swipe.direction === "down";
    const started = event.timeStamp;
    const width = window.innerWidth;
    // A previous quote may still be opening the keyboard. Only keep
    // message swipes if the layout width and zoom are unchanged.
    function resized() {
      if (vertical || !root.hasAttribute("data-quote-swipe") ||
          window.innerWidth !== width || !isPhone() || viewportZoomed()) stop();
    }
    let locked = false;
    let signed = 0;

    const stop = () => {
      root.removeEventListener("touchmove", move);
      window.removeEventListener("touchstart", another, true);
      window.removeEventListener("touchend", end, true);
      window.removeEventListener("touchcancel", stop, true);
      window.removeEventListener("blur", stop);
      window.removeEventListener("resize", resized);
      window.removeEventListener("hashchange", stop);
      document.removeEventListener("visibilitychange", stop);
      delete root.dataset.drag;
      root.style.removeProperty("--drag");
      root.style.removeProperty("--drag-y");
      cancel.current = null;
    };
    const another = (e: TouchEvent) => { if (e.touches.length > 1) stop(); };
    const track = (t: Touch, time: number) => {
      if (viewportZoomed() || selected() || t.identifier !== identifier) return false;
      const dx = t.clientX - x, dy = t.clientY - y;
      const delta = vertical ? dy : dx;
      const cross = Math.abs(vertical ? dx : dy);
      if (!locked) {
        if (time - started > 350) return false; // long press / text selection
        if (Math.max(cross, Math.abs(delta)) < 10) return true;
        if (Math.abs(delta) < 1.6 * cross) return false;
        if (swipe.direction !== "horizontal" && (swipe.direction === "left" ? delta > 0 : delta < 0)) return false;
        locked = true;
        root.style.setProperty("--drag-y", Math.round(y - root.getBoundingClientRect().top) + "px");
      }
      if (cross > Math.max(32, Math.abs(delta) * 0.85)) return false;
      signed = swipe.direction === "horizontal" ? delta :
        swipe.direction === "left" ? Math.min(delta, 0) : Math.max(delta, 0);
      return true;
    };
    function move(e: TouchEvent) {
      if (e.touches.length !== 1 || !track(e.touches[0], e.timeStamp)) return stop();
      if (!locked) return;
      if (e.cancelable) e.preventDefault();
      const distance = Math.abs(signed);
      const pixels = Math.min(swipe.travel, distance);
      root.style.setProperty("--drag", Math.round(Math.sign(signed) * pixels) + "px");
      root.dataset.drag = distance >= swipe.threshold ? "ready" : "tracking";
    }
    function end(e: TouchEvent) {
      const fire = locked && e.touches.length === 0 && e.changedTouches.length === 1 &&
        track(e.changedTouches[0], e.timeStamp) && Math.abs(signed) >= swipe.threshold;
      if (locked && e.cancelable) e.preventDefault(); // no synthetic tap after dragging
      stop();
      if (fire) swipe.commit(Math.sign(signed));
    }
    cancel.current = stop;
    root.addEventListener("touchmove", move, { passive: false });
    window.addEventListener("touchstart", another, { capture: true, passive: true });
    window.addEventListener("touchend", end, { capture: true, passive: false });
    window.addEventListener("touchcancel", stop, true);
    window.addEventListener("blur", stop);
    window.addEventListener("resize", resized);
    window.addEventListener("hashchange", stop);
    document.addEventListener("visibilitychange", stop);
  };
}
