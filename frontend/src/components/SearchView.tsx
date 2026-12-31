import { CollectHit, useCollection } from "./Collection";
import { useContext, FormEvent, KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { BEFORE_HELP } from "../help/bus";
import { api, Conversation, getActiveSpaceId, SearchPage, SearchResult, SearchType, spaceHash, url } from "../api";
import { formatBytes, formatDateTime } from "../format";
import Icon from "./Icon";
import { Character } from "../characters/Character";
import BreakableName from "./BreakableName";
import { HelpButton } from "./FeatureHelp";
import { RouteVisible } from "../layout";
import { usePagedListFocus } from "./usePagedListFocus";
import FileViewer from "./FileViewer";
import ConclusionHit, { type SourcePosition } from "./ConclusionHit";
import { subscribeEvents } from "../events";
import { localizeServerText, tr, tk, localized } from "../i18n";
import { registerSearchCacheClear } from "../uiState";
import { getStorageUserId } from "../storageScope";

const TYPE_LABEL: Record<SearchType, string> = localized({
  message: tk("消息"),
  content: tk("文件内容"),
  attachment: tk("附件"),
  conversation: tk("会话名称"),
  description: tk("会话说明"),
});
const ALL_TYPES: SearchType[] = ["message", "content", "attachment", "conversation", "description"];

/** Where in the file: only what the server reported (PDF pages); nothing is guessed. */
function contentWhere(r: SearchResult): string {
  const parts: string[] = [];
  if (r.page) {
    const more = (r.matching_pages ?? []).filter((p) => p !== r.page);
    parts.push(tr("第 {page} 页", { page: r.page }));
    if (more.length > 5) parts.push(tr("另有 {n} 页也匹配", { n: more.length }));
    else if (more.length) parts.push(tr("另有第 {pages} 页也匹配", { pages: more.join(tr("、")), n: more.length }));
  }
  if (r.method === "ocr") parts.push(tr("图片文字识别结果，可能有误"));
  return parts.join(" · ");
}
const PAGE = 20;

/** Put one page's results of the same conversation together, in the order the conversations first matched.
 *  A page that starts with the conversation the last one ended on carries on under the same name; rows
 *  already on screen never move. */
function groupPage(page: SearchResult[], last?: string): SearchResult[] {
  const groups = new Map<string, SearchResult[]>();
  if (last && page.some(r => r.conversation_id === last)) groups.set(last, []);
  for (const r of page) {
    const group = groups.get(r.conversation_id);
    if (group) group.push(r);
    else groups.set(r.conversation_id, [r]);
  }
  return [...groups.values()].flat();
}

interface Params {
  q: string;
  c: string; // "" = all accessible conversations
  types: SearchType[]; // [] = all
  from: string; // YYYY-MM-DD, local day
  to: string;
  arch: boolean;
  adopted: boolean;
  current: boolean;
}

function parseParams(qs: string): Params {
  const p = new URLSearchParams(qs.replace(/^\?/, ""));
  return {
    q: p.get("q") ?? "",
    c: p.get("c") ?? "",
    types: (p.get("types") ?? "").split(",").filter((t): t is SearchType => (ALL_TYPES as string[]).includes(t)),
    from: p.get("from") ?? "",
    to: p.get("to") ?? "",
    arch: p.get("arch") === "1",
    adopted: p.get("adopted") === "1" || p.get("current") === "1",
    current: p.get("current") === "1",
  };
}

function toQuery(p: Params): string {
  const out = new URLSearchParams();
  if (p.q) out.set("q", p.q);
  if (p.c) out.set("c", p.c);
  if (p.types.length) out.set("types", ALL_TYPES.filter((t) => p.types.includes(t)).join(","));
  if (p.from) out.set("from", p.from);
  if (p.to) out.set("to", p.to);
  if (p.arch) out.set("arch", "1");
  if (p.current) out.set("current", "1");
  else if (p.adopted) out.set("adopted", "1");
  return out.toString();
}

/** Local calendar days -> explicit instants, so the filter means the user's own days. */
function localDay(d: string, next = false): string {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(y, m - 1, day + (next ? 1 : 0)).toISOString();
}

function resultKey(r: SearchResult) {
  return `${r.type}:${r.attachment_id ?? r.message_id ?? r.conversation_id}`;
}

export function resultHref(r: SearchResult): string {
  const c = `#/c/${r.conversation_id}`;
  if (r.type === "message") return spaceHash(`${c}/m/${r.message_seq}`);
  if (r.type === "attachment" || r.type === "content") return spaceHash(`${c}/m/${r.message_seq}/a/${r.attachment_id}`);
  if (r.type === "description") return spaceHash(`${c}/description`);
  return spaceHash(c);
}

// Recent result lists by query string, so returning from a result shows the same list, pages,
// scroll position and focus (the result that was opened). Only this browser tab holds it; every
// new search asks the server again.
interface Cached {
  items: SearchResult[];
  next: string | null;
  scroll: number;
  expanded?: string;
  source?: SourcePosition;
  opened?: string; // distinct matches can share a destination, e.g. file name and file contents
}
const cache = new Map<string, Cached>();
registerSearchCacheClear(() => cache.clear());
function remember(key: string, v: Cached) {
  cache.delete(key);
  cache.set(key, v);
  while (cache.size > 20) cache.delete(cache.keys().next().value as string);
}

export default function SearchView({ query, conversations, readOnly = false }: { query: string; conversations: Conversation[]; readOnly?: boolean }) {
  const [params, setParams] = useState<Params>(() => parseParams(query));
  // Coming back to a remembered list (Back from a result): render it in the first paint, so the
  // scroll position and focus can be restored before anything else happens.
  const cacheKeyFor = (k: string) => {
    const uid = getStorageUserId();
    const sid = getActiveSpaceId();
    const scope = `u${uid ?? "anon"}:s${sid ?? "p"}`;
    return `${scope}:${k}`;
  };
  const fromLibrary = !!history.state?.cvFromLibrary;
  const collection = useCollection();
  const routeVisible = useContext(RouteVisible);
  const [restored] = useState(() => (params.q.trim() ? cache.get(cacheKeyFor(toQuery(params))) ?? null : null));
  // On Back, revalidate the result once before reading its evidence. Otherwise
  // the cached card and its replacement both start the same detail request.
  const [checkingReturn, setCheckingReturn] = useState(!!restored?.expanded);
  const [draft, setDraft] = useState(params.q);
  const [items, setItems] = useState<SearchResult[]>(restored?.items ?? []);
  const [next, setNext] = useState<string | null>(restored?.next ?? null);
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">(restored ? "done" : "idle");
  const [error, setError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [incomplete, setIncomplete] = useState("");
  const [scopeTitle, setScopeTitle] = useState("");
  const [composed, setComposed] = useState(0); // bumped when an IME composition ends
  const [scopeConv, setScopeConv] = useState(params.c); // stays selectable after switching to 全部会话
  const reqId = useRef(0);
  const composing = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const list = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const key = toQuery(params);
  const paging = usePagedListFocus(items);
  // The results scroll inside their own box on wide screens; on a phone or a short window the
  // whole page scrolls (see styles.css), so read and restore whichever one actually scrolls.
  const scroller = () => (view.current && getComputedStyle(view.current).overflowY === "auto" ? view.current : list.current);
  const scrollTo = (top: number) => {
    const el = scroller();
    if (el) el.scrollTop = top;
  };
  const resultsTop = () => (scroller() === view.current && list.current ? Math.min(view.current!.scrollTop, list.current.offsetTop) : 0);

  // Another link to #/search?… while this page is open (e.g. from the sidebar).
  useEffect(() => {
    const p = parseParams(query);
    if (toQuery(p) !== key) {
      setParams(p);
      setDraft(p.q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  // Keep the URL in step (no history entry per keystroke), so Back from a result returns here.
  useLayoutEffect(() => {
    if (!routeVisible) return;
    const h = spaceHash("#/search" + (key ? "?" + key : ""));
    if (window.location.hash !== h) history.replaceState(history.state, "", h);
  }, [key, routeVisible]);

  useEffect(() => {
    if (params.c) setScopeConv(params.c);
  }, [params.c]);

  useEffect(() => {
    if (!scopeConv) return setScopeTitle("");
    const known = conversations.find((c) => c.id === scopeConv);
    if (known) return setScopeTitle(known.title);
    api<Conversation>("GET", `/api/conversations/${scopeConv}`)
      .then((c) => setScopeTitle(c.title))
      .catch(() => setScopeTitle(scopeConv));
  }, [scopeConv, conversations]);

  useEffect(() => () => { reqId.current++; }, []);

  async function run(cursor: string | null, refresh = false) {
    const id = ++reqId.current;
    const uid = getStorageUserId();
    const spaceId = getActiveSpaceId();
    const current = () => id === reqId.current && uid != null && getStorageUserId() === uid && getActiveSpaceId() === spaceId;
    const previousCount = refresh ? cache.get(cacheKeyFor(key))?.items.length ?? 0 : 0;
    const sp = new URLSearchParams({ q: params.q, limit: String(Math.max(PAGE, Math.min(50, previousCount))) });
    if (params.c) sp.set("conversation_id", params.c);
    if (params.current) sp.set("current_only", "true");
    else if (params.adopted) sp.set("adopted_only", "true");
    else if (params.types.length) sp.set("types", params.types.join(","));
    if (params.from) sp.set("date_from", localDay(params.from));
    if (params.to) sp.set("date_to", localDay(params.to, true));
    if (params.arch) sp.set("include_archived", "true");
    if (cursor) sp.set("cursor", cursor);
    setLoadingMore(!!cursor);
    if (!cursor && !refresh) setStatus("loading");
    setError("");
    try {
      // Revalidate the pages the reader had loaded, not just page one.
      const merged = cursor ? [...items] : [];
      let r: SearchPage;
      do {
        r = await api<SearchPage>("GET", `/api/search?${sp}`, undefined, { spaceId });
        if (!current()) return;
        merged.push(...groupPage(r.items, merged[merged.length - 1]?.conversation_id));
        if (!r.next_cursor || !r.items.length) break;
        sp.set("cursor", r.next_cursor);
        sp.set("limit", String(Math.max(1, Math.min(50, previousCount - merged.length))));
      } while (merged.length < previousCount);
      if (cursor) paging.beforeAppend();
      setItems(merged);
      setNext(r.next_cursor);
      setIncomplete(r.incomplete?.message ?? "");
      setStatus("done");
      remember(cacheKeyFor(key), { ...(refresh ? cache.get(cacheKeyFor(key)) : {}), items: merged,
        next: r.next_cursor, scroll: cursor || refresh ? scroller()?.scrollTop ?? 0 : resultsTop() });
      if (!cursor && !refresh) scrollTo(resultsTop());
    } catch (e) {
      if (!current()) return;
      if (refresh) {
        setItems([]);
        cache.delete(cacheKeyFor(key));
      }
      setError((e as Error).message);
      setStatus("error");
    } finally {
      if (id === reqId.current) {
        setLoadingMore(false);
        setCheckingReturn(false);
      }
    }
  }

  // First paint of a remembered list: same scroll position, focus on the result that was opened.
  useLayoutEffect(() => {
    if (!restored) return;
    scrollTo(restored.scroll);
    const opened = restored.opened && list.current?.querySelector<HTMLAnchorElement>(`a[data-result-key="${CSS.escape(restored.opened)}"]`);
    if (opened) opened.focus({ preventScroll: true });
    else document.querySelector<HTMLInputElement>(".search-input")?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const firstKey = useRef(restored ? key : null);
  useEffect(() => {
    if (firstKey.current === key) {
      if (params.adopted || restored?.items.some(i => i.conclusion)) void run(null, true);
      return;
    }
    firstKey.current = null;
    if (!params.q.trim()) {
      reqId.current++;
      setItems([]);
      setNext(null);
      setStatus("idle");
      setLoadingMore(false);
      return;
    }
    const hit = cache.get(cacheKeyFor(key));
    if (hit) {
      reqId.current++;
      setItems(hit.items);
      setNext(hit.next);
      setStatus("done");
      setLoadingMore(false);
      requestAnimationFrame(() => scrollTo(hit.scroll));
      if (params.adopted || hit.items.some(i => i.conclusion)) void run(null, true);
      return;
    }
    run(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (!routeVisible || status !== "done" || loadingMore || !params.q.trim() || !(params.adopted || items.some(r => r.conclusion))) return;
    let timer: number | undefined;
    const unsubscribe = subscribeEvents(ev => {
      if (params.c && ev.conversation_id && params.c !== ev.conversation_id) return;
      if (ev.conversation_id && ev.action !== "confirmed" && !items.some(r => r.conversation_id === ev.conversation_id)) return;
      if (!(ev.kind === "work" && ["confirmed", "completed", "failed", "cancelled", "continued", "follow_up", "reviewer_changed"].includes(ev.action ?? "")) &&
          !(ev.kind === "message" && ["edited", "deleted"].includes(ev.action ?? "")) &&
          !(ev.kind === "conversation" && ["archived", "deleted"].includes(ev.action ?? ""))) return;
      if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; void run(null, true); }, 350);
    });
    return () => { window.clearTimeout(timer); unsubscribe(); };
  }, [key, items, routeVisible, status, loadingMore]);

  // Typing: search shortly after the user pauses, never in the middle of an IME composition.
  useEffect(() => {
    if (!routeVisible || composing.current || draft === params.q) return;
    const t = setTimeout(() => commit(), 350);
    // Commit the pending query on the source entry, before help snapshots this URL.
    const beforeHelp = () => flushSync(commit);
    window.addEventListener(BEFORE_HELP, beforeHelp);
    return () => {
      clearTimeout(t);
      window.removeEventListener(BEFORE_HELP, beforeHelp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, params.q, composed, routeVisible]);

  function commit() {
    if (composing.current) return;
    const q = draftRef.current.trim() ? draftRef.current : "";
    setParams((p) => (p.q === q ? p : { ...p, q }));
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (params.q === draftRef.current && draftRef.current.trim()) {
      cache.delete(cacheKeyFor(key)); // Enter on the same query: ask the server again
      run(null);
    } else commit();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || composing.current) {
      if (e.key === "Enter") e.preventDefault();
      return;
    }
    // ↓ at the end of the text is a shortcut for 跳到搜索结果.
    if (e.key === "ArrowDown" && e.currentTarget.selectionStart === e.currentTarget.value.length && items.length && status === "done") {
      e.preventDefault();
      jumpToResults();
    }
  }

  // 跳到搜索结果: straight from the box to the first result, past the filters. Results never take
  // the focus by themselves, so typing (and choosing an IME candidate) continues while they update.
  function jumpToResults() {
    const first = list.current?.querySelector<HTMLAnchorElement>(".result-list a.result");
    if (!first) return;
    first.focus({ preventScroll: true });
    first.scrollIntoView({ block: "nearest" });
  }

  const set = (patch: Partial<Params>) => {
    // Apply the filter to what the reader just typed, even within the 350 ms
    // pause. React batches both updates. commit() respects IME composition.
    commit();
    setParams(p => ({ ...p, ...patch }));
  };
  // On a phone the filters fold behind one button that says how many are set.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [viewing, setViewing] = useState<{ id: string; page?: number } | null>(null); // a text or PDF file opened from a result
  const isPdfResult = (r: SearchResult) => !!r.attachment_id && (r.page != null || /\.pdf$/i.test(r.filename ?? ""));
  const isPreviewableResult = (r: SearchResult) =>
    !!r.attachment_id &&
    (Boolean(r.text_preview) ||
      Boolean(r.previewable_image) ||
      isPdfResult(r) ||
      /\.(docx|xlsx|pptx|zip|mp3|m4a|wav|ogg|flac|aac|mp4|webm|mov)$/i.test(r.filename ?? ""));
  const activeFilters = (params.c ? 1 : 0) + (!params.adopted && params.types.length ? 1 : 0) + (params.from || params.to ? 1 : 0) + (params.arch && !params.c ? 1 : 0);
  const toggleType = (t: SearchType) => set({ types: params.types.includes(t) ? params.types.filter((x) => x !== t) : [...params.types, t] });

  return (
    <div
      className="search-view" data-phone-part="search"
      ref={view}
      onScroll={(e) => {
        const hit = cache.get(cacheKeyFor(key));
        if (hit && e.target === view.current && scroller() === view.current) hit.scroll = e.currentTarget.scrollTop;
      }}
    >
      <header className="conv-header">
        {fromLibrary ? <button className="btn small" onClick={() => history.back()}>{tr("返回文件库")}</button> :
        <a className="mobile-back icon-btn" data-phone-part="search-back" href={spaceHash(scopeConv ? `#/c/${scopeConv}` : "#/")} aria-label={tr("返回")}>
          <Icon name="back" size={20} />
        </a>}
        <div className="title-wrap">
          <div className="row">
            <h2>{tr("搜索")}</h2>
            <HelpButton topic="search" />
          </div>
        </div>
        {collection && !collection.active && items.some(r => r.message_id) &&
          <button className="btn small ghost" onClick={collection.start}>{tr("选材料")}</button>}
        {scopeConv && (
          <a className="btn small ghost" href={spaceHash(`#/c/${scopeConv}`)}>{tr("返回会话")}</a>
        )}
      </header>
      <form className="search-form" onSubmit={submit} role="search">
        <div className="search-row">
          <div className="input-icon search-box">
          <Icon name="search" size={18} />
          <input
            className="search-input" data-phone-part="search-input"
            type="search"
            autoFocus={!restored}
            value={draft}
            maxLength={200}
            placeholder={tr("搜索关键词")}
            aria-label={tr("搜索关键词")}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={(e) => {
              composing.current = false;
              setDraft(e.currentTarget.value);
              setComposed((n) => n + 1);
            }}
          />
          </div>
          <button
            type="button"
            className="btn small jump-results"
            onClick={jumpToResults}
            disabled={status !== "done" || items.length === 0}
            aria-keyshortcuts="ArrowDown"
            title={tr("把焦点移到第一条结果（也可在搜索框中按 ↓），按 Enter 打开")}
          >{tr("跳到搜索结果")}</button>
          <button type="button" className={`chip adoption-toggle${params.adopted ? " active" : ""}`}
            aria-pressed={params.adopted} onClick={() => set({ adopted: !params.adopted, current: false })}>{tr("采用记录")}</button>
          {params.adopted && <button type="button" className={`chip adoption-toggle${params.current ? " active" : ""}`}
            aria-pressed={params.current} onClick={() => set({ current: !params.current })}>{tr("仅看当前生效")}</button>}
          <button type="button" className="btn small filters-toggle" aria-expanded={filtersOpen} aria-controls="search-filters" onClick={() => setFiltersOpen((v) => !v)}>
            {tr("筛选")}{activeFilters > 0 && <span className="filters-count">{activeFilters}</span>}
          </button>
        </div>
        <div className={`search-filters${filtersOpen ? " open" : ""}`} id="search-filters">
          <label className="small">
            {tr("范围")}
            <select value={params.c} onChange={(e) => set({ c: e.target.value })} aria-label={tr("搜索范围")}>
              <option value="">{tr("全部会话")}</option>
              {scopeConv && <option value={scopeConv}>{tr("仅当前会话「{v}」", { v: scopeTitle || "…" })}</option>}
            </select>
          </label>
          {!params.adopted && <div className="chips" role="group" aria-label={tr("结果类型")}>
            {ALL_TYPES.map((t) => (
              <button type="button" key={t} className={`chip ${params.types.includes(t) ? "active" : ""}`} aria-pressed={params.types.includes(t)} onClick={() => toggleType(t)}>
                {TYPE_LABEL[t]}
              </button>
            ))}
          </div>}
          <span className="date-range">
            <label className="small">
            {tr("从")}
            <span className="date-field"><input type="date" data-empty={params.from ? undefined : ""} value={params.from} max={params.to || undefined} onChange={(e) => set({ from: e.target.value })} aria-label={tr("开始日期")} />
              {!params.from && <span className="date-empty" aria-hidden="true">{tr("不限日期")}</span>}</span>
            </label>
            <label className="small">
            {tr("到")}
            <span className="date-field"><input type="date" data-empty={params.to ? undefined : ""} value={params.to} min={params.from || undefined} onChange={(e) => set({ to: e.target.value })} aria-label={tr("结束日期")} />
              {!params.to && <span className="date-empty" aria-hidden="true">{tr("不限日期")}</span>}</span>
            </label>
          </span>
          <label className="check small" title={params.c ? tr("在单个会话中搜索时总是包含该会话") : ""}>
            <input type="checkbox" className="apple-switch" checked={params.arch || !!params.c} disabled={!!params.c} onChange={(e) => set({ arch: e.target.checked })} />
            {tr("包含已归档会话")}
          </label>
        </div>
      </form>
      <div
        className="search-results"
        ref={list}
        onScroll={(e) => {
          const hit = cache.get(cacheKeyFor(key));
          if (hit && scroller() === list.current) hit.scroll = e.currentTarget.scrollTop;
        }}
      >
        {status === "idle" && <div className="stream-state">{tr("输入关键词开始搜索。")}</div>}
        {status === "loading" && (
          <div className="stream-state" role="status">
            <Character state="comet" live priority={7} size={56} />
            {tr("搜索中…")}
          </div>
        )}
        {status === "done" && incomplete && (
          <div className="inline-alert warn" role="status">
            <Icon name="info" size={16} />
            <span>{localizeServerText(incomplete)}</span>
          </div>
        )}
        {status === "error" && (
          <div className="stream-state error" role="alert">
            <Icon name="alert" size={22} />
            <div>{tr("搜索失败：{error}", { error })}</div>
            <button className="btn small" onClick={() => run(null)}>
              <Icon name="refresh" size={15} /> {tr("重试")}
            </button>
          </div>
        )}
        {status === "done" && items.length === 0 && (
          <div className="stream-state">
            <Character action="04" size={56} />
            <div className="stream-state-title">{tr("没有找到匹配的结果")}</div>
            <div>{tr("试试减少关键词或放宽筛选条件。")}</div>
          </div>
        )}
        {status !== "loading" && items.length > 0 && (
          <ul ref={paging.list} className="result-list" aria-label={tr("搜索结果")}>
            {items.map((r, i) => {
              const first = items[i - 1]?.conversation_id !== r.conversation_id;
              const last = items[i + 1]?.conversation_id !== r.conversation_id;
              return <li key={resultKey(r)} className={`result-item${first ? " group-start" : ""}${last ? " group-end" : ""}`}>
                {first && <h3 className="result-group">
                  {r.conversation_title}
                  {r.conversation_archived && <span className="muted">{tr("（已归档）")}</span>}
                </h3>}
                <CollectHit result={r} />
                {r.conclusion ? <ConclusionHit result={r} href={resultHref(r)}
                  expanded={cache.get(cacheKeyFor(key))?.expanded === resultKey(r)}
                  checking={checkingReturn}
                  position={cache.get(cacheKeyFor(key))?.source}
                  remember={(expanded, source) => {
                    const hit = cache.get(cacheKeyFor(key));
                    if (hit) Object.assign(hit, { opened: resultKey(r), source, expanded: expanded ? resultKey(r) : undefined,
                      scroll: scroller()?.scrollTop ?? hit.scroll });
                  }} /> : <a
                  className="result"
                  data-result-key={resultKey(r)}
                  href={resultHref(r)}
                  onClick={() => {
                    const hit = cache.get(cacheKeyFor(key));
                    if (hit) Object.assign(hit, { opened: resultKey(r), scroll: scroller()?.scrollTop ?? hit.scroll });
                  }}
                >
                  <div className="result-top">
                    <span className={`pill type-${r.type}`}>{TYPE_LABEL[r.type]}</span>
                    <span className="muted small result-time">{formatDateTime(r.timestamp)}</span>
                  </div>
                  <div className={r.type === "attachment" ? "result-body attachment-excerpt" : "result-body"}>
                    {r.type === "content" && r.previewable_image && (
                      <img className="result-thumb" src={url(`/api/attachments/${r.attachment_id}/thumbnail`)} alt="" loading="lazy" />
                    )}
                    {r.type === "attachment" && <Icon name="paperclip" size={14} />}
                    <div className="result-excerpt">
                      {r.truncated_before && "…"}
                      {r.excerpt_parts.map(([text, hit], i) => {
                        const content = r.type === "attachment" ? <BreakableName name={text} file /> : text;
                        return hit ? <mark key={i}>{content}</mark> : <span key={i}>{content}</span>;
                      })}
                      {r.truncated_after && "…"}
                    </div>
                  </div>
                  <div className="muted small result-meta">
                    {r.type === "content" && tr("{filename} · {v}{v2} · 消息 #{message_seq}", { filename: r.filename, v: formatBytes(r.size_bytes ?? 0), v2: contentWhere(r) ? ` · ${contentWhere(r)}` : "", message_seq: r.message_seq })}
                    {r.type === "message" && tr("消息 #{message_seq}", { message_seq: r.message_seq })}
                    {r.type === "attachment" && tr("附件 · {v} · 消息 #{message_seq}", { v: formatBytes(r.size_bytes ?? 0), message_seq: r.message_seq })}
                    {r.type === "description" && tr("打开会话说明")}
                    {r.type === "conversation" && tr("打开会话")}
                  </div>
                </a>}
                {(r.type === "content" || (r.type === "attachment" && r.attachment_id)) && (
                  <div className="result-actions">
                    {isPreviewableResult(r) && r.attachment_id && (
                      <button
                        className="btn small ghost"
                        onClick={(e) => {
                          e.currentTarget.focus({ preventScroll: true });
                          setViewing({ id: r.attachment_id!, page: isPdfResult(r) ? r.page ?? undefined : undefined });
                        }}
                      >
                        {isPdfResult(r) && r.page ? tr("预览第 {page} 页", { page: r.page }) : tr("预览")}
                      </button>
                    )}
                    <a className="btn small ghost" href={url(`/api/attachments/${r.attachment_id}/content`)} download={r.filename} aria-label={tr("下载 {filename}", { filename: r.filename })}>
                      <Icon name="download" size={15} />
                      {tr("下载原文件")}
                    </a>
                  </div>
                )}
              </li>;
            })}
          </ul>
        )}
        {status === "done" && next && (
          <button className="btn small block" ref={paging.more} onClick={() => { if (!loadingMore) run(next); }} aria-disabled={loadingMore}>
            {loadingMore ? tr("加载中…") : tr("加载更多结果")}
          </button>
        )}
        {status === "done" && items.length > 0 && !next && <div className="muted small center pad">{tr("已显示全部 {n} 条结果", { n: items.length })}</div>}
      </div>
      {viewing && (
        <FileViewer
          target={viewing}
          readOnly={readOnly}
          onClose={() => setViewing(null)}
          onLocate={(seq, attachmentId, listAttachmentId) => {
            const r = items.find((x) => x.attachment_id === listAttachmentId);
            if (r) window.location.hash = spaceHash(`#/c/${r.conversation_id}/m/${seq}/a/${attachmentId}`);
          }}
        />
      )}
    </div>
  );
}
