import { useMobileBack } from "./useMobileBack";
import { useCallback, useContext, Component, lazy, type ReactNode, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError, RevisionFamily, RevisionVersion, url } from "../api";
import { formatBytes, formatDateTime } from "../format";
import FileBadge from "./FileBadge";
import Clamp from "./Clamp";
import Icon from "./Icon";
import { LEFT_EDGE, usePhoneSwipe } from "../usePhoneSwipe";
import { RouteVisible, usePhone } from "../layout";
import { prefersFullMotion } from "../spring";
import "./ImageGroup.css";
import { tr } from "../i18n";
import { canSystemShareFiles, localOfficeOpenLabel, openAttachmentViaSystemShare, useLocalAttachment } from "../localFileCache";
import { notify } from "./Dialog";
import ReturnRevision from "./ReturnRevision";
import TextPreview from "./TextPreview";

type Available = Extract<RevisionVersion, { available: true }>;

// Keep the heavier document readers out of the conversation bundle.
const PdfPreview = lazy(() => import("./PdfPreview"));
const ArchivePreview = lazy(() => import("./ArchivePreview"));
const OfficePreview = lazy(() => import("./OfficePreview"));

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;
function fmtAudioDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

export interface ViewerTarget {
  id: string; // the attachment to show
  nav?: string[]; // other files to step through with ‹ › (e.g. one round's deliverables)
  album?: boolean; // nav is one message's pictures: show the position in the group
  play?: boolean; // opened from a GIF's play mark: start playing
  page?: number; // initial 1-based page for PDF preview (e.g. from search results)
}

interface Props {
  target: ViewerTarget;
  readOnly?: boolean;
  canModerate?: boolean;
  currentUserId?: number | null;
  onClose: () => void;
  onLocate?: (seq: number, attachmentId: string, listAttachmentId: string) => void;
  onDelete?: (att: { id: string; original_name: string; size_bytes: number }) => void;
  deleting?: ReadonlySet<string>;
  conversationId?: string;
  conversationTitle?: string;
  sourceForAttachment?: (id: string) => { conversation_id: string; conversation_title?: string | null } | undefined;
}

const PEEK_GAP = 24; // between two pictures of a strip; ImageGroup.css uses the same value

const view = (id: string) => url(`/api/attachments/${id}/view`);
const still = (id: string) => url(`/api/attachments/${id}/thumbnail`);

/** A failed format-specific reader must not take the viewer or the underlying conversation with it. */
class PreviewCanvas extends Component<{ file: Available; className: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { className, file, children } = this.props;
    return (
      <div className={className}>
        {this.state.failed ? (
          <div className="viewer-msg">
            <div role="alert">{tr("这个文件无法生成预览。")}</div>
            <a className="btn small" href={url(`/api/attachments/${file.attachment_id}/content`)} download={file.original_name}>{tr("下载原文件")}</a>
          </div>
        ) : children}
      </div>
    );
  }
}

function who(v: Available, currentUserId?: number | null): string {
  if (!v.by) return tr("未知来源");
  if (v.by.kind === "token") return v.by.name ?? tr("智能体");
  if (v.by.kind === "im") return v.by.provider;
  if (v.author_user_id != null && currentUserId != null && v.author_user_id !== currentUserId && v.author_name) {
    return v.author_name;
  }
  return v.author_name && currentUserId == null ? v.author_name : tr("你");
}


function useBox(ref: React.RefObject<HTMLElement | null>) {
  const [box, setBox] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Fit media inside the content box. On phones, padding also reserves the version switch.
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBox({ w: Math.floor(width), h: Math.floor(height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return box;
}

/** One image (or video / audio) at an explicit size; a GIF stays still until played. */
function Picture({
  v,
  width,
  playing,
  localBlobUrl,
  onFail,
  onSize,
}: {
  v: Available;
  width: number;
  playing?: boolean;
  localBlobUrl?: string | null;
  onFail: (attachmentId: string) => void;
  onSize: (w: number, h: number) => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [rateIdx, setRateIdx] = useState(0);
  const [lockedMediaSrc, setLockedMediaSrc] = useState<string | null>(null);
  const [painted, setPainted] = useState("");
  useEffect(() => {
    setDuration(null);
    setRateIdx(0);
    setLockedMediaSrc(null);
    if (v.preview === "audio" && v.mime && typeof document !== "undefined") {
      if (document.createElement("audio").canPlayType(v.mime) === "") onFail(v.attachment_id);
    }
  }, [v.attachment_id, v.preview, v.mime, onFail]);
  // Keep the exact src attribute during playback. currentSrc is absolute,
  // so assigning it back to a relative src would restart the media element.
  const mediaSrc = lockedMediaSrc ?? localBlobUrl ?? view(v.attachment_id);
  if (v.preview === "audio") {
    const rate = PLAYBACK_RATES[rateIdx];
    const durText = fmtAudioDuration(duration);
    return (
      <div className="viewer-audio-card">
        <FileBadge name={v.original_name} mime={v.mime} />
        <div className="viewer-audio-name">{v.original_name}</div>
        {durText && <div className="muted small">{durText} · {formatBytes(v.size_bytes)}</div>}
        <div className="audio-controls-row">
          <audio
            ref={audioRef}
            src={mediaSrc}
            controls
            tabIndex={0}
            preload="metadata"
            aria-label={tr("音频：{original_name}", { original_name: v.original_name })}
            onPlay={() => setLockedMediaSrc(mediaSrc)}
            onEnded={() => setLockedMediaSrc(null)}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setDuration(d);
              e.currentTarget.playbackRate = rate;
            }}
            onError={() => onFail(v.attachment_id)}
          />
          <button
            type="button"
            className="audio-speed-btn"
            onClick={() => {
              const nextIdx = (rateIdx + 1) % PLAYBACK_RATES.length;
              setRateIdx(nextIdx);
              if (audioRef.current) audioRef.current.playbackRate = PLAYBACK_RATES[nextIdx];
            }}
            aria-label={tr("切换播放倍速（当前 {rate}x）", { rate })}
            title={tr("切换播放倍速")}
          >
            {rate}x
          </button>
        </div>
      </div>
    );
  }
  if (v.preview === "video")
    return (
      // Native controls: play/pause, seeking, volume and fullscreen. No autoplay, so no unexpected sound.
      <video
        src={mediaSrc}
        controls
        tabIndex={0}
        preload="metadata"
        playsInline
        style={width ? { width } : undefined}
        aria-label={tr("视频：{original_name}", { original_name: v.original_name })}
        onPlay={() => setLockedMediaSrc(mediaSrc)}
        onEnded={() => setLockedMediaSrc(null)}
        onLoadedMetadata={(e) => onSize(e.currentTarget.videoWidth, e.currentTarget.videoHeight)}
        onError={() => onFail(v.attachment_id)}
      />
    );
  // Cached SVGs contain the original XML. Only the server's rasterized
  // preview belongs on the canvas, including in side-by-side comparisons.
  const src = v.preview === "svg"
    ? view(v.attachment_id)
    : v.preview === "gif" && !playing
      ? still(v.attachment_id)
      : (localBlobUrl ?? view(v.attachment_id));
  return (
    <img
      src={src}
      alt={tr("第 {version} 版：{original_name}", { version: v.version, original_name: v.original_name })}
      // Until the original arrives, its thumbnail fills the same box, so stepping never flashes blank.
      style={width ? { width, ...(v.image_width && v.image_height && painted !== src ? {
        aspectRatio: `${v.image_width} / ${v.image_height}`, background: `#fff url("${still(v.attachment_id)}") center / 100% 100%`,
      } : {}) } : undefined}
      draggable={false}
      onError={() => onFail(v.attachment_id)}
      onLoad={(e) => {
        const img = e.currentTarget;
        setPainted(src);
        // Still frames are thumbnails: keep the original's size for the scale.
        if (!(v.preview === "gif" && !playing)) onSize(img.naturalWidth, img.naturalHeight);
      }}
    />
  );
}

export default function FileViewer({ target, readOnly = false, canModerate = true, currentUserId, onClose, onLocate, onDelete, deleting, conversationId, conversationTitle, sourceForAttachment }: Props) {
  const routeVisible = useContext(RouteVisible);
  // Switching sides uses the loaded family. All actions follow the visible version.
  const [requestedId, setRequestedId] = useState(target.id);
  const [pair, setPair] = useState<{ active: string; other: string } | null>(null);
  const id = pair?.active ?? requestedId;
  const listAttachment = useRef(target.id);
  const [fam, setFam] = useState<RevisionFamily | null>(null);
  // Neighbouring files are read ahead, so their pictures can follow a swipe.
  const [families, setFamilies] = useState<Record<string, RevisionFamily>>({});
  const requested = useRef(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<{ message: string; retry: boolean } | null>(null);
  const [zoom, setZoom] = useState<"fit" | number>("fit");
  const [playing, setPlaying] = useState(!!target.play);
  const first = useRef(true);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [sizes, setSizes] = useState<Record<string, { w: number; h: number }>>({});
  const stage = useRef<HTMLDivElement>(null);
  const info = useRef<HTMLElement>(null);
  const box = useBox(stage);
  const narrow = usePhone();
  const openedOnPhone = useRef(narrow);
  useMobileBack(openedOnPhone.current, onClose);

  useEffect(() => {
    let current = true;
    setError(null);
    async function load() {
      try {
        const f = await api<RevisionFamily>("GET", `/api/attachments/${requestedId}/revisions`);
        if (!current) return; // the reader has switched files or closed the preview
        setFam(f);
        setFamilies(all => ({ ...all, [requestedId]: f }));
        setError(null);
      } catch (e) {
        if (!current) return;
        const status = e instanceof ApiError ? e.status : 0;
        setError({ message: (e as Error).message, retry: status === 0 || status === 429 || status >= 500 }); // may pass
      }
    }
    load();
    return () => { current = false; };
  }, [requestedId, attempt]);
  useEffect(() => {
    if (!first.current) setPlaying(false); // the GIF the viewer was opened to play keeps playing
    first.current = false;
    setZoom("fit");
  }, [id]);

  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  const versions = fam?.versions ?? [];
  const avail = versions.filter((x): x is Available => x.available);
  const cur = error ? undefined : avail.find(x => x.attachment_id === id);
  const source = sourceForAttachment?.(listAttachment.current);
  const [openingOffice, setOpeningOffice] = useState(false);
  // Preview, cache and system share must all refer to the selected revision.
  const fileMeta = cur ? {
    attachmentId: cur.attachment_id,
    sha256: cur.sha256,
    originalName: cur.original_name,
    mime: cur.mime,
    preview: cur.preview,
    sizeBytes: cur.size_bytes,
    conversationId: source?.conversation_id ?? conversationId ?? null,
    conversationTitle: source?.conversation_title ?? conversationTitle ?? null,
    messageSeq: cur.seq,
  } : null;
  const curLocal = useLocalAttachment(fileMeta);
  useEffect(() => {
    if (cur) curLocal.autoCacheOnOpenOrPlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.attachment_id]);
  const nav = target.nav && target.nav.length > 1 ? target.nav : null;
  const isImage = (x?: Available) => x?.preview === "image" || x?.preview === "svg" || x?.preview === "gif";
  const candidates = isImage(cur) ? avail.filter((x) => x.attachment_id !== id && isImage(x)) : [];
  // Versions can branch. Prefer the declared base, then name an available alternative explicitly.
  const base = candidates.find((x) => x.attachment_id === cur?.revises_attachment_id);
  const suggested = base ?? [...candidates].reverse().find((x) => cur && x.version < cur.version) ?? candidates[0];
  const other = candidates.find((x) => x.attachment_id === pair?.other);
  const compare = !!other;
  const panes = [cur, other].filter((v): v is Available => !!v).sort((a, b) => a.version - b.version);

  const position = nav ? nav.indexOf(nav.includes(id) ? id : listAttachment.current) : -1;
  function idAt(dir: 1 | -1): string | undefined {
    if (nav) return position < 0 ? undefined : nav[position + dir];
    return cur ? avail[avail.indexOf(cur) + dir]?.attachment_id : undefined;
  }
  function pictureAt(dir: 1 | -1): Available | undefined {
    const next = idAt(dir);
    const all = nav ? (next && families[next]?.versions) || [] : avail;
    const v = all.find((x): x is Available => x.available && x.attachment_id === next);
    return isImage(v) ? v : undefined;
  }
  const strip = isImage(cur) && !compare && zoom === "fit" && !!(nav || avail.length > 1);
  const ahead = strip && nav ? [idAt(-1), idAt(1)].filter(x => x && !families[x]).join("\n") : "";
  useEffect(() => {
    for (const next of ahead ? ahead.split("\n") : []) {
      if (requested.current.has(next)) continue;
      requested.current.add(next);
      // Only a head start: opening the file reads it again and reports any error.
      api<RevisionFamily>("GET", `/api/attachments/${next}/revisions`)
        .then(f => setFamilies(all => (all[next] ? all : { ...all, [next]: f })), () => {});
    }
  }, [ahead]);

  // The next picture continues from where the finger (or the step button) left the strip.
  const slideFrom = useRef<number | null>(null);
  useLayoutEffect(() => {
    const from = slideFrom.current;
    slideFrom.current = null;
    if (from === null || !prefersFullMotion()) return;
    const motion = stage.current?.querySelector(".viewer-pane.strip")?.animate(
      { translate: [`${from}px 0`, "0px 0"] }, { duration: 260, easing: "cubic-bezier(.22, 1, .36, 1)" });
    return () => motion?.cancel();
  }, [id]);

  function selectFile(next: string) {
    setPair(null);
    if (families[next]) setFam(families[next]);
    setRequestedId(next);
  }

  function step(dir: 1 | -1, dragged = 0) {
    slideFrom.current = strip && pictureAt(dir) ? dragged + dir * (paneSpan() + PEEK_GAP) : null;
    if (nav) {
      const base = nav.includes(id) ? id : listAttachment.current;
      const i = nav.indexOf(base);
      const next = i >= 0 ? nav[i + dir] : undefined;
      if (next) {
        listAttachment.current = next;
        selectFile(next);
      }
    } else if (avail.length > 1 && cur) {
      const i = avail.indexOf(cur);
      const next = avail[i + dir];
      if (next) selectFile(next.attachment_id);
    }
  }

  const paneSpan = () => stage.current?.querySelector<HTMLElement>(".viewer-pane")?.offsetWidth ?? 0;

  useEffect(() => {
    if (!routeVisible) return;
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.defaultPrevented || e.isComposing || document.querySelector(".dialog-confirm")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
      else if (t.closest("input, textarea, select, video, audio")) return;
      else if (t.closest(".viewer-canvas.text")) return; // document previews own their navigation and scrolling
      else if (cur?.preview === "pdf") return; // PdfPreview owns ArrowLeft / ArrowRight page turning
      else if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  function onTab(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab") return;
    // Native media controls live inside the browser's shadow tree. Let it traverse those controls;
    // manually advancing our light-DOM list here skips the player before it can receive a key.
    if ((e.target as HTMLElement).closest("video, audio")) return;
    const controls = [...e.currentTarget.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, summary, video[controls], audio[controls], [tabindex]")]
      .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && (typeof el.checkVisibility === "function" ? el.checkVisibility() : el.getClientRects().length > 0)); // checkVisibility: Safari 17.4+
    const index = controls.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    const next = e.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length;
    controls[next]?.focus();
  }

  // Only side-by-side versions share a scale. A hidden portrait must not shrink the visible landscape.
  const natural = (v?: Available) => (v ? sizes[v.attachment_id] ?? (v.image_width && v.image_height ? { w: v.image_width, h: v.image_height } : null) : null);
  const paneW = compare && !narrow ? (box.w - 24) / 2 : box.w;
  const paneH = box.h - (compare ? 30 : 0);
  const shown = narrow && cur ? [cur] : panes;
  const fit = Math.min(1, ...shown.map((v) => {
    const n = natural(v);
    return n ? Math.min(paneW / n.w, paneH / n.h) : 1;
  }));
  const scale = zoom === "fit" ? fit : zoom;
  // 与第 N 版对比 sits below the picture on a phone. Come back up, so the version switch is in full view.
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (compare && narrow) body.current?.scrollTo({ top: 0 });
  }, [compare, narrow]);
  const widthOf = (v?: Available) => {
    const n = natural(v);
    return n ? Math.max(1, Math.round(n.w * scale)) : 0;
  };
  const markFailed = useCallback((vid: string) => setFailed((s) => new Set(s).add(vid)), []);
  const setSize = (vid: string, w: number, h: number) => setSizes((s) => (s[vid]?.w === w && s[vid]?.h === h ? s : { ...s, [vid]: { w, h } }));

  const viewerCovered = () =>
    !!document.querySelector(".menu-layer, .dialog-backdrop, dialog[open], [aria-modal=true]:not(.viewer, .side-panel)");
  const swipeImage = usePhoneSwipe(id, narrow && routeVisible && !compare && zoom === "fit" &&
    isImage(cur) && (nav || avail.length > 1) ? {
      direction: "horizontal", threshold: 56,
      // Follow the finger to the next picture; give only a little at either end of the group.
      travel: signed => pictureAt(signed < 0 ? 1 : -1) ? box.w : idAt(signed < 0 ? 1 : -1) ? 82 : 24,
      accept: (el, x) => x > LEFT_EDGE && !el.closest("a, button:not(.viewer-play-big)") && !viewerCovered(),
      commit: (sign, dragged) => step(sign < 0 ? 1 : -1, dragged),
    } : null);
  const edgeClose = usePhoneSwipe(id + ":edge", narrow && routeVisible && !compare && zoom === "fit" ? {
    direction: "right", edge: "left", threshold: 64, travel: 220,
    accept: el => !el.closest("button, a, input, select, textarea, video, audio") && !viewerCovered(),
    commit: onClose,
  } : null);
  const steps = (nav || avail.length > 1) && (
    <>
      <button className="viewer-step prev" onClick={() => step(-1)} aria-disabled={!idAt(-1) || undefined} aria-label={tr("上一个")}>
        <Icon name="back" size={22} />
      </button>
      <button className="viewer-step next" onClick={() => step(1)} aria-disabled={!idAt(1) || undefined} aria-label={tr("下一个")}>
        <Icon name="chevron" size={22} />
      </button>
    </>
  );

  const textActions = narrow && fileMeta && cur?.text_preview && !cur.preview && !compare && !curLocal.officeApp;
  const download = cur && (
    <a
      className={curLocal.officeApp ? "viewer-row" : "btn primary viewer-main"}
      href={curLocal.localBlobUrl ?? url(`/api/attachments/${cur.attachment_id}/content`)}
      download={cur.original_name}
      onClick={(e) => {
        if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
          e.preventDefault();
          void curLocal.saveToDisk().then((res) => {
            if (res && res.boundPath) {
              notify(tr("已写入本机文件夹：{path}", { path: res.boundPath }), "info");
            }
          });
        }
      }}
      tabIndex={0}
    >
      <Icon name="download" size={17} /> {tr("下载原文件")}
    </a>
  );

  return (
    <div className="viewer" onTouchStart={edgeClose} role="dialog" aria-modal="true" onKeyDown={onTab} aria-label={cur ? tr("预览 {original_name}", { original_name: cur.original_name }) : tr("预览")}>
      <div className="viewer-bar">
        <span className="viewer-title">
          {cur ? cur.original_name : error ? tr("无法打开") : tr("加载中…")}
          {avail.length > 1 && cur && <span className="viewer-ver"> {tr("· 第 {version} 版，共 {n} 版", { version: cur.version, n: versions.length })}</span>}
        </span>
        {target.album && nav && position >= 0 && <span className="viewer-count">{position + 1} / {nav.length}</span>}
        {narrow && steps}
        {isImage(cur) && !compare && (
          <span className="viewer-zoom" role="group" aria-label={tr("缩放")}>
            <button className="icon-btn" onClick={() => setZoom((z) => Math.max(0.1, (z === "fit" ? fit : z) / 1.25))} aria-label={tr("缩小")}>
              −
            </button>
            <button className="viewer-zoom-fit" onClick={() => setZoom("fit")} aria-pressed={zoom === "fit"}>{tr("适应")}</button>
            <button className="viewer-zoom-fit" onClick={() => setZoom(1)} aria-pressed={zoom === 1}>
              100%
            </button>
            <button className="icon-btn" onClick={() => setZoom((z) => Math.min(8, (z === "fit" ? fit : z) * 1.25))} aria-label={tr("放大")}>
              +
            </button>
          </span>
        )}
        <button ref={closeButton} className="icon-btn" onClick={onClose} aria-label={tr("关闭预览")} title={tr("关闭（Esc）")} tabIndex={0}>
          <Icon name="close" size={20} />
        </button>
      </div>

      <div className="viewer-body" ref={body}>
        <div className={`viewer-stage${compare && !narrow ? " two" : ""}`} ref={stage}>
          {!narrow && steps}
          {error && (
            <div className="viewer-msg" role="alert">
              {tr("无法打开：{error}", { error: error.message })}
              {error.retry && (
                <button className="btn small" onClick={() => setAttempt(n => n + 1)}>
                  {tr("重试")}
                </button>
              )}
            </div>
          )}
          {compare && narrow && (
            <div className="seg viewer-switch" role="group" aria-label={tr("切换版本")}>
              {panes.map((v) => (
                <button
                  key={v.attachment_id}
                  className={v === cur ? "active" : ""}
                  aria-pressed={v === cur}
                  onClick={() => { if (v !== cur) setPair({ active: v.attachment_id, other: id }); }}
                >{tr("第 {version} 版", { version: v.version })}</button>
              ))}
            </div>
          )}
          {shown.map((v) =>
            (
              <figure key={v.attachment_id} className={`viewer-pane${strip ? " strip" : ""}`} onTouchStart={swipeImage} data-swipe-image={swipeImage ? "true" : undefined}>
                {compare && (
                  <figcaption>{tr("第 {version} 版{v} {v2} · {v3} · {v4}", { version: v.version, v: v.version === 1 && v.role === "original" ? tr("（原稿）") : "", v2: v.attachment_id === id ? tr("（当前选择）") : "", v3: who(v), v4: formatDateTime(v.created_at) })}</figcaption>
                )}
                <PreviewCanvas file={v} className={`viewer-canvas${((v.text_preview && !v.preview) || v.preview === "pdf" || v.preview === "archive" || v.preview === "office") && !compare ? " text" : ""}`}>
                  {v.preview === "pdf" && !compare ? (
                    <Suspense fallback={<div className="text-preview-state" role="status">{tr("正在读取 PDF…")}</div>}>
                      <PdfPreview
                        key={v.attachment_id}
                        id={v.attachment_id}
                        name={v.original_name}
                        initialPage={v.attachment_id === target.id ? target.page : undefined}
                        onClose={onClose}
                      />
                    </Suspense>
                  ) : v.preview === "office" && !compare ? (
                    <Suspense fallback={<div className="text-preview-state" role="status">{tr("正在解析文档内容…")}</div>}>
                      <OfficePreview key={v.attachment_id} attachmentId={v.attachment_id} originalName={v.original_name} hideOpenButton />
                    </Suspense>
                  ) : v.preview === "archive" && !compare ? (
                    <Suspense fallback={<div className="text-preview-state" role="status">{tr("正在读取压缩包目录…")}</div>}>
                      <ArchivePreview key={v.attachment_id} attachmentId={v.attachment_id} originalName={v.original_name} />
                    </Suspense>
                  ) : v.text_preview && !v.preview && !compare ? (
                    <TextPreview key={v.attachment_id} id={v.attachment_id} name={v.original_name} size={v.size_bytes} onClose={onClose} />
                  ) : !v.preview || failed.has(v.attachment_id) ? (
                    <div className="viewer-msg">
                      <FileBadge name={v.original_name} mime={v.mime} />
                      <div>{tr("{v} 原文件可以下载。", { v: v.preview === "video"
                          ? tr("这个视频无法在浏览器中播放（可能是编码或格式不受支持）。")
                          : v.preview === "audio"
                            ? tr("这段音频无法在浏览器中播放（可能是编码或格式不受支持）。")
                            : v.preview
                              ? tr("这个文件无法生成预览。")
                              : tr("这种文件暂不支持预览。") })}</div>
                      <div className="row" style={{ justifyContent: "center" }}>
                        {v.attachment_id === cur?.attachment_id && curLocal.officeApp && (
                          <button
                            type="button"
                            className="btn small primary"
                            onClick={() =>
                              void curLocal.openInOffice().catch((err) =>
                                notify(tr("无法唤起本地应用：{message}", { message: (err as Error).message })),
                              )
                            }
                          >
                            {localOfficeOpenLabel(curLocal.officeApp.appName)}
                          </button>
                        )}
                        <a className="btn small" href={url(`/api/attachments/${v.attachment_id}/content`)} download={v.original_name}>{tr("下载原文件")}</a>
                      </div>
                    </div>
                  ) : (
                    <div className="viewer-media">
                      <Picture
                        v={v}
                        width={widthOf(v)}
                        playing={playing && !compare}
                        localBlobUrl={v.attachment_id === cur?.attachment_id ? curLocal.localBlobUrl : null}
                        onFail={markFailed}
                        onSize={(w, h) => setSize(v.attachment_id, w, h)}
                      />
                      {v.preview === "gif" && !compare && !playing && (
                        <button className="viewer-play-big" onClick={() => setPlaying(true)} aria-label={tr("播放动图")}>
                          <Icon name="play" size={34} />
                          <span>{tr("播放")}</span>
                        </button>
                      )}
                    </div>
                  )}
                </PreviewCanvas>
                {strip && ([-1, 1] as const).map((dir) => {
                  const near = pictureAt(dir);
                  const n = natural(near);
                  return near && (
                    <div key={near.attachment_id} className={`viewer-peek ${dir < 0 ? "prev" : "next"}`} aria-hidden>
                      <img src={still(near.attachment_id)} alt="" draggable={false}
                        style={n && box.w ? { width: Math.round(n.w * Math.min(1, box.w / n.w, box.h / n.h)) } : undefined} />
                    </div>
                  );
                })}
              </figure>
            ),
          )}
          {cur?.preview === "gif" && !compare && playing && (
            <button className="btn small viewer-play" onClick={() => setPlaying(false)}>{tr("暂停")}</button>
          )}
        </div>

        {textActions && (
          <div className="viewer-text-actions">
            <button type="button" className="btn" onClick={() => {
              info.current?.focus({ preventScroll: true });
              info.current?.scrollIntoView({ block: "start" });
            }}>
              {tr("文件信息")} <Icon name="chevronDown" size={16} />
            </button>
            {download}
          </div>
        )}
        {cur && fileMeta && (
          <aside ref={info} tabIndex={textActions ? 0 : undefined} className="viewer-info" aria-label={tr("文件信息")}>
            <header key={cur.attachment_id} className="viewer-head">
              <FileBadge name={cur.original_name} mime={cur.mime} className="small-badge" />
              <div>
                <div className="viewer-name">{cur.original_name}</div>
                <div className="viewer-facts">
                  <span>{who(cur)}{cur.role === "generated" && <span className="tag generated">{tr("生成")}</span>}</span>
                  <span>{formatBytes(cur.size_bytes)} · {formatDateTime(cur.created_at)}</span>
                </div>
              </div>
            </header>
            {cur.change_note ? (
              <p key={cur.attachment_id + ":note"} className="viewer-note">{cur.change_note}</p>
            ) : (
              cur.message_text && <Clamp key={cur.attachment_id + ":note"} className="viewer-note" text={cur.message_text} lines={5} />
            )}
            {cur.round && (
              <div className="viewer-round">
                <div className="small muted">{tr("任务第 {number} 轮的成果{v}", { number: cur.round.number, v: cur.round.files.length > 1 ? tr("（本轮共 {n} 个文件）", { n: cur.round.files.length }) : "" })}</div>
                {cur.round.files.length > 1 && (
                  <div className="viewer-round-files" role="group" aria-label={tr("同一轮的文件")}>
                    {cur.round.files.map((f) => (
                      <button
                        key={f.attachment_id}
                        className={`chip${f.attachment_id === id ? " active" : ""}`}
                        aria-pressed={f.attachment_id === id}
                        title={f.original_name}
                        onClick={() => selectFile(f.attachment_id)}
                      >
                        {f.original_name.length > 22 ? `${f.original_name.slice(0, 18)}…` : f.original_name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {cur.revises_attachment_id && (
              <div className="muted small viewer-base">
                {cur.based_on_available !== false && cur.based_on_version
                  ? cur.based_on_older
                    ? tr("基于第 {based_on_version} 版修改（当时已有更新的版本）", { based_on_version: cur.based_on_version })
                    : tr("基于第 {based_on_version} 版修改", { based_on_version: cur.based_on_version })
                  : tr("基于一个已删除的版本修改")}
              </div>
            )}
            <div className="viewer-actions">
              {curLocal.officeApp && (
                <button
                  type="button"
                  className="btn primary viewer-main"
                  disabled={openingOffice}
                  onClick={() => {
                    setOpeningOffice(true);
                    void curLocal
                      .openInOffice()
                      .catch((err) => notify(tr("无法唤起本地应用：{message}", { message: (err as Error).message })))
                      .finally(() => setOpeningOffice(false));
                  }}
                >
                  {localOfficeOpenLabel(curLocal.officeApp.appName)}
                </button>
              )}
              {!textActions && download}
              {suggested && (
                <button className="viewer-row" aria-pressed={compare}
                  onClick={() => compare ? selectFile(id) : setPair({ active: id, other: suggested.attachment_id })}>
                  <Icon name="columns" size={17} />
                  {compare ? tr("退出对比") : tr("与第 {version} 版对比", { version: suggested.version })}
                </button>
              )}
              {!readOnly && fam?.conversation_id && cur.message_id && !compare && (
                <ReturnRevision key={cur.attachment_id} conversationId={fam.conversation_id}
                  title={source?.conversation_title || conversationTitle} name={cur.original_name}
                  base={cur.attachment_id} version={cur.version} older={cur.attachment_id !== fam.latest_attachment_id}
                  onReturned={selectFile} />
              )}
              {onLocate && cur.seq != null && (
                <button className="viewer-row viewer-locate" onClick={() => { onClose(); onLocate(cur.seq!, cur.attachment_id, listAttachment.current); }}><Icon name="locate" size={17} /> {tr("在会话中定位")}</button>
              )}
              {(!curLocal.officeApp || !(window as Window & { __convaultNativeOffice?: boolean }).__convaultNativeOffice) && canSystemShareFiles() && (
                <button
                  type="button"
                  className="viewer-row"
                  onClick={() =>
                    void openAttachmentViaSystemShare(fileMeta).catch((err) =>
                      notify(tr("无法唤起本地应用：{message}", { message: (err as Error).message })),
                    )
                  }
                >
                  <Icon name="external" size={17} /> {tr("用系统应用打开")}
                </button>
              )}
              {curLocal.status === "cached" ? (
                <button
                  type="button"
                  className="viewer-row"
                  onClick={() => void curLocal.removeFromLocal()}
                  title={tr("已缓存到本机，点击可从本地缓存移除（保留服务器原件）")}
                >
                  <Icon name="check" size={17} className="viewer-done" /> {tr("已缓存到本地")}
                </button>
              ) : (
                <button
                  type="button"
                  className="viewer-row"
                  disabled={curLocal.status === "downloading"}
                  onClick={() => void curLocal.cacheToLocal()}
                  title={tr("缓存到浏览器本地存储，下次播放或查看零网络延迟")}
                >
                  <Icon name="install" size={17} />{" "}
                  {curLocal.status === "downloading"
                    ? tr("缓存中 {p}%", { p: curLocal.progress ?? 0 })
                    : tr("缓存到本地")}
                </button>
              )}
            </div>
            {compare && (
              <label className="field small">
                <span>{tr("与哪个版本对比")}</span>
                <select value={other.attachment_id} onChange={(e) => setPair({ active: id, other: e.target.value })}>
                  {candidates.map((x) => (
                    <option key={x.attachment_id} value={x.attachment_id}>{tr("第 {version} 版 · {original_name}", { version: x.version, original_name: x.original_name })}</option>
                  ))}
                </select>
              </label>
            )}
            {versions.length > 1 && (
              <div className="viewer-versions" role="list" aria-label={tr("版本")}>
                <h4 className="viewer-heading">{tr("版本")}</h4>
                {[...versions].reverse().map((v) =>
                  v.available ? (
                    <button key={v.attachment_id} role="listitem" className={`viewer-version${v.attachment_id === id ? " active" : ""}`} aria-current={v.attachment_id === id} onClick={() => selectFile(v.attachment_id)}>
                      {isImage(v) ? <img src={still(v.attachment_id)} alt="" /> : <FileBadge name={v.original_name} mime={v.mime} />}
                      <span>
                        <span className="vv-title">{tr("第 {version} 版{v} {v2}", { version: v.version, v: v.version === 1 && v.role === "original" ? tr(" · 原稿") : "", v2: v.attachment_id === fam?.latest_attachment_id ? tr(" · 最新") : "" })}</span>
                        <span className="vv-note">
                          {who(v, currentUserId)} · {v.change_note || v.original_name}
                        </span>
                      </span>
                    </button>
                  ) : (
                    <div key={v.attachment_id} role="listitem" className="viewer-version gone">{tr("第 {version} 版已删除", { version: v.version })}</div>
                  ),
                )}
              </div>
            )}
            <div className="viewer-more">
              <details className="viewer-tech">
                <summary><Icon name="chevron" size={15} />{tr("详细信息")}</summary>
                <div className="small mono">SHA-256 {cur.sha256}</div>
                <div className="small mono">{cur.attachment_id}</div>
                {cur.work_item_id && <div className="small mono">{tr("任务 {work_item_id}", { work_item_id: cur.work_item_id })}</div>}
              </details>
              {!readOnly && (
                <LinkEditor key={cur.attachment_id} cur={cur} onChanged={() => { selectFile(id); setAttempt(n => n + 1); }} />
              )}
              {!readOnly && onDelete && (canModerate || (currentUserId != null && cur.author_user_id === currentUserId)) && (
                <button
                  className="viewer-row danger"
                  onClick={() => onDelete({ id: cur.attachment_id, original_name: cur.original_name, size_bytes: cur.size_bytes })}
                  disabled={deleting?.has(cur.attachment_id)}
                >
                  <Icon name="trash" size={17} />
                  {deleting?.has(cur.attachment_id) ? tr("删除中…") : versions.length > 1 ? tr("删除这个版本") : tr("删除这个文件")}
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

/** Administrator action for older files: declare which earlier file this one revises. Never automatic. */
function LinkEditor({ cur, onChanged }: { cur: Available; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<{ id: string; original_name: string; created_at: string }[] | null>(null);
  const [pick, setPick] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || files) return;
    api<{ conversation_id: string }>("GET", `/api/attachments/${cur.attachment_id}`)
      .then((a) => api<{ items: { id: string; original_name: string; created_at: string }[] }>("GET", `/api/conversations/${a.conversation_id}/files?limit=100`))
      .then((r) => setFiles(r.items.filter((f) => f.id !== cur.attachment_id && f.created_at < cur.created_at)))
      .catch((e) => setError((e as Error).message));
  }, [open, files, cur]);
  async function save(base: string | null) {
    setError("");
    try {
      await api("PUT", `/api/attachments/${cur.attachment_id}/revision`, { revises_attachment_id: base, note: note || null });
      setOpen(false);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (cur.revises_attachment_id)
    return (
      <button className="viewer-row" onClick={() => save(null)}><Icon name="undoBoard" size={17} />{tr("取消与上一版的关联")}</button>
    );
  return (
    <details className="viewer-tech" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary><Icon name="chevron" size={15} />{tr("标记为更早文件的新版本…")}</summary>
      <p className="muted small">{tr("只在你确认这是同一份作品的修改版时使用。不会自动关联任何文件。")}</p>
      <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label={tr("更早的文件")}>
        <option value="">{tr("选择这个会话中更早的文件")}</option>
        {files?.map((f) => (
          <option key={f.id} value={f.id}>
            {f.original_name} · {formatDateTime(f.created_at)}
          </option>
        ))}
      </select>
      <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={tr("改了什么（可选）")} aria-label={tr("修改说明")} />
      {error && <div className="error-text small">{error}</div>}
      <button className="btn small" disabled={!pick} onClick={() => save(pick)}>{tr("保存关联")}</button>
    </details>
  );
}
