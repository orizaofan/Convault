import { useLayoutEffect, useRef } from "react";
import type { Message } from "../api";
import { tr } from "../i18n";
import Icon from "./Icon";

export type DraftQuote = Message & { selectedFile?: string };
export type QuoteFeedback = { id: string; repeat: boolean };

interface Props {
  quotes: DraftQuote[];
  collapsed: boolean;
  assigning: boolean;
  userId?: number | null;
  feedback: QuoteFeedback | null;
  update: (change: (current: DraftQuote[]) => DraftQuote[]) => void;
  remove: (id: string) => void;
  jump: (seq: number, attachmentId?: string) => void;
}

function author(m: Message, userId?: number | null) {
  const source = m.source;
  if (source.kind === "agent") return source.sender?.token_name ?? source.sender?.label ?? tr("智能体");
  if (source.kind === "im") return source.sender?.display_name ?? source.sender?.username ?? source.provider;
  return source.author_user_id != null && source.author_user_id !== userId ? source.author_name : "";
}

export default function DraftQuoteStrip({ quotes, collapsed, assigning, userId, feedback, update, remove, jump }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLDivElement>(null);
  // Scrolling the chip into view via scrollIntoView also moves the chat and the keyboard on iOS.
  useLayoutEffect(() => {
    const list = strip.current;
    const target = active.current;
    if (!feedback || !list || !target) return;
    const reveal = () => {
      if (target === list.lastElementChild) {
        list.scrollLeft = list.scrollWidth;
        return;
      }
      const box = target.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (box.right > bounds.right) list.scrollLeft += Math.ceil(box.right - bounds.right);
      else if (box.left < bounds.left) list.scrollLeft -= Math.ceil(bounds.left - box.left);
    };
    reveal();
    // Focusing the composer can resize the strip after React commits the new row.
    const frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [feedback, collapsed, quotes.length]);

  return (
    <div className="quote-chips" ref={strip}>
      {(collapsed ? quotes.slice(0, 1) : quotes).map((m, index) => {
        const who = author(m, userId);
        const selected = m.attachments.find(a => a.id === m.selectedFile);
        const file = !m.selectedFile && !m.text.trim() && m.attachments.length === 1 ? m.attachments[0] : selected;
        const snip = file?.original_name ?? (m.selectedFile ? tr("文件不可用") :
          m.text.trim() ? m.text.replace(/\s+/g, " ").trim().slice(0, 48) :
          m.attachments.length ? tr("{n} 个附件", { n: m.attachments.length }) : tr("（无文字）"));
        const extension = selected?.original_name.match(/\.[a-z0-9]{1,6}$/i)?.[0];
        const materialIndex = selected ? m.attachments.indexOf(selected) + 1 : 0;
        const marked = feedback?.id === m.id;
        const label = file ? tr("定位附件 {name} · 消息 #{seq}", { name: snip, seq: m.seq })
          : tr("跳转到消息 #{seq}", { seq: m.seq });
        return (
          <div key={m.id} data-quote-id={m.id} className="quote-chip" ref={marked ? active : undefined}
            data-quote-feedback={marked ? (feedback.repeat ? "repeat" : "added") : undefined}>
            <button type="button" className="quote-chip-jump" onClick={() => jump(m.seq, file?.id)} title={label}>
              <span className="mono">#{m.seq}</span>
              {m.edited_at && <span className="msg-quote-seq">{tr("已编辑")}</span>}
              {who && !file && <span className="quote-chip-who">{who}</span>}
              {file && <Icon name="paperclip" size={13} />}
              <span className="quote-chip-text" dir="auto">{snip}</span>
            </button>
            {(m.attachments.length > 1 || m.selectedFile) && !m.requirement_brief && (
              <span className="material-picker">
                <span className="material-caption" aria-hidden="true">
                  {selected ? <><strong>{materialIndex}.</strong>
                    <bdi>{extension ? selected.original_name.slice(0, -extension.length) : selected.original_name}</bdi>
                    {extension && <span className="material-end">{extension}</span>}</>
                    : m.selectedFile ? tr("文件不可用") : tr("整条消息")}
                  <Icon name="chevronDown" size={14} />
                </span>
                <select className="quote-material" aria-label={tr("派单材料 #{seq}", { seq: m.seq })}
                  value={m.selectedFile ?? ""} onChange={e => {
                    const selectedFile = e.target.value || undefined;
                    update(rows => rows.map(row => row.id === m.id ? { ...row, selectedFile } : row));
                  }}>
                  <option value="">{tr("派单引用整条")}</option>
                  {m.selectedFile && !selected && <option disabled value={m.selectedFile}>{tr("文件不可用")}</option>}
                  {m.attachments.map((a, i) => <option value={a.id} key={a.id}>
                    {i + 1}. {a.original_name} · {a.id.slice(-6)}
                  </option>)}
                </select>
              </span>)}
            {!assigning && quotes.length > 1 && (index === 0
              ? <span className="primary-source small">{tr("主回复")}</span>
              : <button className="primary-source link-btn small" type="button"
                  aria-label={tr("设为主回复 #{seq}", { seq: m.seq })}
                  onClick={() => {
                    update(cur => [m, ...cur.filter(row => row.id !== m.id)]);
                    if (strip.current) strip.current.scrollLeft = 0;
                  }}>{tr("设为主回复")}</button>)}
            <button type="button" className="icon-btn quote-chip-rm" aria-label={tr("移除引用 #{seq}", { seq: m.seq })}
              onClick={() => remove(m.id)}>
              <Icon name="close" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
