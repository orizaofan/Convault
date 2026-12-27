import { useLayoutEffect, useRef } from "react";
import type { ContinueSection, WorkCache } from "../api";

interface Position {
  top: number;
  rows: { id: string; offset: number }[];
}

// Where the row rests. ListMotion may still be gliding it there.
function restingTop(row: HTMLElement) {
  return row.getBoundingClientRect().top - (parseFloat(getComputedStyle(row).translate.split(" ")[1]) || 0);
}

function capture(nav: HTMLElement): Position {
  const top = nav.scrollTop;
  const rows: Position["rows"] = [];
  if (top > 0) {
    const bounds = nav.getBoundingClientRect();
    // Skip offscreen groups without measuring every preceding row on each scroll.
    const items = nav.querySelectorAll<HTMLElement>("[data-task-id]");
    let start = 0, end = items.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (items[mid].getBoundingClientRect().bottom <= bounds.top) start = mid + 1;
      else end = mid;
    }
    for (let i = start; i < items.length; i++) {
      const row = items[i];
      const box = row.getBoundingClientRect();
      if (box.top >= bounds.bottom) break;
      rows.push({ id: row.dataset.taskId!, offset: restingTop(row) - bounds.top });
    }
  }
  return { top, rows };
}

// The sidebar is scoped to the current account and space. Keep one unfiltered
// position and one search position, including neighbours in case the first row leaves.
export function useTaskPosition(
  query: string, visible: boolean, data: ContinueSection[] | Pick<ContinueSection, "items"> | null, cache: WorkCache,
) {
  const ref = useRef<HTMLElement>(null);
  const grouped = useRef<Position>();
  const filtered = useRef<Position>();
  const saved = query ? filtered : grouped;
  useLayoutEffect(() => { filtered.current = undefined; }, [query]);

  useLayoutEffect(() => {
    const nav = ref.current;
    if (!nav || !visible || !data) return;
    function restore(el: HTMLElement) {
      if (!el.clientHeight) return;
      // Explicit page navigation was handled by the pager before this effect.
      if (el.hasAttribute("data-page-changed")) {
        el.removeAttribute("data-page-changed");
      } else {
        const old = saved.current;
        let top = old?.top ?? 0;
        if (old?.rows.length) {
          const bounds = el.getBoundingClientRect();
          for (const { id, offset } of old.rows) {
            const row = el.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`);
            if (!row) continue;
            const next = el.scrollTop + restingTop(row) - bounds.top - offset;
            // A task moving to another group should not pull the reader along.
            if (Math.abs(next - old.top) > el.clientHeight && old.rows.length > 1) continue;
            // Removing an animated translate can leave a target just below a whole
            // pixel. WebKit truncates it on write, losing a pixel on each restore.
            const pixel = Math.round(next);
            top = Math.abs(next - pixel) < 0.001 ? pixel : next;
            break;
          }
        }
        if (Math.abs(el.scrollTop - top) > 0.5) el.scrollTop = top;
      }
      saved.current = capture(el);
    }
    restore(nav);
    // Phone details hide the sidebar. Updates can arrive before it becomes measurable again.
    let width = nav.clientWidth;
    const observer = new ResizeObserver(() => {
      if (nav.clientWidth === width) return;
      width = nav.clientWidth;
      restore(nav);
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, [visible, data, cache, saved, query]);

  function onScroll() {
    const nav = ref.current;
    if (nav?.clientHeight && data && visible) saved.current = capture(nav);
  }
  return { ref, onScroll };
}
