import { Profile } from "./AgentProfile";
import { ChangeLook } from "../characters/AgentChoice";
import { canAssign } from "../recommendTeam";
import { DISPATCH_MODE_SHORT } from "./RiskSignals";
import { useEffect, useState } from "react";
import { api, getActiveSpaceId, Executor, ExecutorStatusInfo, Presence, spaceHash } from "../api";
import type { TopologyBranch, WorkSummary } from "../api";
import { useCues } from "../characters/PlushMotion";
import { withCue } from "../characters/motion";
import { Character, hash, memberLooks, useAppearance, type Action, type MotionState } from "../characters/Character";
import type { Finish } from "../characters/ensemble";
import { tr, tk, localized } from "../i18n";

// A companion indicates appearance and task state only. Identity and permissions stay with the token.

/** One agent's companion. `live` follows a task; `ambient` gives historical messages idle eyes only. */
export function AgentAvatar({ seed, size = 28, live = false, ambient = false, state = "idle", priority = 0 }: { seed: string; size?: number; live?: boolean; ambient?: boolean; state?: MotionState; priority?: number }) {
  return <Character who={{ kind: "agent", id: seed }} size={size} live={live} ambient={ambient} state={state} priority={priority} />;
}

export function TaskAvatar({ work, size, boost = 0 }: { work: WorkSummary | TopologyBranch; size: number; boost?: number }) {
  const cue = useCues().get(work.work_item_id);
  if (!work.executor) return null;
  const motion = withCue(work, cue);
  return <Character who={{ kind: "agent", id: work.executor.token_id }} size={size}
    {...motion} priority={motion.priority + boost} />;
}

/** Keep the same faces as people report or finish. Only the foreground avatar
 *  plays the conversation cue, so a group still uses one animation slot. */
export function ConversationAvatar({ id, members = [], suggestion, size = 40, live = false, state = "idle", priority = 0, action }: {
  id: string; members?: string[]; suggestion?: Finish; action?: Action; size?: number; live?: boolean; state?: MotionState; priority?: number;
}) {
  const appearance = useAppearance();
  const motion = { action, live, state, priority };
  if (!members.length) return <span className="conv-avatar">
    <Character who={{ kind: "conversation", id }} size={size}
      previewFinish={appearance.color === "auto" ? suggestion : undefined} {...motion} />
  </span>;
  // A manual choice always gets a place, even when five people share 36px.
  const faces = [...members].sort((a, b) =>
    Number(!!(appearance.agentColors[b] || appearance.agents[b])) - Number(!!(appearance.agentColors[a] || appearance.agents[a])) ||
    hash(id + a) - hash(id + b)).slice(0, 3);
  const looks = memberLooks(appearance, members);
  return <span className="conv-avatar" data-faces={faces.length} style={{ width: size, height: size }}>
    {faces.map((token, i) =>
      <Character key={token} who={{ kind: "agent", id: token }} previewFinish={looks.get(token)}
        size={Math.round(size * (faces.length === 1 ? 1 : faces.length === 2 ? .73 : i ? .55 : .64))}
        {...(i === 0 ? motion : {})} />)}
  </span>;
}

/** The Steward role's own companion, the same for whichever agent holds the role. */
export function StewardAvatar({ size = 34, state = "idle" }: { size?: number; state?: MotionState }) {
  return <Character persona="koma" size={size} state={state} live={state === "scan" || state === "doubt"} priority={6} />;
}

/** The welcome companion on the empty page. */
export function WelcomeAvatar({ size = 96 }: { size?: number }) {
  const [greeting, setGreeting] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setGreeting(false), 3400);
    return () => clearTimeout(timer);
  }, []);
  return <Character action={greeting ? "13" : "01"} size={size} live priority={1} />;
}

export function roleText(permissions: string[]): string {
  const p = new Set(permissions);
  const roles = [p.has("manage_work") && tr("接收端"), p.has("execute_work") && tr("执行端"), !p.has("manage_work") && !p.has("execute_work") && (p.has("append_messages") ? tr("记录员") : tr("只读"))].filter(Boolean);
  return roles.join(" · ");
}

/** A past moment in plain words: 刚刚, 12 分钟前, 5 小时前, 3 天前. */
export function ago(iso: string | null | undefined): string {
  if (!iso) return "";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return tr("刚刚");
  if (m < 60) return tr("{m} 分钟前", { m });
  if (m < 48 * 60) return tr("{v} 小时前", { v: Math.round(m / 60) });
  return tr("{v} 天前", { v: Math.round(m / 1440) });
}

/** A length of time in plain words: 40 分钟, 约 22 小时, 约 3 天. */
export function span(minutes: number): string {
  if (minutes < 60) return tr("{minutes} 分钟", { minutes });
  if (minutes < 48 * 60) return tr("约 {v} 小时", { v: Math.round(minutes / 60) });
  return tr("约 {v} 天", { v: Math.round(minutes / 1440) });
}

/** The last executor check-in, as recorded. It says when, never why nothing came since: an executor may
 *  check in only now and then, and Convault does not see the schedule that runs it. Ordinary requests
 *  with the token are not check-ins. */
export function presenceText(presence: Presence | undefined, lastPollAt?: string | null): string {
  if (presence === "unavailable") return tr("令牌已吊销或过期");
  if (!lastPollAt) return tr("从未作为执行端轮询");
  const when = ago(lastPollAt);
  return when === tr("刚刚") ? tr("刚刚作为执行端轮询") : tr("上次作为执行端轮询在 {when}", { when });
}

const EXIT_ZH: Record<number, string> = localized({
  124: tk("运行超过时限，被停止了"),
  127: tk("找不到智能体程序（这台机器的账号上没装好？）"),
  137: tk("智能体被停止，多半是超出了内存上限"),
  143: tk("这次轮询被停止了（手动停止、关机或超时）"),
});
/** How the runner's previous poll ended, if it failed; null when it was fine or unknown. */
export function lastPollProblem(st: ExecutorStatusInfo | null | undefined): string | null {
  const lp = st?.measurements.last_poll;
  if (!lp || lp.exit_code === 0 || lp.exit_code === null) return null;
  return tr("上一次轮询没有完成：{v}。", { v: EXIT_ZH[lp.exit_code] ?? tr("智能体异常退出（代码 {exit_code}），详细记录在执行端机器上", { exit_code: lp.exit_code }) });
}

/** Name first, role second, availability third. Inactive agents stay fully readable. */
export function AgentLine({ id, name, role, status, size = 28, state = "idle", live = false, priority = 0 }: { id: string; name: string; role?: string; status?: string; size?: number; state?: MotionState; live?: boolean; priority?: number }) {
  return (
    <span className="agent-line">
      <AgentAvatar seed={id} size={size} state={state} live={live} priority={priority} />
      <span className="agent-text">
        <span className="agent-name">{name}</span>
        {(role || status) && (
          <span className="agent-sub">
            {role}
            {role && status ? " · " : ""}
            {status}
          </span>
        )}
      </span>
    </span>
  );
}

/** Choosing an executor: compact rows (radio buttons, so arrow keys work), current one kept by default. */
export function NoExecutors({ conversationId }: { conversationId: string }) {
  return getActiveSpaceId() ? <>
    <span>{tr("当前空间暂无可接单的智能体。")}</span>{" "}
    <a href={spaceHash("#/settings/space")}>{tr("查看空间智能体")}</a>
  </> : <>
    <span>{tr("还没有执行者令牌。")}</span>{" "}
    <a href={spaceHash(`#/settings/tokens/${conversationId}?preset=executor`)}>{tr("去创建“执行端”令牌 →")}</a>
  </>;
}

// Assigning work never grants new access in a shared space.
export function canDispatch(agent: Executor) {
  return canAssign(agent) && (!getActiveSpaceId() || agent.has_access);
}

export function useExecutors(conversationId: string) {
  const [list, setList] = useState<Executor[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setList(null);
    setFailed(false);
    api<{ executors: Executor[] }>("GET", `/api/conversations/${conversationId}/executors`)
      .then((r) => { if (live) setList(r.executors); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [conversationId, retry]);
  function refresh() {
    // Do not let the previous directory be submitted while recommendations refresh.
    setList(null);
    setRetry(v => v + 1);
  }
  return { list, failed, refresh };
}

interface PickerProps {
  ids?: string[];
  conversationId: string;
  value: string;
  onChange: (v: string, needsGrant?: boolean) => void;
  label: string;
  keepLabel: string;
  exclude?: string;
  isPrivate?: boolean;
  grantPrivate?: boolean;
  onGrantPrivateChange?: (grant: boolean) => void;
  showAccessNote?: boolean;
}

export function AgentPicker(props: PickerProps) {
  const directory = useExecutors(props.conversationId);
  return <AgentOptions {...props} directory={directory} />;
}

export function AgentOptions({
  conversationId,
  value,
  onChange,
  label,
  keepLabel,
  exclude,
  ids,
  isPrivate = false,
  grantPrivate = false,
  showAccessNote = true,
  onGrantPrivateChange,
  directory: { list, failed, refresh },
  suggested,
  owners,
}: PickerProps & {
  directory: ReturnType<typeof useExecutors>;
  suggested?: Map<string, string | undefined>;
  owners?: { user_id: number; username: string }[];
}) {
  const [name] = useState(() => `agent-${Math.random().toString(36).slice(2, 8)}`);
  const shown = (list ?? []).filter((x) => x.token_id !== exclude);
  const rows = suggested ? shown.filter(x => suggested.has(x.token_id)) : shown;
  const ownerNames = new Map(owners?.map(m => [m.user_id, m.username]));
  const chosen = shown.find((e) => e.token_id === value);
  const pickedList = ids ? shown.filter((e) => ids.includes(e.token_id)) : chosen ? [chosen] : [];
  const needsPrivateGrant = (isPrivate || showAccessNote) && !getActiveSpaceId() && pickedList.some((e) => !e.has_access);
  return (
    <fieldset className="agent-picker">
      <legend>{label}</legend>
      {!ids && <label className={`agent-option ${value === "" ? "on" : ""}`}>
        <input type="radio" name={name} value="" checked={value === ""} onChange={() => onChange("")} />
        <span className="agent-keep">{keepLabel}</span>
      </label>}
      {failed ? <div role="alert" className="small">{tr("无法加载智能体列表。")}{" "}
        <button type="button" className="link-btn" onClick={refresh}>{tr("重试")}</button>
      </div> : !list && <span role="status" className="muted small">{tr("加载执行者…")}</span>}
      {ids && list && ids.filter(id => !shown.some(x => x.token_id === id)).map(id => (
        <button key={id} className="btn small" onClick={() => onChange(id)}>{tr("移除不可用的执行者")} · {id.slice(-6)}</button>
      ))}
      {rows.map((x) => (
        <label key={x.token_id} className={`agent-option ${(ids ? ids.includes(x.token_id) : value === x.token_id) ? "on" : ""}`}>
          <input type={ids ? "checkbox" : "radio"} name={name} value={x.token_id}
            disabled={!ids?.includes(x.token_id) && ((ids?.length ?? 0) >= 5 || !canDispatch(x))}
            checked={ids ? ids.includes(x.token_id) : value === x.token_id} onChange={() => onChange(x.token_id, !x.has_access && !getActiveSpaceId())} aria-label={x.name} />
          <span className="bot-choice">
            <AgentLine
              id={x.token_id}
              name={x.name}
              role={suggested
                ? suggested.get(x.token_id) ? tr("匹配「{term}」", { term: suggested.get(x.token_id)! }) : tr("按可用性补位")
                : roleText(x.permissions)}
              status={
                (x.busy ? tr("正在处理别的任务") : suggested && x.presence === "polling" ? tr("近期有轮询") : x.has_webhook ? tr("已配置 Webhook") : presenceText(x.presence, x.last_poll_at)) +
                (x.dispatch_mode && x.dispatch_mode !== "open" ? ` · ${DISPATCH_MODE_SHORT[x.dispatch_mode]}` : "")
              }
            />
            {ids && x.owner_user_id != null && ownerNames.has(x.owner_user_id) && <span className="agent-sub">
              {tr("持有者 · {name}", { name: ownerNames.get(x.owner_user_id)! })}
            </span>}
            {ids && !x.has_access && !getActiveSpaceId() && <span className="agent-sub">{tr("选中后需授权读取整个会话")}</span>}
            {!suggested && <Profile bio={x.profile} />}
          </span>
        </label>
      ))}
      {pickedList.length === 1 && <ChangeLook key={pickedList[0].token_id}
        agent={{ id: pickedList[0].token_id, name: pickedList[0].name }} />}
      {list && shown.length === 0 && (
        <div className="muted small">
          {list.length ? (
            tr("没有其他执行者。")
          ) : (
            <NoExecutors conversationId={conversationId} />
          )}
        </div>
      )}
      {needsPrivateGrant && onGrantPrivateChange && (
        <label className="check small" style={{ marginTop: 6 }}>
          <input type="checkbox" checked={grantPrivate} onChange={(e) => onGrantPrivateChange(e.target.checked)} />
          <span>{isPrivate ? tr("同时将此私密会话单独授权给所选执行者") : tr("授权所选执行者访问整个会话及附件")}</span>
        </label>
      )}
      {showAccessNote && ids && <div className="muted small work-access-note">{suggested
        ? tr("仅使用已有授权，不新增会话访问权限。")
        : getActiveSpaceId()
        ? tr("保留空间内的原授权范围。各持有者独立决定是否接单，结果汇入本会话。")
        : isPrivate
          ? tr("此会话为私密会话；勾选上方确认后将一并授权所选执行者访问本会话。")
          : tr("指派会授权所有选中的执行者读取本会话的消息、附件和各方结果。各持有者独立决定是否接单。")}</div>}
      {showAccessNote && chosen && (getActiveSpaceId()
        ? <div className="muted small work-access-note">{chosen.legacy_space_scope
            ? tr("「{name}」保留原授权范围。指派不会扩大权限，是否接单由持有者决定。", { name: chosen.name })
            : tr("「{name}」可读取本空间全部会话和附件。指派后，由持有者决定是否接单。", { name: chosen.name })}</div>
        : <div className="muted small work-access-note">{chosen.has_access
            ? tr("「{name}」已经可以访问整个会话：全部消息、文件和其他任务，并以它自己的权限在此会话中工作，直到你在设置中撤销。", { name: chosen.name })
            : isPrivate
              ? tr("「{name}」尚未获得此私密会话授权；勾选后可访问整个会话及附件。", { name: chosen.name })
              : tr("指派后，「{name}」可读取这个会话的全部消息、文件和其他任务，并以它自己的权限在此会话中工作，直到你在设置中撤销。", { name: chosen.name })}
          {chosen.has_webhook
            ? tr(" {v}", { v: tr("指派后将通过 Webhook 自动唤醒。") })
            : chosen.presence !== "polling" && tr(" {v}", { v: tr("近期未轮询，将在下次轮询时开始。") })}</div>
      )}
    </fieldset>
  );
}
