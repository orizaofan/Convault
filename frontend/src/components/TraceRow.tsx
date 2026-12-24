import { useState } from "react";
import { RiskSignal, spaceHash, ToolTraceItem } from "../api";
import { AgentAvatar } from "./Agent";
import { RiskSignalList } from "./RiskSignals";
import { tr } from "../i18n";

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
    return `${secs.toFixed(secs >= 10 ? 1 : 2).replace(/\.00$/, "")} s`;
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 1440) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const totalHours = Math.round(totalMin / 60);
  const d = Math.floor(totalHours / 24);
  const h = totalHours % 24;
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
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

export function summaryChips(s: Record<string, unknown> | null | undefined): string[] {
  if (!s) return [];
  const out: string[] = [];
  if (typeof s.status === "number" && s.status > 0) out.push(`HTTP ${s.status}`);
  else if (typeof s.http_status === "number" && s.http_status > 0) out.push(`HTTP ${s.http_status}`);
  if (typeof s.coalesced_count === "number" && s.coalesced_count > 1) {
    out.push(tr("合并 {n} 次", { n: s.coalesced_count }));
  }
  if (typeof s.step_status === "string" && s.step_status) out.push(s.step_status);
  const detail =
    typeof s.detail === "string" && s.detail
      ? s.detail
      : typeof s.step_detail === "string" && s.step_detail
        ? s.step_detail
        : null;
  if (detail) out.push(detail);
  if (typeof s.kind === "string" && s.kind) out.push(s.kind);
  if (typeof s.outcome === "string" && s.outcome) out.push(s.outcome);
  else if (typeof s.status === "string" && s.status) out.push(s.status);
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
  return out;
}

export const SOURCE_LABEL: Record<string, string> = {
  mcp: "MCP",
  webhook: "Webhook",
  agent: "Agent",
};

export function sourceDirLabel(source: string): string {
  if (source === "webhook") return "Convault →";
  if (source === "agent") return tr("内部步骤");
  return "→ MCP";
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
    <dl className="trace-detail trace-detail-grid small">
      <div className="trace-detail-row">
        <dt>{tr("时间")}</dt>
        <dd className="mono">
          {formatTraceTime(item.created_at, true)}
          {offsetMs !== undefined ? ` (+${formatDuration(offsetMs)})` : ""}
        </dd>
      </div>
      <div className="trace-detail-row">
        <dt>{tr("通道")}</dt>
        <dd>
          {sourceDirLabel(item.source)}
          {item.token_name ? ` · ${item.token_name}` : ""}
          {dur ? ` · ${dur}` : ""}
        </dd>
      </div>
      <div className="trace-detail-row">
        <dt>{tr("工具")}</dt>
        <dd className="mono">{item.tool_name}</dd>
      </div>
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

export default function TraceRow({
  item,
  showContext = false,
  maxDurationMs = 0,
}: {
  item: ToolTraceItem;
  showContext?: boolean;
  maxDurationMs?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const chips = summaryChips(item.summary);
  const dur = formatDuration(item.duration_ms);
  const label = toolLabel(item.tool_name);
  const barPct =
    maxDurationMs > 0 && item.duration_ms != null && item.duration_ms > 0
      ? Math.max(4, Math.min(100, (item.duration_ms / maxDurationMs) * 100))
      : 0;

  return (
    <div className={`trace-row ${item.ok ? "" : "trace-err"} ${expanded ? "trace-expanded" : ""}`}>
      <div
        className="trace-main"
        onClick={() => setExpanded((v) => !v)}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setExpanded((v) => !v))}
      >
        <span className={`wf-dot wf-dot-${item.ok ? item.source : "err"}`} aria-hidden="true" />
        <span className="trace-time mono muted">{formatTraceTime(item.created_at, showContext)}</span>
        {showContext && item.token_id && (
          <span className="trace-agent-pill">
            <AgentAvatar seed={item.token_id} size={18} />
            <span className="trace-agent-name">{item.token_name ?? item.token_id}</span>
          </span>
        )}
        <span className={`tag trace-src trace-src-${item.source}`}>{SOURCE_LABEL[item.source] ?? item.source}</span>
        {label && <span className="trace-action-label">{label}</span>}
        <code className="trace-tool">{item.tool_name}</code>
        {!item.ok && (
          <span className="tag err">
            {item.error_code ? `${tr("失败")} · ${item.error_code}` : tr("失败")}
          </span>
        )}
        {dur && (
          <span className="trace-dur-wrap">
            {barPct > 0 && (
              <span className="trace-mini-track" aria-hidden="true">
                <span className={`trace-mini-bar wf-bar-${item.ok ? item.source : "err"}`} style={{ width: `${barPct}%` }} />
              </span>
            )}
            <span className="trace-dur mono muted">{dur}</span>
          </span>
        )}
      </div>
      {chips.length > 0 && (
        <div className="trace-chips">
          {chips.map((c, i) => (
            <span key={i} className="trace-chip">{c}</span>
          ))}
        </div>
      )}
      {!item.ok && item.error_message && (
        <div className="trace-error-msg small">{item.error_message}</div>
      )}
      {showContext && (item.conversation_id || item.work_item_id) && (
        <div className="trace-ctx muted small">
          {item.conversation_id && (
            <a className="link" href={spaceHash(`#/c/${item.conversation_id}`)}>
              {item.conversation_title || item.conversation_id}
            </a>
          )}
          {item.conversation_id && item.work_item_id && (
            <a className="link" href={spaceHash(`#/c/${item.conversation_id}/w/${item.work_item_id}`)}>
              {tr("任务：{title}", { title: item.work_title || item.work_item_id })}
            </a>
          )}
        </div>
      )}
      {expanded && <TraceDetailPanel item={item} />}
    </div>
  );
}
