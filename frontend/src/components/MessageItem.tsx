import QuestionOptions from "./QuestionOptions";
import { collectionMenu, useCollection } from "./Collection";
import { CSSProperties, KeyboardEvent, ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, Attachment, Message, url } from "../api";
import { fileKind, formatBytes, formatDateTime, formatTime } from "../format";
import { confirmDialog, notify } from "./Dialog";
import FileBadge from "./FileBadge";
import Icon from "./Icon";
import { usePhoneSwipe } from "../usePhoneSwipe";
import Menu, { menuBlock } from "./Menu";
import { ForwardCardView } from "./Forward";
import { RequirementBriefCard } from "./RequirementBrief";
import { RiskSignalCallout } from "./RiskSignals";
import { KIND_LABEL } from "./WorkPanel";
import Clamp from "./Clamp";
import { AgentAvatar } from "./Agent";
import UserAvatar from "./UserAvatar";
import { usePhone } from "../layout";
import { tr } from "../i18n";
import { useLocalAttachment } from "../localFileCache";
import "./LocalCacheManager.css";
import { chatFormat, renderMarkdown } from "../markdown";
import { useAppearance } from "../characters/Character";
import { boardMessage, WhiteboardCard } from "./Whiteboard";
import "./ChatReading.css";
import ImageAlbum from "./ImageAlbum";
import "./ImageGroup.css";
import CorrectionCheck from "./CorrectionCheck";

interface DeleteProps {
  onDelete: (a: Attachment) => void;
  deleting: ReadonlySet<string>;
  canDelete?: boolean;
  hl?: boolean; // located from a search result
  messageSeq?: number;
  conversationTitle?: string | null;
}

/** A video in the stream: the first frame as poster (loaded as metadata only), duration and a play
 *  button. Nothing plays or makes sound until the viewer is opened and the user presses play. */
function VideoCard({ a, onOpen, onDelete, deleting, canDelete = true, hl, messageSeq, conversationTitle }: { a: Attachment; onOpen: () => void } & DeleteProps) {
  const [duration, setDuration] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const busy = deleting.has(a.id);
  const local = useLocalAttachment({
    attachmentId: a.id,
    sha256: a.sha256,
    originalName: a.original_name,
    mime: a.detected_mime ?? a.reported_mime,
    preview: a.preview,
    sizeBytes: a.size_bytes,
    conversationId: a.conversation_id,
    conversationTitle,
    messageSeq,
  });
  const posterSrc = local.localBlobUrl ? `${local.localBlobUrl}#t=0.1` : url(`/api/attachments/${a.id}/view#t=0.1`);
  return (
    <div className={`video-card${hl ? " att-highlight" : ""}`} id={`att-${a.id}`}>
      <button className="video-poster" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(); }} aria-label={tr("播放视频 {original_name}", { original_name: a.original_name })}>
        {!failed && (
          <video
            src={posterSrc}
            preload="metadata"
            muted
            playsInline
            tabIndex={-1}
            aria-hidden
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setFailed(true)}
          />
        )}
        <span className="play-mark" aria-hidden>
          <Icon name="play" size={22} />
        </span>
        {duration != null && <span className="video-duration">{fmtDuration(duration)}</span>}
      </button>
      <div className="video-meta">
        <span className="file-name" title={a.original_name}>
          {a.original_name}
        </span>
        <span className="file-sub">
          {a.provenance?.role === "generated" && <span className="tag generated">{tr("生成")}</span>}
          {formatBytes(a.size_bytes)} {tr("· 视频")}
          {local.status === "cached" && (
            <>
              {" "}
              <span className="local-cache-pill" title={tr("已缓存到本机，播放与拖动进度零延迟")}>
                {tr("已存本地")}
              </span>
            </>
          )}
        </span>
        <div className="video-meta-actions">
          <a
            className="download-btn"
            href={local.localBlobUrl ?? url(`/api/attachments/${a.id}/content`)}
            download={a.original_name}
            onClick={(e) => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
                e.preventDefault();
                void local.saveToDisk().then((res) => {
                  if (res?.boundPath) notify(tr("已写入本机文件夹：{path}", { path: res.boundPath }), "info");
                });
              }
            }}
            aria-label={tr("下载 {original_name}", { original_name: a.original_name })}
            title={tr("下载原文件")}
          >
            <Icon name="download" size={16} />
          </a>
          {canDelete && (
            <button className="icon-btn quiet-danger reveal" onClick={() => onDelete(a)} disabled={busy} aria-label={tr("删除文件 {original_name}", { original_name: a.original_name })} title={tr("删除文件")}>
              {busy ? <span className="small">{tr("删除中…")}</span> : <Icon name="trash" size={16} />}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const GROUP_TILES = 9;
/** Half-width tiles before the rows of three, so that no row is left with a gap. */
const leadTiles = (n: number) => (n < 5 ? 0 : (3 - (n % 3)) % 3 * 2);

function ImageThumb({ a, single, more = 0, onOpen, onDelete, deleting, canDelete = true, hl, messageSeq, conversationTitle }: { a: Attachment; single: boolean; more?: number; onOpen: () => void } & DeleteProps) {
  const [failed, setFailed] = useState(false);
  if (failed && single) return <FileCard a={a} onDelete={onDelete} deleting={deleting} canDelete={canDelete} hl={hl} onOpen={onOpen} messageSeq={messageSeq} conversationTitle={conversationTitle} />;
  const busy = deleting.has(a.id);
  // A lone image keeps (roughly) its shape: landscape up to 300px wide, portrait up to 260px tall.
  // The width is explicit: inside a shrink-to-fit message a percentage would resolve to 0 until
  // the image arrives, and the stream would jump.
  const r = a.image_width && a.image_height ? a.image_width / a.image_height : 4 / 3;
  const ratio = Math.min(2, Math.max(0.6, r));
  const style: CSSProperties | undefined = single ? { aspectRatio: String(ratio), width: Math.round(ratio >= 1 ? 300 : 260 * ratio) } : undefined;
  return (
    <div className={`thumb-wrap${hl ? " att-highlight" : ""}`} id={`att-${a.id}`} style={style}>
      <button
        className="thumb" data-phone-part="thumbnail"
        onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(); }}
        title={`${a.original_name} · ${formatBytes(a.size_bytes)}`}
        aria-label={a.preview === "gif" ? tr("播放动图 {original_name}", { original_name: a.original_name }) : undefined}
      >
        {failed ? (
          <span className="thumb-fallback">
            <FileBadge name={a.original_name} mime={a.detected_mime ?? a.reported_mime} />
            <span>{a.original_name}</span>
          </span>
        ) : (
          <img src={url(`/api/attachments/${a.id}/thumbnail`)} alt={a.original_name} loading="lazy" onError={() => setFailed(true)} />
        )}
        {more > 0 && <span className="thumb-more">+{more}</span>}
        {a.preview === "gif" && (
          <span className="play-mark" aria-hidden>
            <Icon name="play" size={20} />
          </span>
        )}
        {(a.preview === "gif" || a.revision) && (
          <span className="thumb-badges" aria-hidden>
            {a.preview === "gif" && <span className="thumb-badge">GIF</span>}
            {a.revision && <span className="thumb-badge">{tr("版本")}</span>}
          </span>
        )}
      </button>
      {canDelete && (
        <button className="thumb-del" onClick={() => onDelete(a)} disabled={busy} aria-label={tr("删除图片 {original_name}", { original_name: a.original_name })} title={tr("删除图片")}>
          {busy ? tr("删除中…") : <Icon name="trash" size={15} />}
        </button>
      )}
    </div>
  );
}

let audioProbe: HTMLAudioElement | null = null;
function canBrowserPlayAudio(mime: string | null | undefined): boolean {
  if (!mime || typeof document === "undefined") return true;
  if (!audioProbe) audioProbe = document.createElement("audio");
  return audioProbe.canPlayType(mime) !== "";
}

const AUDIO_RATES = [1, 1.25, 1.5, 2] as const;
function fmtDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

function AudioCard({ a, onOpen, onDelete, deleting, canDelete = true, hl, messageSeq, conversationTitle }: { a: Attachment; onOpen: () => void } & DeleteProps) {
  const busy = deleting.has(a.id);
  const mime = a.detected_mime ?? a.reported_mime;
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playError, setPlayError] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const [rateIdx, setRateIdx] = useState(0);
  const [lockedSrc, setLockedSrc] = useState<string | null>(null);
  const local = useLocalAttachment({
    attachmentId: a.id,
    sha256: a.sha256,
    originalName: a.original_name,
    mime,
    preview: a.preview ?? "audio",
    sizeBytes: a.size_bytes,
    conversationId: a.conversation_id,
    conversationTitle,
    messageSeq,
  });
  const playable = !playError && canBrowserPlayAudio(mime);
  const rate = AUDIO_RATES[rateIdx];
  const durText = fmtDuration(duration);
  const effectiveAudioSrc = lockedSrc ?? local.localBlobUrl ?? url(`/api/attachments/${a.id}/view`);
  return (
    <div className={`audio-card${hl ? " att-highlight" : ""}`} id={`att-${a.id}`}>
      <div className="audio-card-head">
        <span className="audio-card-icon" aria-hidden>
          <Icon name="mic" size={16} />
        </span>
        <button className="file-name-button" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(); }} aria-label={tr("预览 {original_name}", { original_name: a.original_name })}>
          {a.original_name}
        </button>
        <span className="muted small">{durText ? `${durText} · ${formatBytes(a.size_bytes)}` : formatBytes(a.size_bytes)}</span>
        {local.status === "cached" && (
          <span className="local-cache-pill" title={tr("已缓存到本机，反复收听与拖动零延迟")}>
            {tr("已存本地")}
          </span>
        )}
        <div className="file-card-actions push-end">
          {canDelete && (
            <button className="icon-btn quiet-danger reveal" onClick={() => onDelete(a)} disabled={busy} aria-label={tr("删除文件 {original_name}", { original_name: a.original_name })} title={tr("删除文件")}>
              {busy ? <span className="small">{tr("删除中…")}</span> : <Icon name="trash" size={16} />}
            </button>
          )}
          <a
            className="download-btn"
            href={local.localBlobUrl ?? url(`/api/attachments/${a.id}/content`)}
            download={a.original_name}
            onClick={(e) => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
                e.preventDefault();
                void local.saveToDisk().then((res) => {
                  if (res?.boundPath) notify(tr("已写入本机文件夹：{path}", { path: res.boundPath }), "info");
                });
              }
            }}
            aria-label={tr("下载 {original_name}", { original_name: a.original_name })}
            title={tr("下载")}
          >
            <Icon name="download" size={16} />
          </a>
        </div>
      </div>
      {playable ? (
        <div className="audio-controls-row">
          <audio
            ref={audioRef}
            className="audio-player"
            controls
            preload="metadata"
            src={effectiveAudioSrc}
            aria-label={tr("音频：{original_name}", { original_name: a.original_name })}
            onPlay={() => {
              setLockedSrc(effectiveAudioSrc);
              local.autoCacheOnOpenOrPlay();
            }}
            onEnded={() => setLockedSrc(null)}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setDuration(d);
              e.currentTarget.playbackRate = rate;
            }}
            onError={() => setPlayError(true)}
          />
          <button
            type="button"
            className="audio-speed-btn"
            onClick={() => {
              const nextIdx = (rateIdx + 1) % AUDIO_RATES.length;
              setRateIdx(nextIdx);
              if (audioRef.current) audioRef.current.playbackRate = AUDIO_RATES[nextIdx];
            }}
            aria-label={tr("切换播放倍速（当前 {rate}x）", { rate })}
            title={tr("切换播放倍速")}
          >
            {rate}x
          </button>
        </div>
      ) : (
        <div className="audio-unsupported muted small" role="note">
          {tr("当前浏览器不支持直接播放此音频格式，可下载原文件播放。")}
        </div>
      )}
    </div>
  );
}

function FileCard({ a, onDelete, deleting, canDelete = true, hl, onOpen, messageSeq, conversationTitle }: { a: Attachment; onOpen?: () => void } & DeleteProps) {
  const mime = a.detected_mime || a.reported_mime || tr("未知类型");
  const busy = deleting.has(a.id);
  const canPreview = (a.text_preview || a.preview === "pdf" || a.preview === "archive" || a.preview === "office") && !!onOpen;
  const local = useLocalAttachment({
    attachmentId: a.id,
    sha256: a.sha256,
    originalName: a.original_name,
    mime: a.detected_mime ?? a.reported_mime,
    preview: a.preview,
    sizeBytes: a.size_bytes,
    conversationId: a.conversation_id,
    conversationTitle,
    messageSeq,
  });
  return (
    <div className={`file-card${hl ? " att-highlight" : ""}`} id={`att-${a.id}`}>
      <FileBadge name={a.original_name} mime={a.detected_mime ?? a.reported_mime} />
      <div className="file-info">
        <div className="file-name" title={a.original_name}>
          {canPreview ? (
            <button className="file-name-button" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen!(); }} aria-label={tr("预览 {original_name}", { original_name: a.original_name })}>
              {a.original_name}
            </button>
          ) : (
            a.original_name
          )}
        </div>
        <div className="file-sub" title={`${mime}\nSHA-256: ${a.sha256}`}>
          {a.provenance?.role === "generated" && <span className="tag generated">{tr("生成")}</span>}
          {formatBytes(a.size_bytes)} · {fileKind(a.original_name, a.detected_mime ?? a.reported_mime).name}
          {local.status === "cached" && (
            <>
              {" "}
              <span className="local-cache-pill" title={tr("已缓存到本机，可随时零延迟导出")}>
                {tr("已存本地")}
              </span>
            </>
          )}
        </div>
      </div>
      <div className="file-card-actions">
        {canPreview && !a.revision && (
          <button className="link-btn small" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen!(); }}>{tr("预览")}</button>
        )}
        {a.revision && onOpen && (
          <button className="link-btn small" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpen(); }} title={tr("查看这个文件的各个版本")}>{tr("版本")}</button>
        )}
        {canDelete && (
          <button className="icon-btn quiet-danger reveal" onClick={() => onDelete(a)} disabled={busy} aria-label={tr("删除文件 {original_name}", { original_name: a.original_name })} title={tr("删除文件")}>
            {busy ? <span className="small">{tr("删除中…")}</span> : <Icon name="trash" size={17} />}
          </button>
        )}
        <a
          className="download-btn"
          href={local.localBlobUrl ?? url(`/api/attachments/${a.id}/content`)}
          download={a.original_name}
          onClick={(e) => {
            if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
              e.preventDefault();
              void local.saveToDisk().then((res) => {
                if (res?.boundPath) notify(tr("已写入本机文件夹：{path}", { path: res.boundPath }), "info");
              });
            }
          }}
          aria-label={tr("下载 {original_name}", { original_name: a.original_name })}
          title={tr("下载")}
        >
          <Icon name="download" size={17} />
        </a>
      </div>
    </div>
  );
}

function excerpt(text: string, n = 80): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(0, n - 1) + "…";
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      notify(tr("没能复制：浏览器不允许访问剪贴板。可以选中文字后手动复制。"));
    }
  }
  const mermaid = lang.toLowerCase() === "mermaid";
  return (
    <div className="msg-code-block">
      <div className="msg-code-head">
        <span className="msg-code-lang mono">{lang || tr("代码")}</span>
        {mermaid && <a className="mermaid-board" href="https://excalidraw.com/" target="_blank" rel="noopener noreferrer"
          title={tr("复制代码后，在 Excalidraw 中粘贴")}>{tr("打开白板")} <Icon name="external" size={13} /></a>}
        <button type="button" className="msg-code-copy" data-copied={copied} onClick={copyCode} aria-label={mermaid ? tr("复制 Mermaid 流程图") : tr("复制代码块")}>
          <Icon name={copied ? "check" : "copy"} size={13} />
          <span>{copied ? tr("已复制") : tr("复制")}</span>
        </button>
      </div>
      <pre className="msg-code-pre"><code>{code}</code></pre>
    </div>
  );
}

const URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?。，、；：！？"'”’》】）]+$/;

function trimUrlCandidate(raw: string): { url: string; tail: string } {
  let u = raw;
  let tail = "";
  while (u.length > 0) {
    const m = u.match(TRAILING_PUNCT_RE);
    if (m) {
      tail = m[0] + tail;
      u = u.slice(0, -m[0].length);
      continue;
    }
    const last = u[u.length - 1];
    if (last === ")" || last === "]") {
      const open = last === ")" ? "(" : "[";
      let balance = 0;
      for (const ch of u) {
        if (ch === open) balance++;
        else if (ch === last) balance--;
      }
      if (balance < 0) {
        tail = last + tail;
        u = u.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url: u, tail };
}

function safeExternalUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
  } catch {
    return null;
  }
  return null;
}

function linkifyText(text: string): ReactNode {
  if (!/https?:\/\//i.test(text)) return text;
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(URL_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    const raw = m[0];
    const { url: candidate, tail } = trimUrlCandidate(raw);
    let safeHref: string | null = null;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") safeHref = parsed.href;
    } catch {
      safeHref = null;
    }
    if (safeHref) {
      out.push(
        <a key={k++} className="msg-link" href={safeHref} target="_blank" rel="noopener noreferrer">
          {candidate}
        </a>,
      );
      if (tail) out.push(tail);
    } else {
      out.push(raw);
    }
    last = idx + raw.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length === 1 ? out[0] : <>{out}</>;
}

const chatRenderer = {
  linkify: linkifyText,
  code: (lang: string, code: string) => <CodeBlock lang={lang} code={code} />,
};

function useMessageBody(text: string) {
  const { rawMessages } = useAppearance();
  const [override, setOverride] = useState<boolean | null>(null);
  const board = useMemo(() => boardMessage(text), [text]);
  const format = useMemo(() => board ? "board" : chatFormat(text), [text, board]);
  const raw = override ?? (format !== "board" && !!rawMessages);
  const content = useMemo(() => {
    if (raw || format === "plain") return raw && format !== "plain" ? text : linkifyText(text);
    if (board) return <WhiteboardCard board={board} />;
    if (format === "large") return <><span className="msg-source-hint">{tr("内容较长，按原文显示")}</span>{text}</>;
    return renderMarkdown(text.split(/\r\n?|\n/), chatRenderer);
  }, [text, format, raw, board]);
  const toggle = format === "markdown" || format === "board" ? {
    phoneAction: raw ? "render" : "source",
    label: raw ? (board ? tr("显示白板卡片") : tr("显示 Markdown 排版")) : tr("查看消息原文"),
    onSelect: () => setOverride(!raw),
  } : null;
  return { content, toggle };
}

const FOLD_TRIGGER_PX = 420;
const FOLD_MAX_PX = 320;

function findScrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement) ?? document.documentElement;
}

/** Height-based folding for long regular messages: preserves code blocks and links while folded,
 *  stays out of the way for normal-length messages, and keeps the reader's scroll position on collapse. */
function FoldableMessageText({
  content,
  text,
  forceOpen,
  summaryRequested,
  onRequestSummary,
  onCancelSummary,
}: {
  content: ReactNode;
  text: string;
  forceOpen: boolean;
  summaryRequested: boolean;
  onRequestSummary?: () => void;
  onCancelSummary?: () => void;
}) {
  const [expanded, setExpanded] = useState(forceOpen);
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const anchor = useRef<{ top: number; scroller: HTMLElement } | null>(null);

  useEffect(() => {
    if (forceOpen) setExpanded(true);
  }, [forceOpen]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.scrollHeight;
      setOverflows(h > FOLD_TRIGGER_PX);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, [text, content]);

  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a || !toggleRef.current) return;
    const delta = toggleRef.current.getBoundingClientRect().top - a.top;
    if (delta) a.scroller.scrollTop += delta;
  }, [expanded]);

  function toggle() {
    if (expanded && toggleRef.current) {
      anchor.current = { top: toggleRef.current.getBoundingClientRect().top, scroller: findScrollParent(toggleRef.current) };
    }
    setExpanded((v) => !v);
  }

  const closed = overflows && !expanded;
  const showBar = overflows || summaryRequested;

  return (
    <div className="msg-fold-wrap">
      <div
        ref={bodyRef}
        data-phone-preview="body"
        className={`msg-text msg-fold${closed ? " is-closed" : ""}`}
        style={closed ? ({ maxHeight: `${FOLD_MAX_PX}px` } as CSSProperties) : undefined}
      >
        {content}
      </div>
      {showBar && (
        <div className="msg-fold-bar">
          {overflows && (
            <button ref={toggleRef} type="button" data-phone-part="fold" className="link-btn small msg-fold-toggle" onClick={toggle} aria-expanded={!closed}>
              {closed ? tr("展开全文（{n} 字）", { n: text.length }) : tr("收起")}
            </button>
          )}
          {summaryRequested ? (
            <span className="msg-summary-pending">
              <span className="live-dot" aria-hidden />
              <span>{tr("等待管家总结…")}</span>
              {onCancelSummary && (
                <button type="button" className="link-btn small muted" onClick={onCancelSummary}>
                  {tr("取消")}
                </button>
              )}
            </span>
          ) : (
            overflows && onRequestSummary && (
              <button type="button" className="link-btn small msg-sum-btn" onClick={onRequestSummary}>
                <Icon name="sparkle" size={13} />
                <span>{tr("让管家总结")}</span>
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}

let activeTapMsgId: string | null = null;
const tapMsgListeners = new Set<() => void>();
function setActiveTapMsg(id: string | null) {
  if (activeTapMsgId === id) return;
  activeTapMsgId = id;
  tapMsgListeners.forEach((fn) => fn());
}

let activeHoverMsgId: string | null = null;
let hoverLeaveTimer: number | null = null;
const hoverMsgListeners = new Set<() => void>();
function setActiveHoverMsg(id: string | null) {
  if (hoverLeaveTimer !== null) {
    window.clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = null;
  }
  if (activeHoverMsgId === id) return;
  activeHoverMsgId = id;
  hoverMsgListeners.forEach((fn) => fn());
}
function scheduleClearHoverMsg(id: string) {
  if (activeHoverMsgId !== id) return;
  if (hoverLeaveTimer !== null) window.clearTimeout(hoverLeaveTimer);
  hoverLeaveTimer = window.setTimeout(() => {
    hoverLeaveTimer = null;
    if (activeHoverMsgId === id) {
      activeHoverMsgId = null;
      hoverMsgListeners.forEach((fn) => fn());
    }
  }, 240);
}

let activeSelectionMsgId: string | null = null;
let activeSelectedText = "";
const selectionMsgListeners = new Set<() => void>();
function enclosingMsgId(node: Node | null): string | null {
  const el = node instanceof Element ? node : node?.parentElement ?? null;
  return el?.closest("[data-msg-id]")?.getAttribute("data-msg-id") ?? null;
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!activeTapMsgId) return;
      // A pointer event may target a text node. Check its full path rather than
      // treating non-Element targets as clicks outside the active message.
      if (e.composedPath().some(node => node instanceof Element &&
        (node.getAttribute("data-msg-id") === activeTapMsgId || node.matches(".menu, .menu-sheet")))) return;
      setActiveTapMsg(null);
    },
    { passive: true },
  );
  document.addEventListener("selectionchange", () => {
    const sel = document.getSelection();
    let nextId: string | null = null;
    let nextText = "";
    if (sel && !sel.isCollapsed) {
      const raw = sel.toString();
      if (raw.trim()) {
        const aId = enclosingMsgId(sel.anchorNode);
        const fId = enclosingMsgId(sel.focusNode);
        if (aId && (!fId || fId === aId)) {
          nextId = aId;
          nextText = raw;
        } else if (fId && !aId) {
          nextId = fId;
          nextText = raw;
        }
      }
    }
    if (nextId === activeSelectionMsgId && nextText === activeSelectedText) return;
    activeSelectionMsgId = nextId;
    activeSelectedText = nextText;
    selectionMsgListeners.forEach((fn) => fn());
  });
}

export default function MessageItem({
  message,
  speaking = false,
  onOpenImage,
  onDeleteAttachment,
  deleting,
  onTogglePin,
  onSaveText,
  onDeleteMessage,
  onAdopt,
  onRequestSummary,
  onClearSummary,
  onConsult,
  onCreateWork,
  synthesis,
  workTitle,
  onOpenWork,
  onOpenBoard,
  question,
  onReplyQuestion,
  onChooseOption,
  chosenOption,
  onAddToWork,
  onQuote,
  onLocate,
  onQuoteJump,
  onStartSelect,
  selecting = false,
  selected = false,
  onToggleSelect,
  highlighted,
  highlightAttachment = null,
  currentUserId = null,
  onCopyProject,
  onDispatchBrief,
  onStartBrief,
  readOnly = false,
  canManageSpace = true,
  continued = false,
  grouped = false,
  conversationTitle = null,
}: {
  message: Message;
  speaking?: boolean;
  conversationTitle?: string | null;
  onOpenImage: (a: Attachment, nav?: string[], play?: boolean, album?: boolean) => void;
  onDeleteAttachment: (a: Attachment) => void;
  deleting: ReadonlySet<string>;
  onTogglePin: (m: Message) => void;
  /** Rejects with the ApiError; a 409 `edit_conflict` carries the current message in `data.current`. */
  onSaveText: (m: Message, text: string, baseRevision: number) => Promise<void>;
  onDeleteMessage: (m: Message) => Promise<void>;
  onAdopt: (current: Message) => void; // show the version found in a conflict
  onRequestSummary?: (m: Message) => Promise<void>;
  onClearSummary?: (m: Message) => Promise<void>;
  onConsult?: (m: Message) => void;
  onCreateWork?: (m: Message) => void; // 以此创建任务 (undefined: not offered, e.g. archived)
  synthesis?: boolean;
  workTitle?: string; // title of the work item this message belongs to
  onOpenWork?: (id: string) => void;
  onOpenBoard?: (ids: string[]) => void;
  // An executor's question: whether it is the open one (then 回复这个问题 binds the main composer to it),
  // answered, or replaced by a newer question. From the records (ConversationView), never assumed.
  question?: "open" | "answered" | "superseded" | "expired";
  onReplyQuestion?: () => void;
  onChooseOption?: (label: string) => Promise<void>; // the open question's ready answers, sent on tap
  chosenOption?: string; // the answer saved for this question
  onAddToWork?: (m: Message) => void; // 添加到任务 (offered while a work item is open)
  onQuote?: (m: Message, gesture?: "swipe") => void; // 引用消息进输入框（可多条引用并配合 @智能体 派单）
  onQuoteJump?: (seq: number) => void;
  onLocate?: (seq: number) => void; // 点击引用卡片跳转回原消息
  onCopyProject?: (m: Message) => void;
  onDispatchBrief?: (m: Message) => void;
  onStartBrief?: (m: Message) => void;
  onStartSelect?: (m: Message) => void; // 选择并转发: enter selection mode with this message
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: (m: Message) => void;
  highlighted: boolean;
  highlightAttachment?: string | null;
  currentUserId?: number | null;
  readOnly?: boolean;
  canManageSpace?: boolean;
  continued?: boolean; // the previous message is from the same sender, shortly before: no sender line
  grouped?: boolean; // the next one is too: its time stands for both
}) {
  const collection = useCollection();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [base, setBase] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState<Message | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tapOpen, setTapOpen] = useState(() => activeTapMsgId === message.id);
  const [hoverHold, setHoverHold] = useState(() => activeHoverMsgId === message.id);
  const [selText, setSelText] = useState(() => (activeSelectionMsgId === message.id ? activeSelectedText : ""));
  useEffect(() => {
    const syncTap = () => setTapOpen(activeTapMsgId === message.id);
    const syncHover = () => setHoverHold(activeHoverMsgId === message.id);
    const syncSel = () => setSelText(activeSelectionMsgId === message.id ? activeSelectedText : "");
    tapMsgListeners.add(syncTap);
    hoverMsgListeners.add(syncHover);
    selectionMsgListeners.add(syncSel);
    return () => {
      tapMsgListeners.delete(syncTap);
      hoverMsgListeners.delete(syncHover);
      selectionMsgListeners.delete(syncSel);
    };
  }, [message.id]);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const summaryToggleRef = useRef<HTMLButtonElement>(null);
  const summaryAnchor = useRef<{ top: number; scroller: HTMLElement } | null>(null);
  const copyTimer = useRef<number | null>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const editBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (highlighted || question === "open") setSummaryExpanded(true);
  }, [highlighted, question]);

  useLayoutEffect(() => {
    const a = summaryAnchor.current;
    summaryAnchor.current = null;
    if (!a || !summaryToggleRef.current) return;
    const delta = summaryToggleRef.current.getBoundingClientRect().top - a.top;
    if (delta) a.scroller.scrollTop += delta;
  }, [summaryExpanded]);

  function collapseToSummary() {
    if (summaryToggleRef.current) {
      summaryAnchor.current = { top: summaryToggleRef.current.getBoundingClientRect().top, scroller: findScrollParent(summaryToggleRef.current) };
    }
    setSummaryExpanded(false);
  }

  const fromAgent = message.source.kind === "agent";
  const phone = usePhone(); // the same breakpoint as the 34px avatar slot in styles.css
  const actionBar = useRef<HTMLSpanElement>(null);
  const showActions = tapOpen || hoverHold || !!selText;
  useLayoutEffect(() => {
    const bar = actionBar.current;
    const row = bar?.parentElement;
    const stream = bar?.closest(".stream");
    if (!showActions || !bar || !row || !stream || selecting) return;
    const floating = phone || window.matchMedia("(hover: none)").matches;
    // Keep short bubbles clear for a second tap. For a long article, only
    // move the toolbar, never the reader's scroll position or the text.
    const position = () => {
      const bounds = stream.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const height = bar.offsetHeight;
      const above = rect.top - height - 4;
      const below = rect.bottom + 4;
      const useBelow = floating && above < bounds.top && below + height <= bounds.bottom;
      bar.classList.toggle("below", useBelow);
      const origin = floating ? (useBelow ? below : above) : rect.top + bar.offsetTop;
      const top = Math.min(Math.max(origin, bounds.top + 4), bounds.bottom - height - 4, rect.bottom + 4);
      bar.style.translate = `0 ${Math.round(top - origin)}px`;
    };
    // Only the active row observes geometry. A short message should scroll
    // away with its buttons instead of leaving a toolbar over another row.
    const onScroll = () => {
      if (row.offsetHeight + 2 * (bar.offsetHeight + 4) > stream.clientHeight) position();
    };
    const resize = new ResizeObserver(position);
    resize.observe(row);
    resize.observe(stream);
    resize.observe(bar);
    stream.addEventListener("scroll", onScroll, { passive: true });
    position();
    return () => {
      resize.disconnect();
      stream.removeEventListener("scroll", onScroll);
      bar.classList.remove("below");
      bar.style.removeProperty("translate");
    };
  }, [showActions, phone, selecting]);
  const authorId = message.source.author_user_id ?? null;
  const authorName = message.source.author_name ?? null;
  const fromTeammate = !fromAgent && message.source.kind !== "im" && authorId != null && currentUserId != null && authorId !== currentUserId;
  const fromIm = message.source.kind === "im" || fromAgent || fromTeammate;
  const quoteSwipe = usePhoneSwipe(message.id, phone && onQuote && !editing && !selecting && !selText && !readOnly ? {
    direction: fromIm ? "right" : "left",
    threshold: 52, travel: 64,
    accept: el => !!el.closest(".bubble") &&
      !el.closest("a, button, summary, input, textarea, select, [role=button], [contenteditable], audio, video, canvas, img, pre, code, table, .msg-code-block, .forward-bubble, .req-brief-bubble") &&
      !document.querySelector('.menu-layer, [aria-modal=true]'),
    commit: () => {
      setActiveTapMsg(null);
      onQuote(message, "swipe");
    },
  } : null);
  const canModifyMessage = !readOnly && (canManageSpace || (currentUserId != null && authorId === currentUserId));
  const images = message.attachments.filter((a) => a.previewable_image);
  const videos = message.attachments.filter((a) => a.preview === "video");
  const audios = message.attachments.filter((a) => a.preview === "audio");
  const files = message.attachments.filter((a) => !a.previewable_image && a.preview !== "video" && a.preview !== "audio");
  // ‹ › in the viewer steps through everything previewable in this message (one round's deliverables).
  // Pictures sent together are their own group: swiping never lands on a document in between.
  const viewable = message.attachments.filter((a) => a.previewable_image || a.preview === "video" || a.preview === "audio" || a.preview === "pdf" || a.preview === "archive" || a.preview === "office" || a.text_preview).map((x) => x.id);
  const album = images.length > 1 ? images.map((a) => a.id) : null;
  // The last tile counts the rest. A search hit or link to a folded picture unfolds the group.
  const folded = images.length > GROUP_TILES && !images.slice(GROUP_TILES).some((a) => a.id === highlightAttachment);
  const tiles = folded ? images.slice(0, GROUP_TILES) : images;
  const pictures = tiles.map((a, i) => (
    <ImageThumb
      key={a.id}
      a={a}
      single={!album}
      more={folded && i === tiles.length - 1 ? images.length - tiles.length : 0}
      onOpen={() => onOpenImage(a, album ?? viewable, a.preview === "gif", !!album)}
      onDelete={onDeleteAttachment}
      deleting={deleting}
      canDelete={canModifyMessage}
      hl={a.id === highlightAttachment}
      messageSeq={message.seq}
      conversationTitle={conversationTitle}
    />
  ));
  const removed = message.deleted_attachment_count ?? 0;
  const empty = !message.text && message.attachments.length === 0;
  const sender = message.source.sender?.display_name || message.source.sender?.username || message.source.sender?.external_id;
  const attBytes = message.attachments.reduce((n, a) => n + a.size_bytes, 0);

  useEffect(() => {
    if (editing) editBox.current?.focus();
  }, [editing]);

  useEffect(() => {
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, []);

  // Copying shows success only once the browser has actually written the text.
  async function copyText(fromMenu = false, forceFull = false) {
    const useSnippet = !forceFull && !!selText;
    const text = useSnippet ? selText : message.text;
    try {
      if (!navigator.clipboard) throw new Error("unavailable");
      await navigator.clipboard.writeText(text);
    } catch {
      notify(tr("没能复制：浏览器不允许访问剪贴板。可以选中文字后手动复制。"));
      return;
    }
    if (fromMenu) notify(useSnippet ? tr("已复制选中文字") : tr("已复制文字"), "info");
    setCopied(true);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
  }

  function close() {
    setEditing(false);
    setError("");
    setConflict(null);
    if (phone || window.matchMedia("(hover: none)").matches) {
      document.getElementById(`msg-${message.seq}`)?.focus({ preventScroll: true });
    } else {
      menuBtn.current?.focus();
    }
  }

  function startEdit() {
    setActiveTapMsg(null);
    setDraft(message.text);
    setBase(message.text_revision ?? 0);
    setError("");
    setConflict(null);
    setEditing(true);
  }

  async function save(baseRevision = base) {
    if (busy) return;
    if (!draft.trim() && message.attachments.length === 0) {
      setError(tr("没有附件的消息不能清空文字。要移除整条消息，请使用「删除整条消息」。"));
      return;
    }
    if (draft === message.text && baseRevision === (message.text_revision ?? 0)) return close();
    setBusy(true);
    setError("");
    try {
      await onSaveText(message, draft, baseRevision);
      close();
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409 && err.data?.code === "edit_conflict") {
        setConflict(err.data.current as Message);
      } else {
        setError(tr("保存失败：{message}。你的修改仍在编辑框中，可以重试或取消。", { message: err.message }));
      }
    } finally {
      setBusy(false);
    }
  }

  function askDelete() {
    confirmDialog({
      title: tr("删除整条消息 #{seq}？", { seq: message.seq }),
      danger: true,
      confirmLabel: tr("确认删除"),
      busyLabel: tr("删除中…"),
      body: (
        <>
          <p className="confirm-excerpt">{message.text ? tr("「{v}」", { v: excerpt(message.text) }) : tr("（这条消息没有文字）")}</p>
          <p>{tr("{v} 包含它的导出包会失效，已发出的下载链接被撤销。删除后无法恢复。", { v: message.attachments.length > 0 ? tr("将同时删除 {n} 个附件（{v}）。", { n: message.attachments.length, v: formatBytes(attBytes) }) : tr("这条消息没有附件。") })}</p>
          {message.attachments.length > 0 && message.text && <p className="muted">{tr("只想去掉文字、保留附件，请改用「编辑文字」。")}</p>}
        </>
      ),
      action: async () => {
        try {
          await onDeleteMessage(message);
        } catch (e) {
          throw new Error(tr("删除失败：{message}。消息未被删除。", { message: (e as Error).message }));
        }
      },
    });
  }

  function onEditKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      save();
    } else if (e.key === "Escape" && !e.nativeEvent.isComposing && draft === message.text) {
      e.preventDefault(); // an unchanged editor closes; a changed one needs 取消, so a draft is never lost by accident
      close();
    }
  }

  const quoted = message.quoted ?? (message.reply_to ? [message.reply_to] : []);
  const reqBrief = message.requirement_brief ?? null;
  const warning = message.work?.collection_warning;
  const draftPreview = warning || (!message.summary && message.work?.changes);
  const showBody = !editing && !reqBrief && !message.forward && ((!message.summary && !draftPreview) || summaryExpanded);
  const { content, toggle } = useMessageBody(showBody ? message.text : "");
  const [showSources, setShowSources] = useState(false);
  const foldSources = !message.work && quoted.length > (phone ? 1 : 4);
  const showBubble = !!message.mentioned_members?.length || editing || !!reqBrief || !!message.text || quoted.length > 0 || (empty && removed > 0);
  return (
    <div
      className={`msg ${fromIm ? "incoming" : "outgoing"}${fromAgent ? " from-agent" : ""}${fromTeammate ? " from-member" : ""}${message.pinned ? " pinned" : ""}${highlighted ? " highlight" : ""}${continued ? " continued" : ""}${grouped ? " grouped" : ""}${selecting ? " selecting" : ""}${selected ? " selected" : ""}${tapOpen ? " actions-open" : ""}${hoverHold ? " hover-hold" : ""}${selText ? " has-selection" : ""}`}
      id={`msg-${message.seq}`}
      data-msg-id={message.id}
      data-message-seq={message.seq}
      data-message-editing={editing || undefined}
      data-message-direction={fromIm ? "incoming" : "outgoing"}
      onTouchStart={quoteSwipe}
      data-quote-swipe={quoteSwipe ? "true" : undefined}
      tabIndex={-1}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse" || e.pointerType === "pen") setActiveHoverMsg(message.id);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse" || e.pointerType === "pen") scheduleClearHoverMsg(message.id);
      }}
      onClick={
        !selecting
          ? (e) => {
              if (!phone && !window.matchMedia("(hover: none)").matches) return;
              const target = e.target as Element | null;
              if (target?.closest("a, button, input, textarea, select, summary, audio, video, .msg-actions, .menu")) return;
              setActiveTapMsg(activeTapMsgId === message.id ? null : message.id);
            }
          : undefined
      }
      onClickCapture={
        selecting
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleSelect?.(message);
            }
          : undefined
      }
    >
      {quoteSwipe && <span className="swipe-quote-cue" aria-hidden><Icon name="reply" size={18} /></span>}
      {selecting && (
        <input type="checkbox" className="msg-select" checked={selected} readOnly aria-label={tr("选择消息 #{seq}", { seq: message.seq })} />
      )}
      {/* Once per run of messages, beside where it starts (name and 来源 stay on every message that shows them). */}
      {fromAgent && message.source.token_id && !continued && (
        <span className="msg-avatar-slot" aria-hidden>
          <AgentAvatar seed={message.source.token_id} size={phone ? 34 : 36} ambient={!speaking} live={speaking} state={speaking ? "speaking" : "idle"} priority={9} />
        </span>
      )}
      {fromTeammate && !continued && (
        <span className="msg-avatar-slot" aria-hidden>
          <UserAvatar
            userId={authorId}
            name={authorName}
            avatarUrl={message.source.author_avatar_url}
            size={phone ? 32 : 34}
            className="msg-member-avatar"
          />
        </span>
      )}
      {message.work && (
        <button
          type="button"
          className={`work-tag k-${message.work.kind}`}
          onClick={() => onOpenWork?.(message.work!.work_item_id)}
          title={workTitle ? `${tr("打开任务")} · ${workTitle}` : tr("打开任务")}
        >
          <span className="work-tag-meta">
            <Icon name="task" size={13} />
            <span className="work-tag-kind">{synthesis ? tr("最终汇总") : KIND_LABEL[message.work.kind] ?? tr("任务")}</span>
            {message.work.round ? <span className="work-tag-round">{tr(" · 第 {round} 轮", { round: message.work.round })}</span> : null}
          </span>
          {workTitle && <span className="work-tag-title">· <bdi>{workTitle}</bdi></span>}
        </button>
      )}
      {continued ? null : fromAgent ? (
        <div className="msg-sender">
          {/* The verified token name; what the client calls itself is in 来源. */}
          <span className="sender-name" data-phone-preview="sender">{message.source.sender?.token_name ?? message.source.sender?.label ?? tr("智能体")}</span>
          <button className="link-btn source-toggle" onClick={() => setShowSource((v) => !v)} aria-expanded={showSource} aria-label={tr("消息 #{seq} 的来源详情", { seq: message.seq })}>{tr("来源")}</button>
          {showSource && (
            <dl className="source-details">
              <dt>{tr("提交者（已验证）")}</dt>
              <dd>{tr("令牌「{token_id}」", { token_id: message.source.sender?.token_name ?? message.source.token_id })}</dd>
              {message.source.sender?.label && (
                <>
                  <dt>{tr("自称")}</dt>
                  <dd>{tr("{label}（客户端填写，未验证）", { label: message.source.sender.label })}</dd>
                </>
              )}
              {message.source.sender?.original && (
                <>
                  <dt>{tr("原始来源（客户端报告）")}</dt>
                  <dd>
                    {[message.source.sender.original.author, message.source.sender.original.origin].filter(Boolean).join(" · ") || "—"}
                    {message.source.original_event_at && ` · ${formatDateTime(message.source.original_event_at)}`}
                    {(() => {
                      const safeUrl = safeExternalUrl(message.source.sender?.original?.url);
                      return safeUrl ? (
                        <>
                          {" · "}
                          <a href={safeUrl} target="_blank" rel="noreferrer noopener">{tr("链接")}</a>
                        </>
                      ) : null;
                    })()}
                  </dd>
                </>
              )}
              {message.work?.kind === "result" && (
                <>
                  <dt>{tr("处理者")}</dt>
                  <dd>{tr("执行者令牌「{token_name}」生成{v}", { token_name: message.source.sender?.token_name, v: workTitle ? tr("，任务「{workTitle}」", { workTitle }) : "" })}</dd>
                </>
              )}
              <dt>{tr("入库")}</dt>
              <dd>{formatDateTime(message.created_at)}</dd>
            </dl>
          )}
        </div>
      ) : fromTeammate ? (
        <div className="msg-sender">
          <span className="sender-name" data-phone-preview="sender">{authorName || tr("协作成员")}</span>
        </div>
      ) : (
        fromIm && (
          <div className="msg-sender">
            <span className="sender-name" data-phone-preview="sender">{sender ?? tr("未知发送者")}</span> <span className="tag">{message.source.provider}</span>
          </div>
        )
      )}
      {showBubble && (
        <div
          data-phone-part={editing || reqBrief || message.forward || selecting ? undefined : "bubble"}
          className={`bubble${editing ? " editing" : ""}${message.forward ? " forward-bubble" : ""}${
            reqBrief
              ? ` req-brief-bubble${reqBrief.status === "locked" ? " is-locked" : reqBrief.status === "changes_requested" ? " is-changes" : ""}`
              : ""
          }`}
        >
          {!editing && message.source.kind === "web_clip" && (() => {
            const clipUrl = safeExternalUrl(message.source.provider_metadata?.url || message.source.sender?.original?.url);
            const site = message.source.provider_metadata?.site_name || message.source.provider || tr("网页");
            return (
              <div className="web-clip-chip">
                <Icon name="globe" size={13} />
                <span>{tr("网页剪藏")} · {site}</span>
                {clipUrl && (
                  <a href={clipUrl} target="_blank" rel="noreferrer noopener" className="web-clip-chip-link">
                    {tr("原文")} <Icon name="external" size={12} />
                  </a>
                )}
              </div>
            );
          })()}
          {!editing && quoted.length > 0 && (
            <div className="msg-quotes" data-phone-part="citations" aria-label={tr("引用的消息")}>
              {(foldSources && !showSources ? quoted.slice(0, 1) : quoted).map((q) =>
                q.deleted || q.seq == null ? (
                  <div key={q.message_id} className="msg-quote-item deleted">
                    <Icon name="reply" size={12} />
                    <span>{tr("原消息已删除")}</span>
                  </div>
                ) : (
                  <button
                    key={q.message_id}
                    type="button"
                    className="msg-quote-item"
                    onClick={() => (onQuoteJump ?? onLocate)?.(q.seq!)}
                    title={tr("跳转到消息 #{seq}", { seq: q.seq })}
                  >
                    <Icon name="reply" size={12} />
                    <span className="msg-quote-seq mono">#{q.seq}</span>
                    {q.speaker && <span className="msg-quote-who">{q.speaker}</span>}
                    {q.edited_at && <span className="msg-quote-seq">{tr("已编辑")}</span>}
                    <span className="msg-quote-text">
                      {q.excerpt
                        ? q.excerpt
                        : q.attachment_count
                          ? tr("{n} 个附件", { n: q.attachment_count })
                          : tr("（无文字）")}
                    </span>
                  </button>
                ),
              )}
              {foldSources && <button type="button" className="link-btn small more-sources" aria-expanded={showSources}
                onClick={() => setShowSources(v => !v)}>
                {showSources ? tr("收起依据") : tr("另 {n} 条依据", { n: quoted.length - 1 })}
              </button>}
            </div>
          )}
          {!!message.mentioned_members?.length && (
            <div className="message-addressees small">{message.mentioned_members.map(u => "@" + u.username).join(" ")}</div>
          )}
          {editing && !readOnly ? (
            <div className="msg-edit">
              <textarea
                ref={editBox}
                value={draft}
                rows={Math.min(12, Math.max(3, draft.split("\n").length + 1))}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onEditKey}
                aria-label={tr("编辑消息 #{seq} 的文字", { seq: message.seq })}
                disabled={busy}
              />
              {!draft.trim() && message.attachments.length > 0 && (
                <div className="muted small">{tr("保存后这条消息只保留 {n} 个附件，文字被清空。", { n: message.attachments.length })}</div>
              )}
              {conflict && (
                <div className="edit-conflict" role="alert">
                  <strong>{tr("这条消息在你编辑期间已被修改")}</strong>{tr("（可能在另一个标签页）。尚未保存你的版本。当前内容：")}
                  <div className="conflict-text">{conflict.text || tr("（无文字）")}</div>
                  <div className="row">
                    <button className="btn small danger" onClick={() => save(conflict.text_revision ?? 0)} disabled={busy}>{tr("用我的版本覆盖")}</button>
                    <button
                      className="btn small"
                      onClick={() => {
                        onAdopt(conflict);
                        close();
                      }}
                      disabled={busy}
                    >{tr("放弃我的修改，保留当前内容")}</button>
                  </div>
                </div>
              )}
              {error && (
                <div className="error-text small" role="alert">
                  {error}
                </div>
              )}
              {!conflict && (
                <div className="row">
                  <button className="btn primary small" onClick={() => save()} disabled={busy}>
                    {busy ? tr("保存中…") : tr("保存")}
                  </button>
                  <button className="btn small" onClick={close} disabled={busy}>{tr("取消")}</button>
                  <span className="muted small">{tr("只修改文字；作者、附件和置顶保持不变。Ctrl+Enter 保存")}</span>
                </div>
              )}
            </div>
          ) : reqBrief ? (
            <RequirementBriefCard
              message={message}
              brief={reqBrief}
              currentUserId={currentUserId}
              canManageSpace={canManageSpace}
              readOnly={readOnly}
              onUpdated={onAdopt}
              onLocate={onLocate}
              onDispatch={onDispatchBrief}
              onOpenWork={onOpenWork}
            />
          ) : message.forward ? (
            <ForwardCardView f={message.forward} onOpenAttachment={(id) => onOpenImage(message.attachments.find((a) => a.id === id) ?? ({ id } as Attachment))} />
          ) : message.text ? (
            draftPreview && !summaryExpanded ? (
              <div className="msg-draft-preview">
                <div className={warning ? "msg-draft-warning" : "msg-summary-text"}>{draftPreview}</div>
                <button ref={summaryToggleRef} type="button" data-phone-part="fold" className="link-btn small msg-fold-toggle"
                  onClick={() => setSummaryExpanded(true)} aria-expanded={false}>
                  {warning ? tr("查看暂稿") : tr("查看完整稿")}
                </button>
              </div>
            ) : draftPreview || message.summary ? (
              !summaryExpanded && message.summary ? (
                <div className="msg-summary-card">
                  <div className="msg-summary-head">
                    <span className="msg-summary-badge">
                      <Icon name="sparkle" size={13} />
                      <span>{tr("管家摘要")}</span>
                    </span>
                    {message.summary.by_name && <span className="msg-summary-by">{message.summary.by_name}</span>}
                  </div>
                  <div className="msg-summary-text">{linkifyText(message.summary.text)}</div>
                  <div className="msg-summary-foot">
                    <button ref={summaryToggleRef} type="button" data-phone-part="fold" className="link-btn small msg-fold-toggle" onClick={() => setSummaryExpanded(true)} aria-expanded={false}>
                      {tr("展开原文（{n} 字）", { n: message.text.length })}
                    </button>
                    {message.summary_requested_at && (
                      <span className="msg-summary-pending">
                        <span className="live-dot" aria-hidden />
                        <span>{tr("等待管家重新总结…")}</span>
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="msg-fold-wrap">
                  <div className="msg-text" data-phone-preview="body">
                    {content}
                  </div>
                  <div className="msg-fold-bar">
                    <button ref={summaryToggleRef} type="button" data-phone-part="fold" className="link-btn small msg-fold-toggle" onClick={collapseToSummary} aria-expanded={true}>
                      {draftPreview ? tr("收起") : <><Icon name="sparkle" size={13} /><span>{tr("收起为摘要")}</span></>}
                    </button>
                    {message.summary_requested_at && (
                      <span className="msg-summary-pending">
                        <span className="live-dot" aria-hidden />
                        <span>{tr("等待管家重新总结…")}</span>
                      </span>
                    )}
                  </div>
                </div>
              )
            ) : message.work && message.text.length > 280 ? (
              <div className="msg-fold-wrap">
                <Clamp phonePreview="body" className="msg-text msg-task-clamp" text={message.text} lines={6}>
                  {content}
                </Clamp>
                {message.summary_requested_at && (
                  <div className="msg-fold-bar">
                    <span className="msg-summary-pending">
                      <span className="live-dot" aria-hidden />
                      <span>{tr("等待管家总结…")}</span>
                      {onClearSummary && (
                        <button type="button" className="link-btn small muted" onClick={() => onClearSummary(message)}>
                          {tr("取消")}
                        </button>
                      )}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <FoldableMessageText
                content={content}
                text={message.text}
                forceOpen={highlighted || question === "open"}
                summaryRequested={!!message.summary_requested_at}
                onRequestSummary={onRequestSummary ? () => onRequestSummary(message) : undefined}
                onCancelSummary={onClearSummary ? () => onClearSummary(message) : undefined}
              />
            )
          ) : empty && removed > 0 ? (
            <div className="msg-deleted">{tr("附件已删除")}</div>
          ) : null}
        </div>
      )}
      {message.previous_correction && !message.correction_check && (
        <CorrectionCheck previous check={message.previous_correction} onLocate={onQuoteJump ?? onLocate} />
      )}
      {message.correction_check && (
        <CorrectionCheck check={message.correction_check} onLocate={onQuoteJump ?? onLocate} />
      )}
      {message.work?.kind === "question" && !!message.work.options?.length && (
        <QuestionOptions options={message.work.options} chosen={chosenOption}
          onChoose={question === "open" && !selecting ? onChooseOption : undefined} />
      )}
      {message.work?.kind === "question" && question && (
        <div className={`question-state ${question}`}>
          {question === "open" ? (
            <>
              {onReplyQuestion && (
                <button className="btn small question-reply" onClick={onReplyQuestion}>
                  <Icon name="reply" size={14} /> {message.work.options?.length ? tr("自己写回答") : tr("回复这个问题")}
                </button>
              )}
              {message.work.expires_at && (
                <span className="muted small">{tr("回答期限：{time}", { time: formatDateTime(message.work.expires_at) })}</span>
              )}
            </>
          ) : (
            <span className="muted small">
              {question === "answered"
                ? tr("已回答")
                : question === "expired"
                  ? tr("超时未答，任务已自动取消")
                  : tr("已被新问题取代")}
            </span>
          )}
        </div>
      )}
      {images.length > 0 && (album ? (
        <ImageAlbum count={images.length} tiles={tiles.length} lead={leadTiles(tiles.length)}
          phonePart={editing || selecting ? undefined : "thumbnails"}
          reveal={images.some((a) => a.id === highlightAttachment) ? highlightAttachment : null}>
          {pictures}
        </ImageAlbum>
      ) : (
        <div data-phone-part={editing || selecting ? undefined : "thumbnails"} className="thumbs n1">{pictures}</div>
      ))}
      {message.board_snapshot && images.length > 0 && onOpenBoard && !selecting && (
        <div className="board-snapshot">
          <span><Icon name="board" size={15} />{tr("白板快照")} · v{message.board_snapshot.version}</span>
          <button type="button" className="link-btn" onClick={() => onOpenBoard(message.board_snapshot!.ids)}>
            {tr("查看当前白板")}
          </button>
        </div>
      )}
      {videos.length > 0 && (
        <div className="file-cards">
          {videos.map((a) => (
            <VideoCard key={a.id} a={a} onOpen={() => onOpenImage(a, viewable)} onDelete={onDeleteAttachment} deleting={deleting} canDelete={canModifyMessage} hl={a.id === highlightAttachment} messageSeq={message.seq} conversationTitle={conversationTitle} />
          ))}
        </div>
      )}
      {audios.length > 0 && (
        <div className="file-cards">
          {audios.map((a) => (
            <AudioCard key={a.id} a={a} onOpen={() => onOpenImage(a, viewable)} onDelete={onDeleteAttachment} deleting={deleting} canDelete={canModifyMessage} hl={a.id === highlightAttachment} messageSeq={message.seq} conversationTitle={conversationTitle} />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="file-cards">
          {files.map((a) => (
            <FileCard key={a.id} a={a} onDelete={onDeleteAttachment} deleting={deleting} canDelete={canModifyMessage} hl={a.id === highlightAttachment} onOpen={() => onOpenImage(a, viewable)} messageSeq={message.seq} conversationTitle={conversationTitle} />
          ))}
        </div>
      )}
      {!empty && removed > 0 && <div className="msg-deleted small">{tr("已删除 {removed} 个附件", { removed })}</div>}
      {message.work?.kind === "result" && (message.work.details || message.attachments.length > 0) && (
        <details className="msg-details">
          <summary>{tr("详情")}</summary>
          {message.work.details && <div className="msg-details-text">{message.work.details}</div>}
          {message.attachments.map((a) => (
            <div key={a.id} className="mono small">
              {a.original_name} · SHA-256 {a.sha256} · {a.id}
            </div>
          ))}
          <div className="mono small">{tr("任务 {work_item_id} · 执行 {run_id}", { work_item_id: message.work.work_item_id, run_id: message.work.run_id })}</div>
        </details>
      )}
      {((message.risk_signals && message.risk_signals.length > 0) ||
        (message.work?.risk_signals && message.work.risk_signals.length > 0)) && (
        <RiskSignalCallout
          signals={message.risk_signals && message.risk_signals.length > 0 ? message.risk_signals : message.work?.risk_signals}
          compact
        />
      )}
      <span className="msg-actions" ref={actionBar}>
        {onQuote && (
          <button
            className="icon-btn quote-btn" data-phone-action="quote"
            onClick={() => {
            onQuote(message);
            setActiveTapMsg(null);
          }}
            aria-label={tr("引用消息 #{seq}", { seq: message.seq })}
            title={tr("引用（可批量，配合 @ 派单）")}
          >
            <Icon name="reply" size={15} />
          </button>
        )}
        {message.text && (
          <button
            className={`icon-btn copy-btn${copied ? " copied" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              void copyText();
              setActiveTapMsg(null);
            }}
            aria-label={
              copied
                ? tr("已复制消息 #{seq} 的文字", { seq: message.seq })
                : selText
                  ? tr("复制选中文字")
                  : tr("复制消息 #{seq} 的文字", { seq: message.seq })
            }
            title={copied ? tr("已复制") : selText ? tr("复制选中文字") : tr("复制文字")}
          >
            <Icon name={copied ? "check" : "copy"} size={15} />
          </button>
        )}
        <button
          disabled={readOnly} className="icon-btn pin-btn"
          onClick={() => {
            onTogglePin(message);
            setActiveTapMsg(null);
          }}
          aria-label={message.pinned ? tr("取消置顶消息 #{seq}", { seq: message.seq }) : tr("置顶消息 #{seq}", { seq: message.seq })}
          title={message.pinned ? tr("取消置顶") : tr("置顶")}
          aria-pressed={message.pinned}
        >
          <Icon name="pin" size={15} />
        </button>
        <Menu
          label={tr("消息 #{seq} 的更多操作", { seq: message.seq })}
          triggerRef={menuBtn}
          phoneMenu="message"
          sheet={phone}
          align={fromIm ? "end" : "start"}
          grouped
          items={[
            ...(onQuote ? [{ phoneAction: "quote", icon: "reply" as const, label: tr("引用此消息"), tile: tr("引用此条"), onSelect: () => onQuote(message) }] : []),
            ...(message.text ? [selText
              ? { phoneAction: "copySelection", icon: "copy" as const, label: tr("复制选中文字"), tile: tr("复制"), onSelect: () => copyText(true, false) }
              : { phoneAction: "copy", icon: "copy" as const, label: tr("复制文字"), tile: tr("复制"), onSelect: () => copyText(true, true) }] : []),
            { disabled: readOnly, phoneAction: message.pinned ? "unpin" : "pin", icon: "pin", label: message.pinned ? tr("取消置顶") : tr("置顶"), tile: message.pinned ? tr("取消置顶") : tr("置顶"), onSelect: () => onTogglePin(message) },
            ...(onStartSelect ? [{ phoneAction: "multi", icon: "check" as const, label: tr("多选消息…"), tile: tr("多选"), onSelect: () => onStartSelect(message) }] : []),
            ...menuBlock([
              ...(!message.forward && !reqBrief && canModifyMessage ? [{ phoneAction: "edit", icon: "edit" as const, label: tr("编辑文字"), onSelect: startEdit }] : []),
              ...(message.text && selText ? [{ phoneAction: "copyFull", icon: "copy" as const, label: tr("复制全文"), onSelect: () => copyText(true, true) }] : []),
              ...(toggle ? [{ ...toggle, icon: "book" as const }] : []),
              ...(!message.forward && !reqBrief && message.text.trim()
                ? [
                    ...(onRequestSummary
                      ? [{ phoneAction: message.summary ? "resummarize" : "summary", icon: "sparkle" as const, label: message.summary ? tr("重新让管家总结") : tr("让管家总结"), onSelect: () => onRequestSummary(message) }]
                      : []),
                    ...(onClearSummary && (message.summary || message.summary_requested_at)
                      ? [{ phoneAction: message.summary ? "clear" : "cancelSummary", icon: "close" as const, label: message.summary ? tr("清除管家摘要") : tr("取消管家总结请求"), onSelect: () => onClearSummary(message) }]
                      : []),
                  ]
                : []),
            ]),
            ...menuBlock([
              ...(onCreateWork ? [{ phoneAction: "task", icon: "plus" as const, label: tr("以此创建任务…"), onSelect: () => onCreateWork(message) }] : []),
              ...(onAddToWork ? [{ phoneAction: "addTask", icon: "task" as const, label: tr("添加到任务…"), onSelect: () => onAddToWork(message) }] : []),
              ...(onStartBrief && !reqBrief ? [{ phoneAction: "brief", icon: "compose" as const, label: tr("提炼此次要求…"), onSelect: () => onStartBrief(message) }] : []),
              ...(onConsult ? [{ phoneAction: "consult", icon: "chat" as const, label: tr("征询意见…"), onSelect: () => onConsult(message) }] : []),
            ]),
            ...menuBlock([
              ...collectionMenu(collection, message),
              ...(onCopyProject ? [{ phoneAction: "project", icon: "external" as const, label: tr("复制到项目"), onSelect: () => onCopyProject(message) }] : []),
            ]),
            ...(canModifyMessage ? [{ phoneAction: "delete", icon: "trash" as const, label: tr("删除整条消息"), danger: true, onSelect: askDelete }] : []),
          ]}
        >
          <Icon name="more" size={15} />
        </Menu>
      </span>
      {(!grouped || message.pinned || message.edited_at || (!showBubble && phone && !selecting)) && (
        <div
          className="msg-time"
          title={tr("#{seq} · 入库 {v}{v2}", { seq: message.seq, v: formatDateTime(message.created_at), v2: message.source.original_event_at ? tr(" · 原始时间 {v}", { v: formatDateTime(message.source.original_event_at) }) : "" })}
        >
          {message.pinned && (
            <span className="pinned-mark" title={tr("置顶于 {v}", { v: formatDateTime(message.pinned_at) })}>
              <Icon name="pin" size={12} /> {tr("已置顶 ·")}{" "}
            </span>
          )}
          {formatTime(message.created_at)}
          {!showBubble && phone && !selecting && (
            <button
              type="button"
              className="link-btn small"
              style={{ marginLeft: 6 }}
              aria-label={tr("消息 #{seq} 的更多操作", { seq: message.seq })}
              onClick={(e) => {
                e.stopPropagation();
                setActiveTapMsg(tapOpen ? null : message.id);
              }}
            >
              {tr("操作")}
            </button>
          )}
          {message.edited_at && (
            <span
              className="edited-tag"
              title={tr("文字由管理员于 {v} 修改{v2}；作者、附件和发送时间保持原样", { v: formatDateTime(message.edited_at), v2: fromIm ? tr("，不是原作者的原话") : "" })}
            >{tr("{v}· 管理员已编辑", { v: " " })}</span>
          )}
        </div>
      )}
    </div>
  );
}
