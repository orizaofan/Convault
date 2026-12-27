import { ReactNode, useState } from "react";
import { RiskSignal, spaceHash, ToolTraceItem } from "../api";
import { formatDate } from "../format";
import Icon from "./Icon";
import { RiskSignalList } from "./RiskSignals";
import { tr } from "../i18n";
import "./Traces.css";

const pad = (n: number) => String(n).padStart(2, "0");

export function formatTraceTime(iso: string, withDate = false): string {
  const d = new Date(Date.parse(iso));
  if (!Number.isFinite(d.getTime())) return "—";
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (!withDate) return hms;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) {
    const secs = ms / 1000;
    return `${secs.toFixed(1).replace(/\.0$/, "")} s`;
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 3600) {
    const a = Math.floor(totalSec / 60);
    const b = totalSec % 60;
    return b ? tr("{a} 分 {b} 秒", { a, b }) : tr("{a} 分钟", { a });
  }
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 1440) {
    const a = Math.floor(totalMin / 60);
    const b = totalMin % 60;
    return b ? tr("{a} 小时 {b} 分", { a, b }) : tr("{a} 小时", { a });
  }
  const totalHours = Math.round(totalMin / 60);
  const a = Math.floor(totalHours / 24);
  const b = totalHours % 24;
  return b ? tr("{a} 天 {b} 小时", { a, b }) : tr("{a} 天", { a });
}

function toolNameParts(name: string) {
  return name.split("_").map((part, i) => i ? <span key={i}>_<wbr />{part}</span> : part);
}

export function toolLabel(toolName: string): string | null {
  switch (toolName) {
    case "webhook:work_assigned":
    case "webhook_wake:work_assigned":
      return tr("唤醒派单");
    case "webhook:work_answered":
    case "webhook_wake:work_answered":
      return tr("唤醒回答");
    case "webhook:steward_requested":
    case "webhook_wake:steward_requested":
      return tr("唤醒管家");
    case "webhook:test":
    case "webhook_wake:test":
      return tr("测试唤醒");
    case "webhook:manual":
    case "webhook_wake:manual":
      return tr("手动唤醒");
    case "claim_work_item": return tr("领取任务");
    case "get_work_item": return tr("查看任务");
    case "find_work_items": return tr("查找任务");
    case "assess_work_item": return tr("评估任务");
    case "decline_work_item": return tr("退回任务");
    case "report_work_progress": return tr("上报进度");
    case "request_user_input": return tr("向用户提问");
    case "submit_work_result": return tr("提交结果");
    case "create_work_item": return tr("创建任务");
    case "list_my_work": return tr("检查待办");
    case "report_executor_status": return tr("执行端签到");
    case "sync_conversation": return tr("同步会话");
    case "get_messages": return tr("读取消息");
    case "append_message": return tr("写入消息");
    case "list_conversations": return tr("列出会话");
    case "get_conversation": return tr("查看会话");
    case "create_conversation": return tr("新建会话");
    case "list_files": return tr("列出文件");
    case "list_agent_inbox": return tr("查看智能体收件箱");
    case "acknowledge_agent_inbox": return tr("确认收件");
    case "read_attachment": return tr("读取附件");
    case "store_text_file": return tr("保存文本文件");
    case "request_work": return tr("请求协作");
    case "get_attachment": return tr("获取附件");
    case "get_file_download_url": return tr("获取文件");
    case "prepare_conversation_export": return tr("准备导出");
    case "get_export_status": return tr("检查导出");
    case "begin_attachment_upload": return tr("开始上传");
    case "complete_attachment_upload": return tr("完成上传");
    case "cancel_attachment_upload": return tr("取消上传");
    case "renew_upload_capability": return tr("续期上传");
    case "start_file_transfer":
    case "continue_file_transfer":
    case "get_file_transfer":
      return tr("文件传输");
    case "accept_invitation": return tr("接受邀请");
    case "search_messages": return tr("搜索消息");
    case "search_content": return tr("搜索文档");
    case "steward_review_correction": return tr("管家核对");
    case "steward_summarize_message": return tr("总结消息");
    case "steward_update_conversation": return tr("更新会话");
    case "steward_request_indexing": return tr("触发索引");
    case "steward_cool_conversation": return tr("冷却归档");
    case "steward_propose": return tr("提交建议");
    case "steward_write_memory": return tr("写入记忆");
    case "claim_steward_run": return tr("开始巡检");
    case "finish_steward_run": return tr("完成巡检");
    case "write_handoff_note": return tr("写入交接");
    case "inbound_safety_reminder": return tr("入站安全提醒");
    default: return null;
  }
}

/** Protocol words in the reader's language. An empty string says nothing the row does not already show. */
function word(value: string): string {
  switch (value) {
    case "ok":
    case "error":
    case "completed":
    case "failed":
      return "";
    case "pending": return tr("待领取");
    case "running":
    case "in_progress": return tr("进行中");
    case "waiting_for_user": return tr("等你回答");
    case "cancelled": return tr("已取消");
    case "warn": return tr("需要留意");
    case "progress": return tr("进展");
    case "result": return tr("结果");
    default: return value;
  }
}

/** Why a call failed, in words, when the server could classify it. */
function failure(item: ToolTraceItem): string {
  if (/\bvalidation errors? for\b/i.test(item.error_message ?? "")) {
    return /\bField required\b/i.test(item.error_message ?? "") ? tr("失败 · 缺少必填参数") : tr("失败 · 参数格式有误");
  }
  const code = item.error_code || "error";
  switch (code) {
    case "error":
    case "agent_step":
      return tr("失败");
    case "permission": return tr("失败 · 没有权限");
    case "not_found": return tr("失败 · 找不到内容");
    case "limit": return tr("失败 · 超出限制");
    case "conflict": return tr("失败 · 内容已变化");
    case "network": return tr("失败 · 网络不通");
    default: return `${tr("失败")} · ${code.replace(/^http_/, "HTTP ")}`;
  }
}

/** What an agent wrote about its own step: a sentence, so it gets its own line. */
function stepNote(s: Record<string, unknown> | null | undefined): string | null {
  return [s?.detail, s?.step_detail].find((v): v is string => typeof v === "string" && v !== "") ?? null;
}

/** Short facts about a call, joined into one line. */
export function summaryFacts(s: Record<string, unknown> | null | undefined): string[] {
  if (!s) return [];
  const out: string[] = [];
  if (typeof s.status === "number" && s.status > 0) out.push(`HTTP ${s.status}`);
  else if (typeof s.http_status === "number" && s.http_status > 0) out.push(`HTTP ${s.http_status}`);
  if (typeof s.coalesced_count === "number" && s.coalesced_count > 1) {
    out.push(tr("合并 {n} 次", { n: s.coalesced_count }));
  }
  if (typeof s.step_status === "string" && s.step_status) out.push(word(s.step_status));
  if (typeof s.kind === "string" && s.kind) out.push(word(s.kind));
  if (typeof s.outcome === "string" && s.outcome) out.push(word(s.outcome));
  else if (typeof s.status === "string" && s.status) out.push(word(s.status));
  if (typeof s.filename === "string" && s.filename) out.push(s.filename);
  const chars =
    typeof s.text_chars === "number"
      ? s.text_chars
      : typeof s.summary_chars === "number"
        ? s.summary_chars
        : typeof s.note_chars === "number"
          ? s.note_chars
          : 0;
  if (chars > 0) out.push(tr("{n} 字", { n: chars }));
  const files =
    typeof s.files === "number"
      ? s.files
      : typeof s.file_count === "number"
        ? s.file_count
        : typeof s.attachment_count === "number"
          ? s.attachment_count
          : 0;
  if (files > 0) out.push(tr("{n} 个文件", { n: files }));
  const items =
    typeof s.returned === "number"
      ? s.returned
      : typeof s.result_count === "number"
        ? s.result_count
        : typeof s.items_count === "number"
          ? s.items_count
          : null;
  if (items !== null && items >= 0) out.push(tr("{n} 条", { n: items }));
  const seq = typeof s.seq === "number" ? s.seq : typeof s.message_seq === "number" ? s.message_seq : null;
  if (seq !== null && seq > 0) out.push(`#${seq}`);
  if (Array.isArray(s.risk_signals) && s.risk_signals.length > 0) {
    out.push(tr("安全提醒 {n} 项", { n: s.risk_signals.length }));
  }
  return out.filter(Boolean);
}

function sourceLabel(source: string): string {
  if (source === "webhook") return tr("Convault 发出的唤醒");
  if (source === "agent") return tr("智能体自己记录的步骤");
  return tr("智能体的 MCP 调用");
}

function formatSummaryValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function TraceDetailPanel({
  item,
  offsetMs,
}: {
  item: ToolTraceItem;
  offsetMs?: number;
}) {
  const dur = formatDuration(item.duration_ms);
  const rawSignals = item.summary?.risk_signals;
  const riskSignals = Array.isArray(rawSignals) ? (rawSignals as RiskSignal[]) : [];
  const summaryEntries = Object.entries(item.summary || {}).filter(
    ([k, v]) => k !== "risk_signals" && v !== null && v !== undefined && v !== "",
  );
  return (
    <dl className="trace-detail">
      <div className="trace-detail-row">
        <dt>{tr("时间")}</dt>
        <dd>
          {formatTraceTime(item.created_at, true)}
          {" "}{!!offsetMs && <span className="muted">{tr("开始后 {v}", { v: formatDuration(offsetMs) })}</span>}
        </dd>
      </div>
      {item.token_name && (
        <div className="trace-detail-row">
          <dt>{tr("智能体")}</dt>
          <dd>{item.token_name}</dd>
        </div>
      )}
      <div className="trace-detail-row">
        <dt>{tr("来源")}</dt>
        <dd>{sourceLabel(item.source)}</dd>
      </div>
      {dur && (
        <div className="trace-detail-row">
          <dt>{tr("耗时")}</dt>
          <dd>{dur}</dd>
        </div>
      )}
      <div className="trace-detail-row">
        <dt>{tr("工具")}</dt>
        <dd className="mono trace-tool">{toolNameParts(item.tool_name)}</dd>
      </div>
      {!item.ok && item.error_message && (
        <div className="trace-detail-row">
          <dt>{tr("错误详情")}</dt>
          <dd className="mono">{item.error_message}</dd>
        </div>
      )}
      {item.run_id && (
        <div className="trace-detail-row">
          <dt>run_id</dt>
          <dd className="mono">{item.run_id}</dd>
        </div>
      )}
      {item.message_id && (
        <div className="trace-detail-row">
          <dt>message_id</dt>
          <dd className="mono">{item.message_id}</dd>
        </div>
      )}
      {riskSignals.length > 0 && (
        <div className="trace-detail-row">
          <dt>{tr("安全提醒")}</dt>
          <dd>
            <RiskSignalList signals={riskSignals} />
          </dd>
        </div>
      )}
      {summaryEntries.map(([k, v]) => (
        <div key={k} className="trace-detail-row">
          <dt className="mono">{k}</dt>
          <dd className="mono">{formatSummaryValue(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One call as two lines: what happened and how long it took, then who, which tool and the numbers. */
export function TraceStep({
  item,
  className,
  open,
  onToggle,
  time,
  actor,
  share = 0,
  chart,
  children,
}: {
  item: ToolTraceItem;
  className: string;
  open: boolean;
  onToggle: () => void;
  time?: string;
  actor?: string | null;
  /** This call's part of the longest one, 0 to 100. */
  share?: number;
  /** Where the call sits on a shared time axis, beside the text. */
  chart?: ReactNode;
  children?: ReactNode;
}) {
  const label = toolLabel(item.tool_name);
  const end = (
    <>
      <span className="trace-dur">{formatDuration(item.duration_ms) || (time === undefined ? formatTraceTime(item.created_at) : "")}</span>
      <Icon name="chevron" size={13} className="trace-chev" />
    </>
  );
  const note = item.ok ? stepNote(item.summary) : null;
  const facts = [time, actor, label && <code className="trace-tool">{toolNameParts(item.tool_name)}</code>, ...summaryFacts(item.summary)].filter(Boolean);
  return (
    <div className={`trace-row ${item.ok ? "" : "trace-err"} ${open ? "open" : ""}`}>
      <div
        className={`trace-line ${className}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onToggle())}
      >
        <span className={`wf-dot wf-dot-${item.ok ? item.source : "err"}`} aria-hidden="true" />
        <div className="trace-body">
          <div className="trace-top">
            <span className="trace-name">
              {label ? <span className="wf-action">{label}</span> : <span className="wf-action trace-tool">{toolNameParts(item.tool_name)}</span>}
              {!item.ok && <span className="tag err">{failure(item)}</span>}
            </span>
            {share > 0 && (
              <span className="trace-mini-track" aria-hidden="true">
                <span className={`trace-mini-bar wf-bar-${item.ok ? item.source : "err"}`} style={{ width: `${share}%` }} />
              </span>
            )}
            {chart === undefined && end}
          </div>
          {facts.length > 0 && (
            <div className="trace-facts">
              {facts.map((fact, i) => <span key={i} className="trace-fact">{fact}</span>)}
            </div>
          )}
          {note && <div className="trace-note">{note}</div>}
          {!item.ok && item.error_message && item.error_message.length <= 96 &&
            !/\n|validation errors? for|Error executing tool|https?:\/\//i.test(item.error_message) &&
            <div className="trace-error-msg">{item.error_message}</div>}
        </div>
        {chart !== undefined && <>{chart}<span className="trace-end">{end}</span></>}
      </div>
      {open && children}
    </div>
  );
}

function TraceRow({ item, maxDurationMs }: { item: ToolTraceItem; maxDurationMs: number }) {
  const [open, setOpen] = useState(false);
  const share = maxDurationMs > 0 && item.duration_ms ? Math.max(4, Math.min(100, (item.duration_ms / maxDurationMs) * 100)) : 0;
  return (
    <TraceStep item={item} className="trace-main" open={open} onToggle={() => setOpen(!open)}
      time={formatTraceTime(item.created_at)} actor={item.token_name ?? item.token_id} share={share}>
      <TraceDetailPanel item={item} />
    </TraceStep>
  );
}

/** Calls in the order they came, with the task or conversation named once above each run of calls about it. */
export default function TraceTimeline({ items }: { items: ToolTraceItem[] }) {
  const maxDur = items.reduce((m, x) => Math.max(m, x.duration_ms ?? 0), 0);
  const runs: { key: string; day: string; items: ToolTraceItem[] }[] = [];
  for (const item of items) {
    const day = Number.isFinite(Date.parse(item.created_at)) ? formatDate(item.created_at) : "";
    const key = `${day}|${item.work_item_id ?? item.conversation_id ?? ""}`;
    const last = runs[runs.length - 1];
    if (last?.key === key) last.items.push(item);
    else runs.push({ key, day, items: [item] });
  }
  return (
    <div className="trace-list traces-global">
      {runs.map((run) => {
        const about = run.items[0];
        return (
          <section key={run.items[0].id} className="trace-run">
            <header className="trace-run-head">
              {about.work_item_id && about.conversation_id ? (
                <a className="link" href={spaceHash(`#/c/${about.conversation_id}/w/${about.work_item_id}`)}>
                  {about.work_title || about.work_item_id}
                </a>
              ) : about.conversation_id ? (
                <a className="link" href={spaceHash(`#/c/${about.conversation_id}`)}>
                  {about.conversation_title || about.conversation_id}
                </a>
              ) : <span>{about.work_title || about.work_item_id || tr("其他调用")}</span>}
              <span className="muted">{run.day}</span>
            </header>
            <div className="trace-rows">
              {run.items.map((item) => <TraceRow key={item.id} item={item} maxDurationMs={maxDur} />)}
            </div>
          </section>
        );
      })}
    </div>
  );
}
