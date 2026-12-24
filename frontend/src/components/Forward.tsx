import { KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, getActiveSpaceId, Conversation, Executor, ForwardCard, Message, spaceHash, WorkSummary } from "../api";
import { formatDateTime } from "../format";
import Clamp from "./Clamp";
import { allConversations } from "../api";
import { speakerLabel, tr } from "../i18n";

// Forwarding selected messages as one record card (services/forwards.py). Inside the conversation files
// are referenced; into another conversation exactly the selection is shared (text and file copies).

type Mode = "conversation" | "task" | "new_task";

function newId(): string {
  return `fwd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function ForwardDialog({ source, selected, onClose, onDone }: { source: Conversation; selected: Message[]; onClose: () => void; onDone: (text: string, card: Message) => void }) {
  const [mode, setMode] = useState<Mode>("conversation");
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [tasks, setTasks] = useState<WorkSummary[]>([]);
  const [target, setTarget] = useState(source.id);
  const [task, setTask] = useState("");
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [executor, setExecutor] = useState("");
  const [executors, setExecutors] = useState<Executor[]>([]);
  const [agents, setAgents] = useState<{ name: string; all_conversations: boolean }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clientId] = useState(newId);
  // Modal like Dialog.tsx: focus moves in, stays in, and returns to what opened it.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>("button, select, input, textarea")?.focus({ preventScroll: true });
    return () => {
      requestAnimationFrame(() => returnTo?.isConnected && returnTo.focus({ preventScroll: true }));
    };
  }, []);
  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.stopPropagation(); // never reaches a drawer or panel behind the dialog
      if (e.nativeEvent.isComposing || busy) return; // Escape cancelling an IME candidate keeps what was typed
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      const f = [...(box.current?.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)") ?? [])];
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey ? i <= 0 : i === f.length - 1) {
        e.preventDefault();
        f[e.shiftKey ? f.length - 1 : 0]?.focus();
      }
    }
  }
  useEffect(() => {
    allConversations().then(setConvs).catch(() => {});
    api<{ items: WorkSummary[] }>("GET", "/api/work-items?status=open&limit=50").then((r) => setTasks(r.items)).catch(() => {});
  }, []);
  const dest = mode === "task" ? tasks.find((t) => t.work_item_id === task)?.conversation_id ?? "" : target;
  useEffect(() => {
    setAgents(null);
    if (!dest) return;
    api<{ agents: { name: string; all_conversations: boolean }[] }>("GET", `/api/conversations/${dest}/visibility`).then((r) => setAgents(r.agents)).catch(() => {});
    if (mode === "new_task") api<{ executors: Executor[] }>("GET", `/api/conversations/${dest}/executors`).then((r) => setExecutors(r.executors)).catch(() => setExecutors([]));
  }, [dest, mode]);
  const files = selected.reduce((n, m) => n + m.attachments.length, 0);
  const other = dest !== "" && dest !== source.id;
  const ready = dest !== "" && (mode !== "new_task" || (title.trim() && instructions.trim()));

  async function send() {
    setBusy(true);
    setError("");
    try {
      const card = await api<Message>("POST", "/api/forwards", { message_ids: selected.map((m) => m.id), target_conversation_id: dest, client_id: clientId });
      if (mode === "task") {
        await api("POST", `/api/work-items/${task}/inputs`, { kind: "follow_up", text: tr("附上转发的对话记录作为参考。"), material_ids: [card.id] });
        onDone(tr("已把 {n} 条消息作为参考加入任务。", { n: selected.length }), card);
      } else if (mode === "new_task") {
        await api("POST", `/api/conversations/${dest}/work-items`, { title: title.trim(), instructions: instructions.trim(), material_ids: [card.id], executor_token_id: executor || null });
        onDone(tr("已转发 {n} 条消息并创建任务。", { n: selected.length }), card);
      } else onDone(tr("已转发 {n} 条消息{v}。", { n: selected.length, v: other ? "" : tr("到本会话") }), card);
    } catch (e) {
      setError(tr("没有转发：{message}", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div ref={box} className="dialog forward-dialog" role="dialog" aria-modal="true" aria-labelledby="fwd-title" onKeyDown={onKey}>
        <h2 id="fwd-title">{tr("转发 {n} 条消息", { n: selected.length })}</h2>
        <div className="seg forward-seg" role="tablist" aria-label={tr("转发方式")}>
          {(
            [
              ["conversation", tr("会话")],
              ["task", tr("已有任务")],
              ["new_task", tr("新任务")],
            ] as [Mode, string][]
          ).map(([k, l]) => (
            <button key={k} role="tab" aria-selected={mode === k} className={mode === k ? "active" : ""} onClick={() => setMode(k)}>
              {l}
            </button>
          ))}
        </div>
        {mode === "task" ? (
          <label className="field">
            <span>{tr("任务")}</span>
            <select value={task} onChange={(e) => setTask(e.target.value)}>
              <option value="">{tasks.length ? tr("选择一个未完成的任务") : tr("没有未完成的任务")}</option>
              {tasks.map((t) => (
                <option key={t.work_item_id} value={t.work_item_id}>
                  {t.title} · {t.conversation_title}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="field">
            <span>{mode === "new_task" ? tr("任务所在的会话") : tr("转发到")}</span>
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value={source.id}>{tr("本会话（{title}）", { title: source.title })}</option>
              {convs
                .filter((c) => c.id !== source.id)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
            </select>
          </label>
        )}
        {mode === "new_task" && (
          <>
            <label className="field">
              <span>{tr("任务标题")}</span>
              <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
            </label>
            <label className="field">
              <span>{tr("要做什么（你的指示）")}</span>
              <textarea rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder={tr("例如：参考这段讨论做封面动画。")} />
            </label>
            <label className="field">
              <span>{tr("执行者")}</span>
              <select value={executor} onChange={(e) => setExecutor(e.target.value)}>
                <option value="">{tr("暂不指定")}</option>
                {executors.map((x) => (
                  <option key={x.token_id} value={x.token_id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <div className="dialog-body small">
          {other ? tr("只共享所选的 {n} 条消息{v}；原会话的其他内容和访问权限不变。", { n: selected.length, v: files ? tr("和 {files} 个附件（复制到目标会话）", { files }) : "" }) : files ? tr("附件以引用方式保留，不会重复存储。") : null}
          {dest && getActiveSpaceId() && <div className="muted">{tr("空间成员和有访问权的智能体都能读取转发内容。")}</div>}
          {dest && agents && (!getActiveSpaceId() || agents.length > 0) && (
            <div className="muted">
              {agents.length === 0 ? tr("目标会话只有你能看到。") : tr("目标会话也能被这些智能体读取：{v}。", { v: agents.map((a) => a.name + (a.all_conversations ? tr("（可访问全部会话）") : "")).join(tr("、")) })}
            </div>
          )}
          <div className="muted">{tr("转发的内容只作参考，不会让智能体执行其中的旧指令。")}</div>
        </div>
        {error && (
          <div className="dialog-error" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={onClose} disabled={busy}>{tr("取消")}</button>
          <button className="btn primary" onClick={send} disabled={busy || !ready}>
            {busy ? tr("转发中…") : mode === "new_task" ? tr("转发并创建任务") : tr("转发")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The compact, expandable conversation-record card of a forwarded message. */
export function ForwardCardView({ f, onOpenAttachment }: { f: ForwardCard; onOpenAttachment?: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const shown = f.entries.filter((e) => !e.erased);
  const first = shown[0];
  return (
    <div className="forward-card">
      <button className="forward-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="forward-title">{f.collection ? tr("整理材料 · {n} 条", { n: f.entries.length }) : tr("对话记录 · {n} 条", { n: f.entries.length })}</span>
        {!open && first && <span className="muted small forward-peek">{tr("{name}：{v}", { name: speakerLabel(first.speaker?.name), v: (first.text || tr("（附件）")).slice(0, 60) })}</span>}
      </button>
      {f.note && <div className="small">{f.note}</div>}
      {open && (
        <div className="forward-entries">
          {f.entries.map((e, i) =>
            e.erased ? (
              <div key={i} className="forward-entry muted small">{tr("原消息已被删除")}</div>
            ) : (
              <div key={i} className="forward-entry">
                <div className="small muted">
                  {f.previous && i === 0 && <strong>{tr("前稿")} · </strong>}
                  {speakerLabel(e.speaker?.name)}
                  {e.speaker?.original_author && tr("（{original_author}）", { original_author: e.speaker.original_author })} · {formatDateTime(e.at ?? null)}
                  {e.source_edited_later && <span className="tag"> {tr("原消息之后被编辑过")}</span>}
                  {(e.source_conversation_id || f.source_conversation_id) && e.source_message_id && (
                    <a className="link-btn small" href={spaceHash(`#/c/${e.source_conversation_id || f.source_conversation_id}/m/${e.seq}`)}>{tr("查看原消息")}</a>
                  )}
                </div>
                {e.text && <Clamp className="small work-text" text={e.text} lines={4} />}
                {e.attachments.length > 0 && (
                  <div className="small">
                    {e.attachments.map((a) =>
                      a.available === false ? (
                        <span key={a.attachment_id} className="muted">{tr("{original_name}（已删除）{v}", { original_name: a.original_name, v: " " })}</span>
                      ) : (
                        <button key={a.attachment_id} className="link-btn small" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onOpenAttachment?.(a.attachment_id); }}>
                          {a.original_name}
                        </button>
                      ),
                    )}
                  </div>
                )}
              </div>
            ),
          )}
          <div className="muted small">{f.collection ? formatDateTime(f.forwarded_at) : tr("转发于 {v} · {v2}", { v: formatDateTime(f.forwarded_at), v2: f.scope === "same_conversation" ? tr("附件为本会话原文件") : tr("所选内容的副本") })}</div>
        </div>
      )}
    </div>
  );
}
