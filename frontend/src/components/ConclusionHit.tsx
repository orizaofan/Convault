import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, spaceHash, type Conclusion, type SearchResult } from "../api";
import { formatDateTime } from "../format";
import { localized, tk, tr } from "../i18n";

const labels = localized({
  adopted: tk("已采用"), recorded: tk("曾采用"), changed: tk("有变更，待核对"),
  previous: tk("曾采用，已有新版"), draft: tk("草稿"), revision: tk("更正稿，待确认"),
});
const sources = localized({
  board: tk("白板快照"), branch: tk("分工成果"), material: tk("原始资料"), latest: tk("最新汇总"),
  question: tk("追问"), answer: tk("回答"), decision: tk("决定"), follow_up: tk("补充要求"),
});
interface Detail {
  message_id: string;
  conversation_id: string;
  conclusion: Conclusion;
  links: { kind: keyof typeof sources; text: string; seq: number }[];
}

// Remember layout only. Source text always comes from a new access-checked read.
export interface SourcePosition { seq: number; height: number }

// These are message anchors only. Opening evidence never opens a task panel or marks a result seen.
export default function ConclusionHit({ result, href, remember, expanded, position, checking }: {
  result: SearchResult; href: string; remember: (expanded: boolean, position?: SourcePosition) => void;
  expanded: boolean; position?: SourcePosition; checking: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const [detail, setDetail] = useState<Detail>();
  const links = useRef<HTMLDivElement>(null);
  const back = useRef(expanded ? position?.seq : undefined);
  const height = useRef(expanded ? position?.height : undefined);
  const [error, setError] = useState("");
  const info = detail?.conclusion ?? result.conclusion!;
  useLayoutEffect(() => {
    const el = links.current;
    if (!el || !detail) return;
    height.current = el.offsetHeight;
    if (back.current === undefined) return;
    // Don't steal focus if the reader started another search while waiting.
    const active = document.activeElement;
    if (active?.matches("a.conclusion-result") && active.closest("li") === el.closest("li")) {
      el.querySelector<HTMLAnchorElement>(`a[data-source="${back.current}"]`)?.focus({ preventScroll: true });
    }
    back.current = undefined;
  }, [detail]);
  useEffect(() => {
    setDetail(undefined);
    setError("");
    if (!open || checking) return;
    let active = true;
    api<Detail>("GET", "/api/messages/" + result.message_id + "/conclusion")
      .then(data => {
        if (active && data.message_id === result.message_id && data.conversation_id === result.conversation_id)
          setDetail(data);
      })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [open, result, checking]);
  return <>
    <a className="result conclusion-result" data-result-key={"message:" + result.message_id} href={href}
      onClick={() => remember(open)}>
      <div className="result-top">
        <span className={"pill conclusion-" + info.state}>{labels[info.state]}</span>
        <span className="result-conv">{info.title}</span>
      </div>
      <div className="result-excerpt">
        {result.truncated_before && "…"}
        {result.excerpt_parts.map(([text, match], i) => match ? <mark key={i}>{text}</mark> : <span key={i}>{text}</span>)}
        {result.truncated_after && "…"}
      </div>
      <span className="muted small result-meta">{result.conversation_title}{result.conversation_archived && tr("（已归档）")} · #{result.message_seq}</span>
    </a>
    <div className="conclusion-trail">
      <div className="conclusion-footer">
        <span className="muted small">{info.at ? (info.state === "adopted"
          ? tr("{name} 于 {time} 采用", { name: info.by, time: formatDateTime(info.at) })
          : tr("原版由 {name} 于 {time} 采用", { name: info.by, time: formatDateTime(info.at) })) : formatDateTime(result.timestamp)}</span>
        <button className="link-btn small" aria-expanded={open} onClick={() => {
          back.current = undefined;
          setOpen(v => !v);
        }}>
          {open ? tr("收起依据") : tr("查看依据")}
        </button>
      </div>
      {open && <div ref={links} className="conclusion-links" style={{ minHeight: !detail && !error ? height.current : undefined }}>
        {error ? <p role="alert" className="error-text">{error}</p> :
          !detail ? <span role="status">{tr("加载中…")}</span> :
          !detail.links.length ? <span className="muted">{tr("暂无可查看的依据")}</span> :
          detail.links.map(link => <a key={link.seq} data-source={link.seq}
            onClick={() => remember(true, { seq: link.seq, height: links.current!.offsetHeight })}
            href={spaceHash(`#/c/${result.conversation_id}/m/${link.seq}`)}>
            <span>{sources[link.kind]}</span><span dir="auto">{link.text}</span><span>#{link.seq}</span>
          </a>)}
      </div>}
    </div>
  </>;
}
