import type { AgentDispatchMode, RiskRuleDescriptor, RiskSeverity, RiskSignal } from "../api";
import { localized, localizeServerText, tk, tr } from "../i18n";
import Icon from "./Icon";

export const DISPATCH_MODE_OPTIONS: AgentDispatchMode[] = [
  "open",
  "confirm_high_risk",
  "confirm_others",
  "discuss_only",
];

/** What "join a space" offers first: other members' tasks wait for the agent's owner. An agent already in a
 *  space keeps its mode, and one without a stored mode still counts as "open". */
export const DEFAULT_JOIN_MODE: AgentDispatchMode = "confirm_others";

export const DISPATCH_MODE_LABEL: Record<AgentDispatchMode, string> = localized({
  open: tk("自由接单（仅安全提醒）"),
  confirm_high_risk: tk("命中风险提醒时需我放行"),
  confirm_others: tk("他人指派需我放行"),
  discuss_only: tk("仅参与讨论（不接任务）"),
});

export const DISPATCH_MODE_SHORT: Record<AgentDispatchMode, string> = localized({
  open: tk("自由接单"),
  confirm_high_risk: tk("风险提醒需持有者放行"),
  confirm_others: tk("他人指派需持有者放行"),
  discuss_only: tk("仅参与讨论"),
});

const SEVERITY_LABEL: Record<RiskSeverity, string> = localized({
  high: tk("高关注"),
  warn: tk("注意"),
  info: tk("提示"),
});

const BUILTIN_RULE_SUMMARY: Record<string, string> = localized({
  sensitive_local_path: tk("指令或引用提及本机敏感路径或凭据环境变量"),
  remote_pipe_or_tunnel: tk("包含远程脚本直传 Shell 或内网隧道指令特征"),
  internal_network_target: tk("提及本机回环、局域网或云元数据地址"),
  executable_or_macro_file: tk("关联材料包含可执行脚本、二进制或带宏文档"),
  untrusted_external_provenance: tk("引用了外部网页剪藏、IM 同步或转发材料（注意提示词注入边界）"),
  outbound_secret_material: tk("回传内容或产出文件名疑似包含私钥或第三方密钥格式"),
});

export function riskSignalSummary(sig: Pick<RiskSignal | RiskRuleDescriptor, "code" | "summary">): string {
  if (sig.code !== "agent_reported_warning" && BUILTIN_RULE_SUMMARY[sig.code]) {
    return BUILTIN_RULE_SUMMARY[sig.code];
  }
  return localizeServerText(sig.summary || sig.code);
}

export function severityTagClass(severity: RiskSeverity): string {
  if (severity === "high") return "tag err";
  if (severity === "warn") return "tag warn";
  return "tag";
}

export function highestRiskSeverity(signals: RiskSignal[] | undefined | null): RiskSeverity | null {
  if (!signals || signals.length === 0) return null;
  if (signals.some((s) => s.severity === "high")) return "high";
  if (signals.some((s) => s.severity === "warn")) return "warn";
  return "info";
}

export function RiskSignalList({ signals }: { signals: RiskSignal[] }) {
  return (
    <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
      {signals.map((s, idx) => (
        <li key={`${s.code}:${s.direction}:${idx}`} className="small" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <span className={severityTagClass(s.severity)}>{SEVERITY_LABEL[s.severity] ?? s.severity}</span>
          <span className="muted">
            {s.direction === "outbound" ? tr("出站回传") : tr("入站任务")}
          </span>
          <span>{riskSignalSummary(s)}</span>
          {s.matches && s.matches.length > 0 && (
            <span className="muted" style={{ display: "inline-flex", flexWrap: "wrap", gap: 4 }}>
              {s.matches.map((m, i) => (
                <code key={`${m}:${i}`} style={{ fontSize: "0.92em" }}>
                  {m}
                </code>
              ))}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function RiskSignalCallout({
  signals,
  compact = false,
  defaultOpen = false,
}: {
  signals?: RiskSignal[] | null;
  compact?: boolean;
  defaultOpen?: boolean;
}) {
  if (!signals || signals.length === 0) return null;
  const top = highestRiskSeverity(signals);
  return (
    <details className="msg-details" open={defaultOpen || (!compact && top === "high")}>
      <summary style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
        <Icon name="alert" size={14} />
        <span>
          {compact
            ? tr("安全提醒（{count} 项）", { count: signals.length })
            : tr("安全提醒（{count} 项 · 不限制本地 Bot 能力）", { count: signals.length })}
        </span>
      </summary>
      <p className="muted small" style={{ margin: "6px 0 4px" }}>
        {tr("以下为基于规则的确定性提醒，不会拦截消息或削弱本地执行端能力；涉及共享智能体或外部资料时请核对意图。")}
      </p>
      <RiskSignalList signals={signals} />
    </details>
  );
}
