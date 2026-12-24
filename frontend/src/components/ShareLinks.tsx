import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../api";
import { formatDateTime } from "../format";
import { confirmDialog } from "./Dialog";
import HelpLink from "./HelpLink";
import { QrCodeCard } from "./QrCode";
import { tr, tk, localized } from "../i18n";

/** One share link as the server lists it (the secret is never listed; it is shown once, on creation). */
export interface ShareLinkInfo {
  id: string;
  include_files: boolean;
  note?: string | null;
  message_ids?: string[] | null;
  selected_count?: number | null;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  state: "active" | "expired" | "revoked";
  open_count: number;
  file_count: number;
  last_opened_at: string | null;
}

const DURATIONS: [number, string][] = localized([
  [1, tk("1 小时")],
  [24, tk("24 小时")],
  [168, tk("7 天")],
]);

/** Modal dialog invoked from ConversationView's multi-select toolbar to share only the chosen messages. */
export function ShareSelectedDialog({
  conversationId,
  conversationTitle,
  messageIds,
  onConsult,
  onClose,
}: {
  conversationId: string;
  conversationTitle: string;
  messageIds: string[];
  onConsult?: () => void;
  onClose: (created: boolean) => void;
}) {
  const [hours, setHours] = useState(24);
  const [files, setFiles] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState<{ url: string; expires_at: string; include_files: boolean } | null>(null);
  const [copied, setCopied] = useState("");

  const box = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useLayoutEffect(() => {
    box.current?.focus({ preventScroll: true });
    return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, [opener]);
  useLayoutEffect(() => {
    if (made) box.current?.querySelector<HTMLButtonElement>(".share-made button")?.focus();
  }, [made]);

  function close() {
    if (!busy) onClose(!!made);
  }

  async function create() {
    box.current?.focus({ preventScroll: true });
    setBusy(true);
    setError("");
    setCopied("");
    try {
      const r = await api<ShareLinkInfo & { url: string }>(
        "POST",
        `/api/conversations/${conversationId}/share-links`,
        { hours, include_files: files, note: note.trim() || null, message_ids: messageIds },
      );
      setMade({ url: r.url, expires_at: r.expires_at, include_files: r.include_files });
    } catch (e) {
      setError(tr("未生成：{message}", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(tr("已复制"));
    } catch {
      setCopied(tr("复制失败：浏览器没有允许写入剪贴板，请手动选中上面的链接复制。"));
    }
  }

  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => !busy && e.target === e.currentTarget && close()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        } else if (e.key === "Tab") {
          const controls = [...(box.current?.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled") ?? [])];
          const index = controls.indexOf(document.activeElement as HTMLElement);
          e.preventDefault();
          const next = e.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1) : (index + 1) % controls.length;
          controls[next]?.focus();
        }
      }}
    >
      <div ref={box} tabIndex={-1} className="dialog share-selected-dialog" role="dialog" aria-modal="true" aria-label={tr("分享所选消息")}>
        <h2>{tr("分享所选的 {n} 条消息", { n: messageIds.length })}</h2>
        <div className="dialog-body">
          {!made && onConsult && <button className="link-btn" disabled={busy} onClick={onConsult}>{tr("改为征询意见…")}</button>}
          <p className="muted">
            {tr("来自「{title}」：接收方只能查看选中的这 {n} 条消息，无法访问会话里其他消息和文件。", {
              title: conversationTitle,
              n: messageIds.length,
            })}
          </p>
          {!made ? (
            <div className="share-modal-fields">
              <label className="small">
                {tr("有效期")}
                <select value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label={tr("分享链接有效期")}>
                  {DURATIONS.map(([h, label]) => (
                    <option key={h} value={h}>
                      {label}
                      {h === 24 ? tr("（默认）") : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label className="small">
                {tr("分享备注（可选）")}
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  maxLength={500}
                  placeholder={tr("例如：最新一版交付物和说明")}
                />
              </label>
              <label className="check small">
                <input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} />
                {tr("包含选中消息里的附件")}
              </label>
            </div>
          ) : (
            <div className="share-made" role="status">
              <div>
                {tr("新链接（只显示这一次）：有效期至 {v}。", { v: formatDateTime(made.expires_at) })}
              </div>
              <div className="copy-box mono">{made.url}</div>
              <div className="row">
                <button className="btn primary small" onClick={copy}>{tr("复制链接")}</button>
                {copied && <span className={copied === tr("已复制") ? "muted" : "error-text"}>{copied}</span>}
              </div>
              <div style={{ marginTop: 10 }}>
                <QrCodeCard
                  compact
                  value={made.url}
                  title={conversationTitle}
                  subtitle={tr("扫码免登录查看所选消息 · 有效期至 {t}", { t: formatDateTime(made.expires_at) })}
                />
              </div>
            </div>
          )}
          {error && <div className="dialog-error" role="alert">{error}</div>}
        </div>
        <div className="dialog-actions">
          {!made ? (
            <>
              <button className="btn" onClick={close} disabled={busy}>{tr("取消")}</button>
              <button className="btn primary" onClick={create} disabled={busy}>
                {busy ? tr("生成中…") : tr("生成分享链接")}
              </button>
            </>
          ) : (
            <button className="btn primary" onClick={close}>{tr("完成")}</button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 分享链接 (in 导出与智能体): a time-limited, revocable link anyone can read without a token or MCP. */
export default function ShareLinks({ conversationId, isPrivate }: { conversationId: string; isPrivate: boolean }) {
  const [items, setItems] = useState<ShareLinkInfo[] | null>(null);
  const [hours, setHours] = useState(24);
  const [files, setFiles] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The new link, shown once: only its hash is stored.
  const [made, setMade] = useState<{ url: string; expires_at: string; include_files: boolean } | null>(null);
  const [copied, setCopied] = useState("");

  const load = useCallback(async () => {
    try {
      setItems((await api<{ items: ShareLinkInfo[] }>("GET", `/api/conversations/${conversationId}/share-links`)).items);
    } catch (e) {
      setError(tr("无法读取分享链接：{message}", { message: (e as Error).message }));
    }
  }, [conversationId]);
  useEffect(() => {
    load();
  }, [load]);

  async function create() {
    setBusy(true);
    setError("");
    setCopied("");
    try {
      const r = await api<ShareLinkInfo & { url: string }>("POST", `/api/conversations/${conversationId}/share-links`, {
        hours,
        include_files: files,
        note: note.trim() || null,
      });
      setMade({ url: r.url, expires_at: r.expires_at, include_files: r.include_files });
      setNote("");
      await load();
    } catch (e) {
      setError(tr("未生成：{message}", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(tr("已复制"));
    } catch {
      setCopied(tr("复制失败：浏览器没有允许写入剪贴板，请手动选中上面的链接复制。"));
    }
  }

  function revoke(l: ShareLinkInfo) {
    confirmDialog({
      title: tr("撤销这个分享链接？"),
      body: <p>{tr("撤销后链接和其中的文件下载地址立即失效，已经读取过的人保留他们看到的内容。")}</p>,
      confirmLabel: tr("撤销链接"),
      danger: true,
      busyLabel: tr("撤销中…"),
      action: async () => {
        try {
          await api("DELETE", `/api/share-links/${l.id}`);
        } catch (e) {
          throw new Error(tr("撤销失败：{message}。链接仍然有效。", { message: (e as Error).message }));
        }
        await load();
      },
    });
  }

  const active = items?.filter((l) => l.state === "active") ?? [];
  const ended = items?.filter((l) => l.state !== "active") ?? [];
  const line = (l: ShareLinkInfo) => (
    <>
      <span>
        {l.selected_count ? <span className="pill">{tr("仅 {n} 条消息", { n: l.selected_count })}</span> : null}{" "}
        {l.include_files ? tr("文字和文件") : tr("只有文字")} · {l.state === "active" ? tr("到期 {v}", { v: formatDateTime(l.expires_at) }) : l.state === "revoked" ? tr("已撤销 {v}", { v: formatDateTime(l.revoked_at) }) : tr("已过期 {v}", { v: formatDateTime(l.expires_at) })}
      </span>
      {l.note && <span className="share-note-line">{l.note}</span>}
      <span className="muted">{tr("打开 {open_count} 次{v} {v2}", { open_count: l.open_count, v: l.include_files ? tr(" · 下载文件 {file_count} 次", { file_count: l.file_count }) : "", v2: l.last_opened_at ? tr(" · 最近一次 {v}", { v: formatDateTime(l.last_opened_at) }) : "" })}</span>
    </>
  );
  return (
    <section className="share-links" aria-label={tr("分享链接")}>
      <h4>
        {tr("分享链接")}
        <HelpLink topic="sharing" anchor="share-links" label={tr("分享链接说明")} />
      </h4>
      <p className="muted small">
        {tr("生成免登录限时只读链接，到期或撤销后立即失效。")}
        {isPrivate ? ` ${tr("私密会话不限制分享链接读取。")}` : ""}
      </p>
      <div className="share-form-card">
        <div className="share-form">
          <label className="small share-duration">
            {tr("有效期")}
            <select value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label={tr("分享链接有效期")}>
              {DURATIONS.map(([h, label]) => (
                <option key={h} value={h}>
                  {label}
                  {h === 24 ? tr("（默认）") : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="check small">
            <input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} />
            {tr("包含文件")}
          </label>
        </div>
        <input
          className="share-note-input"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={500}
          placeholder={tr("分享备注（可选，会显示在分享页顶部）")}
          aria-label={tr("分享备注")}
        />
        <div className="share-form-actions">
          <button className="btn primary small" onClick={create} disabled={busy}>
            {busy ? tr("生成中…") : tr("生成分享链接")}
          </button>
        </div>
      </div>
      {error && <div className="error-text small" role="alert">{error}</div>}
      {made && (
        <div className="small share-made" role="status">
          <div>{tr("新链接（只显示这一次）：持有它的人在 {v} 前都能读取{v2}。", { v: formatDateTime(made.expires_at), v2: made.include_files ? tr("这个会话和其中的文件") : tr("这个会话的文字") })}</div>
          <div className="copy-box mono">{made.url}</div>
          <div className="row">
            <button className="btn small" onClick={copy}>{tr("复制链接")}</button>
            {copied && <span className={copied === tr("已复制") ? "muted" : "error-text"}>{copied}</span>}
          </div>
          <div style={{ marginTop: 10 }}>
            <QrCodeCard
              compact
              value={made.url}
              title={tr("会话只读分享二维码")}
              subtitle={tr("有效期至 {t}", { t: formatDateTime(made.expires_at) })}
            />
          </div>
        </div>
      )}
      {active.length > 0 && (
        <ul className="share-list" aria-label={tr("有效的分享链接")}>
          {active.map((l) => (
            <li key={l.id} className="share-row small" data-share-id={l.id}>
              <span className="share-text">{line(l)}</span>
              <button className="link-btn danger small" onClick={() => revoke(l)}>{tr("撤销")}</button>
            </li>
          ))}
        </ul>
      )}
      {items && active.length === 0 && !made && <p className="muted small">{tr("目前没有有效的分享链接。")}</p>}
      {ended.length > 0 && (
        <details className="panel-fold">
          <summary>{tr("已失效（{n}）", { n: ended.length })}</summary>
          <ul className="share-list">
            {ended.map((l) => (
              <li key={l.id} className="share-row small">
                <span className="share-text">{line(l)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
