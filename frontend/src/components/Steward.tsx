import { useSingleAction } from "../useActionCooldown";
import { HelpButton } from "./FeatureHelp";
import { useCallback, useEffect, useState } from "react";
import { api, Conversation, ExecutorStatusInfo, Presence } from "../api";
import { formatDateTime } from "../format";
import Clamp from "./Clamp";
import { notify } from "./Dialog";
import { archiveRule } from "../stewardPolicy";
import { allConversations, ConversationPicker } from "./Settings";
import { enforcementLine, RunnerSetup } from "./RunnerSetup";

import { ago, AgentLine, lastPollProblem, roleText, span, StewardAvatar } from "./Agent";
import HelpLink from "./HelpLink";
import { tr, tk, localized } from "../i18n";

interface Status {
  assignment_id: string;
  executor: { token_id: string; name: string; last_used_at: string | null; active: boolean; has_webhook?: boolean; presence?: Presence; last_poll_at?: string | null; status?: ExecutorStatusInfo | null; permissions?: string[] } | null;
  conversations: { id: string; title: string }[];
  all_but_private?: boolean;
  interval_minutes: number;
  actions: Record<string, boolean | number>;
  preferences: string;
  paused: boolean;
  next_due_at: string | null;
  due: boolean;
  overdue_minutes: number;
  active_run: { run_id: string; claimed_at: string; heartbeat_at: string; lease_expired: boolean } | null;
  last_run: Run | null;
  open_proposals: number;
  attention: boolean;
  executor_candidates: { token_id: string; name: string }[];
}
interface Op {
  operation_id: string;
  kind: string;
  conversation_id: string | null;
  targets: string[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  status: string;
  note: string | null;
  created_at: string;
  undoable: boolean;
  actor?: { token_name?: string; via?: string } | null;
}
interface Run {
  run_id: string;
  attempt: number;
  status: string;
  executor_token_id: string;
  claimed_at: string;
  finished_at: string | null;
  summary: string | null;
  details: string | null;
  attention: string | null;
  checkpoint: { completed?: string[]; unfinished?: string[]; next_focus?: string[] } | null;
  operations?: Op[];
}
interface ReqItem {
  conversation_id: string;
  conversation_title: string | null;
  action: string;
  outcome: string;
  message?: string;
  open_work?: number;
}
interface Req {
  request_id: string;
  status: string;
  requested_by: { token_name?: string; via?: string };
  source: string | null;
  text: string;
  items: ReqItem[];
  created_at: string;
  operations: Op[];
}
interface Proposal {
  proposal_id: string;
  kind: string;
  summary: string;
  reason: string | null;
  conversation_ids: string[];
  created_at: string;
}
interface Note {
  note_id: string;
  kind: string;
  basis: string;
  text: string;
  source_refs: { id: string; unavailable?: boolean }[];
  revision: number;
  updated_at: string;
  updated_by: { kind: string; token_name?: string };
}

const KIND: Record<string, string> = localized({ convention: tk("约定"), decision: tk("决定"), question: tk("待确认"), avoid: tk("避免"), note: tk("备注") });
const BASIS: Record<string, string> = localized({ user: tk("你的指示"), observation: tk("观察"), inference: tk("推断") });
const OP: Record<string, string> = localized({ index: tk("建立索引"), rename: tk("改标题"), describe: tk("写说明"), summarize: tk("总结消息"), cool: tk("归档（冷却）"), propose: tk("提出建议"), archive: tk("归档 / 恢复") });
const OUTCOME: Record<string, string> = localized({ done: tk("已完成"), unchanged: tk("无需改动"), refused: tk("未执行"), queued: tk("等待管家"), declined: tk("管家未执行") });
const PROPOSAL: Record<string, string> = localized({ task_link: tk("关联任务"), duplicate: tk("可能重复"), merge: tk("可能应合并"), title: tk("标题建议"), description: tk("说明建议") });
const ACTION_LABEL: [string, string][] = localized([
  ["index", tk("为新文件建立内容索引")],
  ["rename", tk("直接改会话标题")],
  ["describe", tk("直接写或更新会话说明")],
  ["summarize", tk("自动为较长消息生成折叠摘要")],
  ["cool", tk("自动归档长时间不活跃的会话")],
  ["propose", tk("建议关联、去重或合并，核对引用原文的更正")],
  ["archive", tk("响应直接归档或恢复请求")],
]);

/** One plain sentence for a direct request, from its per-item outcomes. */
export function requestLine(items: ReqItem[]): string {
  const n = (a: string, o = "done") => items.filter((i) => i.action === a && i.outcome === o).length;
  const parts: string[] = [];
  if (n("archive")) {
    const work = items.filter((i) => i.action === "archive" && i.outcome === "done").reduce((k, i) => k + (i.open_work ?? 0), 0);
    parts.push(tr("已归档 {v} 个会话，文件仍可使用{v2}。", { v: n("archive"), v2: work ? tr("；其中 {work} 个未完成的任务继续进行", { work }) : "" }));
  }
  if (n("unarchive")) parts.push(tr("已恢复 {v} 个归档的会话。", { v: n("unarchive") }));
  if (n("rename")) parts.push(tr("已改 {v} 个标题。", { v: n("rename") }));
  if (n("describe")) parts.push(tr("已更新 {v} 个会话说明。", { v: n("describe") }));
  if (n("index")) parts.push(tr("已为 {v} 个会话的新文件排队建立索引。", { v: n("index") }));
  const same = items.filter((i) => i.outcome === "unchanged").length;
  if (same) parts.push(tr("{same} 项本来就是这样。", { same }));
  const queued = items.filter((i) => i.outcome === "queued").length;
  if (queued) parts.push(tr("{queued} 项等待管家处理。", { queued }));
  const refused = items.filter((i) => i.outcome === "refused" || i.outcome === "declined").length;
  if (refused) parts.push(tr("{refused} 项未执行。", { refused }));
  return parts.join("") || tr("没有需要做的。");
}
const FREQ: [number, string][] = localized([
  [60, tk("每小时")],
  [360, tk("每 6 小时")],
  [1440, tk("每天")],
  [10080, tk("每周")],
]);

/** Is a pass held right now with a live lease? (An expired lease is not running: the work is pending.) */
const running = (s: Status) => !!s.active_run && !s.active_run.lease_expired;
/** Due, enabled, and nobody is working on it: what the sidebar calls 有整理待处理. */
const pending = (s: Status) => !!s.executor && !s.paused && s.due && !running(s);

/** The situation, said once. It reports what was observed; it never diagnoses the external schedule. */
function stateLine(s: Status): string {
  if (!s.executor) return tr("还没有指定执行者。");
  if (!s.executor.active) return tr("当前指定的执行者令牌已失效，请重新指定。");
  if (s.paused) return tr("定时整理已暂停。你直接提出的请求仍会处理。");
  if (running(s)) return tr("「{name}」正在整理，{v}开始。", { name: s.executor.name, v: ago(s.active_run!.claimed_at) });
  if (pending(s)) {
    const late = s.overdue_minutes ? tr("已到期{v}", { v: span(s.overdue_minutes) }) : tr("已到期");
    return s.active_run ? tr("一次整理在 {v}开始，没有按时结束；整理{late}，等待执行者领取。", { v: ago(s.active_run.claimed_at), late }) : tr("整理{late}，等待执行者领取。", { late });
  }
  return tr("下次整理：{v}。", { v: formatDateTime(s.next_due_at) });
}

/** The executor's last check-in: the supporting fact under the state line. */
const checkIn = (s: Status) => (s.executor?.last_poll_at ? tr("执行端上次签到：{v}", { v: ago(s.executor.last_poll_at) }) : tr("尚未收到执行端签到"));

/** Exact times and configuration, for when they are needed. */
function StewardChecks({ s }: { s: Status }) {
  const ex = s.executor!;
  const rows: [string, string][] = [
    [tr("担任"), tr("「{name}」{v}", { name: ex.name, v: ex.active ? "" : tr("（令牌已吊销或过期）") })],
    [tr("范围"), tr("{n} 个会话 · {v}", { n: s.conversations.length, v: FREQ.find(([m]) => m === s.interval_minutes)?.[1] ?? tr("每 {interval_minutes} 分钟", { interval_minutes: s.interval_minutes }) })],
    [tr("到期"), s.paused ? tr("定时整理已暂停") : s.next_due_at ? formatDateTime(s.next_due_at) : "—"],
    [tr("执行端签到"), ex.last_poll_at ? formatDateTime(ex.last_poll_at) : tr("尚未收到")],
    [tr("最近请求"), ex.last_used_at ? tr("{v}（普通请求，不算签到）", { v: formatDateTime(ex.last_used_at) }) : tr("还没有")],
  ];
  if (s.active_run) rows.push([tr("本次整理"), tr("{v} 开始{v2}", { v: formatDateTime(s.active_run.claimed_at), v2: s.active_run.lease_expired ? tr("，没有按时结束") : "" })]);
  if (ex.status) rows.push([tr("资源限制"), enforcementLine(ex.status)]);
  return (
    <details className="panel-fold steward-details">
      <summary>{tr("详细状态")}</summary>
      <dl className="steward-checks small">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <RunnerSetup />
    </details>
  );
}

export default function Steward() {
  const [s, setS] = useState<Status | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [props, setProps] = useState<Proposal[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [reqs, setReqs] = useState<Req[]>([]);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [error, setError] = useState("");
  const [reassigning, setReassigning] = useState(false);
  const [reassignToken, setReassignToken] = useState("");
  const [reassignGrantPrivate, setReassignGrantPrivate] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const requestPass = useSingleAction(async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      setS(await api<Status>("POST", "/api/steward/run-now"));
      notify(tr("已标记立即整理，等待管家执行端领取"), "info");
      await load();
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setRequesting(false);
    }
  });
  const [reassignBusy, setReassignBusy] = useState(false);
  const [reassignErr, setReassignErr] = useState("");
  const load = useCallback(async () => {
    try {
      const [st, r, pr, m, rq] = await Promise.all([
        api<Status>("GET", "/api/steward"),
        api<{ runs: Run[] }>("GET", "/api/steward/runs"),
        api<{ proposals: Proposal[] }>("GET", "/api/steward/proposals"),
        api<{ notes: Note[] }>("GET", "/api/steward/memory"),
        api<{ requests: Req[] }>("GET", "/api/steward/requests"),
      ]);
      setReqs(rq.requests);
      setS(st);
      setRuns(r.runs);
      setProps(pr.proposals);
      setNotes(m.notes);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    load();
    allConversations().then(setConvs).catch(() => {});
  }, [load]);
  if (!s) return <div className="muted">{error || tr("加载中…")}</div>;
  const titles = new Map(convs.map((c) => [c.id, c.title]));
  const undo = (o: Op) => api("POST", `/api/steward/operations/${o.operation_id}/undo`).then(load, (e) => setError((e as Error).message));
  const hasPrivateInScope = convs.some((c) => c.private && s.conversations.some((sc) => sc.id === c.id));
  async function submitReassign() {
    if (!s) return;
    setReassignBusy(true);
    setReassignErr("");
    try {
      const hasScope = s.conversations.length > 0 || !!s.all_but_private;
      const nextAllButPrivate = !hasScope && Boolean(reassignToken) ? true : !!s.all_but_private;
      const nextPaused = !reassignToken ? true : !s.executor ? false : s.paused;
      const hasAnyActions = Object.keys(s.actions).some((k) => k !== "cool_days" && Boolean(s.actions[k]));
      const nextActions =
        !s.executor && !hasAnyActions
          ? { cool_days: 60, index: true, summarize: true, propose: true, ...s.actions }
          : { cool_days: 60, ...s.actions };
      await api("PUT", "/api/steward", {
        executor_token_id: reassignToken || null,
        conversation_ids: s.conversations.map((c) => c.id),
        all_but_private: nextAllButPrivate,
        interval_minutes: s.interval_minutes,
        actions: nextActions,
        preferences: s.preferences,
        paused: nextPaused,
        grant_private: reassignGrantPrivate,
      });
      setReassigning(false);
      await load();
      notify(reassignToken ? tr("已更新管家执行者") : tr("已停用管家"), "info");
    } catch (e) {
      setReassignErr(tr("未保存：{message}", { message: (e as Error).message }));
    } finally {
      setReassignBusy(false);
    }
  }
  return (
    <div className="steward">
      <header className="settings-page-head">
        <div className="settings-head-title">
          <h3>{tr("管家")}</h3>
          <HelpButton topic="steward" />
        </div>
      </header>
      <section className="steward-card" aria-label={tr("状态")}>
        <div className="steward-identity">
          <StewardAvatar state={!s.executor || s.paused ? "idle" : !s.executor.active ? "alert"
            : running(s) ? "scan" : s.open_proposals > 0 ? "doubt" : pending(s) ? "eclipse" : "idle"} />
          <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
            {s.executor ? (
              <div className="steward-holder">
                <span className="muted small">{tr("当前由")}</span>
                <AgentLine id={s.executor.token_id} name={s.executor.name} role={roleText(s.executor.permissions ?? [])} size={24} />
                <span className="muted small">{tr("担任")}</span>
                {!s.executor.active && <span className="tag warn">{tr("已失效")}</span>}
              </div>
            ) : (
              <span className="muted small steward-holder">{tr("还没有指定由谁担任")}</span>
            )}
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setReassignErr("");
                const validCurrent =
                  s.executor?.active && s.executor_candidates.some((c) => c.token_id === s.executor?.token_id)
                    ? s.executor.token_id
                    : (s.executor_candidates.find((c) => c.token_id !== s.executor?.token_id)?.token_id ??
                      s.executor_candidates[0]?.token_id ??
                      "");
                setReassignToken(validCurrent);
                setReassignGrantPrivate(false);
                setReassigning((v) => !v);
              }}
            >
              {s.executor ? tr("重新指定") : tr("指定执行者")}
            </button>
          </div>
        </div>
        {reassigning && (
          <div className="steward-reassign" style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, background: "var(--surface-2, rgba(127,127,127,0.08))" }}>
            {s.executor_candidates.length === 0 ? (
              <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                <span className="muted small">{tr("当前没有带「执行任务」权限的有效令牌。")}</span>
                <a className="link-btn small" href="#/settings/tokens?preset=executor">{tr("去智能体访问令牌创建 →")}</a>
                <button type="button" className="btn small ghost" onClick={() => setReassigning(false)}>{tr("取消")}</button>
              </div>
            ) : (
              <>
                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                  <select
                    aria-label={tr("选择管家执行者")}
                    value={reassignToken}
                    onChange={(e) => setReassignToken(e.target.value)}
                    disabled={reassignBusy}
                  >
                    {!s.executor && <option value="">{tr("选择一个执行端令牌")}</option>}
                    {s.executor_candidates.map((c) => (
                      <option key={c.token_id} value={c.token_id}>
                        {c.name}
                      </option>
                    ))}
                    {s.executor && <option value="">{tr("取消指定（停用管家）")}</option>}
                  </select>
                  <button
                    type="button"
                    className="btn primary small"
                    disabled={reassignBusy || (!s.executor && !reassignToken) || (Boolean(s.executor?.active) && reassignToken === s.executor?.token_id)}
                    onClick={() => void submitReassign()}
                  >
                    {reassignBusy ? tr("保存中…") : s.executor ? tr("确认更换") : tr("确认指定")}
                  </button>
                  <button type="button" className="btn small" disabled={reassignBusy} onClick={() => setReassigning(false)}>
                    {tr("取消")}
                  </button>
                </div>
                {hasPrivateInScope && Boolean(reassignToken) && (
                  <label className="check small" style={{ marginTop: 6 }}>
                    <input type="checkbox" checked={reassignGrantPrivate} onChange={(e) => setReassignGrantPrivate(e.target.checked)} disabled={reassignBusy} />
                    <span>{tr("同时将勾选的私密会话单独授权给管家执行者")}</span>
                  </label>
                )}
                {reassignErr && <div className="error-text small" style={{ marginTop: 6 }}>{reassignErr}</div>}
              </>
            )}
          </div>
        )}
        {lastPollProblem(s.executor?.status) && <div className="notice small">{lastPollProblem(s.executor?.status)}</div>}
        <div className="steward-state">
          <span className={`work-status ${!s.executor || s.paused ? "cancelled" : !s.executor.active ? "failed" : running(s) ? "in_progress" : pending(s) ? "waiting_for_user" : "completed"}`}>
            {!s.executor ? tr("未设置") : !s.executor.active ? tr("令牌已失效") : s.paused ? tr("已暂停") : running(s) ? tr("整理中") : pending(s) ? tr("待处理") : tr("已启用")}
          </span>
          <span>{stateLine(s)}</span>
        </div>
        {s.executor && !s.paused && !running(s) && <div className="muted small steward-checkin">{checkIn(s)}</div>}
        {s.executor && <StewardChecks s={s} />}
        {!s.paused && s.executor && s.executor.active && !s.due && !s.active_run && (
          <div className="row">
            <button
              className="btn small"
              disabled={requesting}
              onClick={requestPass}
            >
              {requesting ? tr("提交中…") : tr("立即整理")}
            </button>
          </div>
        )}
        {s.last_run && (
          <div className="steward-last">
            <div className="small muted">{tr("上次整理 · {v}", { v: formatDateTime(s.last_run.finished_at) })}</div>
            <div>{s.last_run.summary}</div>
            {s.last_run.attention && <div className="inline-alert warn">{s.last_run.attention}</div>}
          </div>
        )}
      </section>

      {props.length > 0 && (
        <section aria-label={tr("需要你决定")}>
          <h4 className="settings-group-title">{tr("需要你决定（{n}）", { n: props.length })}</h4>
          {props.map((p) => (
            <div key={p.proposal_id} className="steward-card">
              <div className="small muted">
                {PROPOSAL[p.kind] ?? p.kind} · {p.conversation_ids.map((c) => titles.get(c) ?? tr("（会话）")).join(tr("、"))}
              </div>
              <div>{p.summary}</div>
              {p.reason && <Clamp className="small muted" text={p.reason} lines={2} />}
              <div className="row">
                <button className="btn small primary" onClick={() => api("POST", `/api/steward/proposals/${p.proposal_id}/decision`, { accept: true }).then(load)}>
                  {p.kind === "title" || p.kind === "description" ? tr("采用") : tr("同意")}
                </button>
                <button className="btn small" onClick={() => api("POST", `/api/steward/proposals/${p.proposal_id}/decision`, { accept: false }).then(load)}>{tr("不采纳")}</button>
              </div>
              {(p.kind === "merge" || p.kind === "duplicate") && <div className="muted small">{tr("仅记录决定；合并或删除需你亲自操作。")}</div>}
            </div>
          ))}
        </section>
      )}

      {reqs.length > 0 && (
        <section aria-label={tr("直接请求")}>
          <h4 className="settings-group-title">{tr("直接请求")}</h4>
          <div className="settings-group">
            {reqs.map((r) => (
              <div key={r.request_id} className="steward-run">
                <div className="steward-run-meta small muted">
                  <span className="tabular">{formatDateTime(r.created_at)}</span>
                  <span>· {r.requested_by.token_name ?? tr("智能体")}</span>
                  {r.source && <span>· {r.source}</span>}
                  {r.status === "pending" && <span className="pill warn">{tr("等待管家")}</span>}
                </div>
                <div>{requestLine(r.items)}</div>
                <details className="msg-details">
                  <summary>{tr("详情")}</summary>
                  {r.text && <div className="small">{tr("要求：{text}", { text: r.text })}</div>}
                  {r.items.map((i) => (
                    <div key={`${i.conversation_id}-${i.action}`} className="steward-op small">
                      <span>{OP[i.action === "unarchive" ? "archive" : i.action] ?? i.action}</span>
                      <span className="muted"> · {i.conversation_title ?? titles.get(i.conversation_id) ?? tr("（已删除或不可见的会话）")}</span>
                      <span className="tag">{OUTCOME[i.outcome] ?? i.outcome}</span>
                      {i.outcome !== "done" && i.message && <span className="muted"> · {i.message}</span>}
                    </div>
                  ))}
                  {r.operations.length > 0 && <div className="small muted">{tr("改动（可撤销）：")}</div>}
                  {r.operations.map((o) => (
                    <OpLine key={o.operation_id} o={o} titles={titles} onUndo={undo} />
                  ))}
                </details>
              </div>
            ))}
          </div>
        </section>
      )}

      <Config s={s} convs={convs} onSaved={load} />

      <section aria-label={tr("整理记录")}>
        <h4 className="settings-group-title">{tr("整理记录")}</h4>
        <div className="settings-group">
          {runs.length === 0 && (
            <div className="settings-row">
              <span className="muted small">{tr("还没有整理过。")}</span>
            </div>
          )}
          {runs.map((r) => (
            <div key={r.run_id} className="steward-run">
              <div className="steward-run-meta small muted">
                <span className="tabular">{formatDateTime(r.claimed_at)}</span>
                <span className={`pill ${r.status === "completed" ? "ok" : r.status === "active" ? "active" : r.status === "interrupted" ? "warn" : ""}`}>
                  {r.status === "completed" ? tr("完成") : r.status === "active" ? tr("进行中") : r.status === "interrupted" ? tr("中断") : tr("已结束")}
                </span>
              </div>
              <div>{r.summary ?? (r.status === "interrupted" ? tr("这次整理没有完成，下次会接着处理。") : "—")}</div>
              {r.checkpoint?.unfinished && r.checkpoint.unfinished.length > 0 && <div className="small muted">{tr("未完成：{v}", { v: r.checkpoint.unfinished.join(tr("；")) })}</div>}
              {(r.operations?.length || r.details) && (
                <details className="msg-details">
                  <summary>{tr("详情")}</summary>
                  {r.operations?.map((o) => (
                    <OpLine key={o.operation_id} o={o} titles={titles} onUndo={undo} />
                  ))}
                  {r.details && <div className="msg-details-text">{r.details}</div>}
                </details>
              )}
            </div>
          ))}
        </div>
        {error && <div className="error-text small">{error}</div>}
      </section>

      <Memory notes={notes} onChanged={load} />
    </div>
  );
}

function OpLine({ o, titles, onUndo }: { o: Op; titles: Map<string, string>; onUndo: (o: Op) => void }) {
  const archive = o.kind === "archive" && o.after ? (o.after.archived ? tr("归档") : tr("恢复")) : null;
  return (
    <div className="steward-op small">
      <span>{archive ?? OP[o.kind] ?? o.kind}</span>
      {o.conversation_id && <span className="muted"> · {titles.get(o.conversation_id) ?? o.conversation_id}</span>}
      {!archive && o.before && o.after && (
        <span className="muted">
          {" "}
          · {String(Object.values(o.before)[0])} → {String(Object.values(o.after)[0])}
        </span>
      )}
      {o.actor?.token_name && <span className="muted"> · {o.actor.token_name}</span>}
      {o.status === "undone" && <span className="tag">{tr("已撤销")}</span>}
      {o.undoable && (
        <button className="link-btn small" onClick={() => onUndo(o)}>{tr("撤销")}</button>
      )}
    </div>
  );
}

function Config({ s, convs, onSaved }: { s: Status; convs: Conversation[]; onSaved: () => void }) {
  const validToken = (st: Status) =>
    st.executor?.active && st.executor_candidates.some((c) => c.token_id === st.executor?.token_id)
      ? st.executor.token_id
      : "";
  const defaultScopeAll = (st: Status) =>
    !st.executor && st.conversations.length === 0 && !st.all_but_private ? true : !!st.all_but_private;
  const defaultActions = (st: Status): Record<string, boolean | number> => {
    const hasAny = Object.keys(st.actions).some((k) => k !== "cool_days" && Boolean(st.actions[k]));
    return !st.executor && !hasAny
      ? { cool_days: 60, index: true, summarize: true, propose: true, ...st.actions }
      : { cool_days: 60, ...st.actions };
  };
  const [open, setOpen] = useState(!s.executor || !s.executor.active || s.paused);
  const [executor, setExecutor] = useState(() => validToken(s));
  const [allButPrivate, setAllButPrivate] = useState(() => defaultScopeAll(s));
  const [ids, setIds] = useState<Set<string>>(new Set(s.conversations.map((c) => c.id)));
  const [grantPrivate, setGrantPrivate] = useState(false);
  const [rule, setRule] = useState("");
  const draft = archiveRule(rule);
  const [interval, setInterval_] = useState(s.interval_minutes);
  const [acts, setActs] = useState<Record<string, boolean | number>>(() => defaultActions(s));
  const [prefs, setPrefs] = useState(s.preferences);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setGrantPrivate(false);
    setRule("");
    setExecutor(validToken(s));
    setAllButPrivate(defaultScopeAll(s));
    setIds(new Set(s.conversations.map((c) => c.id)));
    setInterval_(s.interval_minutes);
    setActs(defaultActions(s));
    setPrefs(s.preferences);
    if (!s.executor || !s.executor.active) setOpen(true);
  }, [s]);
  useEffect(() => setGrantPrivate(false), [executor, ids, allButPrivate]);
  const privateConvs = convs.filter((c) => c.private);
  const hasSelectedPrivate = convs.some((c) => c.private && ids.has(c.id));
  async function save(paused: boolean) {
    setBusy(true);
    setError("");
    try {
      await api("PUT", "/api/steward", {
        executor_token_id: executor || null,
        conversation_ids: [...ids],
        all_but_private: allButPrivate,
        interval_minutes: interval,
        actions: acts,
        preferences: prefs,
        paused,
        grant_private: hasSelectedPrivate && grantPrivate,
      });
      notify(paused ? tr("已保存管家设置（已暂停）") : tr("已保存并启用管家"), "info");
      onSaved();
    } catch (e) {
      setError(tr("未保存：{message}", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      className="steward-config"
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <h4>{tr("设置")}</h4>
      </summary>
      <div className="steward-config-body">
        <label className="field">
          <span>{tr("执行者")}</span>
          <select value={executor} onChange={(e) => setExecutor(e.target.value)}>
            <option value="">{tr("选择一个执行端令牌")}</option>
            {s.executor_candidates.map((c) => (
              <option key={c.token_id} value={c.token_id}>
                {c.name}
              </option>
            ))}
          </select>
          {s.executor_candidates.length === 0 && (
            <span className="small">
              {tr("当前没有带「执行任务」权限的有效令牌。")}{" "}
              <a href="#/settings/tokens?preset=executor">{tr("去智能体访问令牌创建 →")}</a>
            </span>
          )}
          {s.executor && !s.executor.active && (
            <span className="error-text small">
              {tr("原执行端令牌「{name}」已吊销或过期，请重新选择一个有效令牌。", { name: s.executor.name })}
            </span>
          )}
          <span className="muted small">{tr("保存时会自动将所选非私密会话授权给该执行端。")}</span>
        </label>
        <label className="field">
          <span>{tr("一句话设置归档（可选）")}</span>
          <input value={rule} maxLength={160} onChange={(e) => setRule(e.target.value)}
            placeholder={acts.cool ? tr("输入新规则可替换当前归档设置") : tr("每周归档 60 天无新消息的会话")} />
        </label>
        {rule.trim() && (
          <div className="policy-preview small" aria-live="polite">
            {draft ? <>
              <span>{tr("管家将改为{freq}运行，归档超过 {days} 天没有新消息的会话。范围和其他操作保持不变。", {
                freq: draft.minutes === 1440 ? tr("每天") : tr("每周"), days: draft.days,
              })}</span>
              <button className="btn small" onClick={() => {
                setInterval_(draft.minutes);
                setActs((a) => ({ ...a, cool: true, cool_days: draft.days }));
                setRule("");
              }}>{tr("应用到草稿")}</button>
            </> : <span>{tr("请按示例填写每天或每周的规则，天数为 7 至 3650。复杂规则请手动设置。")}</span>}
            <button className="btn small" onClick={() => setRule("")}>{tr("清空")}</button>
          </div>
        )}
        <div className="policy-preview small">
          <strong>{tr("保存后生效的设置")}</strong>
          <span>{FREQ.find(([m]) => m === interval)?.[1] ?? tr("每 {n} 分钟", { n: interval })} · {allButPrivate
            ? tr("全部非私密会话（含以后新建的）")
            : tr("已选 {n} 个会话", { n: ids.size })}</span>
          {hasSelectedPrivate && <span>{tr("包含已选私密会话，新增访问权需单独确认。")}</span>}
          <span>{ACTION_LABEL.filter(([k]) => acts[k]).map(([, label]) => label).join(" · ")}</span>
          {acts.cool && <span>{tr("超过 {days} 天没有新消息且没有待办的会话才可归档，归档后可以撤销。", { days: Number(acts.cool_days) })}</span>}
        </div>
        <details className="panel-fold steward-options">
          <summary>{tr("调整频率、范围和操作")}</summary>
          <label className="field">
            <span>{tr("频率")}</span>
            <select value={interval} onChange={(e) => setInterval_(Number(e.target.value))}>
              {FREQ.map(([m, l]) => (
                <option key={m} value={m}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <div className="field">
            <span>{tr("整理哪些会话")}</span>
            <div className="steward-scope-radios small">
              <label className="check">
                <input type="radio" name="steward-scope" checked={allButPrivate} onChange={() => setAllButPrivate(true)} />
                <span>{tr("全部非私密会话（含以后新建的，私密会话仍需单独勾选）")}</span>
              </label>
              <label className="check">
                <input type="radio" name="steward-scope" checked={!allButPrivate} onChange={() => setAllButPrivate(false)} />
                <span>{tr("仅选定会话")}</span>
              </label>
            </div>
            {!allButPrivate && <ConversationPicker all={convs} selected={ids} onChange={setIds} />}
            {allButPrivate && privateConvs.length > 0 && (
              <details className="panel-fold" open={hasSelectedPrivate} style={{ marginTop: 6 }}>
                <summary>{tr("单独勾选需要管家整理的私密会话（{n} 个私密会话）", { n: privateConvs.length })}</summary>
                <ConversationPicker
                  all={privateConvs}
                  selected={new Set([...ids].filter((id) => privateConvs.some((c) => c.id === id)))}
                  onChange={(privSet) => {
                    const nonPriv = [...ids].filter((id) => !privateConvs.some((c) => c.id === id));
                    setIds(new Set([...nonPriv, ...privSet]));
                  }}
                />
              </details>
            )}
            {hasSelectedPrivate && executor && (
              <label className="check small" style={{ marginTop: 6 }}>
                <input type="checkbox" checked={grantPrivate} onChange={(e) => setGrantPrivate(e.target.checked)} />
                <span>{tr("同时将勾选的私密会话单独授权给管家执行者")}</span>
              </label>
            )}
          </div>
          <fieldset className="perm-box">
            <legend className="small">{tr("允许做什么")} <HelpLink topic="steward" anchor="actions" label={tr("管家说明")} /></legend>
            {ACTION_LABEL.map(([k, label]) => (
              <label key={k} className="check small" style={{ justifyContent: "space-between" }}>
                <span>{label}</span>
                <input type="checkbox" className="apple-switch" checked={!!acts[k]} onChange={(e) => setActs((a) => ({ ...a, [k]: e.target.checked }))} />
              </label>
            ))}
            {acts.cool && (
              <label className="small check">
                <span>{tr("多久没有新消息算不活跃")}</span>
                <select value={Number(acts.cool_days)} onChange={(e) => setActs((a) => ({ ...a, cool_days: Number(e.target.value) }))}>
                  {[...new Set([30, 60, 90, 180, Number(acts.cool_days)])].sort((a, b) => a - b).map((d) => (
                    <option key={d} value={d}>{tr("{d} 天", { d })}</option>
                  ))}
                </select>
              </label>
            )}
          </fieldset>
          <label className="field">
            <span>{tr("你的偏好（管家必须遵守）")}</span>
            <textarea rows={3} value={prefs} onChange={(e) => setPrefs(e.target.value)} placeholder={tr("例如：标题用中文，“日期 主题”格式；不要动“合同”开头的会话。")} />
          </label>
        </details>
        {error && <div className="error-text small">{error}</div>}
        <div className="row">
          <button className="btn primary small" disabled={busy || !!rule.trim()} onClick={() => save(false)}>
            {busy ? tr("保存中…") : s.paused ? tr("保存并启用") : tr("保存")}
          </button>
          {!s.paused && (
            <button className="btn small" disabled={busy || !!rule.trim()} onClick={() => save(true)}>{tr("暂停")}</button>
          )}
          {s.paused && (
            <button className="btn small" disabled={busy || !!rule.trim()} onClick={() => save(true)}>{tr("只保存")}</button>
          )}
        </div>
      </div>
    </details>
  );
}

function Memory({ notes, onChanged }: { notes: Note[]; onChanged: () => void }) {
  const [editing, setEditing] = useState<{ id: string; text: string; rev: number; kind: string; basis: string } | null>(null);
  const [history, setHistory] = useState<{ id: string; revs: { revision: number; text: string; changed_at: string; changed_by: { kind: string; token_name?: string } }[] } | null>(null);
  const [error, setError] = useState("");
  async function save(n: Note, archived = false) {
    setError("");
    try {
      await api("PUT", `/api/steward/memory/${n.note_id}`, {
        text: editing?.id === n.note_id ? editing.text : n.text,
        kind: editing?.id === n.note_id ? editing.kind : n.kind,
        basis: editing?.id === n.note_id ? editing.basis : n.basis,
        expected_revision: n.revision,
        archived,
      });
      setEditing(null);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const by = (u: { kind: string; token_name?: string }) => (u.kind === "user" ? tr("你") : u.kind === "system" ? tr("系统") : u.token_name ?? tr("管家"));
  return (
    <section aria-label={tr("管家记忆")}>
      <h4 className="settings-group-title">
        <span>{tr("管家记忆（{n}）", { n: notes.length })}</span>
        <HelpLink topic="steward" anchor="memory" label={tr("管家记忆说明")} />
      </h4>
      {notes.length > 0 && <p className="settings-block-note">{tr("删除引用的来源会一并清除相应笔记的内容。")}</p>}
      <div className="settings-group">
        {notes.length === 0 && (
          <div className="settings-row">
            <span className="muted small">{tr("还没有笔记。")}</span>
          </div>
        )}
        {notes.map((n) => (
          <div key={n.note_id} className="steward-note">
            <div className="small muted tabular">
              {KIND[n.kind] ?? n.kind} · {BASIS[n.basis] ?? n.basis} · {by(n.updated_by)} · {formatDateTime(n.updated_at)}
              {n.source_refs.length > 0 && tr(" · 来源 {n}", { n: n.source_refs.length })}
            </div>
            {editing?.id === n.note_id ? (
              <>
                <textarea rows={3} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} aria-label={tr("更正笔记")} />
                <div className="row">
                  <button className="btn small primary" onClick={() => save(n)}>{tr("保存更正")}</button>
                  <button className="btn small" onClick={() => setEditing(null)}>{tr("取消")}</button>
                </div>
              </>
            ) : (
              <Clamp text={n.text} lines={3} />
            )}
            {editing?.id !== n.note_id && (
              <div className="row small">
                <button className="link-btn small" onClick={() => setEditing({ id: n.note_id, text: n.text, rev: n.revision, kind: n.kind, basis: "user" })}>{tr("更正")}</button>
                <button className="link-btn small" onClick={() => save(n, true)}>{tr("归档")}</button>
                <button
                  className="link-btn small"
                  onClick={() =>
                    history?.id === n.note_id
                      ? setHistory(null)
                      : api<{ revisions: { revision: number; text: string; changed_at: string; changed_by: { kind: string; token_name?: string } }[] }>("GET", `/api/steward/memory/${n.note_id}/revisions`).then((r) => setHistory({ id: n.note_id, revs: r.revisions }))
                  }
                >{tr("历史")}</button>
              </div>
            )}
            {history?.id === n.note_id && (
              <div className="steward-history small">
                {history.revs.length === 0 && <div className="muted">{tr("没有可显示的历史。")}</div>}
                {history.revs.map((r) => (
                  <div key={r.revision}>
                    <span className="muted">{tr("第 {revision} 次 · {v} · {v2}：", { revision: r.revision, v: by(r.changed_by), v2: formatDateTime(r.changed_at) })}</span>
                    {r.text}
                  </div>
                ))}
              </div>
            )}
            {n.source_refs.some((r) => r.unavailable) && <div className="muted small">{tr("部分来源已删除。")}</div>}
          </div>
        ))}
      </div>
      {error && <div className="error-text small">{error}</div>}
    </section>
  );
}
