import { FocusEvent, KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ArchiveEntry, ArchiveEntryText, ArchiveListing, url } from "../api";
import { formatBytes } from "../format";
import { tr } from "../i18n";
import { renderMarkdown } from "../markdown";
import { buildSandboxedHtmlDoc, buildSandboxedSvgDoc, parseDelimited, prettyJson } from "../tabular";
import FileBadge from "./FileBadge";
import Icon from "./Icon";
import { OfficeContent } from "./OfficePreview";

function splitEntryPath(displayPath: string, commonPrefix: string): { name: string; dir: string } {
  const rel = commonPrefix && displayPath.startsWith(commonPrefix) ? displayPath.slice(commonPrefix.length) : displayPath;
  const idx = rel.lastIndexOf("/");
  if (idx < 0) return { name: rel, dir: "" };
  return { name: rel.slice(idx + 1), dir: rel.slice(0, idx) };
}

function richTextKind(name: string): "markdown" | "csv" | "tsv" | "json" | "html" | "svg" | null {
  const low = name.toLowerCase();
  if (low.endsWith(".md") || low.endsWith(".markdown")) return "markdown";
  if (low.endsWith(".csv")) return "csv";
  if (low.endsWith(".tsv")) return "tsv";
  if (low.endsWith(".json")) return "json";
  if (low.endsWith(".html") || low.endsWith(".htm")) return "html";
  if (low.endsWith(".svg")) return "svg";
  return null;
}

export default function ArchivePreview({
  attachmentId,
  originalName,
}: {
  attachmentId: string;
  originalName: string;
}) {
  const [listing, setListing] = useState<ArchiveListing | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<ArchiveEntry | null>(null);
  const [entryText, setEntryText] = useState<ArchiveEntryText | null>(null);
  const [entryLoading, setEntryLoading] = useState(false);
  const [entryError, setEntryError] = useState("");
  const [imgError, setImgError] = useState(false);
  const [imgZoomed, setImgZoomed] = useState(false);
  const [pdfPages, setPdfPages] = useState<number | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfError, setPdfError] = useState("");
  const [richMode, setRichMode] = useState(true);
  const [copied, setCopied] = useState(false);
  const backButton = useRef<HTMLButtonElement>(null);
  const sourceRow = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setListing(null);
    setError("");
    setSelected(null);
    setEntryText(null);
    setEntryError("");
    setImgError(false);
    setImgZoomed(false);
    setPdfPages(null);
    setPdfPage(1);
    setPdfError("");
    api<ArchiveListing>("GET", `/api/attachments/${attachmentId}/archive`)
      .then((res) => {
        if (!cancelled) setListing(res);
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId]);

  const selectedKind = selected?.preview_kind ?? (selected?.previewable ? "text" : null);

  // Clear the previous entry's page count, controls and content before the new entry is painted.
  useLayoutEffect(() => {
    setImgError(false);
    setImgZoomed(false);
    setRichMode(true);
    setPdfPages(null);
    setPdfPage(1);
    setPdfError("");
    if (!selected || !selected.previewable || selectedKind === "image") {
      setEntryText(null);
      setEntryError("");
      setEntryLoading(false);
      return;
    }
    let cancelled = false;
    const qs = new URLSearchParams({ path: selected.path });
    if (selectedKind === "pdf") {
      setEntryText(null);
      setEntryError("");
      setEntryLoading(true);
      api<{ page_count: number }>("GET", `/api/attachments/${attachmentId}/archive/pdf?${qs}`)
        .then((res) => {
          if (!cancelled) setPdfPages(res.page_count);
        })
        .catch((err) => {
          if (!cancelled) setPdfError((err as Error).message);
        })
        .finally(() => {
          if (!cancelled) setEntryLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    setEntryLoading(true);
    setEntryError("");
    setEntryText(null);
    setCopied(false);
    api<ArchiveEntryText>("GET", `/api/attachments/${attachmentId}/archive/entry?${qs}`)
      .then((res) => {
        if (!cancelled) setEntryText(res);
      })
      .catch((err) => {
        if (!cancelled) setEntryError((err as Error).message);
      })
      .finally(() => {
        if (!cancelled) setEntryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, selected, selectedKind]);

  const files = useMemo(() => (listing ? listing.entries.filter((e) => !e.is_dir) : []), [listing]);

  const commonRoot = useMemo(() => {
    if (files.length === 0) return "";
    const firstSlash = files[0].display_path.indexOf("/");
    if (firstSlash <= 0) return "";
    const candidate = files[0].display_path.slice(0, firstSlash + 1);
    return files.every((f) => f.display_path.startsWith(candidate)) ? candidate : "";
  }, [files]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return files.filter((e) => !q || e.display_path.toLowerCase().includes(q));
  }, [files, filter]);

  useLayoutEffect(() => {
    if (selected) {
      if (backButton.current?.offsetWidth) backButton.current.focus({ preventScroll: true });
    } else {
      sourceRow.current?.focus({ preventScroll: true });
      sourceRow.current = null;
    }
  }, [selected]);

  function selectRow(entry: ArchiveEntry, row: HTMLButtonElement) {
    sourceRow.current = row;
    setSelected(entry);
  }

  useEffect(() => {
    if (!selected) return;
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      const backEl = backButton.current;
      if (backEl && backEl.getClientRects().length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setSelected(null);
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [selected]);

  function onListKey(e: KeyboardEvent<HTMLUListElement>) {
    if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".archive-row")];
    const index = rows.indexOf(e.target as HTMLButtonElement);
    if (index < 0) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(rows.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)));
    rows[next].focus();
    selectRow(filtered[next], rows[next]);
  }

  function panImage(e: KeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const viewport = e.currentTarget;
    const dx = e.key === "ArrowRight" ? 40 : e.key === "ArrowLeft" ? -40 : 0;
    const dy = e.key === "ArrowDown" ? 40 : e.key === "ArrowUp" ? -40 : 0;
    if ((dx && viewport.scrollWidth > viewport.clientWidth) || (dy && viewport.scrollHeight > viewport.clientHeight)) {
      e.preventDefault();
      viewport.scrollBy(dx, dy);
    }
  }

  function revealDocument(e: FocusEvent<HTMLDivElement>) {
    if (e.target === e.currentTarget) e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async function copyContent() {
    if (!entryText) return;
    try {
      await navigator.clipboard.writeText(entryText.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore */
    }
  }

  const selectedQs = selected ? new URLSearchParams({ path: selected.path }).toString() : "";
  const selectedName = selected ? selected.display_path.split("/").pop() || selected.display_path : "";
  const richKind = selected && selectedKind === "text" ? richTextKind(selectedName) : null;

  const formattedJson = useMemo(() => {
    if (richKind !== "json" || !entryText) return null;
    return prettyJson(entryText.text);
  }, [richKind, entryText]);

  const parsedTable = useMemo(() => {
    if ((richKind !== "csv" && richKind !== "tsv") || !entryText) return null;
    return parseDelimited(entryText.text, richKind === "tsv" ? "\t" : ",");
  }, [richKind, entryText]);

  const sandboxDoc = useMemo(() => {
    if (!entryText) return "";
    if (richKind === "html") return buildSandboxedHtmlDoc(entryText.text);
    if (richKind === "svg") return buildSandboxedSvgDoc(entryText.text);
    return "";
  }, [richKind, entryText]);

  const canToggleRich =
    !!entryText &&
    entryText.kind !== "office" &&
    (richKind === "markdown" ||
      richKind === "html" ||
      richKind === "svg" ||
      (richKind === "json" && formattedJson !== null) ||
      ((richKind === "csv" || richKind === "tsv") && !!parsedTable && parsedTable.rows.length > 0));

  const richLabel =
    richKind === "markdown"
      ? richMode
        ? tr("源码")
        : tr("排版")
      : richKind === "html"
        ? richMode
          ? tr("源码")
          : tr("页面")
        : richKind === "svg"
          ? richMode
            ? tr("源码")
            : tr("画面")
          : richKind === "json"
            ? richMode
              ? tr("原始")
              : tr("格式化")
            : richMode
              ? tr("源码")
              : tr("表格");

  const showZoomBtn = (selectedKind === "image" && !imgError) || (selectedKind === "pdf" && pdfPages !== null && !imgError);

  return (
    <div className="archive-preview" aria-label={tr("压缩包目录预览：{name}", { name: originalName })}>
      <div className="archive-toolbar">
        <div className="archive-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={tr("筛选压缩包内文件…")}
            aria-label={tr("筛选压缩包内文件")}
          />
        </div>
        {listing && (
          <span className="muted small archive-summary">
            {tr("共 {n} 项 · 解压后约 {size}", {
              n: listing.total_entries,
              size: formatBytes(listing.total_uncompressed_bytes),
            })}
            {listing.truncated ? tr("（仅列出前 2000 项）") : ""}
          </span>
        )}
      </div>

      {error ? (
        <div className="archive-empty error-text">{error}</div>
      ) : !listing ? (
        <div className="archive-empty muted">{tr("正在读取压缩包目录…")}</div>
      ) : (
        <div className={`archive-split${selected ? " has-entry" : ""}`}>
          <ul className="archive-list" role="listbox" aria-label={tr("压缩包文件列表")} onKeyDown={onListKey}>
            {filtered.length === 0 && (
              <li className="archive-empty muted small">{filter ? tr("没有匹配的文件") : tr("压缩包为空")}</li>
            )}
            {filtered.map((entry) => {
              const active = selected?.path === entry.path;
              const { name, dir } = splitEntryPath(entry.display_path, commonRoot);
              return (
                <li key={entry.path}>
                  <button
                    type="button"
                    className={`archive-row${active ? " active" : ""}${entry.previewable ? " previewable" : ""}`}
                    onClick={e => selectRow(entry, e.currentTarget)}
                    aria-selected={active}
                    title={entry.display_path}
                  >
                    <FileBadge name={entry.display_path} mime={null} className="mini" />
                    <span className="archive-row-text">
                      <span className="archive-row-path">{name}</span>
                      {dir && <span className="archive-row-dir muted">{dir}</span>}
                    </span>
                    {entry.encrypted && <span className="tag">{tr("加密")}</span>}
                    <span className="muted small archive-row-size">{formatBytes(entry.size_bytes)}</span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="archive-pane">
            {!selected ? (
              <div className="archive-empty muted small">{tr("点击左侧的图片、PDF、Office 文档或代码文件即可免解压预览（支持 ↑ / ↓ 切换）")}</div>
            ) : (
              <>
                <div className="archive-pane-head">
                  <button type="button" ref={backButton} className="btn small ghost archive-back-btn" onClick={() => setSelected(null)}>
                    {tr("‹ 目录")}
                  </button>
                  <span className="archive-pane-title mono" title={selected.display_path}>
                    {selectedName}
                  </span>
                  <span className="muted small archive-row-size">{formatBytes(selected.size_bytes)}</span>
                  {selectedKind === "pdf" && pdfPages !== null && pdfPages > 1 && (
                    <span className="archive-pdf-pager">
                      <button
                        type="button"
                        className="btn small"
                        disabled={pdfPage <= 1}
                        onClick={() => {
                          setImgError(false);
                          setPdfPage((p) => Math.max(1, p - 1));
                        }}
                      >
                        {tr("上一页")}
                      </button>
                      <span className="muted small">{`${pdfPage} / ${pdfPages}`}</span>
                      <button
                        type="button"
                        className="btn small"
                        disabled={pdfPage >= pdfPages}
                        onClick={() => {
                          setImgError(false);
                          setPdfPage((p) => Math.min(pdfPages, p + 1));
                        }}
                      >
                        {tr("下一页")}
                      </button>
                    </span>
                  )}
                  {showZoomBtn && (
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => setImgZoomed((z) => !z)}
                      aria-pressed={imgZoomed}
                    >
                      {imgZoomed ? tr("适合窗口") : tr("1:1 原图")}
                    </button>
                  )}
                  {canToggleRich && (
                    <button type="button" className="btn small" onClick={() => setRichMode((m) => !m)}>
                      {richLabel}
                    </button>
                  )}
                  {entryText && (
                    <button type="button" className="btn small" onClick={copyContent}>
                      {copied ? tr("已复制") : tr("复制")}
                    </button>
                  )}
                  {!selected.encrypted && (
                    <a
                      className="btn small"
                      href={url(`/api/attachments/${attachmentId}/archive/download?${selectedQs}`)}
                      download={selectedName}
                    >
                      {tr("下载此文件")}
                    </a>
                  )}
                </div>
                {!selected.previewable ? (
                  <div className="archive-empty muted small">
                    {selected.encrypted
                      ? tr("此压缩包条目已加密，无法在线预览。")
                      : tr("此文件暂不支持在线预览或体积超过限制，可点击右上角「下载此文件」直接提取查看。")}
                  </div>
                ) : selectedKind === "image" ? (
                  imgError ? (
                    <div className="archive-empty error-text small">{tr("图片解码失败或格式不受支持，请点击右上角下载查看。")}</div>
                  ) : (
                    <div className="archive-img-wrap" tabIndex={0} onFocus={revealDocument} onKeyDown={panImage}>
                      <img
                        key={selected.path}
                        className={`archive-img${imgZoomed ? " zoomed" : ""}`}
                        src={url(`/api/attachments/${attachmentId}/archive/raw?${selectedQs}`)}
                        alt={selected.display_path}
                        onClick={() => setImgZoomed((z) => !z)}
                        onError={() => setImgError(true)}
                      />
                    </div>
                  )
                ) : selectedKind === "pdf" ? (
                  entryLoading ? (
                    <div className="archive-empty muted small">{tr("正在读取 PDF 页面…")}</div>
                  ) : pdfError ? (
                    <div className="archive-empty error-text small">{pdfError}</div>
                  ) : pdfPages !== null ? (
                    imgError ? (
                      <div className="archive-empty error-text small">{tr("PDF 页面渲染失败，请点击右上角下载查看。")}</div>
                    ) : (
                      <div className="archive-img-wrap" tabIndex={0} onFocus={revealDocument} onKeyDown={panImage}>
                        <img
                          key={`${selected.path}:${pdfPage}`}
                          className={`archive-img${imgZoomed ? " zoomed" : ""}`}
                          src={url(`/api/attachments/${attachmentId}/archive/pdf/pages/${pdfPage}?${selectedQs}`)}
                          alt={`${selected.display_path} · ${pdfPage}/${pdfPages}`}
                          onClick={() => setImgZoomed((z) => !z)}
                          onError={() => setImgError(true)}
                        />
                      </div>
                    )
                  ) : null
                ) : entryLoading ? (
                  <div className="archive-empty muted small">{tr("正在读取文件内容…")}</div>
                ) : entryError ? (
                  <div className="archive-empty error-text small">{entryError}</div>
                ) : entryText?.office ? (
                  <OfficeContent data={entryText.office} embedded />
                ) : entryText ? (
                  <div className="archive-code-wrap" tabIndex={0} onFocus={revealDocument}>
                    {entryText.notice && (
                      <div className="archive-trunc-note muted small">{entryText.notice}</div>
                    )}
                    {entryText.truncated && (
                      <div className="archive-trunc-note muted small">
                        {tr("文件较大，仅展示前 256 KB（{encoding}）。完整内容请下载此文件。", { encoding: entryText.encoding })}
                      </div>
                    )}
                    {richMode && (richKind === "html" || richKind === "svg") ? (
                      <div className={`sandbox-wrap${richKind === "svg" ? " svg-bg" : ""}`}>
                        <div className="archive-trunc-note muted small">
                          {tr("安全沙箱静态预览（已禁用脚本、Cookie 与外链请求）")}
                        </div>
                        <iframe
                          className="sandbox-frame"
                          sandbox=""
                          referrerPolicy="no-referrer"
                          srcDoc={sandboxDoc}
                          title={selectedName}
                        />
                      </div>
                    ) : richMode && richKind === "markdown" ? (
                      <div className="md-rendered">{renderMarkdown(entryText.text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/))}</div>
                    ) : richMode && (richKind === "csv" || richKind === "tsv") && parsedTable && parsedTable.rows.length > 0 ? (
                      <div className="office-table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th className="row-num">#</th>
                              {parsedTable.rows[0].map((cell, ci) => (
                                <th key={ci}>{cell}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {parsedTable.rows.slice(1).map((row, ri) => (
                              <tr key={ri}>
                                <td className="row-num">{ri + 2}</td>
                                {parsedTable.rows[0].map((_, ci) => (
                                  <td key={ci}>{row[ci] ?? ""}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <pre className="archive-code">
                        {richMode && richKind === "json" && formattedJson !== null ? formattedJson : entryText.text}
                      </pre>
                    )}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
