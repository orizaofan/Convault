import { useEffect, useRef, useState } from "react";
import { api, Message, SpaceDetail, SpaceSummary, spaceHash } from "../api";
import { uuid } from "../format";
import { tr } from "../i18n";

export default function CopySelection({ messages, close }: { messages: Message[]; close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const [snapshot] = useState(messages);
  const [spaces, setSpaces] = useState<SpaceSummary[]>();
  const [detail, setDetail] = useState<SpaceDetail>();
  const [target, setTarget] = useState("");
  const [options, setOptions] = useState<{ conversations: { id: string; title: string }[]; agents: { id: string; name: string }[] }>();
  const [conversation, setConversation] = useState('');
  const [title, setTitle] = useState("");
  const [omitted, setOmitted] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [key] = useState(() => uuid());

  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    api<{ items: SpaceSummary[] }>("GET", "/api/spaces")
      .then(r => setSpaces(r.items.filter(s => s.status === "active" && !s.archived && s.role && s.role !== "viewer")))
      .catch(e => setError(e.message));
    return () => dialog.close();
  }, []);
  useEffect(() => {
    if (!target) return;
    let current = true;
    Promise.all([api<SpaceDetail>("GET", "/api/spaces/" + target),
      api<NonNullable<typeof options>>("GET", `/api/spaces/${target}/copy-targets`)])
      .then(([s, o]) => { if (current) { setDetail(s); setOptions(o); } })
      .catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [target]);

  const selected = snapshot.map(m => ({
    id: m.id, revision: m.text_revision ?? 0,
    attachment_ids: m.attachments.filter(a => !omitted.has(a.id)).map(a => a.id),
  })).filter((m, i) => m.attachment_ids.length || snapshot[i].text.trim());
  async function copy() {
    if (!detail || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{id: string}>("POST", "/api/spaces/" + detail.id + "/copy", {
        title: conversation ? "Copy" : title.trim(), target_conversation_id: conversation || null, member_ids: detail.members.map(m => m.user_id), messages: selected, request_id: key,
      });
      if (!modal.current) return;
      close();
      location.hash = spaceHash("#/c/" + result.id, detail.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <dialog ref={modal} className="dialog project-copy" aria-modal="true" aria-label={tr("复制到项目")}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <h2>{tr("复制到项目")}</h2>
    <p>{tr("原件保留在个人空间。项目当前和未来的成员及智能体都能读取副本。")}</p>
    <select aria-label={tr("选择项目")} disabled={busy} value={target} onChange={e => {
      setError(""); setDetail(undefined); setOptions(undefined); setConversation(""); setTarget(e.target.value);
    }}>
      <option value="">{!spaces ? tr("加载中…") : spaces.length ? tr("选择项目") : tr("暂无可写入的项目")}</option>
      {spaces?.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
    {detail && <p>{tr("成员")} · {detail.members.map(m => m.username).join(", ")}</p>}
    {options && <>
      <p>{tr('智能体')} · {options.agents.map(a => a.name).join(', ') || tr('暂无')}</p>
      <label className="field"><span>{tr('目标会话')}</span><select disabled={busy} value={conversation} onChange={e => setConversation(e.target.value)}>
        <option value="">{tr('新建项目会话')}</option>{options.conversations.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
      </select></label>
    </>}
    {!conversation && <input aria-label={tr("新项目会话名称")} placeholder={tr("新项目会话名称")} maxLength={200}
      disabled={busy} value={title} onChange={e => setTitle(e.target.value)} />}
    <section>{snapshot.map(m => <article key={m.id}>
      {m.text}
      {m.attachments.map(a => <label key={a.id}><input type="checkbox" disabled={busy}
        checked={!omitted.has(a.id)} onChange={e => {
          const next = new Set(omitted);
          if (e.target.checked) next.delete(a.id); else next.add(a.id);
          setOmitted(next);
        }} /> {a.original_name}</label>)}
    </article>)}</section>
    {error && <p role="alert">{error}</p>}
    <div className="dialog-actions">
      <button className="btn" disabled={busy} onClick={close}>{tr("取消")}</button>
      <button className="btn primary" disabled={busy || !detail || (!conversation && !title.trim()) || !selected.length}
        onClick={copy}>{busy ? tr("正在复制…") : tr("复制到项目")}</button>
    </div>
  </dialog>;
}
