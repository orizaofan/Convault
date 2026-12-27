import { createContext, ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { allConversations, api, ApiError, Conversation, Executor, getActiveSpaceId, Message, SearchResult } from "../api";
import { formatBytes, formatDateTime, uuid } from "../format";
import { tr } from "../i18n";
import { getStorageUserId, scopedPrefix } from "../storageScope";
import { notify } from "./Dialog";

type Pick = { message_id: string; attachment_id?: string };
type Selection = { items: Pick[]; previous: boolean; clientId: string };
type Entry = {
  source_conversation_id: string; title: string; archived: boolean; seq: number; at: string; text: string; revision: number;
  attachments: { attachment_id: string; original_name: string; size_bytes: number; revision_note?: string }[];
};
type Preview = {
  items: (Entry | null)[]; snapshot: string;
  steward: { id: string; scope: string[]; revision: number } | null;
};
type Viewer = { token_id: string; name: string };
type Access = { id: string; viewers: Viewer[]; executors: Executor[] };

const fresh = (items: Pick[] = [], previous = false): Selection => ({
  items, previous, clientId: "collect-" + uuid(),
});
function restore(key: string): Selection | null {
  try {
    const data = JSON.parse(sessionStorage.getItem(key) || "null");
    if (data?.items?.length && data.items.length <= 50 && typeof data.clientId === "string" &&
      data.items.every((p: Pick) => typeof p?.message_id === "string" && (!p.attachment_id || typeof p.attachment_id === "string"))) return data;
  } catch { /* storage may be disabled */ }
  return null;
}

type Actions = {
  active: boolean; start: () => void;
  has: (pick: Pick) => boolean; toggle: (pick: Pick, previous?: boolean) => void;
};
const CollectionContext = createContext<Actions | null>(null);
export const useCollection = () => useContext(CollectionContext);

export function collectionMenu(c: Actions | null, message: Message) {
  if (!c) return [];
  const pick = { message_id: message.id };
  const remove = c.has(pick);
  return [
    { phoneAction: remove ? "remove" : "collect", icon: remove ? "close" as const : "folder" as const, label: remove ? tr("移出材料") : tr("加入材料"), onSelect: () => c.toggle(pick) },
    ...(!remove && (message.work?.kind === "result" || message.source.kind === "agent")
      ? [{ phoneAction: "reuse", icon: "refresh" as const, label: tr("基于此稿继续整理"), onSelect: () => c.toggle(pick, true) }] : []),
  ];
}

export function CollectHit({ result }: { result: SearchResult }) {
  const c = useCollection();
  if (!c?.active || !result.message_id) return null;
  const pick = { message_id: result.message_id, attachment_id: result.attachment_id };
  return <label className="collect-check">
    <input type="checkbox" checked={c.has(pick)} onChange={() => c.toggle(pick)}
      aria-label={tr("选择材料 · {v}", { v: result.filename || result.excerpt.slice(0, 48) })} />
  </label>;
}

// Scoped by App's user/space key. Only identifiers survive a reload in this tab.
export function CollectionProvider({ children, enabled, searching, onChanged }: {
  children: ReactNode; enabled: boolean; searching: boolean; onChanged: () => void;
}) {
  const key = scopedPrefix("convault.collection.");
  const [selection, setSelection] = useState<Selection | null>(() => enabled ? restore(key) : null);
  const [open, setOpen] = useState(false);
  function change(next: Selection | null) {
    setSelection(next);
    if (!next?.items.length) setOpen(false);
    try {
      if (next?.items.length) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch { /* fall back to this page */ }
  }
  const matches = (p: Pick, q: Pick) => p.message_id === q.message_id &&
    (!p.attachment_id || p.attachment_id === q.attachment_id);
  const actions = useMemo<Actions>(() => ({
    active: !!selection,
    start: () => change(fresh()),
    has: pick => !!selection?.items.some(p => matches(p, pick)),
    toggle(pick, previous = false) {
      const items = selection?.items || [];
      const remove = items.some(p => matches(p, pick));
      const keep = items.filter(p => !matches(p, pick) && !matches(pick, p));
      if (!remove && keep.length === 50) return notify(tr("一次最多选择 50 条材料"));
      if (previous && selection?.previous) return notify(tr("已有前稿，请先在材料里移除"));
      const next = remove ? keep : previous ? [pick, ...keep] : [...keep, pick];
      change(fresh(next, previous || (!!selection?.previous && keep[0] === items[0])));
    },
  }), [selection, key]);
  return <CollectionContext.Provider value={enabled ? actions : null}>
    {enabled && selection && <>
      <div className="collect-bar">
        <button className="btn ghost small" onClick={() => change(null)}>{tr("取消")}</button>
        {!searching && <a className="link-btn" href="#/search">{tr("搜索材料")}</a>}
        <button className="btn small" disabled={!selection.items.length} onClick={() => setOpen(true)}>
          {selection.previous ? tr("前稿 + {n} 条", { n: selection.items.length - 1 }) : tr("已选 {n} 条材料", { n: selection.items.length })}
        </button>
      </div>
      <Review open={open} selection={selection} change={change} close={() => setOpen(false)} done={(id, seq) => {
        change(null);
        onChanged();
        window.location.hash = "#/c/" + id + "/m/" + seq;
      }} />
    </>}
    {children}
  </CollectionContext.Provider>;
}

function Review({ open, selection, change, close, done }: {
  open: boolean; selection: Selection; change: (next: Selection | null) => void;
  close: () => void; done: (id: string, seq: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { items, previous, clientId } = selection;
  const [preview, setPreview] = useState<Preview>();
  const [all, setAll] = useState<Conversation[]>();
  const [dest, setDest] = useState("");
  const [access, setAccess] = useState<Access>();
  // null follows the configured Steward. The empty string is an explicit save-only choice.
  const [choice, setChoice] = useState<string | null>(null);
  const [customize, setCustomize] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const scope = preview?.steward?.scope;
  // The default path needs only the selected conversations, even in a large archive.
  const selected = new Map<string, string>();
  for (const e of preview?.items ?? []) if (e && !e.archived) selected.set(e.source_conversation_id, e.title);
  const convs = all ?? Array.from(selected, ([id, title]) => ({ id, title }));
  const eligible = (id: string) => convs.some(c => c.id === id);
  const candidates = preview?.items.map(e => e?.source_conversation_id || "").filter(eligible) ?? [];
  const target = previous ? preview?.items[0]?.source_conversation_id || "" :
    dest || candidates.find(id => scope?.includes(id)) || candidates[0] || "";
  const visible = access?.id === target ? access : undefined;
  const steward = scope?.includes(target) && visible?.executors.find(a => a.token_id === preview?.steward?.id);
  const agent = choice ?? (steward ? steward.token_id : "");
  const usingSteward = !!steward && agent === steward.token_id;
  const available = eligible(target);
  const needList = !!preview && (customize || (!previous && !scope?.includes(target)) ||
    (!!visible && !usingSteward) || (!!dest && !available));
  const compact = usingSteward && !customize;
  const others = visible?.viewers.filter(v => !compact || v.token_id !== agent) || [];
  useEffect(() => {
    if (!open) return;
    const el = dialog.current!;
    setError("");
    setCustomize(false);
    el.showModal();
    return () => el.close();
  }, [open]);
  useEffect(() => {
    if (!open) { setAll(undefined); return; }
    if (!needList) return;
    let current = true;
    allConversations().then(list => { if (current) setAll(list.filter(c => !c.archived)); })
      .catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [open, reload, needList]);
  useEffect(() => {
    setPreview(undefined);
    if (!open) return;
    let current = true;
    api<Preview>("POST", "/api/collections/preview", { items }).then(res => {
      if (!current) return;
      setPreview(res);
    }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [open, items, reload]);
  useEffect(() => {
    setAccess(undefined);
    if (!open || !target || !available) return;
    let current = true;
    Promise.all([
      api<{ agents: Viewer[] }>("GET", "/api/conversations/" + target + "/visibility"),
      api<{ executors: Executor[] }>("GET", "/api/conversations/" + target + "/executors"),
    ]).then(([v, e]) => {
      if (!current) return;
      const executors = e.executors.filter(a => a.has_access && a.assignable_by_you !== false);
      setAccess({ id: target, viewers: v.agents, executors });
      setChoice(id => !id || executors.some(a => a.token_id === id) ? id : "");
    }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [open, target, available, reload]);

  function update(next: Pick[], base = previous) {
    setError("");
    setPreview(undefined);
    change(next.length ? fresh(next, base) : null);
  }
  const ok = preview && !preview.items.includes(null) && visible && available &&
    (!agent || visible.executors.some(a => a.token_id === agent));
  async function send() {
    if (!ok || busy || !visible || !preview) return;
    const uid = getStorageUserId();
    setBusy(true);
    setError("");
    try {
      const card = await api<{seq: number}>("POST", "/api/collections", {
        items, previous, snapshot: preview.snapshot, target_conversation_id: target, client_id: clientId,
        viewer_ids: visible.viewers.map(v => v.token_id).sort(), executor_token_id: agent || null,
        instructions: agent ? prompt.trim() : "",
        steward_revision: usingSteward ? preview.steward?.revision : undefined,
      }, { spaceId: null });
      if (uid === getStorageUserId() && getActiveSpaceId() == null && dialog.current?.isConnected) done(target, card.seq);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        if (e.data?.detail?.code === "already_saved") {
          setError(tr("这次选择已经提交过，请先查看目标会话。"));
          return;
        }
        setPreview(undefined);
        setReload(n => n + 1);
        setError(tr("材料或可见范围已变化，请重新核对。"));
      } else setError((e as Error).message);
    } finally { setBusy(false); }
  }

  if (!open) return null;
  return <dialog ref={dialog} className="dialog collect-review" aria-labelledby="collect-title"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}
    onKeyDown={e => e.stopPropagation()}>
    <h2 id="collect-title">{previous ? tr("继续整理") : tr("整理材料")}</h2>
    <fieldset disabled={busy}>
      {!preview && !error && <div role="status">{tr("加载中…")}</div>}
      <ol>{preview?.items.map((entry, i) => {
        const base = previous && i === 0;
        const asDraft = entry && !previous && !items[i].attachment_id &&
          <button className="link-btn" onClick={() => {
            setChoice(null);
            update([items[i], ...items.filter((_, j) => j !== i)], true);
          }}>{tr("设为前稿")}</button>;
        return <li key={items[i].attachment_id || items[i].message_id}>
          <div className="collect-line">
            {base && <strong>{tr("前稿")}</strong>}
            {entry ? <a href={"#/c/" + entry.source_conversation_id + "/m/" + entry.seq} onClick={close}
              title={formatDateTime(entry.at)}>{entry.title} · #{entry.seq}</a> : <span role="alert">{tr("材料已失效")}</span>}
            {i > (previous ? 1 : 0) && <button className="link-btn" onClick={() => {
              const next = [...items];
              [next[i - 1], next[i]] = [next[i], next[i - 1]];
              update(next);
            }}>{tr("上移")}</button>}
            <button className="link-btn" onClick={() => update(items.filter((_, j) => j !== i), previous && !base)}>{tr("移除")}</button>
          </div>
          {entry?.text && (entry.text.length > 78 || asDraft ? <details>
            <summary>{entry.text.slice(0, 78)}{entry.text.length > 78 && "…"}</summary>
            {entry.text.length > 78 && <p>{entry.text.slice(78)}</p>}
            {asDraft}
          </details> : <p>{entry.text}</p>)}
          {entry?.attachments.map(f => <div className="collect-file" key={f.attachment_id}>
            <span>{f.original_name} · {formatBytes(f.size_bytes)}{f.revision_note && " · " + f.revision_note}</span>
            {!base && !items[i].attachment_id && (entry.text || entry.attachments.length > 1) &&
              <button className="link-btn" onClick={() => update(items.map((p,j) => j === i ? { ...p, attachment_id: f.attachment_id } : p))}>{tr("只取此文件")}</button>}
          </div>)}
          {!entry?.text && asDraft}
        </li>;
      })}</ol>
      {compact && steward && <div className="collect-routing">
        <span>{tr("管家 · {name}", { name: steward.name })}</span>
        <button className="link-btn" onClick={() => setCustomize(true)}>{tr("更改")}</button>
        <small className="muted">{tr("存入「{title}」", { title: convs.find(c => c.id === target)?.title })}</small>
      </div>}
      <div hidden={compact}>
        <label className="field"><span>{tr("存入会话")}</span>
          <select disabled={previous} value={target} onChange={e => {setDest(e.target.value); setChoice(null); setError("");}}>
            {!convs.some(c => c.id === target) && <option value={target}>{tr("请选择会话")}</option>}
            {convs.map(c => <option key={c.id} value={c.id}>{c.title}{!previous && scope?.includes(c.id) ? tr(" · 管家") : ""}</option>)}
          </select>
        </label>
        {previous && preview && !available &&
          <div role="alert" className="dialog-error">{tr("前稿会话不可用，请先恢复会话或移除前稿。")}</div>}
        <label className="field"><span>{tr("整理方式")}</span>
          <select disabled={!visible} value={agent} onChange={e => setChoice(e.target.value)}>
            <option value="">{tr("只存材料")}</option>
            {visible?.executors.map(x => <option key={x.token_id} value={x.token_id}>{steward && steward.token_id === x.token_id ? tr("管家 · {name}", { name: x.name }) : x.name}</option>)}
          </select>
        </label>
      </div>
      {visible && (others.length > 0 || !compact) && <div className="muted small">{others.length ?
        tr("可以读取：{v}", { v: others.map(v => v.name).join(", ") }) : tr("仅自己可见")}</div>}
      {agent && <>
        <div className="muted small">{previous ? tr("先看变化，可展开完整更新稿。") : tr("合并重复内容，整理成稿并标明依据。")}</div>
        <textarea aria-label={tr("整理要求")} placeholder={tr("补充一句（可选）")} value={prompt}
          onChange={e => setPrompt(e.target.value)} rows={prompt ? 3 : 1} maxLength={4000} />
      </>}
    </fieldset>
    {error && <div role="alert" className="dialog-error">{error}</div>}
    <div className="dialog-actions">
      <button className="btn" disabled={busy} onClick={close}>{tr("继续选")}</button>
      <button className="btn primary" disabled={busy || !ok} onClick={send}>
        {busy ? tr("提交中…") : usingSteward ? tr("交给管家") : agent ? tr("开始整理") : tr("存入会话")}
      </button>
    </div>
  </dialog>;
}
