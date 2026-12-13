import { useLayoutEffect, useRef } from "react";

/** Keep keyboard readers at the first appended result, including when the last page removes “Load more”. */
export function usePagedListFocus(items: readonly unknown[]) {
  const list = useRef<HTMLUListElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const firstNew = useRef<{ index: number; preventScroll: boolean } | null>(null);

  function beforeAppend() {
    const button = more.current;
    if (!button || document.activeElement !== button) return;
    // The reader may have scrolled away from the focused button while waiting for this page.
    const { left, top, width, height } = button.getBoundingClientRect();
    const atButton = document.elementFromPoint(left + width / 2, top + height / 2);
    firstNew.current = { index: items.length, preventScroll: !button.contains(atButton) };
  }

  useLayoutEffect(() => {
    const start = firstNew.current;
    firstNew.current = null;
    if (start == null || !list.current) return;
    const row = list.current.children[Math.min(start.index, items.length - 1)];
    row?.querySelector<HTMLElement>("button:not(:disabled), a[href]")?.focus({ preventScroll: start.preventScroll });
  }, [items]);

  return { list, more, beforeAppend };
}
