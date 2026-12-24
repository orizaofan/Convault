import { useEffect, useRef } from "react";

let layerId = 0;
let menuLayer: number | null = null;

// A menu destination replaces the temporary entry instead of leaving a
// second copy of the source page behind it. Other overlays keep their history.
export function ownsMenuEntry() {
  return menuLayer !== null && history.state?.cvLayer === menuLayer;
}

// One entry per overlay, independent of the file shown or the current callbacks.
// Only pop an entry we still own. Navigation to another route takes precedence.
export function useMobileBack(enabled: boolean, onBack: () => void, menu = false) {
  const handler = useRef(onBack);
  handler.current = onBack;
  useEffect(() => {
    if (!enabled) return;
    const url = location.href;
    const id = ++layerId;
    let live = true;
    let pushed = false;
    const pop = () => {
      if (!pushed || location.href !== url || history.state?.cvLayer === id) return;
      pushed = false;
      handler.current();
    };
    // React StrictMode mounts and disposes a probe before the first microtask.
    queueMicrotask(() => {
      if (!live || location.href !== url) return;
      try {
        history.pushState({ ...history.state, cvLayer: id }, "", url);
        pushed = true;
        if (menu) menuLayer = id;
        window.addEventListener("popstate", pop);
      } catch { /* Embedded browsers may disallow history changes. */ }
    });
    return () => {
      live = false;
      if (menuLayer === id) menuLayer = null;
      window.removeEventListener("popstate", pop);
      if (pushed && location.href === url && history.state?.cvLayer === id) history.back();
    };
  }, [enabled, menu]);
}
