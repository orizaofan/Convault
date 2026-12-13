import { FormEvent, useEffect, useRef, useState } from "react";
import { api, Message, getActiveSpaceId } from "../api";
import { uuid } from "../format";
import Icon from "./Icon";
import { tr } from "../i18n";

interface ClipPreview {
  url: string;
  final_url: string;
  domain: string;
  title: string;
  site_name: string;
  author: string | null;
  excerpt: string;
  char_count: number;
  image_count: number;
}

interface ClipResult {
  conversation_id: string;
  message_id: string;
  title: string;
  url: string;
  images_saved: number;
  images_failed: number;
  saved_as_file: boolean;
  message: Message;
}

export default function WebClipModal({
  conversationId,
  conversationTitle,
  defaultPrivate = false,
  defaultAutoIndex = false,
  onClose,
  onClipped, initialUrl = "", quick = false,
}: {
  conversationId?: string;
  conversationTitle?: string;
  defaultPrivate?: boolean;
  defaultAutoIndex?: boolean;
  onClose: () => void;
  initialUrl?: string;
  quick?: boolean;
  onClipped: (result: ClipResult, url: string) => void;
}) {
  const previewVersion = useRef(0);
  const retry = useRef<{ input: string; id: string } | null>(null);
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [preview, setPreview] = useState<ClipPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [clipBusy, setClipBusy] = useState(false);
  const [error, setError] = useState("");
  const [targetMode, setTargetMode] = useState<"current" | "new">(conversationId ? "current" : "new");
  const [newTitle, setNewTitle] = useState("");
  const [note, setNote] = useState("");
  const [saveImages, setSaveImages] = useState(true);
  const [isPrivate, setIsPrivate] = useState(!getActiveSpaceId() && defaultPrivate);
  const [autoIndex, setAutoIndex] = useState(defaultAutoIndex);

  const inputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented && !clipBusy) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clipBusy]);

  async function doPreview() {
    const clean = urlInput.trim();
    if (!clean || previewBusy) return;
    setError("");
    const version = ++previewVersion.current;
    setPreviewBusy(true);
    try {
      const res = await api<ClipPreview>("POST", "/api/clip/preview", { url: clean });
      if (version === previewVersion.current) setPreview(res);
    } catch (err) {
      if (version !== previewVersion.current) return;
      setPreview(null);
      setError((err as Error).message);
    } finally {
      if (version === previewVersion.current) setPreviewBusy(false);
    }
  }

  const started = useRef(false);
  useEffect(() => {
    if (quick && !started.current) {
      started.current = true;
      void submit();
    }
  }, [quick]);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    const clean = urlInput.trim();
    if (!clean || clipBusy || previewBusy) return;
    setError("");
    setClipBusy(true);
    try {
      const useCurrent = targetMode === "current" && !!conversationId;
      const payload = {
        url: clean,
        conversation_id: useCurrent ? conversationId : null,
        new_conversation_title: useCurrent ? null : (newTitle.trim() || null),
        private: useCurrent ? false : isPrivate,
        auto_index: useCurrent ? false : autoIndex,
        save_images: saveImages,
        note: note.trim() || null,
      };
      const input = JSON.stringify(payload);
      if (retry.current?.input !== input) retry.current = { input, id: uuid() };
      const res = await api<ClipResult>("POST", "/api/clip/url", { ...payload, request_id: retry.current.id });
      onClipped(res, clean);
    } catch (err) {
      setError((err as Error).message);
      setClipBusy(false);
    }
  }

  if (quick && (!started.current || clipBusy)) {
    return <div className="dialog-backdrop"><div className="dialog row" role="status">
      <Icon name="globe" size={18} />{tr("正在抓取归档…")}
    </div></div>;
  }

  return (
    <div className="dialog-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !clipBusy) onClose(); }}>
      <div className="dialog web-clip-dialog" role="dialog" aria-modal="true" aria-labelledby="web-clip-title">
        <div className="web-clip-head">
          <div className="row" style={{ gap: 8 }}>
            <Icon name="globe" size={18} />
            <h3 id="web-clip-title" style={{ margin: 0 }}>{tr("剪藏网页到 Convault")}</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={clipBusy} aria-label={tr("关闭")}>
            <Icon name="close" size={16} />
          </button>
        </div>

        <form onSubmit={submit} className="web-clip-form">
          <label className="field">
            <span>{tr("网页链接")}</span>
            <div className="row" style={{ gap: 8 }}>
              <input
                ref={inputRef}
                type="url"
                value={urlInput}
                onChange={(e) => { previewVersion.current++; setPreviewBusy(false); setUrlInput(e.target.value); setPreview(null); setError(""); }}
                placeholder="https://example.com/article"
                required
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn"
                disabled={!urlInput.trim() || previewBusy || clipBusy}
                onClick={doPreview}
              >
                {previewBusy ? tr("解析中…") : tr("解析预览")}
              </button>
            </div>
          </label>

          {preview && (
            <div className="web-clip-preview">
              <div className="web-clip-preview-title">{preview.title}</div>
              <div className="small muted tabular">
                {preview.site_name}
                {preview.author && ` · ${preview.author}`}
                {" · "}
                {tr("约 {n} 字", { n: preview.char_count })}
                {preview.image_count > 0 && ` · ${tr("{n} 张图片", { n: preview.image_count })}`}
              </div>
              {preview.excerpt && <p className="web-clip-excerpt small">{preview.excerpt}</p>}
            </div>
          )}

          {conversationId && (
            <div className="seg-choice" role="radiogroup" aria-label={tr("保存位置")}>
              <label className={targetMode === "current" ? "on" : ""}>
                <input type="radio" name="clip-target" checked={targetMode === "current"} onChange={() => setTargetMode("current")} />
                {conversationTitle ? tr("存入「{title}」", { title: conversationTitle.slice(0, 18) }) : tr("存入当前会话")}
              </label>
              <label className={targetMode === "new" ? "on" : ""}>
                <input type="radio" name="clip-target" checked={targetMode === "new"} onChange={() => setTargetMode("new")} />
                {tr("新建会话保存")}
              </label>
            </div>
          )}

          <details className="clip-options">
            <summary>{tr("剪藏选项")}{targetMode === "new" && isPrivate && <> · {tr("私密")}</>}</summary>
            <div className="web-clip-form">
              {targetMode === "new" && (
                <label className="field">
                  <span>{tr("新会话名称（留空自动使用网页标题）")}</span>
                  <input
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder={preview?.title || tr("自动提取网页标题")}
                    maxLength={300}
                  />
                </label>
              )}

              <label className="field">
                <span>{tr("补充备注（可选）")}</span>
                <textarea
                  rows={2}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={tr("记录为什么收藏这篇内容，或给智能体的说明…")}
                  maxLength={10000}
                />
              </label>

              <div className="web-clip-options">
                <label className="web-clip-toggle">
                  <span>
                    <strong>{tr("本地化保存正文图片")}</strong>
                    <span className="muted small">{tr("把文章配图存为附件，防止原链接失效或防盗链")}</span>
                  </span>
                  <input type="checkbox" className="apple-switch" checked={saveImages} onChange={(e) => setSaveImages(e.target.checked)} />
                </label>
                {targetMode === "new" && (
                  <>
                    <label className="web-clip-toggle">
                      <span>
                        <strong>{tr("新文件自动提取内容索引")}</strong>
                        <span className="muted small">{tr("保存后自动纳入全文检索")}</span>
                      </span>
                      <input type="checkbox" className="apple-switch" checked={autoIndex} onChange={(e) => setAutoIndex(e.target.checked)} />
                    </label>
                    {!getActiveSpaceId() && <label className="web-clip-toggle">
                      <span>
                        <strong>{tr("设为私密会话")}</strong>
                        <span className="muted small">{tr("仅单独授权的智能体可访问")}</span>
                      </span>
                      <input type="checkbox" className="apple-switch" checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} />
                    </label>}
                  </>
                )}
              </div>

              <p className="muted small" style={{ margin: 0 }}>
                {tr("需要登录才能查看的网页（如公众号后台、内网文档），推荐使用 Convault Chrome/Edge 剪藏扩展一键归档。")}
              </p>

            </div>
          </details>

          {error && <div className="error-text small" role="alert">{error}</div>}

          <div className="dialog-actions">
            <button type="button" className="btn" onClick={onClose} disabled={clipBusy}>{tr("取消")}</button>
            <button type="submit" className="btn primary" disabled={!urlInput.trim() || clipBusy || previewBusy}>
              {clipBusy ? tr("正在抓取归档…") : tr("抓取并归档")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
