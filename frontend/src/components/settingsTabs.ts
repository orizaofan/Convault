import { localized, tk } from "../i18n";

export const ADMIN_ONLY_TABS = new Set(["users", "staging", "im", "status"]);
export const SPACE_TABS = new Set(["space", "tokens", "steward", "traces", "appearance"]);

/** In menu order. A tab has this one name on every device. */
export const SETTINGS_TABS: [string, string][] = localized([
  ["account", tk("账户")],
  ["space", tk("空间成员")],
  ["appearance", tk("外观与角色")],
  ["organizations", tk("工作组织")],
  ["agents", tk("我的智能体")],
  ["tokens", tk("智能体访问令牌")],
  ["steward", tk("管家")],
  ["traces", tk("调用追踪")],
  ["users", tk("用户管理")],
  ["staging", tk("导出暂存")],
  ["im", tk("IM 接入")],
  ["status", tk("系统状态")],
]);

const AGENT_TABS = new Set(["agents", "tokens", "steward", "traces"]);

export function settingsTabGroup(tab: string): "own" | "agent" | "admin" {
  return ADMIN_ONLY_TABS.has(tab) ? "admin" : AGENT_TABS.has(tab) ? "agent" : "own";
}
