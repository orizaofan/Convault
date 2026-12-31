import { RouteVisible } from "../layout";
import { useContext, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api, Attachment, ContentIndexState, ContentIndexSummary, FileItem, FileKind, url } from "../api";
import { fileKind, formatBytes, formatDateTime } from "../format";
import FileBadge from "./FileBadge";
import { HelpButton } from "./FeatureHelp";
import Icon from "./Icon";
import Menu from "./Menu";
import ConversationPanel from "./ConversationPanel";
import HelpLink from "./HelpLink";
import { localizeServerText, localized, tk, tr } from "../i18n";
import { localOfficeOpenLabel, useLocalAttachment } from "../localFileCache";
import { notify } from "./Dialog";

const knownFormats = tk("PDF、Word（.docx）、PowerPoint（.pptx）、Excel（.xlsx）、TXT、Markdown 和 PNG / JPEG / WebP / BMP / GIF 图片");

const KINDS: [FileKind | "", string][] = localized([
  ["", tk("全部")],
  ["image", tk("图片")],
  ["document", tk("文档")],
  ["archive", tk("压缩包")],
  ["audio", tk("音频")],
  ["video", tk("视频")],
  ["other", tk("其他")],
]);
const PAGE = 30;

/** "已存储 · …": storing the file and extracting searchable text are separate outcomes. */
function indexLabel(c: ContentIndexState): { text: string; tone: "ok" | "busy" | "warn" | "muted" } {
  const kept = c.searchable ? tr("（仍可搜索上次提取的内容）") : "";
  const how = c.method === "ocr" ? tr("（文字识别）") : c.method === "mixed" ? tr("（含文字识别）") : "";
  const pages = c.pages_total ? tr(" · {pages_total} 页", { pages_total: c.pages_total }) : "";
  switch (c.state) {
    case "unsupported":
      return { text: c.error_code === "too_large" ? tr("未提取内容：超过内容索引的大小上限") : tr("未提取内容：不支持此格式"), tone: "muted" };
    case "not_indexed":
      return { text: tr("未建立内容索引"), tone: "muted" };
    case "queued":
      return { text: tr("排队等待提取内容…"), tone: "busy" };
    case "processing":
      return { text: tr("正在提取内容…{v}", { v: c.pages_total ? tr(" 第 {v} / {pages_total} 页", { v: c.pages_done ?? 0, pages_total: c.pages_total }) : "" }), tone: "busy" };
    case "done":
      return { text: tr("内容可搜索{how}{pages}", { how, pages }), tone: "ok" };
    case "outdated":
      return { text: tr("内容可搜索{how} · 可更新索引", { how }), tone: "ok" };
    case "partial":
      return { text: tr("部分内容可搜索{how}：{v}", { how, v: localizeServerText(c.message ?? "") }), tone: "warn" };
    case "no_text":
      return { text: tr("已处理，没有识别到文字"), tone: "muted" };
    case "failed":
      return { text: tr("内容提取失败：{v}{kept}", { v: c.message ? localizeServerText(c.message) : c.error_code ?? "", kept }), tone: "warn" };
    case "cancelled":
      return { text: tr("内容提取已取消{kept}", { kept }), tone: "muted" };
  }
}

/** 建立内容索引 / 更新索引 for the whole conversation, with progress and 取消. */
function IndexBar({ conversationId, version, readOnly = false, onChanged }: { conversationId: string; version: number; readOnly?: boolean; onChanged: () => void }) {
  const [s, setS] = useState<ContentIndexSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const last = useRef("");

  const load = useCallback(async () => {
    try {
      const r = await api<ContentIndexSummary>("GET", `/api/conversations/${conversationId}/content-index`);
      setS(r);
      // The file rows show per-file states: refresh them whenever the counts move.
      const sig = JSON.stringify([r.states, r.searchable]);
      if (last.current && sig !== last.current) onChanged();
      last.current = sig;
    } catch (e) {
      setError((e as Error).message);
    }
  }, [conversationId, onChanged]);

  useEffect(() => {
    load();
  }, [load, version]);
  // Work runs in the background; while it does, poll (paused in a hidden tab).
  useEffect(() => {
    if (!s?.running) return;
    const t = setInterval(() => document.hidden || load(), 2000);
    return () => clearInterval(t);
  }, [s?.running, load]);

  async function act(path: string) {
    setBusy(true);
    setError("");
    try {
      setS(await api<ContentIndexSummary>("POST", `/api/conversations/${conversationId}/content-index${path}`, path ? undefined : {}));
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleAutoIndex(next: boolean) {
    setBusy(true);
    setError("");
    try {
      await api("PATCH", `/api/conversations/${conversationId}`, { auto_index: next });
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!s) return error ? <div className="error-text small">{tr("内容索引状态加载失败：{error}", { error })}</div> : null;
  const st = s.states;
  const extra = [
    s.needs_index && !s.running ? tr("{needs_index} 个待索引", { needs_index: s.needs_index }) : "",
    st.failed ? tr("{failed} 个失败", { failed: st.failed }) : "",
    st.partial ? tr("{partial} 个部分完成", { partial: st.partial }) : "",
    st.unsupported ? tr("{unsupported} 个格式不支持", { unsupported: st.unsupported }) : "",
  ].filter(Boolean);
  const cur = s.current;
  const pagePct = cur?.pages_total ? Math.min(100, Math.round(((cur.pages_done ?? 0) / cur.pages_total) * 100)) : null;
  return (
    <section className="index-bar" aria-label={tr("内容索引")}>
      <div className="index-head">
        <span className="index-title">{tr("内容索引")}</span>
        <HelpLink topic="admin" anchor="content-index" label={tr("内容索引说明")} />
        <span className="small muted" role="status">
          {s.supported === 0
            ? s.files
              ? tr("没有可提取内容的文件")
              : tr("还没有文件")
            : tr("{searchable} / {supported} 个文件的内容可搜索{v}", { searchable: s.searchable, supported: s.supported, v: extra.length ? ` · ${extra.join(" · ")}` : "" })}
        </span>
      </div>
      {!readOnly && (
        <label className="check small index-auto-row" style={{ justifyContent: "space-between" }}>
          <span>{tr("新文件自动提取内容")}</span>
          <input
            type="checkbox"
            className="apple-switch"
            checked={!!s.auto_index}
            disabled={busy}
            onChange={(e) => toggleAutoIndex(e.target.checked)}
          />
        </label>
      )}
      {s.running > 0 ? (
        <div className="index-progress" role="status" aria-live="polite">
          <div className="small">
            {tr("正在提取内容，还剩 {n} 个文件", { n: s.running })}
            {cur && tr(" · {v}", { v: cur.pages_total ? tr("当前「{name}」第 {done} / {total} 页", { name: cur.filename, done: cur.pages_done ?? 0, total: cur.pages_total }) : tr("当前「{name}」", { name: cur.filename }) })}
          </div>
          {pagePct !== null && (
            <div className="progress" aria-hidden="true">
              <div style={{ width: `${pagePct}%` }} />
            </div>
          )}
          {!s.indexer_alive && <div className="small error-text">{tr("后台索引程序没有运行；它启动后会继续处理。")}</div>}
          <div className="index-progress-foot">
            <span className="muted small">{tr("后台处理中")}</span>
            {!readOnly && <button className="btn small" onClick={() => act("/cancel")} disabled={busy} aria-label={tr("取消内容提取")}>{tr("取消")}</button>}
          </div>
        </div>
      ) : (
        !readOnly && s.action && (
          <button className="btn small primary" onClick={() => act("")} disabled={busy}>
            {busy ? tr("提交中…") : s.action === "build" ? tr("建立内容索引") : tr("更新索引（{needs_index} 个文件）", { needs_index: s.needs_index })}
          </button>
        )
      )}
      {error && <div className="error-text small">{tr("操作失败：{error}", { error })}</div>}
      {s.supported_formats && (
        <details className="index-help">
          <summary>{tr("支持哪些文件？")}</summary>
          <p className="muted small">{s.supported_formats === knownFormats ? tr(knownFormats) : s.supported_formats}</p>
        </details>
      )}
    </section>
  );
}

interface Props {
  locateAlert: ReactNode;
  conversationId: string;
  version: number; // bumped by the conversation when attachments change (send, delete)
  readOnly?: boolean;
  canModerate?: boolean;
  currentUserId?: number | null;
  onClose: () => void;
  onLocate: (seq: number) => void;
  onOpenImage: (a: Attachment, nav?: string[]) => void;
  onDelete: (a: Attachment) => void;
  deleting: ReadonlySet<string>;
  previewOpen: boolean;
  conversationTitle?: string;
}

function DrawerRowActions({
  a,
  canPreview,
  navIds,
  busy,
  retrying,
  readOnly = false,
  canDelete = true,
  conversationTitle,
  onOpenImage,
  onLocate,
  onRetry,
  onDelete,
}: {
  a: FileItem;
  canPreview: boolean;
  navIds: string[];
  busy: boolean;
  retrying: boolean;
  readOnly?: boolean;
  canDelete?: boolean;
  conversationTitle?: string;
  onOpenImage: (a: Attachment, nav?: string[]) => void;
  onLocate: (seq: number) => void;
  onRetry: (a: FileItem) => void;
  onDelete: (a: Attachment) => void;
}) {
  const [openingOffice, setOpeningOffice] = useState(false);
  const local = useLocalAttachment({
    attachmentId: a.id,
    sha256: a.sha256,
    originalName: a.original_name,
    mime: a.detected_mime ?? a.reported_mime,
    preview: a.preview,
    sizeBytes: a.size_bytes,
    conversationId: a.conversation_id,
    conversationTitle: conversationTitle ?? a.conversation_title ?? null,
    messageSeq: a.message_seq,
  });
  const canRetryIndex = !readOnly && Boolean(
    a.content_index?.retryable &&
      ["failed", "partial", "cancelled", "outdated", "no_text"].includes(a.content_index.state),
  );
  return (
    <div className="file-actions">
      {local.officeApp ? (
        <button
          type="button"
          className="btn small ghost"
          disabled={openingOffice}
          onClick={() => {
            setOpeningOffice(true);
            void local
              .openInOffice()
              .catch((err) => notify(tr("无法唤起本地应用：{message}", { message: (err as Error).message })))
              .finally(() => setOpeningOffice(false));
          }}
        >
          {localOfficeOpenLabel(local.officeApp.appName)}
        </button>
      ) : (
        canPreview && (
          <button className="btn small ghost" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpenImage(a, navIds); }}>
            {tr("预览")}
          </button>
        )
      )}
      <a
        className="btn small ghost"
        href={local.localBlobUrl ?? url(`/api/attachments/${a.id}/content`)}
        download={a.original_name}
        onClick={(e) => {
          if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
            e.preventDefault();
            void local.saveToDisk().then((res) => {
              if (res && res.boundPath) {
                notify(tr("已写入本机文件夹：{path}", { path: res.boundPath }), "info");
              }
            });
          }
        }}
        aria-label={tr("下载 {original_name}", { original_name: a.original_name })}
      >
        <Icon name="download" size={15} />
        {tr("下载")}
      </a>
      {local.status === "cached" && (
        <span className="local-cache-pill" title={tr("已缓存到本机")}>
          {tr("已存本地")}
        </span>
      )}
      <Menu
        label={tr("更多文件操作")}
        className="push-end"
        items={[
          ...(local.officeApp && canPreview
            ? [{ label: tr("在线预览"), onSelect: () => onOpenImage(a, navIds) }]
            : []),
          {
            label: tr("定位消息"),
            icon: "locate",
            onSelect: () => onLocate(a.message_seq),
          },
          ...(local.status !== "cached"
            ? [{
                label: local.status === "downloading" ? `${local.progress ?? 0}%` : tr("存本地"),
                icon: "install" as const,
                disabled: local.status === "downloading",
                onSelect: () => void local.cacheToLocal(),
              }]
            : []),
          ...(canRetryIndex
            ? [{
                label: retrying ? tr("提交中…") : tr("重新提取"),
                icon: "refresh" as const,
                disabled: retrying,
                onSelect: () => onRetry(a),
              }]
            : []),
          ...(!readOnly && canDelete
            ? [{
                label: busy ? tr("删除中…") : tr("删除文件"),
                icon: "trash" as const,
                danger: true,
                separatorBefore: true,
                disabled: busy,
                onSelect: () => onDelete(a),
              }]
            : []),
        ]}
      >
        <Icon name="more" size={16} />
      </Menu>
    </div>
  );
}

/** A view over the conversation's current attachments; files stay where they are. */
export default function FileDrawer({ conversationId, version, readOnly = false, canModerate = true, currentUserId, onClose, onLocate, onOpenImage, onDelete, deleting, previewOpen, locateAlert, conversationTitle }: Props) {
  const routeVisible = useContext(RouteVisible);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<FileKind | "">("");
  const [items, setItems] = useState<FileItem[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const req = useRef(0);

  const fetchPage = useCallback(
    async (cursor: string | null, pages = 1) => {
      const id = ++req.current;
      setLoading(true);
      setError("");
      try {
        let acc: FileItem[] = [];
        let cur = cursor;
        let count = 0;
        for (let i = 0; i < pages; i++) {
          const params = new URLSearchParams({ limit: String(PAGE) });
          if (q.trim()) params.set("q", q.trim());
          if (kind) params.set("kind", kind);
          if (cur) params.set("cursor", cur);
          const r = await api<{ items: FileItem[]; next_cursor: string | null; total: number }>(
            "GET",
            `/api/conversations/${conversationId}/files?${params}`,
          );
          acc = [...acc, ...r.items];
          cur = r.next_cursor;
          count = r.total;
          if (!cur) break;
        }
        if (id !== req.current) return;
        setItems((old) => (cursor ? [...old, ...acc] : acc));
        setNext(cur);
        setTotal(count);
      } catch (e) {
        if (id === req.current) setError((e as Error).message);
      } finally {
        if (id === req.current) setLoading(false);
      }
    },
    [conversationId, q, kind],
  );

  // New filter: first page. Attachments changed: reload as many pages as were shown, so the
  // list keeps its place and a deleted file disappears from it.
  const shownPages = useRef(1);
  const refreshList = useCallback(() => fetchPage(null, shownPages.current), [fetchPage]);
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const [indexVersion, setIndexVersion] = useState(0);
  async function retry(a: FileItem) {
    setRetrying((s) => new Set(s).add(a.id));
    try {
      await api("POST", `/api/conversations/${conversationId}/content-index`, { attachment_ids: [a.id] });
      setIndexVersion((v) => v + 1);
      refreshList();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRetrying((s) => {
        const n = new Set(s);
        n.delete(a.id);
        return n;
      });
    }
  }
  useEffect(() => {
    shownPages.current = 1;
    const t = setTimeout(() => fetchPage(null), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [fetchPage, q]);
  useEffect(() => {
    if (version > 0) fetchPage(null, shownPages.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  useEffect(() => {
    if (!routeVisible || previewOpen) return; // Escape belongs to the preview until it closes
    const k = (e: KeyboardEvent) => {
      // Escape that cancels an IME candidate, or that a dialog above already handled, keeps the drawer open.
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose, previewOpen, routeVisible]);

  return (
    <ConversationPanel onSwipeClose={previewOpen ? undefined : onClose} className="file-drawer" label={tr("会话文件")} notice={locateAlert}>
      <div className="panel-head">
        <h3>{tr("文件")}</h3>
        <button className="icon-btn" onClick={onClose} aria-label={tr("关闭文件列表")} title={tr("关闭（Esc）")}>
          <Icon name="close" />
        </button>
      </div>
      <IndexBar conversationId={conversationId} version={version + indexVersion} readOnly={readOnly} onChanged={refreshList} />
      <div className="drawer-filters">
        <div className="input-icon">
          <Icon name="search" size={16} />
          <input type="search" placeholder={tr("搜索文件名")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr("搜索文件名")} maxLength={200} />
        </div>
        <div className="chips" role="group" aria-label={tr("文件类型")}>
          {KINDS.map(([k, label]) => (
            <button key={k || "all"} className={`chip ${kind === k ? "active" : ""}`} onClick={() => setKind(k)} aria-pressed={kind === k}>
              {label}
            </button>
          ))}
        </div>
        <div className="muted small row">
          <span>{loading && items.length === 0 ? tr("加载中…") : tr("共 {total} 个文件{v}", { total, v: q.trim() || kind ? tr("（已筛选）") : "" })}</span>
          <HelpButton topic="files" />
        </div>
      </div>
      {error && (
        <div className="inline-alert" role="alert">
          <Icon name="alert" size={16} />
          <span>{tr("加载失败：{error}", { error })}</span>
          <button className="btn small" onClick={() => fetchPage(null, shownPages.current)}>{tr("重试")}</button>
        </div>
      )}
      {!loading && !error && items.length === 0 && (
        <div className="list-empty">{q.trim() || kind ? tr("没有符合条件的文件") : tr("这个会话还没有附件")}</div>
      )}
      <ul className="file-list">
        {(() => {
          const isPreviewable = (x: FileItem) =>
            !!(x.previewable_image || x.preview === "video" || x.text_preview || x.preview === "pdf" || x.preview === "audio" || x.preview === "archive" || x.preview === "office");
          const previewNav = items.filter(isPreviewable).map((x) => x.id);
          return items.map((a) => {
            const busy = deleting.has(a.id);
            const mime = a.detected_mime || a.reported_mime || tr("未知类型");
            const idx = a.content_index ? indexLabel(a.content_index) : null;
            const canPreview = isPreviewable(a);
            return (
              <li key={a.id} className="file-row" data-attachment-id={a.id}>
                {a.previewable_image ? (
                  <button className="file-thumb" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpenImage(a, previewNav); }} aria-label={tr("预览 {original_name}", { original_name: a.original_name })}>
                    <img src={url(`/api/attachments/${a.id}/thumbnail`)} alt="" loading="lazy" />
                  </button>
                ) : a.preview === "video" ? (
                  <button className="file-thumb video" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpenImage(a, previewNav); }} aria-label={tr("播放视频 {original_name}", { original_name: a.original_name })}>
                    <FileBadge video name={a.original_name} mime={a.detected_mime ?? a.reported_mime} className="small-badge" />
                  </button>
                ) : (
                  <FileBadge name={a.original_name} mime={a.detected_mime ?? a.reported_mime} className="small-badge" />
                )}
                <div className="file-info">
                  <div className="file-name" title={a.original_name}>
                    {canPreview ? (
                      <button className="file-name-button" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpenImage(a, previewNav); }} aria-label={tr("预览 {original_name}", { original_name: a.original_name })}>
                        {a.original_name}
                      </button>
                    ) : (
                      a.original_name
                    )}
                  </div>
                  <div className="file-sub" title={`${mime}\nSHA-256: ${a.sha256}`}>{tr("{v} · {name} · 上传于 {v2}", { v: formatBytes(a.size_bytes), name: fileKind(a.original_name, a.detected_mime ?? a.reported_mime).name, v2: formatDateTime(a.created_at) })}</div>
                  {idx && (
                    <div className={`file-sub index-state ${idx.tone}`} title={a.content_index!.message ? localizeServerText(a.content_index!.message) : undefined}>{tr("已存储 · {text}", { text: idx.text })}</div>
                  )}
                  <DrawerRowActions
                    a={a}
                    canPreview={canPreview}
                    navIds={previewNav}
                    busy={busy}
                    retrying={retrying.has(a.id)}
                    readOnly={readOnly}
                    canDelete={canModerate || (currentUserId != null && a.author_user_id === currentUserId)}
                    conversationTitle={conversationTitle}
                    onOpenImage={onOpenImage}
                    onLocate={onLocate}
                    onRetry={retry}
                    onDelete={onDelete}
                  />
                </div>
              </li>
            );
          });
        })()}
      </ul>
      {next && (
        <div className="center pad-y">
          <button
            className="btn small"
            disabled={loading}
            onClick={() => {
              shownPages.current += 1;
              fetchPage(next);
            }}
          >
            {loading ? tr("加载中…") : tr("加载更多")}
          </button>
        </div>
      )}
    </ConversationPanel>
  );
}
