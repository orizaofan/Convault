import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, ApiError, url } from "../api";
import { tr } from "../i18n";
import Icon from "./Icon";

// Page-by-page PDF viewer: each page is rasterized on the server (pypdfium2 -> WebP), so PDF scripts,
// forms and external actions never run in the browser. Supports direct page jump (e.g. from search hits).

type State =
  | { kind: "loading" }
  | { kind: "ready"; pageCount: number }
  | { kind: "error"; status: number; message: string };

export default function PdfPreview({
  id,
  name,
  initialPage,
}: {
  id: string;
  name: string;
  initialPage?: number;
  onClose?: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>({ kind: "loading" });
  const [page, setPage] = useState(() => Math.max(1, initialPage ?? 1));
  const [pageInput, setPageInput] = useState(() => String(Math.max(1, initialPage ?? 1)));
  const [zoom, setZoom] = useState<"fit" | "100" | "150">("fit");
  const [imgLoading, setImgLoading] = useState(true);
  const [imgError, setImgError] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    setState({ kind: "loading" });
    api<{ page_count: number }>("GET", `/api/attachments/${id}/pdf`)
      .then((r) => {
        if (!active) return;
        const clamped = Math.min(r.page_count, Math.max(1, initialPage ?? 1));
        setPage(clamped);
        setPageInput(String(clamped));
        setState({ kind: "ready", pageCount: r.page_count });
      })
      .catch((e) => {
        if (!active) return;
        setState({ kind: "error", status: e instanceof ApiError ? e.status : 0, message: (e as Error).message });
      });
    return () => {
      active = false;
    };
  }, [id, initialPage, attempt]);

  const total = state.kind === "ready" ? state.pageCount : 0;
  // Both fixed zoom levels scale the same raster, including pages capped by the renderer.
  const dpi = zoom === "fit" ? 150 : 220;
  const pageSrc = total > 0 ? url(`/api/attachments/${id}/pdf/pages/${page}?dpi=${dpi}`) : "";

  useEffect(() => {
    setImgLoading(true);
    setImgError(false);
    setPageInput(String(page));
    scroller.current?.scrollTo({ top: 0 });
    if (total > 0 && page < total) {
      const nextImg = new Image();
      nextImg.src = url(`/api/attachments/${id}/pdf/pages/${page + 1}?dpi=${dpi}`);
    }
  }, [id, page, dpi, total]);

  function goTo(p: number) {
    if (!total) return;
    const clamped = Math.min(total, Math.max(1, p));
    setPage(clamped);
    setPageInput(String(clamped));
  }

  useEffect(() => {
    if (!total || total <= 1) return;
    const onWinKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select")) return;
      if (e.key === "PageDown" || e.key === "ArrowRight") {
        e.preventDefault();
        goTo(page + 1);
      } else if (e.key === "PageUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        goTo(page - 1);
      }
    };
    window.addEventListener("keydown", onWinKey);
    return () => window.removeEventListener("keydown", onWinKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [total, page]);

  function submitJump(e: FormEvent) {
    e.preventDefault();
    const n = parseInt(pageInput.trim(), 10);
    if (Number.isFinite(n)) goTo(n);
    else setPageInput(String(page));
  }

  function onKey(e: KeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing) return;
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    const view = scroller.current;
    if (view && e.target === view && view.scrollWidth > view.clientWidth && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      view.scrollBy({ left: e.key === "ArrowRight" ? 40 : -40 });
      return;
    }
    if (e.key === "PageDown" || (e.key === "ArrowRight" && total > 1)) {
      e.preventDefault();
      e.stopPropagation();
      goTo(page + 1);
    } else if (e.key === "PageUp" || (e.key === "ArrowLeft" && total > 1)) {
      e.preventDefault();
      e.stopPropagation();
      goTo(page - 1);
    }
  }

  const download = (
    <a className="btn small" href={url(`/api/attachments/${id}/content`)} download={name}>
      <Icon name="download" size={15} /> {tr("下载原文件")}
    </a>
  );

  if (state.kind === "loading") {
    return (
      <div className="text-preview-state" role="status">
        {tr("正在读取 PDF…")}
      </div>
    );
  }

  if (state.kind === "error") {
    const retryable = state.status === 0 || state.status === 429 || state.status >= 500;
    return (
      <div className="text-preview-state" role="alert">
        <p>{state.message || tr("无法预览此 PDF。")}</p>
        <div className="row">
          {retryable && (
            <button className="btn small" onClick={() => setAttempt((n) => n + 1)}>
              {tr("重试")}
            </button>
          )}
          {download}
        </div>
      </div>
    );
  }

  return (
    <section className="text-preview pdf-preview" aria-label={tr("PDF 预览：{name}", { name })} onKeyDown={onKey}>
      <div className="text-preview-toolbar pdf-toolbar" role="toolbar" aria-label={tr("PDF 翻页与缩放")}>
        <div className="pdf-nav">
          <button type="button" className="btn small" disabled={page <= 1} onClick={() => goTo(page - 1)} aria-label={tr("上一页")}>
            ‹ {tr("上一页")}
          </button>
          <form className="pdf-jump" onSubmit={submitJump}>
            <input
              type="text"
              inputMode="numeric"
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={submitJump}
              aria-label={tr("页码")}
            />
            <span className="muted small">/ {tr("共 {n} 页", { n: total })}</span>
          </form>
          <button type="button" className="btn small" disabled={page >= total} onClick={() => goTo(page + 1)} aria-label={tr("下一页")}>
            {tr("下一页")} ›
          </button>
        </div>
        <div className="seg pdf-zoom-seg" role="group" aria-label={tr("PDF 缩放")}>
          <button type="button" className={zoom === "fit" ? "active" : ""} aria-pressed={zoom === "fit"} onClick={() => setZoom("fit")}>
            {tr("适应宽度")}
          </button>
          <button type="button" className={zoom === "100" ? "active" : ""} aria-pressed={zoom === "100"} onClick={() => setZoom("100")}>
            100%
          </button>
          <button type="button" className={zoom === "150" ? "active" : ""} aria-pressed={zoom === "150"} onClick={() => setZoom("150")}>
            150%
          </button>
        </div>
      </div>
      <div className={`pdf-scroll zoom-${zoom}`} ref={scroller} tabIndex={0} role="document" aria-label={tr("第 {page} 页，共 {total} 页", { page, total })}>
        {imgError ? (
          <div className="text-preview-state" role="alert">
            <p>{tr("第 {page} 页渲染失败，请重试或下载原文件。", { page })}</p>
            <div className="row">
              <button type="button" className="btn small" onClick={() => { setImgError(false); setImgLoading(true); }}>
                {tr("重试")}
              </button>
              {download}
            </div>
          </div>
        ) : (
          <div className="pdf-page-frame">
            {imgLoading && <div className="pdf-loading muted small">{tr("正在渲染第 {page} 页…", { page })}</div>}
            <img
              key={`${id}:${page}:${dpi}:${attempt}`}
              src={pageSrc}
              alt={tr("{name} 第 {page} 页", { name, page })}
              className="pdf-page-img"
              onLoad={(event) => {
                const image = event.currentTarget;
                image.style.setProperty("--pdf-raster-width", `${image.naturalWidth}px`);
                setImgLoading(false);
              }}
              onError={() => {
                setImgLoading(false);
                setImgError(true);
              }}
            />
          </div>
        )}
      </div>
    </section>
  );
}
