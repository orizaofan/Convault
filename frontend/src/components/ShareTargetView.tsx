import { useMobileBack } from "./useMobileBack";
import { FormEvent, useEffect, useRef, useState } from "react";
import { api, ApiError, AppConfig, Conversation, conversationPage, Message, uploadFile, type UploadHandle } from "../api";
import { formatBytes, listTime, uuid } from "../format";
import { confirmDialog } from "./Dialog";
import { tr } from "../i18n";
import { consumeSharedPayload } from "../pwa";
import { getStorageUserId } from "../storageScope";
import FileBadge from "./FileBadge";
import BreakableName from "./BreakableName";
import Icon from "./Icon";

function composeInitialText(title: string, text: string, sharedUrl: string): string {
  const parts: string[] = [];
  if (title) parts.push(title);
  if (text) parts.push(text);
  if (sharedUrl && !text.includes(sharedUrl) && title !== sharedUrl) parts.push(sharedUrl);
  return parts.join("\n");
}

interface Props {
  query: string;
  config: AppConfig | null;
  onCreated: () => void;
}

export default function ShareTargetView(props: Props) {
  return <ShareForm key={props.query} {...props} />;
}

function ShareForm({ query, config, onCreated }: Props) {
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [listError, setListError] = useState("");
  const [listRequest, setListRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [createdHere, setCreatedHere] = useState<Conversation | null>(null);
  const activeConvs = createdHere && !conversations?.some(c => c.id === createdHere.id)
    ? [createdHere, ...(conversations ?? [])] : conversations ?? [];
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [selectedDest, setDest] = useState("");
  const [filter, setFilter] = useState("");
  const selected = activeConvs.find(c => c.id === selectedDest);
  const dest = selectedDest === "__new__" ? selectedDest : selected?.id ?? "";
  const visible = activeConvs.filter(c => c.id === dest || c.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const counts = new Map<string, number>();
  for (const c of activeConvs) counts.set(c.title, (counts.get(c.title) ?? 0) + 1);
  // Disambiguate without exposing message bodies. Use the ID only as a last resort.
  const labels = new Map<string, string>();
  const used = new Set<string>();
  const ambiguous = new Set<string>();
  for (const c of activeConvs) {
    const name = c.private ? tr("私密") + " · " + c.title : c.title;
    const detail = counts.get(c.title) === 1 ? name :
      [name, tr("{n} 条消息", { n: c.message_count }), listTime(c.last_message_at ?? c.created_at)].join(" · ");
    if (used.has(detail)) ambiguous.add(detail);
    used.add(detail);
    labels.set(c.id, detail);
  }
  const label = (c: Conversation) => {
    const detail = labels.get(c.id) ?? c.title;
    return ambiguous.has(detail) ? detail + " · " + c.id.slice(-8) : detail;
  };
  const [newTitle, setNewTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const [unconfirmed, setUnconfirmed] = useState<"conversation" | "message" | null>(null);
  const createRequest = useRef<{ title: string; key: string }>();
  const messageRequest = useRef<{ payload: string; key: string }>();
  const uploaded = useRef(new Map<string, WeakMap<File, string>>());
  const currentUpload = useRef<UploadHandle | null>(null);
  const mounted = useRef(false);
  const submitting = useRef(false);
  const shared = useRef<ReturnType<typeof consumeSharedPayload>>();

  useEffect(() => {
    let active = true;
    mounted.current = true;
    // The service worker yields each payload once, including during Strict Mode's effect replay.
    shared.current ??= consumeSharedPayload(query);
    shared.current.then((payload) => {
      if (!active) return;
      if (payload) {
        setText(composeInitialText(payload.title, payload.text, payload.url));
        setFiles(payload.files);
        const suggested = payload.title || payload.files[0]?.name.replace(/\.[^.]+$/, "") || "";
        if (suggested) setNewTitle(suggested.slice(0, 120));
      }
      setLoading(false);
    });
    return () => {
      active = false;
      mounted.current = false;
      currentUpload.current?.abort();
    };
  }, [query]);

  useEffect(() => {
    let active = true;
    setListError("");
    setListLoading(true);
    conversationPage("exclude", listRequest.cursor).then(page => {
      if (!active) return;
      setConversations(previous => {
        if (!listRequest.cursor) return page.items;
        return [...new Map([...(previous ?? []), ...page.items].map(c => [c.id, c])).values()];
      });
      setNextCursor(page.next_cursor);
    }).catch(err => {
      if (active) setListError((err as Error).message);
    }).finally(() => {
      if (active) setListLoading(false);
    });
    return () => { active = false; };
  }, [listRequest]);

  const hasContent = text.trim().length > 0 || files.length > 0;
  const canSave = !saving && hasContent && (dest === "__new__" ? newTitle.trim().length > 0 : !!dest);

  useEffect(() => {
    if (!hasContent) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasContent]);

  const [asking, setAsking] = useState(false);
  useMobileBack(hasContent && !asking, () => {
    setAsking(true);
    void confirmLeave().finally(() => { if (mounted.current) setAsking(false); });
  });

  function leave(e: React.MouseEvent) {
    if (!hasContent) return;
    e.preventDefault();
    void confirmLeave();
  }

  async function confirmLeave() {
    if (await confirmDialog({ title: tr("离开分享页？"), body: tr("内容尚未确认存入，离开后可能需要重新分享。"),
      confirmLabel: tr("离开"), danger: true }) && mounted.current) window.location.hash = "#/";
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave || submitting.current) return;
    submitting.current = true;
    const user = getStorageUserId();
    const current = () => mounted.current && getStorageUserId() === user;
    let stage: "conversation" | "upload" | "message" = "upload";
    let targetConvId = dest;
    setSaving(true);
    setError("");
    setProgressText("");
    try {
      if (dest === "__new__") {
        stage = "conversation";
        const title = newTitle.trim();
        if (createRequest.current?.title !== title) createRequest.current = { title, key: uuid() };
        const created = await api<Conversation>("POST", "/api/conversations", { title, client_request_id: createRequest.current.key });
        if (!current()) return;
        if (!created?.id) throw new Error(tr("服务器暂时没有正常响应（HTTP {status}），请稍后重试。", { status: 200 }));
        targetConvId = created.id;
        createRequest.current = undefined;
        setUnconfirmed(null);
        setCreatedHere(created);
        setDest(created.id);
        onCreated();
      }
      stage = "upload";
      const chunkBytes = config?.upload_chunk_bytes;
      const attIds: string[] = [];
      const saved = uploaded.current.get(targetConvId) ?? new WeakMap<File, string>();
      uploaded.current.set(targetConvId, saved);
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const existing = saved.get(f);
        if (existing) {
          attIds.push(existing);
          continue;
        }
        setProgressText(tr("正在上传第 {i} / {n} 个文件：{name}", { i: i + 1, n: files.length, name: f.name }));
        const handle = uploadFile(
          targetConvId,
          f,
          (loaded) => {
            const pct = f.size > 0 ? Math.min(100, Math.floor((loaded / f.size) * 100)) : 100;
            setProgressText(tr("正在上传第 {i} / {n} 个文件：{name}（{pct}%）", { i: i + 1, n: files.length, name: f.name, pct }));
          },
          chunkBytes,
        );
        currentUpload.current = handle;
        const att = await handle.promise;
        if (!current()) return;
        currentUpload.current = null;
        saved.set(f, att.id);
        attIds.push(att.id);
      }
      stage = "message";
      setProgressText(tr("正在写入会话…"));
      const payload = JSON.stringify([targetConvId, text.trim(), attIds]);
      if (messageRequest.current?.payload !== payload) messageRequest.current = { payload, key: uuid() };
      const sent = await api<Message>("POST", `/api/conversations/${targetConvId}/messages`, {
        text: text.trim(),
        attachment_ids: attIds,
        client_message_id: messageRequest.current.key,
      });
      if (!current()) return;
      if (!sent?.id) throw new Error(tr("服务器暂时没有正常响应（HTTP {status}），请稍后重试。", { status: 200 }));
      onCreated();
      window.location.hash = `#/c/${targetConvId}`;
    } catch (err) {
      if (!current()) return;
      // An acknowledgement can be lost after the server commits. Replay the same request
      // before accepting a different title or message that would change its meaning.
      const definite = err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408;
      setUnconfirmed(stage !== "upload" && !definite ? stage : null);
      if (definite && err instanceof ApiError && [403, 404, 410].includes(err.status)) {
        setDest("");
        setListRequest({ cursor: null });
      }
      if (definite && stage === "message" && err.status === 400) {
        const saved = uploaded.current.get(targetConvId);
        for (const file of files) {
          const id = saved?.get(file);
          if (id && err.message.includes(id)) saved?.delete(file);
        }
      }
      setError((err as Error).message);
      setSaving(false);
      setProgressText("");
    } finally {
      submitting.current = false;
      currentUpload.current = null;
    }
  }

  return (
    <div className="share-target-view">
      <header className="conv-header">
        <a className="mobile-back icon-btn" href="#/" onClick={leave} aria-label={tr("返回")}>
          <Icon name="back" size={20} />
        </a>
        <div className="title-wrap">
          <h2>{tr("存入分享内容")}</h2>
          <span className="muted small">{tr("选择已有会话或新建会话来保存内容")}</span>
        </div>
      </header>

      {loading ? (
        <div className="stream-state" role="status">{tr("正在读取分享内容…")}</div>
      ) : (
        <form className="share-target-body" onSubmit={submit}>
          {!hasContent && (
            <div className="inline-alert">
              <Icon name="info" size={16} />
              <span>{tr("当前没有待处理的系统分享内容。你也可以在下方直接输入笔记或添加文件存入会话。")}</span>
            </div>
          )}

          {(activeConvs.length > 5 || nextCursor || filter) && <input type="search"
            aria-label={tr("筛选已加载的会话")} placeholder={tr("筛选已加载的会话")}
            disabled={saving || !!unconfirmed} value={filter} onChange={e => { setFilter(e.target.value); setDest(""); }} />}
          <label className="field">
            <span>{tr("存入哪个会话")}</span>
            <span className="share-picker">
              {selected && <span className="share-picker-value" aria-hidden="true">{label(selected)}</span>}
              <select value={dest} onChange={(e) => setDest(e.target.value)} disabled={saving || !!unconfirmed} aria-label={tr("目标会话")}>
                {!dest && <option value="" disabled>{listLoading ? tr("加载中…") : tr("请选择会话")}</option>}
                {visible.map((c) => (
                  <option key={c.id} value={c.id}>{label(c)}</option>
                ))}
                <option value="__new__">{tr("+ 新建会话并存入")}</option>
              </select>
            </span>
          </label>
          {nextCursor && !listError && (
            <button type="button" className="link-btn" disabled={listLoading} onClick={() => setListRequest({ cursor: nextCursor })}>
              {listLoading ? tr("加载中…") : tr("加载更多")}
            </button>
          )}
          {listError && (
            <div className="row" role="alert">
              <span className="error-text">{tr("加载失败：{error}", { error: listError })}</span>
              <button type="button" className="btn small" onClick={() => setListRequest({ ...listRequest })}>{tr("重试")}</button>
            </div>
          )}

          {dest === "__new__" && (
            <label className="field">
              <span>{tr("新会话名称")}</span>
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                maxLength={300}
                placeholder={tr("输入新会话名称")}
                disabled={saving || unconfirmed === "conversation"}
                autoFocus
              />
            </label>
          )}

          <label className="field">
            <span>{tr("文字说明 / 链接")}</span>
            <textarea
              rows={5}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={tr("补充说明（可选）")}
              disabled={saving || unconfirmed === "message"}
            />
          </label>

          <div className="field">
            <div className="share-files-head">
              <span>{tr("附带文件（{n}）", { n: files.length })}</span>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const picked = Array.from(e.target.files ?? []);
                  if (picked.length) setFiles((cur) => [...cur, ...picked]);
                  e.target.value = "";
                }}
              />
              <button type="button" className="btn small" onClick={() => fileInput.current?.click()} disabled={saving || unconfirmed === "message"}>
                <Icon name="plus" size={14} /> {tr("添加文件")}
              </button>
            </div>
            {files.length > 0 && (
              <ul className="share-file-list">
                {files.map((f, idx) => (
                  <li key={`${f.name}-${f.size}-${idx}`} className="share-file-row">
                    <FileBadge name={f.name} mime={f.type || null} className="mini" />
                    <span className="share-file-name" title={f.name}><BreakableName name={f.name} file /></span>
                    <span className="muted small">{formatBytes(f.size)}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={saving || unconfirmed === "message"}
                      aria-label={tr("移除 {name}", { name: f.name })}
                      onClick={() => setFiles((cur) => cur.filter((_, i) => i !== idx))}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {progressText && (
            <div className="muted small" role="status" aria-live="polite">{progressText}</div>
          )}
          {error && (
            <div className="error-text small" role="alert">{unconfirmed ? error : tr("保存失败：{error}", { error })}</div>
          )}

          {selected && <span className="small share-destination">{tr("存入「{name}」", { name: label(selected) })}</span>}
          <div className="row">
            <button type="submit" className="btn primary" disabled={!canSave}>
              {saving ? tr("保存中…") : unconfirmed ? tr("重试") : dest === "__new__" ? tr("新建并存入") : tr("存入会话")}
            </button>
            <a className="btn" href="#/" onClick={leave}>{tr("取消")}</a>
          </div>
        </form>
      )}
    </div>
  );
}
