import { localized, tk } from "../i18n";

export const ADMIN_ONLY_TABS = new Set(["users", "staging", "im", "status"]);
export const SPACE_TABS = new Set(["space", "tokens", "steward", "traces", "appearance"]);

export const SETTINGS_TABS: [string, string][] = localized([
  ["agents", tk("我的智能体")],
  ["organizations", tk("工作组织")],
  ["space", tk("空间成员")],
  ["tokens", tk("智能体访问令牌")],
  ["appearance", tk("外观与角色")],
  ["steward", tk("管家")],
  ["users", tk("用户管理")],
  ["staging", tk("导出暂存")],
  ["im", tk("IM 接入")],
  ["traces", tk("调用追踪")],
  ["status", tk("系统状态")],
  ["account", tk("账户")],
]);
