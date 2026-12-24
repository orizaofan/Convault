// A receipt belongs to the version actually visible, even when a newer round
// arrives while the inspector is open. The caller owns the version snapshot.
export function observeResults(root: HTMLElement, targets: HTMLElement[], onRead: (target: HTMLElement) => void) {
  const timers = new Map<Element, number>();
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      clearTimeout(timers.get(target));
      if (!isIntersecting || document.hidden) continue;
      timers.set(target, window.setTimeout(() => {
        if (document.hidden || !root.contains(target)) return;
        const rect = target.getBoundingClientRect();
        const bounds = root.getBoundingClientRect();
        const top = Math.max(rect.top, bounds.top, 0);
        const bottom = Math.min(rect.bottom, bounds.bottom, innerHeight);
        if (bottom - top < Math.min(16, rect.height) ||
            !target.contains(document.elementFromPoint(rect.left + rect.width / 2, (top + bottom) / 2))) return;
        onRead(target as HTMLElement);
      }, 350));
    }
  }, { root, rootMargin: "-16px 0px" });
  const reset = () => {
    observer.disconnect();
    timers.forEach(id => clearTimeout(id));
    timers.clear();
  };
  const observe = () => {
    reset();
    if (!document.hidden) targets.forEach(node => observer.observe(node));
  };
  observe();
  document.addEventListener("visibilitychange", observe);
  return () => {
    document.removeEventListener("visibilitychange", observe);
    reset();
  };
}
