import { createContext, ReactNode, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError, ContinueSection, WorkPhase, WorkRead, WorkSummary } from "../api";
import { useLatestRefresh } from "../useLatestRefresh";
import { scopedPrefix } from "../storageScope";
import { tr } from "../i18n";

interface Snapshot {
  sections: ContinueSection[];
  attention: number;
  membership?: string[];
}
type Group = ContinueSection["key"];
type Tasks = {
  sections: ContinueSection[] | null;
  attention: number;
  failed: boolean;
  refresh: () => void;
  markSeen: (item: WorkSummary) => void;
  showNotice: (item: WorkSummary) => boolean;
  dismissResults: (items: WorkSummary[]) => void;
  changePage: (key: Group, page: number) => void;
  answer?: (item: WorkSummary) => void;
};
const TasksContext = createContext<Tasks | null>(null);

export function useContinueTasks() {
  const tasks = useContext(TasksContext);
  if (!tasks) throw new Error("Missing task provider");
  return tasks;
}

// Mounted inside the user/space key. The sidebar drives event, navigation and fallback
// refreshes even when hidden. The home view and palette consume exactly the same read.
export function ContinueTasks({ children, onLoaded, answer }: {
  children: ReactNode; onLoaded: WorkRead; answer?: Tasks["answer"];
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const pages = useRef<Partial<Record<Group, number>>>({});
  const generation = useRef(0);
  const run = useLatestRefresh();
  useLayoutEffect(() => () => { generation.current++; }, []);
  const refresh = useCallback(() => {
    const epoch = generation.current;
    void run(async () => {
      if (epoch !== generation.current) return;
      const requestedAt = performance.now();
      const query = new URLSearchParams();
      for (const [key, page] of Object.entries(pages.current)) {
        if (page > 1) query.set(key, String(page));
      }
      try {
        // Bound a stalled read so it cannot hold all later refreshes and page changes.
        const data = await api<Snapshot>("GET", "/api/work-items/continue" + (query.size ? "?" + query : ""),
          undefined, { timeoutMs: 15000 });
        if (epoch !== generation.current) return;
        // If activity shrank a section the server may have clamped the requested page.
        pages.current = Object.fromEntries(data.sections.map(s => [s.key, s.page ?? 1]));
        setSnapshot(data);
        setFailed(false);
        onLoaded(data.sections.flatMap(s => s.items), requestedAt, "continue", data.membership);
      } catch (error) {
        if (epoch !== generation.current) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          setSnapshot(null);
          pages.current = {};
          onLoaded([], requestedAt, "continue");
        }
        setFailed(true);
      }
    });
  }, [run, onLoaded]);
  // A visit dismisses only the conversation check in this tab. Folded or offscreen
  // deliveries remain in the task inbox until the user actually opens them.
  const visitKey = scopedPrefix("convault.visits.");
  const [visited, setVisited] = useState(() => {
    try { return new Set<string>(JSON.parse(sessionStorage.getItem(visitKey) ?? "[]")); }
    catch { return new Set<string>(); }
  });
  const showNotice = (w: WorkSummary) => w.phase?.code !== "result_new" ||
    !w.latest_result_message_id || !visited.has(w.latest_result_message_id);
  const dismissResults = useCallback((items: WorkSummary[]) => {
    const ids = items.flatMap(w => w.phase?.code === "result_new" && w.latest_result_message_id ? [w.latest_result_message_id] : []);
    if (!ids.length) return;
    setVisited(prev => ids.every(id => prev.has(id)) ? prev : new Set([...prev, ...ids].slice(-500)));
  }, []);
  useLayoutEffect(() => {
    if (!visited.size) return;
    try { sessionStorage.setItem(visitKey, JSON.stringify([...visited])); } catch { /* Storage unavailable. */ }
  }, [visited, visitKey]);

  // A chat message and the inspector can show the same delivery at the same time.
  // Share only in-flight requests, scoped to this account and workspace.
  const pending = useRef(new Set<string>());
  const markSeen = useCallback((item: WorkSummary) => {
    const result = item.latest_result_message_id;
    const requests = pending.current;
    if (!result || !item.phase?.new_result || requests.has(result)) return;
    requests.add(result);
    const requestedAt = performance.now();
    const epoch = generation.current;
    api<{ phase: WorkPhase }>("POST", `/api/work-items/${item.work_item_id}/seen`, { result_message_id: result })
      .then(({ phase }) => {
        if (generation.current !== epoch || !phase || phase.new_result) return;
        onLoaded([{ ...item, phase }], requestedAt);
        refresh();
      })
      .catch(() => { /* Leave the result unread until the next visible read. */ })
      .finally(() => requests.delete(result));
  }, [onLoaded, refresh]);
  function changePage(key: Group, page: number) {
    pages.current[key] = page;
    generation.current++;
    refresh();
  }
  return <TasksContext.Provider value={{
    sections: snapshot?.sections ?? null, attention: answer ? snapshot?.attention ?? 0 : 0,
    failed, refresh, markSeen, showNotice, dismissResults, changePage, answer,
  }}>{children}</TasksContext.Provider>;
}

export function TaskPages({ section }: { section: ContinueSection }) {
  const { changePage } = useContinueTasks();
  return <TaskPager {...section} onPage={page => changePage(section.key, page)} />;
}

export function TaskPager({ total, page_size, page = 1, onPage }: Pick<ContinueSection, "total" | "page_size" | "page"> & {
  onPage: (page: number) => void;
}) {
  const pager = useRef<HTMLDivElement>(null);
  const requested = useRef<number>();
  useLayoutEffect(() => {
    const target = requested.current;
    requested.current = undefined;
    if (target !== page) return;
    const list = pager.current?.closest<HTMLElement>(".work-list, .return-view");
    const group = pager.current?.closest("section") ?? list;
    const first = group?.querySelector<HTMLElement>(".work-item-row");
    if (!list?.clientHeight || !group || !first) return;
    const start = group === list ? 0 : list.scrollTop + group.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop = Math.max(0, start);
    if (list.classList.contains("work-list")) list.dataset.pageChanged = "";
    if (pager.current?.contains(document.activeElement) || document.activeElement === document.body) {
      first.focus({ preventScroll: true });
    }
  }, [page]);
  if (!total || !page_size || total <= page_size) return null;
  const last = Math.ceil(total / page_size);
  const go = (next: number) => {
    requested.current = next;
    onPage(next);
  };
  return <div ref={pager} className="task-pages">
    <button className="btn small" disabled={page <= 1} onClick={() => go(page - 1)}>{tr("上一页")}</button>
    <span aria-live="polite">{page} / {last}</span>
    <button className="btn small" disabled={page >= last} onClick={() => go(page + 1)}>{tr("下一页")}</button>
  </div>;
}
