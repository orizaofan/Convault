import { useEffect, useRef, useState } from "react";
import { api, Conversation, Message } from "../api";
import { formatBytes, formatDateTime } from "../format";
import Icon from "./Icon";
import { boardMessage } from "./Whiteboard";
import { intlLocale, tr } from "../i18n";
import { scopedPrefix } from "../storageScope";

const KEY = "convault.context-open.";

function readOpen(id: string): boolean {
  try {
    return localStorage.getItem(`${scopedPrefix(KEY)}${id}`) === "1";
  } catch {
    return false;
  }
}

function preview(text: string, n = 80): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function PinPreview({ message }: { message: Message }) {
  const board = boardMessage(message.text);
  if (board) {
    return (
      <a className="pin-text" href={board.url} target="_blank" rel="noopener noreferrer">
        <Icon name="board" size={14} /> {board.name} · Excalidraw
      </a>
    );
  }
  return <span className="pin-text">{message.text ? preview(message.text) : tr("{n} 个附件", { n: message.attachments.length })}</span>;
}

/** Open state of the 会话说明 panel: remembered per conversation in this browser; a link to the
 *  description (`focus` changes) opens it and highlights it briefly. */
export function useContextPanel(id: string, focus: number) {
  const [open, setOpen] = useState(() => readOpen(id) || focus > 0);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!focus) return;
    setOpen(true);
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 2500);
    return () => clearTimeout(t);
  }, [focus]);
  useEffect(() => {
    try {
      localStorage.setItem(`${scopedPrefix(KEY)}${id}`, open ? "1" : "0");
    } catch {
      /* per-viewer convenience only */
    }
  }, [id, open]);
  return { open, setOpen, flash };
}

interface Props {
  conversation: Conversation;
  pins: Message[];
  flash: boolean;
  readOnly?: boolean;
  editRequest: number; // changes when 添加会话说明 is chosen elsewhere: open straight in the editor
  onClose: () => void;
  onSaved: (c: Conversation) => void;
  onLocate: (seq: number) => void;
  onUnpin: (m: Message) => void;
}

/** "会话说明": plain-text background notes plus the pinned messages. Reference material only.
 *  Shown under the header only while open; the toolbar's ⓘ and the history intro open it. */
export default function ContextBar({ conversation: c, pins, flash, readOnly, editRequest, onClose, onSaved, onLocate, onUnpin }: Props) {
  const box = useRef<HTMLElement>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const description = c.description ?? "";

  useEffect(() => {
    if (flash) box.current?.scrollIntoView({ block: "nearest" });
  }, [flash]);
  useEffect(() => {
    if (!editRequest) return;
    setDraft(description);
    setEditing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editRequest]);

  async function save() {
    setSaving(true);
    setError("");
    try {
      onSaved(await api<Conversation>("PATCH", `/api/conversations/${c.id}`, { description: draft }));
      setEditing(false);
    } catch (e) {
      setError(tr("保存失败：{message}（内容已保留）", { message: (e as Error).message }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      ref={box}
      className={`context-bar open${flash ? " flash" : ""}${editing && !readOnly ? " editing" : ""}`}
      aria-label={tr("会话说明")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !editing && !e.nativeEvent.isComposing) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="context-body">
        <div className="context-head">
          <h3 className="context-label">{tr("会话说明")}</h3>
          <button className="icon-btn" onClick={onClose} aria-label={tr("收起会话说明")} title={tr("收起（Esc）")}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <dl className="context-metrics">
          <div><dt>{tr("消息")}</dt><dd>{c.message_count.toLocaleString(intlLocale())}</dd></div>
          <div><dt>{tr("附件")}</dt><dd>{c.attachment_count.toLocaleString(intlLocale())}</dd></div>
          <div><dt>{tr("附件占用")}</dt><dd>{formatBytes(c.attachment_bytes)}</dd></div>
        </dl>
        {editing && !readOnly ? (
          <>
            <textarea
              className="context-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={Math.min(14, Math.max(4, draft.split("\n").length + 1))}
              maxLength={20000}
              placeholder={tr("记录项目背景、术语和参考说明…")}
              aria-label={tr("会话说明")}
              autoFocus
            />
            <div className="row context-save">
              <button className="btn primary small" onClick={save} disabled={saving}>
                {saving ? tr("保存中…") : tr("保存")}
              </button>
              <button className="btn small" onClick={() => setEditing(false)} disabled={saving}>{tr("取消")}</button>
              <span className="muted small">{draft.length} / 20000</span>
            </div>
            {error && <div className="error-text small">{error}</div>}
          </>
        ) : (
          <>
            {description ? <div className="context-text">{description}</div> : <div className="muted small">{tr("暂无说明")}</div>}
            <div className="row">
              <button
                disabled={readOnly} className="btn small"
                onClick={() => {
                  setDraft(description);
                  setEditing(true);
                }}
              >
                {description ? tr("编辑说明") : tr("添加说明")}
              </button>
              {c.description_updated_at && (
                <time className="muted small" dateTime={c.description_updated_at}>
                  {tr("更新于 {v}", { v: formatDateTime(c.description_updated_at) })}
                </time>
              )}
            </div>
          </>
        )}
        <div className="pins">
          <div className="pin-heading small">
            <strong>{pins.length ? tr("置顶消息") : tr("暂无置顶消息")}</strong>
            {!pins.length && <span className="muted">{tr("消息菜单 → 置顶")}</span>}
          </div>
          {pins.map((m) => (
            <div key={m.id} className="pin-row small">
              <span className="pin-seq">#{m.seq}</span>
              <PinPreview message={m} />
              <button className="link-btn" onClick={() => onLocate(m.seq)}>{tr("定位")}</button>
              <button className="link-btn" disabled={readOnly} onClick={() => onUnpin(m)}>{tr("取消置顶")}</button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
