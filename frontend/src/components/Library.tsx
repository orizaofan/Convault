import { getStorageUserId } from "../storageScope";
import { useEffect, useRef, useState } from "react";
import { api, FileItem, getActiveSpaceId, spaceHash, url } from "../api";
import { formatBytes, formatDateTime } from "../format";
import FileBadge from "./FileBadge";
import BreakableName from "./BreakableName";
import FileViewer from "./FileViewer";
import { HelpButton } from "./FeatureHelp";
import { usePagedListFocus } from "./usePagedListFocus";
import Icon from "./Icon";
import { tr, tk } from "../i18n";

type FilterKey = "all" | "image" | "video" | "audio" | "document" | "archive" | "generated";
type SortKey = "newest" | "largest";
type ViewMode = "list" | "grid";

const FILTERS: [FilterKey, string][] = [
  ["all", tk("全部")],
  ["image", tk("图片")],
  ["document", tk("文档")],
  ["archive", tk("压缩包")],
  ["video", tk("视频")],
  ["audio", tk("音频")],
  ["generated", tk("任务产出")],
];

// On a phone the other types open with 筛选; the one in use always shows.
const EVERYDAY = new Set<FilterKey>(["all", "image", "document", "generated"]);

// 全部文件 / All files: every conversation's files in one place (GET /api/files).
// Supports type/role filtering, newest/largest sorting, and list/gallery grid views.
export default function Library({ readOnly = false }: { readOnly?: boolean } = {}) {
  const container = useRef<HTMLDivElement>(null);
  const [saved] = useState<{
    q: string; filter: FilterKey; sort: SortKey; viewMode: ViewMode; count: number; top: number;
  } | null>(() => {
    const state = history.state?.cvLibrary;
    return state && state.user === getStorageUserId() && state.space === getActiveSpaceId() ? state : null;
  });
  const restore = useRef(saved);
  const [q, setQ] = useState<string>(saved?.q ?? "");
  const [filter, setFilter] = useState<FilterKey>(saved?.filter ?? "all");
  const [sort, setSort] = useState<SortKey>(saved?.sort ?? "newest");
  const [viewMode, setViewMode] = useState<ViewMode>(saved?.viewMode ?? "list");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [items, setItems] = useState<FileItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<"loading" | "done" | "error">("loading");
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<string | null>(null);
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set());
  const req = useRef(0);
  const paging = usePagedListFocus(items);

  async function load(query: string, fKey: FilterKey, sKey: SortKey, cursor: string | null) {
    const n = ++req.current;
    setStatus("loading");
    try {
      const p = new URLSearchParams({ limit: "40", sort: sKey });
      if (query.trim()) p.set("q", query.trim());
      if (fKey === "generated") p.set("role", "generated");
      else if (fKey !== "all") p.set("kind", fKey);
      if (cursor) p.set("cursor", cursor);
      const r = await api<{ items: FileItem[]; next_cursor: string | null; total: number }>("GET", `/api/files?${p}`);
      if (n !== req.current) return;
      if (cursor && !restore.current) paging.beforeAppend();
      setItems((cur) => (cursor ? [...cur, ...r.items] : r.items));
      setNext(r.next_cursor);
      setTotal(r.total);
      setStatus("done");
    } catch (e) {
      if (n !== req.current) return;
      setError((e as Error).message);
      setStatus("error");
    }
  }

  useEffect(() => {
    const t = setTimeout(() => load(q, filter, sort, null), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, filter, sort]);

  useEffect(() => {
    const target = restore.current;
    if (!target) return;
    if (q !== target.q || filter !== target.filter || sort !== target.sort || viewMode !== target.viewMode) {
      restore.current = null;
      return;
    }
    if (status !== "done") return;
    if (next && items.length < target.count) {
      void load(q, filter, sort, next);
      return;
    }
    if (container.current) container.current.scrollTop = target.top;
    restore.current = null;
  }, [q, filter, sort, viewMode, status, next, items.length]);

  const viewable = (f: FileItem) =>
    f.text_preview ||
    f.previewable_image ||
    f.preview === "video" ||
    f.preview === "audio" ||
    f.preview === "pdf" ||
    f.preview === "archive" ||
    f.preview === "office";

  return (
    <div className="library-view" ref={container}>
      <div className="library-inner">
        <header className="library-head">
          <div className="library-heading">
            <a className="mobile-back icon-btn" href={spaceHash("#/")} aria-label={tr("返回会话")}>
              <Icon name="back" size={20} />
            </a>
            <h1>{tr("全部文件")}</h1>
            <HelpButton topic="files" />
          </div>
        </header>
        <div className={`library-tools${optionsOpen ? " open" : ""}`}>
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tr("按文件名筛选")}
            aria-label={tr("按文件名筛选")}
          />
          <button type="button" className="btn library-filter-toggle" aria-expanded={optionsOpen} aria-controls="library-options"
            onClick={() => setOptionsOpen(v => !v)}>
            {tr("筛选")}{sort !== "newest" && <span className="filters-count">1</span>}
          </button>
          <div className="library-options" id="library-options">
            <span className="seg" role="group" aria-label={tr("排序方式")}>
              <button
                type="button"
                className={sort === "newest" ? "active" : ""}
                aria-pressed={sort === "newest"}
                onClick={() => setSort("newest")}
              >
                {tr("最新")}
              </button>
              <button
                type="button"
                className={sort === "largest" ? "active" : ""}
                aria-pressed={sort === "largest"}
                onClick={() => setSort("largest")}
              >
                {tr("按大小")}
              </button>
            </span>
            <span className="seg" role="group" aria-label={tr("视图模式")}>
              <button
                type="button"
                className={viewMode === "list" ? "active" : ""}
                aria-pressed={viewMode === "list"}
                onClick={() => setViewMode("list")}
              >
                {tr("列表")}
              </button>
              <button
                type="button"
                className={viewMode === "grid" ? "active" : ""}
                aria-pressed={viewMode === "grid"}
                onClick={() => setViewMode("grid")}
              >
                {tr("画廊")}
              </button>
            </span>
            <a className="btn small ghost" href={spaceHash("#/search?" + new URLSearchParams({ q: q.trim(), types: "content" }))}
              onClick={() => history.replaceState({ ...history.state, cvLibrary: {
                user: getStorageUserId(), space: getActiveSpaceId(), q, filter, sort, viewMode,
                count: items.length, top: container.current?.scrollTop ?? 0,
              } }, "")}>
              {tr("搜索文件内容")}
            </a>
            {!getActiveSpaceId() && (
              <a className="btn small ghost" href="#/settings/account">
                {tr("本地缓存管理")}
              </a>
            )}
          </div>
        </div>
        <div className="library-chips" role="group" aria-label={tr("按文件类型筛选")}>
          {FILTERS.map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`chip${filter === k ? " active" : ""}${EVERYDAY.has(k) ? "" : " extra"}`}
              aria-pressed={filter === k}
              onClick={() => {
                setFilter(k);
                if (k === "image") setViewMode("grid");
              }}
            >
              {tr(label)}
            </button>
          ))}
        </div>

        {status === "error" && (
          <div className="stream-state" role="alert">
            <span className="error-text">{tr("无法加载文件列表：{error}", { error })}</span>{" "}
            <button className="btn small" onClick={() => load(q, filter, sort, null)}>
              {tr("重试")}
            </button>
          </div>
        )}

        {status !== "error" && items.length === 0 && (
          <div className="stream-state muted" role="status">
            {status === "loading"
              ? tr("加载中…")
              : q
                ? tr("没有文件名包含「{q}」的文件。", { q })
                : filter !== "all"
                  ? tr("当前筛选条件下还没有文件。")
                  : tr("暂无文件")}
          </div>
        )}

        {items.length > 0 && (
          <>
            <div className="muted small library-count" aria-live="polite">
              {tr("共 {n} 个文件", { n: total })}
            </div>

            {viewMode === "grid" ? (
              <ul ref={paging.list} className="library-grid" aria-label={tr("文件画廊")}>
                {items.map((f) => {
                  const canOpen = viewable(f);
                  const showThumb = f.previewable_image && !brokenThumbs.has(f.id);
                  return (
                    <li key={f.id} className="library-card">
                      <button
                        type="button"
                        className="library-card-media"
                        onClick={(e) => {
                          if (!canOpen) return;
                          e.currentTarget.focus({ preventScroll: true });
                          setViewing(f.id);
                        }}
                        disabled={!canOpen}
                        aria-label={canOpen ? tr("预览 {original_name}", { original_name: f.original_name }) : f.original_name}
                      >
                        {showThumb ? (
                          <img
                            src={url(`/api/attachments/${f.id}/thumbnail`)}
                            alt={f.original_name}
                            loading="lazy"
                            onError={() => setBrokenThumbs((s) => new Set(s).add(f.id))}
                          />
                        ) : (
                          <FileBadge name={f.original_name} mime={f.detected_mime ?? f.reported_mime} />
                        )}
                        {f.preview === "gif" && <span className="library-card-badge">GIF</span>}
                        {f.preview === "video" && <span className="library-card-badge">{tr("视频")}</span>}
                        {f.provenance?.role === "generated" && <span className="library-card-badge accent">{tr("产出")}</span>}
                      </button>
                      <div className="library-card-body">
                        {canOpen ? (
                          <button
                            type="button"
                            className="file-name-button library-card-name"
                            title={f.original_name}
                            onClick={(e) => {
                              e.currentTarget.focus({ preventScroll: true });
                              setViewing(f.id);
                            }}
                          >
                            <span><BreakableName name={f.original_name} file /></span>
                          </button>
                        ) : (
                          <span className="library-card-name" title={f.original_name}>
                            <span><BreakableName name={f.original_name} file /></span>
                          </span>
                        )}
                        <div className="muted small library-card-meta">
                          <span>{formatBytes(f.size_bytes)}</span>
                          <a
                            className="library-card-dl"
                            href={url(`/api/attachments/${f.id}/content`)}
                            download={f.original_name}
                            aria-label={tr("下载 {original_name}", { original_name: f.original_name })}
                            title={tr("下载")}
                          >
                            <Icon name="download" size={14} />
                          </a>
                        </div>
                        <a
                          className="small library-source library-card-src"
                          href={spaceHash(`#/c/${f.conversation_id}/m/${f.message_seq}/a/${f.id}`)}
                          title={`${f.conversation_title ?? ""} · #${f.message_seq}`}
                        >
                          {tr("{title} · 消息 #{seq}", { title: f.conversation_title ?? "…", seq: f.message_seq })}
                        </a>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul ref={paging.list} className="library-list" aria-label={tr("文件")}>
                {items.map((f) => (
                  <li key={f.id} className="library-row">
                    <FileBadge name={f.original_name} mime={f.detected_mime ?? f.reported_mime} className="small-badge" />
                    <div className="library-info">
                      {viewable(f) ? (
                        <button
                          className="file-name-button"
                          onClick={(e) => {
                            e.currentTarget.focus({ preventScroll: true });
                            setViewing(f.id);
                          }}
                          aria-label={tr("预览 {original_name}", { original_name: f.original_name })}
                        >
                          <BreakableName name={f.original_name} file />
                        </button>
                      ) : (
                        <span className="file-name"><BreakableName name={f.original_name} file /></span>
                      )}
                      <div className="muted small">
                        {formatBytes(f.size_bytes)} · {f.provenance?.role === "generated" ? tr("任务产出") : tr("原始资料")} ·{" "}
                        {formatDateTime(f.created_at)}
                      </div>
                      <a className="small library-source" href={spaceHash(`#/c/${f.conversation_id}/m/${f.message_seq}/a/${f.id}`)}>
                        {tr("{title} · 消息 #{seq}", { title: f.conversation_title ?? "…", seq: f.message_seq })}
                      </a>
                    </div>
                    <div className="library-actions">
                      {viewable(f) && (
                        <button
                          className="btn small ghost"
                          onClick={(e) => {
                            e.currentTarget.focus({ preventScroll: true });
                            setViewing(f.id);
                          }}
                        >
                          {tr("预览")}
                        </button>
                      )}
                      <a
                        className="btn small ghost"
                        href={url(`/api/attachments/${f.id}/content`)}
                        download={f.original_name}
                        aria-label={tr("下载 {original_name}", { original_name: f.original_name })}
                      >
                        <Icon name="download" size={15} />
                      </a>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {next && (
              <button
                className="btn small block"
                ref={paging.more}
                onClick={() => { if (status !== "loading") load(q, filter, sort, next); }}
                aria-disabled={status === "loading"}
              >
                {status === "loading" ? tr("加载中…") : tr("加载更多")}
              </button>
            )}
          </>
        )}
      </div>

      {viewing && (
        <FileViewer
          target={{ id: viewing, nav: items.filter(viewable).map((f) => f.id) }}
          readOnly={readOnly}
          sourceForAttachment={(id) => items.find((x) => x.id === id)}
          onClose={() => setViewing(null)}
          onLocate={(seq, attachmentId, listAttachmentId) => {
            const f = items.find((x) => x.id === listAttachmentId);
            if (f) window.location.hash = spaceHash(`#/c/${f.conversation_id}/m/${seq}/a/${attachmentId}`);
          }}
        />
      )}
    </div>
  );
}
