import { createContext, useSyncExternalStore } from "react";
import { ownsMenuEntry } from "./components/useMobileBack";
import { spaceHash } from "./api";

/** A full-page help detour temporarily hides its originating screen. */
export const RouteVisible = createContext(true);

/** Where the one-column phone layout applies: narrow screens, and phones held sideways (touch, short).
 *  styles.css uses the same query; keep them in step. */
export const PHONE_QUERY = "(max-width: 760px), (pointer: coarse) and (max-height: 500px)";
const phoneLayout = window.matchMedia(PHONE_QUERY);
// During a viewport transition WebKit updates an existing MediaQueryList at its next change
// event. Focus and navigation handlers can run earlier, after CSS has already switched panes.
export const isPhone = () => window.matchMedia(PHONE_QUERY).matches;

// WKWebView sometimes reports the toolbar's change in height as a zoom.
// A pinch actually reduces the visible width or pans the viewport.
export function viewportZoomed() {
  const v = window.visualViewport;
  if (!v || Math.abs(v.scale - 1) < 0.01) return false;
  const root = document.documentElement;
  const inApp = root.hasAttribute("data-cv-chat") || root.hasAttribute("data-cv-iphone");
  return !(inApp && v.scale > 1 && Math.abs(v.width - window.innerWidth) < 1 && !v.offsetLeft);
}

/** Choosing the current destination should also leave a temporarily expanded sidebar. */
export function navigate(hash: string) {
  const target = spaceHash(hash);
  if (window.location.hash === target) window.dispatchEvent(new Event("convault:reselect-route"));
  else if (ownsMenuEntry()) window.location.replace(target);
  else window.location.hash = target;
}

/** Phones and tablets can pan and shrink just the visual viewport when the keyboard opens.
 *  Keep controls in that rectangle without changing the navigation mode or following pinch zoom. */
export function trackVisualViewport(root: HTMLElement) {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () => {
    const usable = viewport.height > 0 && !viewportZoomed();
    root.toggleAttribute("data-short-viewport", usable && viewport.height < 480);
    if (!usable) {
      root.style.removeProperty("--viewport-height");
      root.style.removeProperty("--viewport-top");
    } else {
      root.style.setProperty("--viewport-height", `${viewport.height}px`);
      root.style.setProperty("--viewport-top", `${viewport.offsetTop}px`);
    }
  };
  update();
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  return () => {
    root.removeAttribute("data-short-viewport");
    viewport.removeEventListener("resize", update);
    viewport.removeEventListener("scroll", update);
  };
}

// Message avatars share the same snapshot. A pointer change can change it without resizing the window.
let phoneNow = isPhone();
const listeners = new Set<() => void>();
function phoneChanged(event: MediaQueryListEvent) {
  phoneNow = event.matches;
  listeners.forEach(notify => notify());
}
phoneLayout.addEventListener("change", phoneChanged);
if (import.meta.hot) import.meta.hot.dispose(() => phoneLayout.removeEventListener("change", phoneChanged));
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => listeners.delete(notify);
};

/** Follow the same media query as CSS, including changes in the primary pointer. */
export function usePhone(): boolean {
  return useSyncExternalStore(subscribe, () => phoneNow);
}

// WKWebView's script handler lives in an isolated content world. Its DOM flag
// is the shared signal, including delayed startup and fallback to web controls.
const bridge = new MutationObserver(() => listeners.forEach(notify => notify()));
bridge.observe(document.documentElement, { attributes: true, attributeFilter: ["data-cv-ui"] });
if (import.meta.hot) import.meta.hot.dispose(() => bridge.disconnect());

export function useWebPhone(): boolean {
  return useSyncExternalStore(subscribe, () => phoneNow && document.documentElement.dataset.cvUi !== "1");
}
