import { useLayoutEffect, useRef, useState } from "react";
import { api, ApiError, canAssignMachine, getActiveSpaceId, spaceHash, type Conversation, type TopologyMachine, type Message } from "../api";
import { uuid } from "../format";
import { tr } from "../i18n";
import "./Collaboration.css";
import { useSingleAction } from "../useActionCooldown";

type Assistant = { token_id: string; name: string };

function autoTitle(text: string) {
  const line = text.trim().split(/\r?\n/, 1)[0];
  const chars = Array.from(line);
  return chars.length > 48 ? chars.slice(0, 47).join("") + "…" : line;
}

// Separate receipts for the two writes. A lost dispatch response must never
// cause a second conversation or offer the question to a different agent.
export function AskAssistant({ spaceId, agent }: { spaceId: number; agent: Assistant }) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ text: string; create: string; send: string; cid?: string }>();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const ask = useSingleAction(async () => {
    const text = question.trim();
    if (!text || getActiveSpaceId() !== spaceId) return;
    const route = window.location.hash;
    const current = () => mounted.current && getActiveSpaceId() === spaceId && window.location.hash === route;
    if (!request.current) request.current = { text, create: uuid(), send: uuid() };
    const pending = request.current;
    const title = autoTitle(pending.text);
    setBusy(true);
    setError("");
    try {
      if (!pending.cid) {
        const conv = await api<Conversation>("POST", "/api/conversations", {
          title, client_request_id: pending.create,
        });
        pending.cid = conv.id;
      }
      if (!current()) return;
      await api("POST", `/api/conversations/${pending.cid}/work-items`, {
        title, instructions: pending.text, executor_token_id: agent.token_id, client_message_id: pending.send,
      });
      if (current()) window.location.hash = spaceHash(`#/c/${pending.cid}`, spaceId);
    } catch (e) {
      if (!pending.cid && e instanceof ApiError && e.status >= 400 && e.status < 500) request.current = undefined;
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  });
  if (!open) return <button type="button" className="btn primary small" onClick={() => setOpen(true)}>{tr("问这个助手")}</button>;
  return <form className="ask-assistant" onSubmit={e => { e.preventDefault(); void ask(); }}>
    <label>{tr("问「{name}」", { name: agent.name })}
      <textarea autoFocus rows={3} required maxLength={100000} value={question} readOnly={busy || !!request.current}
        placeholder={tr("输入问题，发送后自动新建会话")} onChange={e => setQuestion(e.target.value)} />
    </label>
    {error && <div role="alert" className="error-text small">{error}</div>}
    <div className="share-actions">
      <button className="btn primary small" disabled={!question.trim() || busy}>
        {busy ? tr("发送中…") : error ? tr("重试") : tr("发送问题")}
      </button>
      {request.current?.cid && !busy && <a className="btn small" href={spaceHash(`#/c/${request.current.cid}`, spaceId)}>{tr("查看会话")}</a>}
      <button className="btn small ghost" type="button" disabled={busy} onClick={() => {
        setOpen(false); setError(""); request.current = undefined;
      }}>{tr("取消")}</button>
    </div>
  </form>;
}

export function AskAboutMessage({ message, agents, onSent }: {
  message: Message; agents: TopologyMachine[]; onSent: (message?: Message) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState("");
  const [sent, setSent] = useState(false);
  const available = agents.filter(a => canAssignMachine(a) && a.state !== "stalled");
  const target = available.length === 1 ? available[0] : available.find(a => a.token_id === chosen);
  const receipts = useRef(new Map<string, string>());
  const send = useSingleAction(async () => {
    if (!target || sent) return;
    setBusy(true);
    setError("");
    const spaceId = getActiveSpaceId();
    const key = receipts.current.get(target.token_id) ?? uuid();
    receipts.current.set(target.token_id, key);
    try {
      const result = await api<{ message?: Message }>("POST", `/api/conversations/${message.conversation_id}/work-items`, {
        client_message_id: key, executor_token_id: target.token_id,
        title: autoTitle(message.text), instructions: tr("请处理引用的消息并回复。"), material_ids: [message.id],
      });
      setSent(true);
      if (getActiveSpaceId() === spaceId) onSent(result.message);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  });
  if (!available.length || sent) return null;
  return <div className="ask-record">
    <span className="small muted">{tr("已记录，尚未派单")}</span>
    {available.length > 1 && <select aria-label={tr("选择助手")} value={chosen} disabled={busy} onChange={e => setChosen(e.target.value)}>
      <option value="">{tr("选择助手")}</option>
      {available.map(a => <option key={a.token_id} value={a.token_id}>{a.name}</option>)}
    </select>}
    {target && <button className="btn small" disabled={busy} onClick={() => void send()}>
      {busy ? tr("发送中…") : tr("交给「{name}」", { name: target.name })}
    </button>}
    {error && <span role="alert" className="error-text small">{error}</span>}
  </div>;
}
