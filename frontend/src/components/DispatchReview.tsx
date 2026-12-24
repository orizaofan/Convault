import { getActiveSpaceId, type Executor } from "../api";
import { tr } from "../i18n";
import type { WorkDraft } from "../newWorkDraft";
import { coordinatorFor } from "../collaboration";

export function dispatchScope(agents: Executor[], isPrivate: boolean) {
  if (getActiveSpaceId()) {
    return tr("空间成员和有权限的智能体可读全部消息和附件，派单不改变权限。");
  }
  const added = agents.filter(a => !a.has_access).map(a => a.name);
  if (!added.length) return tr("沿用会话权限，执行者可读全部消息和附件。");
  const names = added.join(tr("、"));
  return isPrivate ? tr("需授权「{names}」读取整个私密会话和附件。", { names })
    : tr("将授权「{names}」读取整个会话和附件。", { names });
}

export default function DispatchReview({ draft, agents, isPrivate, reviewer }: {
  draft: WorkDraft; agents: Executor[]; isPrivate: boolean; reviewer?: string;
}) {
  const plan = draft.collaboration;
  const ids = draft.executors ?? [];
  const coordinator = plan && coordinatorFor(ids, plan);
  const leader = agents.find(a => a.token_id === coordinator);
  const files = draft.materials.reduce((sum, m) => sum + m.attachments, draft.uploadKeys?.length ?? 0);
  if (!agents.length) return null;
  return (
    <section className="dispatch-review" aria-label={tr("派单核对")}>
      <dl>
        <dt>{tr("执行者")}</dt>
        <dd>{agents.map(a => a.name).join(tr("、"))}</dd>
        {leader && <>
          <dt>{tr("汇总")}</dt><dd>{leader.name}</dd>
          <dt>{tr("确认人")}</dt><dd>{reviewer ?? tr("由我确认")}</dd>
        </>}
        <dt>{tr("资料")}</dt>
        <dd>{draft.materials.length ? draft.materials.map(m => "#" + m.seq + (m.id.startsWith("att_") ? " · " + m.id.slice(-6) : "")).join(tr("、")) : files ? tr("附件") : tr("未选择资料")}
          {files > 0 && tr("· {n} 个文件", { n: files })}</dd>
      </dl>
      <p>{dispatchScope(agents, isPrivate)}</p>
    </section>
  );
}
