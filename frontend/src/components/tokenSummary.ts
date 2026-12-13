import type { ApiToken, Permission } from "../api";
import { localized, tk, tr } from "../i18n";
import { ago, presenceText } from "./Agent";

export const READ_ONLY: Permission[] = ["read", "export"];
export const RECORDER: Permission[] = ["read", "export", "create_conversations", "append_messages", "upload_attachments"];
const INTAKE: Permission[] = [...RECORDER, "manage_work"];
export const EXECUTOR: Permission[] = ["read", "append_messages", "upload_attachments", "execute_work"];
export const PRESETS: [string, Permission[], string][] = localized([
  [tk("只读 / 导出"), READ_ONLY, tk("只能读取所选会话的消息和文件，并生成导出。不能写入任何内容。")],
  [tk("记录员（Recorder）"), RECORDER, tk("另外可以新建会话、追加笔记和上传原始文件；不能修改或删除已有内容。")],
  [tk("接收端（记录 + 管理任务）"), INTAKE, tk("记录员的全部能力，另外可以在可访问的会话中创建和管理任务，并把任务交给执行端。")],
  [tk("执行端"), EXECUTOR, tk("可以被指派任务、领取、报告进度、提问和提交结果；被指派时获得任务所在的会话。")],
]);
export const samePermissions = (a: Iterable<string>, b: Iterable<string>) => [...a].sort().join() === [...b].sort().join();

const tokenState = (t: ApiToken) =>
  t.active ? tr("有效") : t.revoked_at || t.organization_agent ? tr("已吊销") : tr("已过期");

/** What the token can do and reach, in a few words for the list row. */
export function roleSummary(t: ApiToken): string {
  const preset = PRESETS.find(([, set]) => samePermissions(t.permissions, set));
  const role = t.invitation_id ? tr("受邀参与者") : preset ? preset[0].replace(/（.*）/, "").replace(/ \(.*\)$/, "") : tr("自定义权限");
  return tr("{role} · {v}", { role, v: t.space_wide ? tr("当前空间的全部会话（包括以后新建的）") : t.all_conversations ? tr("全部会话，私密的除外（旧版令牌）") : t.all_but_private ? tr("全部会话，私密的除外") : tr("{n} 个会话", { n: t.conversations.length }) });
}

/** Observed activity, from recorded facts only: a live attempt, the last executor check-in, or (for a
 *  token that does not execute work) its last request. Nothing here is inferred from names or presets. */
export function activity(t: ApiToken): string {
  if (!t.active) return tokenState(t);
  const r = t.running;
  if (r?.steward) return r.work ? tr("正在整理，并在执行 {work} 个任务", { work: r.work }) : tr("正在整理");
  if (r?.work) return tr("正在执行 {work} 个任务", { work: r.work });
  if (t.webhook?.configured && !t.last_check_in_at) {
    return t.webhook.last_error ? tr("Webhook 唤醒异常") : tr("Webhook 唤醒已启用");
  }
  if (t.permissions.includes("execute_work") || t.last_check_in_at) return presenceText(undefined, t.last_check_in_at);
  if (!t.last_used_at) return tr("还没有使用过");
  const when = ago(t.last_used_at);
  return when === tr("刚刚") ? tr("刚刚有请求") : tr("最近请求在 {when}", { when });
}
