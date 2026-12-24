import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, receiptUnknown, type Executor, getActiveSpaceId, type Message, url, type WorkOverview } from "../api";
import { formatDateTime, formatTime, uuid } from "../format";
import { tr } from "../i18n";
import "./Consultations.css";

type Post = {
  id: string; question: string; capacity: number; count: number; created_at: string; expires_at: string;
  state: "open" | "full" | "closed" | "revoked" | "expired" | "removed";
};
type Detail = Post & {
  body: string; image_ids: string[];
  responses: { number: number; body: string; created_at: string }[];
};
type Step = "inbox" | "draft" | "preview" | "link" | "detail";
type Panel = "settings" | "manage" | "compare" | "revoke" | "stop";
type Props = {
  cid: string; title: string; source: Message[] | null; readOnly: boolean;
  close: () => void; onTask: (id: string) => void;
};
function status(post: Post) {
  return { open: tr("收集中"), full: tr("已收满"), closed: tr("已结束"), expired: tr("已过期"),
    revoked: tr("已撤销"), removed: tr("来源已删除") }[post.state];
}

const autoSizeDraft = CSS.supports("field-sizing: content");

function resizeDraft(area: HTMLElement, changed?: HTMLTextAreaElement) {
  if (!autoSizeDraft) {
    const top = area.scrollTop;
    const fields = changed ? [changed] : Array.from(area.querySelectorAll("textarea"));
    fields.forEach(field => { field.style.height = "auto"; });
    const heights = fields.map(field => field.scrollHeight);
    fields.forEach((field, i) => { field.style.height = heights[i] + "px"; });
    area.scrollTop = top;
  }
  // The keyboard can shrink the visual viewport without triggering a window resize.
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement && area.contains(active) && active.selectionStart === active.value.length) {
    const bottom = active.getBoundingClientRect().bottom;
    const frame = area.getBoundingClientRect();
    if (bottom > frame.bottom || bottom < frame.top + 24) area.scrollTop += bottom - frame.bottom + 12;
  }
}

function Editor({ label, value, onChange, placeholder, topic = false }: {
  label: string; value: string; onChange: (text: string) => void; placeholder: string; topic?: boolean;
}) {
  // Older browsers need manual sizing. Coalesce compositionend and the final input,
  // and leave the other field (potentially thousands of characters) untouched.
  const pending = useRef<number>();
  function scheduleResize(field: HTMLTextAreaElement) {
    if (pending.current !== undefined) return;
    pending.current = requestAnimationFrame(() => {
      pending.current = undefined;
      if (field.isConnected && field.parentElement) resizeDraft(field.parentElement, field);
    });
  }
  return <textarea aria-label={label} placeholder={placeholder} rows={topic ? 1 : 3}
    className={topic ? "consult-title" : "consult-copy"} maxLength={topic ? 160 : undefined}
    value={value} onChange={e => {
      onChange(topic ? e.target.value.replace(/\n/g, " ") : e.target.value);
      if (!autoSizeDraft && !(e.nativeEvent as InputEvent).isComposing) scheduleResize(e.currentTarget);
    }}
    onCompositionEnd={autoSizeDraft ? undefined : e => scheduleResize(e.currentTarget)} />;
}

export default function Consultations({ cid, title, source, readOnly, close, onTask }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [spaceId] = useState(getActiveSpaceId);
  const [step, setStep] = useState<Step>(source ? "draft" : "inbox");
  const sheet = useRef<HTMLDialogElement>(null);
  const [panel, setPanel] = useState<Panel>();
  const [selecting, setSelecting] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const scroll = useRef<Partial<Record<Step, number>>>({});
  const [posts, setPosts] = useState<Post[]>([]);
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [post, setPost] = useState<Detail>();
  const [question, setQuestion] = useState("");
  const [body, setBody] = useState(() => source?.map(m => m.text).filter(Boolean).join("\n\n") ?? "");
  const [images, setImages] = useState<string[]>([]);
  const [useSource, setUseSource] = useState(!!source);
  const candidates = useSource ? source?.flatMap(m => m.attachments.filter(a => a.previewable_image && a.detected_mime !== "image/svg+xml")) ?? [] : [];
  const [group, setGroup] = useState(false);
  const [hours, setHours] = useState(24);
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [seenCount, setSeenCount] = useState(0);
  const [firstNew, setFirstNew] = useState<number>();
  const [agents, setAgents] = useState<Executor[]>([]);
  const [executor, setExecutor] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const retry = useRef({ signature: "", key: "" });
  const root = `/api/conversations/${cid}`;
  const endpoint = root + "/consultations";
  const options = { spaceId, timeoutMs: 30000 };
  const mounted = useRef(false);
  const working = useRef(false);

  useLayoutEffect(() => {
    const el = dialog.current!;
    mounted.current = true;
    el.showModal();
    return () => { mounted.current = false; el.close(); };
  }, []);
  // Measure after showModal. A hidden dialog gives its textareas a zero scrollHeight.
  useLayoutEffect(() => {
    if (step !== "draft") return;
    const area = content.current!;
    if (!autoSizeDraft) resizeDraft(area);
    const observer = new ResizeObserver(() => resizeDraft(area));
    observer.observe(area);
    // Native sizing only needs a scroll check when the editor changes size,
    // not on every intermediate keystroke during IME composition.
    if (autoSizeDraft) area.querySelectorAll("textarea").forEach(field => observer.observe(field));
    return () => observer.disconnect();
  }, [step]);
  useLayoutEffect(() => {
    content.current?.scrollTo(0, scroll.current[step] ?? 0);
    dialog.current?.focus({ preventScroll: true });
  }, [step, offset]);
  useLayoutEffect(() => {
    const el = sheet.current!;
    if (!panel) { el.close(); return; }
    if (!el.open) el.showModal();
    el.querySelector("h2")?.focus({ preventScroll: true });
    el.scrollTop = 0;
  }, [panel]);
  function overlay(next?: Panel) { setError(""); setPanel(next); }
  function change(next: Step) {
    overlay();
    if (step !== next) scroll.current[step] = content.current?.scrollTop;
    setStep(next);
  }
  function back() {
    if (busy) return;
    if (panel) overlay();
    else if (selecting) { setSelecting(false); setChosen([]); setError(""); }
    else if (step === "preview") change("draft");
    else if (step === "detail") inbox(offset);
    else if (step === "draft" && !useSource) change("inbox");
    else close();
  }
  async function run(action: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) {
      setError(step === "preview" && receiptUnknown(e)
        ? tr("未收到发布回执。请先到征询帖列表查看，若已生成但没有链接，请撤销后再发。")
        : (e as Error).message);
    }
    finally { working.current = false; setBusy(false); }
  }
  function inbox(page = 0) {
    void run(async () => {
      const result = await api<{ items: Post[]; more: boolean }>("GET", endpoint + "?offset=" + page, undefined, options);
      if (page !== offset || step === "link") scroll.current.inbox = 0;
      setSelecting(false); setChosen([]);
      setPosts(result.items); setMore(result.more); setOffset(page); setPost(undefined); setLink("");
      change("inbox");
    });
  }
  useEffect(() => { if (!source) inbox(); }, []);
  function show(data: Detail) {
    if (post?.id !== data.id) {
      setExpanded(false);
      scroll.current.detail = 0;
    }
    setPost(data);
    setSelecting(false);
    setChosen([]);
    change("detail");
  }
  function view(id: string) {
    void run(async () => show(await api<Detail>("GET", endpoint + "/" + id, undefined, options)));
  }
  async function latest(current: Detail) {
    if (current.state !== "open") return current;
    const path = endpoint + "/" + current.id + "?known_count=" + current.responses.length;
    return (await api<Detail | null>("GET", path, undefined, options)) ?? current;
  }
  function update(data: Detail) {
    if (data.state === "removed") return show(data);
    // Closing a single-reply confirmation after another reply arrived must retain #1.
    if (panel === "compare" && data.responses.length > 1) setSelecting(true);
    setPost(data); // Keep the reader's scroll position, expanded text and explicit choices.
  }
  useLayoutEffect(() => {
    const list = step === "inbox" && posts.some(item => item.state === "open");
    const detail = step === "detail" && post?.state === "open";
    if (busy || (!list && !detail) || (panel && panel !== "compare")) return;
    // Invalidate in-flight reads when navigating or starting a foreground action.
    let disposed = false, pending = false;
    async function refresh() {
      if (pending || document.hidden || working.current) return;
      pending = true;
      try {
        if (detail && post) {
          const data = await latest(post);
          if (!disposed && !working.current && data !== post) update(data);
        } else {
          const data = await api<{ items: Post[]; more: boolean }>("GET", endpoint + "?offset=" + offset, undefined, options);
          if (!disposed && !working.current) { setPosts(data.items); setMore(data.more); }
        }
      } catch { /* Retry quietly. Foreground actions independently check freshness and surface errors. */ }
      finally { pending = false; }
    }
    const timer = window.setInterval(refresh, list ? 10000 : 5000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [step, post, posts, busy, panel, endpoint, offset, spaceId]);
  function publish() {
    void run(async () => {
      const data = await api<Post & { url: string }>("POST", endpoint, {
        question: question.trim(), body: body.trim(), hours, group, image_ids: images,
        message_ids: useSource ? source?.map(m => m.id) : [],
      }, options);
      setLink(data.url); setCopied(false); change("link");
    });
  }
  function review() {
    void run(async () => {
      const fresh = await latest(post!);
      update(fresh);
      if (!fresh.responses.length) return;
      if (!selecting) {
        setSeenCount(post!.responses.length);
        setFirstNew(undefined);
        if (fresh.responses.length > 1) {
          setChosen([]);
          setSelecting(true);
          return;
        }
        setChosen([fresh.responses[0].number]);
      }
      const data = await api<{ executors: Executor[] }>("GET", root + "/executors", undefined, options);
      const available = data.executors.filter(a => a.has_access && a.assignable_by_you);
      setAgents(available);
      setExecutor(available.length === 1 ? available[0].token_id : "");
      overlay("compare");
    });
  }
  function compare() {
    void run(async () => {
      const fresh = await latest(post!);
      update(fresh);
      // A late arrival must be visible before sending, never silently included.
      if (!fresh.responses.length || fresh.responses.length > post!.responses.length) return;
      const selection = { numbers: chosen.slice().sort((a,b) => a-b), executor_token_id: executor };
      const signature = JSON.stringify([post!.id, selection]);
      if (signature !== retry.current.signature) retry.current = { signature, key: uuid() };
      const result = await api<WorkOverview>("POST", endpoint + "/" + post!.id + "/compare", {
        ...selection, client_message_id: retry.current.key, confirm_conversation: true,
      }, options);
      if (mounted.current && getActiveSpaceId() === spaceId) onTask(result.work_item.work_item_id);
    });
  }
  function stop(revoke: boolean) {
    void run(async () => show(await api<Detail>(revoke ? "DELETE" : "POST",
      endpoint + "/" + post!.id + (revoke ? "" : "/close"), undefined, options)));
  }
  const image = (id: string) => <img key={id} alt={tr("征询配图")} src={url(`/api/attachments/${id}/thumbnail`, spaceId)} />;
  const headings = { inbox: tr("征询帖"), draft: tr("征询意见"), preview: tr("访客将看到"),
    link: tr("征询帖已生成"), detail: tr("外部意见") };
  const panels = { settings: tr("收集方式"), manage: post && status(post), compare: tr("确认发送范围"),
    revoke: tr("撤销征询链接？"), stop: tr("结束收集？") };
  const invalid = !question.trim() || body.length > 8000 || (useSource && (source?.length ?? 0) > 50);
  function toggle(id: number) {
    setChosen(a => a.includes(id) ? a.filter(n => n !== id) : [...a, id]);
    setSeenCount(n => Math.max(n, id));
  }
  const duration = hours === 168 ? tr("7 天") : hours === 1 ? tr("1 小时") : tr("24 小时");
  const settings = <>{group ? tr("收多份") : tr("只收一份")} · {duration}</>;
  const single = post?.responses.length === 1;
  const added = (post?.responses.length ?? 0) - seenCount;
  const newReplies = added > 0 && <button className="consult-new" disabled={busy} onClick={() => {
    overlay();
    setSelecting(true);
    setFirstNew(seenCount + 1);
    setSeenCount(post!.responses.length);
    requestAnimationFrame(() => {
      const first = content.current?.querySelectorAll<HTMLInputElement>(".consult-reply input")[seenCount];
      first?.focus({ preventScroll: true });
      first?.scrollIntoView({ block: "center" });
    });
  }}>{panel === "compare" ? tr("新增 {n} 条未选，查看", { n: added }) : tr("新增 {n} 条，查看", { n: added })}</button>;
  const notice = error && <div className="consult-error" role="alert">{error}</div>;
  const article = (text: string, ids: string[]) => <>
    {text && <div className="consult-text">{text}</div>}
    {ids.map(image)}
  </>;
  return <dialog ref={dialog} className="consultations" aria-label={headings[step]}
    onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); back(); }}>
    <header className="consult-row">
      {step === "inbox" || step === "link" ? <>
        <h2>{headings[step]}</h2><button disabled={busy} onClick={close}>{tr("关闭")}</button>
      </> : <>
        <button className="consult-back" disabled={busy} onClick={step === "detail" ? () => inbox(offset) : back}>
          {step === "detail" ? tr("征询帖") : step === "preview" ? tr("返回修改") : tr("返回")}
        </button>
        {step === "draft" && <button className="btn primary" disabled={invalid} onClick={() => change("preview")}>{tr("预览")}</button>}
        {step === "preview" && <span className="muted">{headings.preview}</span>}
        {step === "detail" && post && !selecting &&
          <button className="consult-status" data-state={post.state} disabled={busy} onClick={() => overlay("manage")}>
            {status(post)}</button>}
      </>}
    </header>
    <div className="consult-body" ref={content} key={step}>
      {step === "inbox" && <>
        <div className="consult-row"><span className="muted">{tr("仅发起人可查看回复")}</span>
          <button disabled={busy} onClick={() => inbox(offset)}>{tr("刷新")}</button></div>
        {!posts.length && !busy && !error && <p>{tr("发一篇帖子，邀请会话外的人提供意见。")}</p>}
        {posts.map(item => <button key={item.id} className="consult-post" disabled={busy} onClick={() => view(item.id)}>
          <strong>{item.question}</strong>
          <span className="muted">{formatDateTime(item.created_at)} · {status(item)} · {tr("收到 {n} 条", { n: item.count })}</span>
        </button>)}
        <div className="consult-row">
          {offset > 0 && <button disabled={busy} onClick={() => inbox(offset-20)}>{tr("上一页")}</button>}
          {more && <button disabled={busy} onClick={() => inbox(offset+20)}>{tr("下一页")}</button>}
        </div>
      </>}
      {step === "draft" && <>
        <Editor topic label={tr("征询问题")} placeholder={tr("想请教什么？")} value={question} onChange={setQuestion} />
        <Editor label={tr("帖子正文")} placeholder={tr("补充背景或备选方案（选填）")} value={body} onChange={setBody} />
        {body.length > 8000 && <p role="alert">{tr("请精简到 8000 字以内")}</p>}
        {useSource && (source?.length ?? 0) > 50 && <p role="alert">{tr("一次最多选 50 条消息")}</p>}
        {candidates.length > 0 && <>
          <div className="consult-images">{candidates.map(a =>
            <label key={a.id}>{image(a.id)}<input type="checkbox" aria-label={a.original_name} checked={images.includes(a.id)}
              disabled={images.length >= 4 && !images.includes(a.id)}
              onChange={() => setImages(old => old.includes(a.id) ? old.filter(x => x !== a.id) : [...old, a.id])} /></label>)}</div>
          <p className="muted">{tr("仅分享上方文字和勾选的配图，不附原件。")}</p>
        </>}
      </>}
      {step === "preview" && <>
        <h2 className="consult-title">{question.trim()}</h2>
        <p className="muted">{settings}</p>
        {article(body.trim(), images)}
      </>}
      {step === "link" && <>
        <h2 className="consult-title">{question}</h2><p>{tr("链接仅显示这一次。请复制后发给对方。")}</p>
        <input className="consult-link" readOnly value={link} aria-label={tr("征询链接")} onFocus={e => e.target.select()} />
        <p className="muted">{tr("稍后从会话菜单的「征询帖」查看回复。")}</p>
      </>}
      {step === "detail" && post && <>
        <h2 className="consult-title">{post.question}</h2>
        {(post.body || !!post.image_ids.length) && <>
          <button className="consult-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? tr("收起原帖") : tr("查看原帖")}</button>
          {expanded && article(post.body, post.image_ids)}
        </>}
        <div className="consult-row consult-count">
          <h3 aria-live="polite">{tr("收到的建议")} <span className="muted">{post.responses.length}</span></h3>
          {selecting && <span className="muted">{tr("点选要发送的建议")}</span>}
        </div>
        {!post.responses.length && <p className="muted">{tr("暂无可查看的意见")}</p>}
        {post.responses.map(r => {
          const Tag = selecting ? "label" : "article";
          const time = new Date(r.created_at).toDateString() === new Date().toDateString()
            ? formatTime(r.created_at) : formatDateTime(r.created_at);
          return <Tag key={r.number} className="consult-reply">
            {selecting && <input type="checkbox" checked={chosen.includes(r.number)}
              disabled={busy} onChange={() => toggle(r.number)} />}
            <span>
              <span className="consult-number">{tr("意见 #{n}", { n: r.number })}</span>
              <time dateTime={r.created_at} title={formatDateTime(r.created_at)}>{time}</time>
              {selecting && r.number >= (firstNew ?? seenCount + 1) && !chosen.includes(r.number) &&
                <span className="consult-new">{tr("新增")}</span>}
              <span className="consult-text">{r.body}</span>
            </span>
          </Tag>;
        })}
      </>}
    </div>
    {!panel && notice}
    <footer className="consult-row">
      {step === "inbox" && !readOnly && <button className="btn primary" disabled={busy} onClick={() => {
        scroll.current.draft = 0;
        setQuestion(""); setBody(""); setImages([]); setUseSource(false); setGroup(false); setHours(24); change("draft");
      }}>{tr("新建征询帖")}</button>}
      {step === "draft" && <button className="consult-row consult-settings" onClick={() => overlay("settings")}>
        <span className="muted">{tr("收集方式")}</span><span>{settings}</span></button>}
      {step === "preview" && <>
        <span className="muted consult-warning">{tr("持有链接的人都能阅读和提交，访客身份未经核验。")}</span>
        <button className="btn primary" disabled={busy} onClick={publish}>{tr("生成链接")}</button>
      </>}
      {step === "link" && <>
        <button disabled={busy} onClick={() => inbox()}>{tr("查看征询帖")}</button>
        <button className="btn primary" onClick={async () => {
          try { await navigator.clipboard.writeText(link); setCopied(true); }
          catch { setError(tr("请选中链接复制。")); }
        }}>{copied ? tr("已复制") : tr("复制链接")}</button>
      </>}
      {step === "detail" && post && !readOnly && !!post.responses.length && (selecting ? <>
        <button disabled={busy} onClick={back}>{tr("取消")}</button>
        {!panel && newReplies}
        <button className="btn primary" disabled={!chosen.length || busy} onClick={review}>
          {tr("下一步")}{chosen.length > 0 && " · " + chosen.length}</button>
      </> : <>
        <span className="muted">{tr("仅你可见")}</span>
        <button className="btn primary" disabled={busy} onClick={review}>{single ? tr("请 AI 分析") : tr("请 AI 对照")}</button>
      </>)}
    </footer>
    <dialog ref={sheet} className="consult-sheet" aria-labelledby="consult-panel-title"
      onCancel={e => { e.stopPropagation(); e.preventDefault(); if (!busy) overlay(); }}
      onClick={e => {
        if (e.target !== e.currentTarget || busy) return;
        const b = e.currentTarget.getBoundingClientRect();
        if (e.clientY < b.top || e.clientY > b.bottom || e.clientX < b.left || e.clientX > b.right) overlay();
      }}>
      <div className="consult-row">
        <h2 tabIndex={-1} id="consult-panel-title">{panel && panels[panel]}</h2>
        <button disabled={busy} onClick={() => overlay()}>{tr("关闭")}</button>
      </div>
      {panel === "settings" && <>
        <div className="consult-options">
          <button aria-pressed={!group} onClick={() => setGroup(false)}>{tr("只收一份")}</button>
          <button aria-pressed={group} onClick={() => setGroup(true)}>{tr("发群收多份")}</button>
        </div>
        <p className="muted">{group ? tr("最多收 20 条，访客互相看不到回复。") : tr("首份提交后停止收集。打开链接不占名额。")}</p>
        <label className="consult-row">{tr("有效期")}
          <select value={hours} onChange={e => setHours(Number(e.target.value))}>
            <option value={1}>{tr("1 小时")}</option><option value={24}>{tr("24 小时")}</option><option value={168}>{tr("7 天")}</option>
          </select>
        </label>
      </>}
      {panel === "manage" && post && <>
        <p className="muted">{formatDateTime(post.created_at)} – {formatDateTime(post.expires_at)}</p>
        <button className="consult-action" disabled={busy} onClick={() => view(post.id)}>{tr("刷新")}</button>
        {!readOnly && post.state === "open" &&
          <button className="consult-action" disabled={busy} onClick={() => overlay("stop")}>{tr("结束收集，保留阅读")}</button>}
        {!readOnly && ["open","full","closed"].includes(post.state) &&
          <button className="consult-action danger" disabled={busy} onClick={() => overlay("revoke")}>{tr("撤销链接")}</button>}
      </>}
      {panel === "compare" && post && <>
        {newReplies}
        <div className="consult-selection">
          {post.responses.filter(r => chosen.includes(r.number)).map(r =>
            <div className="consult-text" key={r.number}><strong>#{r.number}</strong> {r.body}</div>)}
        </div>
        {agents.length ? <label className="consult-row">{tr("交给")}
          <select aria-label={tr("执行者")} value={executor} onChange={e => setExecutor(e.target.value)} disabled={busy}>
            <option value="">{tr("选择已授权的 AI")}</option>
            {agents.map(a => <option key={a.token_id} value={a.token_id}>{a.name}</option>)}
          </select>
        </label> : <p>{tr("本会话暂无已授权的执行者。")}</p>}
        <p>{tr("帖子文字和选中的 {n} 条建议将发到「{title}」。会话成员和已授权 AI 可读，不含配图。", { n: chosen.length, title })}</p>
      </>}
      {panel === "revoke" && <p>{tr("访客将无法再查看或提交，已收意见会保留。")}</p>}
      {panel === "stop" && <p>{tr("结束后，访客仍能阅读原帖，但不能再提交建议。")}</p>}
      {panel && notice}
      {panel === "compare" && <button className="btn primary" disabled={busy || !executor || !chosen.length} onClick={compare}>{tr("确认发送")}</button>}
      {panel === "revoke" && <button className="btn danger" disabled={busy} onClick={() => stop(true)}>{tr("撤销链接")}</button>}
      {panel === "stop" && <button className="btn primary" disabled={busy} onClick={() => stop(false)}>{tr("结束收集")}</button>}
    </dialog>
  </dialog>;
}
