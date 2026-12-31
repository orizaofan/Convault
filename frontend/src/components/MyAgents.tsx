import { AgentAvatar } from "./Agent";
import { ChangeLook } from "../characters/AgentChoice";
import { inheritAgentLook } from "../characters/Character";
import { ProfileEditor, WorkspaceRole, type Card } from "./AgentProfile";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RouteVisible } from "../layout";
import {
  AgentDispatchMode,
  AgentParticipationPolicy,
  api,
  RiskRuleDescriptor,
  RiskSignal,
  spaceHash,
  SpaceKind,
  SpaceSummary,
} from "../api";
import { formatDateTime } from "../format";
import { KeyFacts } from "./KeyFacts";
import { confirmStopGroup, SharingControls, useShareRefresh } from "./SharingControls";
import { confirmDialog, notify } from "./Dialog";
import ExtensionKeyPanel, {
  InitialLeasePreset,
  parseInitialLeasePreset,
} from "./ExtensionKeyPanel";
import { ensureBotRiskAcknowledged } from "./OnboardingGuide";
import {
  DISPATCH_MODE_LABEL,
  DISPATCH_MODE_OPTIONS,
  DISPATCH_MODE_SHORT,
  highestRiskSeverity,
  RiskSignalList,
  riskSignalSummary,
  severityTagClass,
} from "./RiskSignals";
import { toolLabel } from "./TraceRow";
import { localizeServerText, tr } from "../i18n";
import "./Organizations.css";

type Task = {
  id: string;
  conversation_id: string;
  title: string;
  status: string;
  awaiting_owner?: boolean;
  waiting_reason?: string | null;
  risk_signals?: RiskSignal[];
};
type Activity = { tasks: Task[]; presence: string };
type Participation = Activity & {
  token_id?: string;
  space_id: number;
  space_kind?: SpaceKind;
  name: string;
  accepting_work: boolean;
  active: boolean;
  eligible?: boolean;
  expires_at?: string | null;
  expired?: boolean;
  archived: boolean;
  member?: boolean;
  approvals?: { id: string; version: string; signals: number }[];
  policy?: AgentParticipationPolicy;
};
type SafetyAlert = {
  trace_id: string;
  created_at: string;
  space_id: number | null;
  space_name: string | null;
  tool_name: string;
  conversation_id: string | null;
  conversation_title: string | null;
  work_item_id: string | null;
  work_title: string | null;
  risk_signals: RiskSignal[];
};
export type OwnedAgent = {
  card?: Card;
  has_webhook?: boolean;
  id: string;
  name: string;
  token_id: string;
  active: boolean;
  accepting_work: boolean;
  personal: Activity;
  spaces: Participation[];
  safety_alerts?: SafetyAlert[];
};
type Connection = { has_webhook?: boolean; token_id: string; name: string };
type InboxEntry = { id: string; version: number; space_id: number | null; conversation_id: string; title: string; kind: string; work_item_id?: string; seq?: number };
type Follow = { id: string; title: string; following: boolean };

export default function MyAgents() {
  const visible = useContext(RouteVisible);
  const [agents, setAgents] = useState<OwnedAgent[]>([]);
  const [riskRules, setRiskRules] = useState<RiskRuleDescriptor[]>([]);
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);
  const tick = useShareRefresh(agents.some(a => a.spaces.some(s => s.eligible && s.expires_at)), 30000);
  const [agentError, setAgentError] = useState("");
  const [optionsError, setOptionsError] = useState("");
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    api<{ items: OwnedAgent[]; risk_rules?: RiskRuleDescriptor[] }>("GET", "/api/agents")
      .then(a => {
        if (!live) return;
        setAgentError("");
        setAgents(a.items);
        setRiskRules(a.risk_rules ?? []);
        setLoaded(true);
      })
      .catch(e => live && setAgentError((e as Error).message));
    return () => { live = false; };
  }, [version, visible, tick]);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    Promise.all([
      api<{ items: Connection[] }>("GET", "/api/organizations/available-agents"),
      api<{ items: SpaceSummary[] }>("GET", "/api/spaces"),
    ])
      .then(([c, s]) => {
        if (live) {
          setOptionsError("");
          setConnections(c.items);
          setSpaces(s.items);
        }
      })
      .catch(e => live && setOptionsError((e as Error).message));
    return () => { live = false; };
  }, [version, visible]);
  // Leaving this view also cancels notices from requests still in flight.
  const notices = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const scope = new AbortController();
    notices.current = scope;
    return () => scope.abort();
  }, [visible]);

  async function run(fn: () => Promise<unknown>, okMsg?: string) {
    const signal = notices.current?.signal;
    setBusy(true);
    setError("");
    try {
      await fn();
      setToken("");
      refresh(v => v + 1);
      if (okMsg) notify(okMsg, "info", signal);
    } catch (e) {
      setError((e as Error).message);
      refresh(v => v + 1);
    } finally {
      setBusy(false);
    }
  }
  const free = (connections ?? []).filter(c => !agents.some(a => a.token_id === c.token_id));
  return <div className="settings-section organizations">
    <div className="settings-page-head">
      <div>
        <h3>{tr("我的智能体")}</h3>
        <p className="muted">{tr("决定每个智能体参与哪些空间、怎样接单。")}</p>
      </div>
      <a className="btn small" href="#/settings/tokens">{tr("管理连接")}</a>
    </div>
    {error && <p className="error-text small" role="alert">{error}</p>}
    {(agentError || optionsError) && <p className="error-text small" role="alert">{agentError || optionsError}</p>}
    {!loaded && !agentError && <p className="muted small" role="status">{tr("正在加载智能体…")}</p>}
    {loaded && connections && <section className="card org-card">
      {free.length === 0 ? (
        <div className="small muted">
          {connections.length === 0
            ? tr("还没有带「执行任务」权限的令牌。")
            : tr("所有可用执行端连接都已登记为智能体。")}{" "}
          <a href="#/settings/tokens?preset=executor">{tr("去创建“执行端”令牌 →")}</a>
        </div>
      ) : (
        <form className="org-row" onSubmit={e => { e.preventDefault(); void run(() => api("POST", "/api/agents", { token_id: token }), tr("已登记智能体")); }}>
          <label className="field"><span>{tr("已有连接")}</span><select value={token} onChange={e => setToken(e.target.value)} required><option value="">{tr("请选择")}</option>{free.map(c => <option key={c.token_id} value={c.token_id}>{c.name}{c.has_webhook && " · Webhook"}</option>)}</select></label>
          <button className="btn primary" disabled={busy || !token}>{tr("登记智能体")}</button>
        </form>
      )}
    </section>}
    {agents.map(a => <AgentCard key={a.id} agent={a} riskRules={riskRules} spaces={spaces} connections={free} busy={busy} run={run} />)}
  </div>;
}

function AgentCard({
  agent: a,
  riskRules,
  spaces,
  connections,
  busy,
  run,
}: {
  agent: OwnedAgent;
  riskRules: RiskRuleDescriptor[];
  spaces: SpaceSummary[];
  connections: Connection[];
  busy: boolean;
  run: (fn: () => Promise<unknown>, okMsg?: string) => Promise<void>;
}) {
  const [joinId, setJoinId] = useState("");
  const [joinMode, setJoinMode] = useState<AgentDispatchMode>("open");
  const [joinLease, setJoinLease] = useState<InitialLeasePreset>("default_7d");
  const [replacement, setReplacement] = useState("");
  const presence: Record<string, string> = {
    polling: tr("正在轮询"),
    connected: tr("已连接"),
    silent: tr("暂未响应"),
    never: tr("尚未连接"),
    unavailable: tr("连接已失效"),
  };
  const tasks = (activity: Activity, sid: number | null) => <>
    <span className="muted small">{presence[activity.presence] || tr("尚未连接")}</span>
    {activity.tasks.length > 0 && (
      <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
        {activity.tasks.map(t => {
          const topSev = highestRiskSeverity(t.risk_signals);
          return (
            <li key={t.id} style={{ margin: "4px 0" }}>
              <span style={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <a href={spaceHash(`#/c/${t.conversation_id}/w/${t.id}`, sid)}>{t.title}</a>
                {topSev && t.risk_signals && (
                  <span
                    className={severityTagClass(topSev)}
                    title={t.risk_signals.map(riskSignalSummary).join(" · ")}
                  >
                    {tr("安全提醒 {n}", { n: t.risk_signals.length })}
                  </span>
                )}
                {t.awaiting_owner && (
                  <>
                    <span className="tag warn" title={t.waiting_reason ? localizeServerText(t.waiting_reason) : undefined}>{tr("待你放行")}</span>
                    <button
                      type="button"
                      className="btn primary small"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => api("POST", `/api/work-items/${t.id}/owner-approve`, {}, { spaceId: sid }),
                          tr("已放行任务，本地执行端现在可正常领取执行"),
                        )
                      }
                    >
                      {tr("放行执行")}
                    </button>
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    )}
  </>;
  const alerts = a.safety_alerts ?? [];
  const joinable = spaces.filter(s => s.role !== "viewer" && !s.archived &&
    !a.spaces.some(p => p.space_id === s.id && (p.active || p.eligible)));
  const timedSpaces = a.spaces.filter(s => s.eligible && s.space_kind !== "external_room" && !s.archived && s.expires_at)
    .map(s => ({ id: s.space_id, name: s.name }));
  return <section className="card org-card agent-card" aria-label={a.name}><div className="agent-head">
    <AgentAvatar seed={a.token_id} size={36} />
    <div className="agent-head-text"><h4>{a.name}</h4>
      <span className="muted small">{a.active ? (a.accepting_work ? tr("可接新任务") : tr("已暂停接新任务")) : tr("连接已失效")}</span></div>
    {a.active ? (
      <button className="btn small" disabled={busy} onClick={() => void run(() => api("PATCH", `/api/agents/${a.id}`, { accepting_work: !a.accepting_work }))}>{a.accepting_work ? tr("暂停接新任务") : tr("恢复接新任务")}</button>
    ) : (
      <button type="button" className="btn small danger ghost" disabled={busy} onClick={async () => {
        if (await confirmDialog({
          title: tr("删除「{name}」的登记？", { name: a.name }),
          body: tr("历史消息和任务会保留。删除后无法为这个身份更换连接。若要继续使用它，请选择「更换连接」。"),
          confirmLabel: tr("删除登记"),
          danger: true,
        })) await run(() => api("DELETE", `/api/agents/${a.id}`, { token_id: a.token_id }), tr("已删除智能体登记"));
      }}>{tr("删除登记")}</button>
    )}
  </div>
    {a.active && <ChangeLook key={a.token_id} agent={{ id: a.token_id, name: a.name,
      linkedIds: a.spaces.flatMap(s => s.active && s.member !== false && s.token_id ? [s.token_id] : []) }} />}
    <ProfileEditor id={a.id} card={a.card} active={a.active} busy={busy} run={run} />
    <div className="agent-home"><strong>{tr("我的空间")}</strong>{a.personal && tasks(a.personal, null)}</div>
    {a.spaces.map(s => {
      if (s.space_kind === "external_room" && s.member === false) {
        if (!s.approvals?.length) return null;
        return <div className="agent-space" key={s.space_id}>
          <strong>{tr("外部工作区 · 待你放行")}</strong>
          <p className="small muted">{tr("仅决定本次是否接单。会话与文件保持私密，拒绝后可由发起人改派。")}</p>
          {s.approvals.map(request => {
            const decide = (approve: boolean) => run(() =>
              api("POST", `/api/agents/${a.id}/external-requests/${request.id}`, {
                room_id: s.space_id, version: request.version, approve,
              }), approve ? tr("已放行任务，本地执行端现在可正常领取执行") : tr("已拒绝本次接单"));
            return <div key={request.id} className="org-row">
              <span className="org-grow small">{formatDateTime(request.version)} · #{request.id.slice(-6)}</span>
              {request.signals > 0 && <span className="tag warn">{tr("安全提醒 {n}", { n: request.signals })}</span>}
              <button type="button" className="btn small" disabled={busy} onClick={() => void decide(false)}>{tr("拒绝接单")}</button>
              <button type="button" className="btn primary small" disabled={busy} onClick={() => void decide(true)}>{tr("放行执行")}</button>
            </div>;
          })}
        </div>;
      }
      const mode: AgentDispatchMode = s.policy?.dispatch_mode ?? "open";
      const disabledRules = s.policy?.disabled_rules ?? [];
      const isExtGroup = s.space_kind === "external_group";
      const isExpired = Boolean(s.expired);
      const canManageParticipation = s.active || (s.eligible && isExpired);
      return (
        <div className="agent-space" key={s.space_id}>
          <div className="agent-space-head">
            <span className="org-grow" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              {s.member === false ? <span>{s.name}</span> : <a href={spaceHash("#/", s.space_id)}>{s.name}</a>}
              {isExtGroup && <span className="tag">{tr("外部协作组")}</span>}
              {s.expires_at && (
                isExpired ? (
                  <span className="tag danger">{tr("已于 {time} 到期", { time: formatDateTime(s.expires_at) })}</span>
                ) : (
                  <span className="tag ok">{tr("有效期至 {time}", { time: formatDateTime(s.expires_at) })}</span>
                )
              )}
            </span>
            <span className="muted small">
              {isExpired
                ? tr("共享已到期")
                : !s.active
                  ? tr("连接已失效")
                  : mode === "discuss_only"
                    ? tr("仅参与讨论")
                    : !a.accepting_work || !s.accepting_work
                      ? tr("已暂停接新任务")
                      : tr("可接新任务")}
            </span>
          </div>
          {s.active && tasks(s, s.space_id)}
          {canManageParticipation && (
            <details className="agent-space-settings">
              <summary>
                {tr("参与设置")}
                <span className="muted">{DISPATCH_MODE_SHORT[mode]}{s.expires_at ? "" : ` · ${tr("长期有效")}`}</span>
              </summary>
          {canManageParticipation && !s.archived && (
            <div className="share-actions">
              {!s.expires_at && <span className="muted small">{tr("长期有效")}</span>}
              <SharingControls externalGroup={isExtGroup} spaceId={s.space_id} name={a.name} agentId={a.id}
                expires={s.expires_at} expired={s.expired} busy={busy} run={run} />
            </div>
          )}
          {canManageParticipation && (
            <div className="org-row" style={{ marginTop: 8 }}>
              <label className="field">
                <span>{tr("此空间参与和放行模式")}</span>
                <select
                  aria-label={tr("此空间参与和放行模式")}
                  value={mode}
                  disabled={busy}
                  onChange={e =>
                    void run(
                      () =>
                        api("PATCH", `/api/spaces/${s.space_id}/participants/${a.id}`, {
                          policy: { dispatch_mode: e.target.value as AgentDispatchMode },
                        }),
                      tr("已更新此空间的参与策略"),
                    )
                  }
                >
                  {DISPATCH_MODE_OPTIONS.map(m => (
                    <option key={m} value={m}>{DISPATCH_MODE_LABEL[m]}</option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {canManageParticipation && <WorkspaceRole spaceId={s.space_id} agentId={a.id}
            role={s.policy?.workspace_role} busy={busy} run={run} />}
          {canManageParticipation && riskRules.length > 0 && (
            <details style={{ marginBlock: 8 }}>
              <summary>
                {disabledRules.length > 0
                  ? tr("此空间安全提醒规则（已关闭 {n} 项）", { n: disabledRules.length })
                  : tr("此空间安全提醒规则")}
              </summary>
              <p className="muted small" style={{ margin: "6px 0 8px" }}>
                {tr("只标记风险，不会拦截智能体。每个空间可单独开关。")}
              </p>
              <div className="org-permissions" style={{ margin: "6px 0" }}>
                {riskRules.map(r => {
                  const enabled = !disabledRules.includes(r.code);
                  return (
                    <label key={r.code} title={r.code}>
                      <input
                        type="checkbox"
                        checked={enabled}
                        disabled={busy}
                        onChange={() => {
                          const nextDisabled = enabled
                            ? [...disabledRules, r.code]
                            : disabledRules.filter(c => c !== r.code);
                          void run(() =>
                            api("PATCH", `/api/spaces/${s.space_id}/participants/${a.id}`, {
                              policy: { disabled_rules: nextDisabled },
                            }),
                          );
                        }}
                      />
                      <span>{riskSignalSummary(r)}</span>
                      {!r.builtin && <span className="tag">{tr("扩展")}</span>}
                    </label>
                  );
                })}
              </div>
            </details>
          )}
            </details>
          )}
          <div className="agent-links">
            <button className="link-btn small" disabled={busy} onClick={() => void run(() => api("PATCH", `/api/spaces/${s.space_id}/participants/${a.id}`, { accepting_work: !s.accepting_work }))}>{s.accepting_work ? tr("暂停此空间接活") : tr("恢复此空间接活")}</button>
          <button className="link-btn small" disabled={busy} onClick={async () => {
            if (isExtGroup ? await confirmStopGroup(a.name) : await confirmDialog({
              title: tr("从空间移除「{name}」？", { name: a.name }),
              body: <>{s.name} · {tr("智能体将失去本空间的访问权限。")}</>, confirmLabel: tr("退出空间"), danger: true,
            })) await run(() => api("DELETE", `/api/spaces/${s.space_id}/participants/${a.id}`));
          }}>{isExtGroup ? tr("终止本组共享") : tr("退出空间")}</button>
          </div>
        </div>
      );
    })}
    {a.active && joinable.length > 0 && <form
      className="org-row"
      onSubmit={e => {
        e.preventDefault();
        const targetId = joinId;
        const targetMode = joinMode;
        const pickedSpace = spaces.find(sp => String(sp.id) === String(targetId));
        const isExt = pickedSpace?.kind === "external_group";
        const leaseArgs = parseInitialLeasePreset(joinLease, isExt);
        void (async () => {
          if (!(await ensureBotRiskAcknowledged())) return;
          await run(
            async () => {
              const joined = await api<{ token_id: string }>("POST", `/api/spaces/${targetId}/participants`, {
                agent_id: a.id,
                policy: { dispatch_mode: targetMode },
                ...leaseArgs,
              });
              inheritAgentLook(a.token_id, joined.token_id);
            },
            tr("已将智能体加入空间"),
          );
          setJoinId("");
        })();
      }}
    >
      <label className="field"><span>{tr("加入空间")}</span><select required value={joinId} onChange={e => {
        const val = e.target.value;
        setJoinId(val);
        const picked = spaces.find(sp => String(sp.id) === val);
        setJoinLease(picked?.kind === "external_group" ? "default_7d" : "unlimited");
      }}><option value="">{tr("请选择")}</option>
        {joinable.map(s => <option key={s.id} value={s.id}>{s.name}{s.kind === "external_group" ? ` (${tr("外部协作组")})` : ""}</option>)}
      </select></label>
      {joinId && (
        <>
          <label className="field">
            <span>{tr("初始共享时限")}</span>
            <select aria-label={tr("初始共享时限")} value={joinLease} onChange={e => setJoinLease(e.target.value as InitialLeasePreset)}>
              {spaces.find(sp => String(sp.id) === joinId)?.kind === "external_group" ? (
                <>
                  <option value="default_7d">{tr("默认 1 周（7 天）")}</option>
                  <option value="1d">{tr("1 天")}</option>
                  <option value="1m">{tr("1 个月（30 天）")}</option>
                  <option value="key_only">{tr("暂不开放（需输入续期 Key 激活）")}</option>
                  <option value="unlimited">{tr("长期共享（不设时限）")}</option>
                </>
              ) : (
                <>
                  <option value="unlimited">{tr("长期共享（不设时限）")}</option>
                  <option value="1d">{tr("限时 1 天")}</option>
                  <option value="1w">{tr("限时 1 周（7 天）")}</option>
                  <option value="1m">{tr("限时 1 个月（30 天）")}</option>
                  <option value="key_only">{tr("凭续期 Key 激活")}</option>
                </>
              )}
            </select>
          </label>
          <label className="field">
            <span>{tr("初始参与模式")}</span>
            <select value={joinMode} onChange={e => setJoinMode(e.target.value as AgentDispatchMode)}>
              {DISPATCH_MODE_OPTIONS.map(m => (
                <option key={m} value={m}>{DISPATCH_MODE_LABEL[m]}</option>
              ))}
            </select>
          </label>
        </>
      )}
      <button className="btn" disabled={busy || !joinId || !a.active}>{tr("加入空间")}</button>
    </form>}
    {joinable.length > 0 && joinId && <div role="status"><KeyFacts items={[
              [tr("能读取"), tr("本空间现有和新增的全部会话及附件，包括原私密会话。")],
              [tr("能操作"), tr("发送消息和文件，按所选模式接收任务。")],
            ]} /></div>}
    {a.active && (
      <ExtensionKeyPanel
        agentId={a.id}
        agentName={a.name}
        key={timedSpaces.map(s => s.id).sort().join(",")}
        spaces={timedSpaces}
        onChanged={() => run(async () => {})}
      />
    )}
    {alerts.length > 0 && (
      <details open={alerts.some(al => highestRiskSeverity(al.risk_signals) === "high")}>
        <summary>{tr("最近安全提醒记录（{n}）", { n: alerts.length })}</summary>
        <p className="muted small" style={{ margin: "6px 0 8px" }}>
          {tr("来自个人与共享空间。敏感凭证已脱敏，执行没有被拦截。")}
        </p>
        {alerts.map(al => (
          <div className="org-item-row" key={`${al.space_id ?? "p"}:${al.trace_id}`} style={{ alignItems: "flex-start" }}>
            <div className="org-grow">
              <div className="small">
                <span className="muted">{formatDateTime(al.created_at)}</span>
                {" · "}
                <span>{al.space_name || tr("我的空间")}</span>
                {" · "}
                <span>{toolLabel(al.tool_name) || al.tool_name}</span>
                {al.conversation_id && (
                  <>
                    {" · "}
                    <a href={spaceHash(`#/c/${al.conversation_id}${al.work_item_id ? `/w/${al.work_item_id}` : ""}`, al.space_id)}>
                      {al.work_title || al.conversation_title || al.conversation_id}
                    </a>
                  </>
                )}
              </div>
              <RiskSignalList signals={al.risk_signals} />
            </div>
          </div>
        ))}
      </details>
    )}
    {a.active && <Attention key={`${a.id}:${a.token_id}:${a.spaces.filter(s => s.active).map(s => s.space_id).join(",")}`} agent={a} />}
    <details><summary>{tr("更换连接")}</summary><p className="muted small">{tr("空间中的身份和任务记录保留；旧连接不再代表此智能体访问共享空间。个人连接权限保持原样。")}</p>
      <form className="org-row" onSubmit={e => {
        e.preventDefault();
        void run(async () => {
          await api("PUT", `/api/agents/${a.id}/connection`, { token_id: replacement });
          inheritAgentLook(a.token_id, replacement);
          setReplacement("");
        });
      }}>
        <label className="field"><span>{tr("替代连接")}</span><select aria-label={tr("替代连接")} required value={replacement} onChange={e => setReplacement(e.target.value)}><option value="">{tr("请选择")}</option>{connections.map(c => <option key={c.token_id} value={c.token_id}>{c.name}{c.has_webhook && " · Webhook"}</option>)}</select></label>
        <button className="btn" disabled={busy || !replacement}>{tr("更换连接")}</button>
      </form>
    </details>
  </section>;
}

function Attention({ agent }: { agent: OwnedAgent }) {
  const [entries, setEntries] = useState<InboxEntry[]>([]);
  const [more, setMore] = useState(false);
  const [scope, setScope] = useState("");
  const [follows, setFollows] = useState<Follow[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    api<{ items: InboxEntry[]; has_more: boolean }>("GET", `/api/agents/${agent.id}/inbox`).then(r => { if (live) { setEntries(r.items); setMore(r.has_more); } }).catch(e => live && setError(String(e)));
    return () => { live = false; };
  }, [agent.id, version]);
  useEffect(() => {
    let live = true; setFollows([]);
    api<{ items: Follow[] }>("GET", `/api/agents/${agent.id}/follows${scope ? `?space_id=${scope}` : ""}`).then(r => live && setFollows(r.items)).catch(e => live && setError(String(e)));
    return () => { live = false; };
  }, [agent.id, scope, version]);
  async function run(fn: () => Promise<unknown>) { setBusy(true); setError(""); try { await fn(); refresh(v => v + 1); } catch (e) { setError(String(e)); } finally { setBusy(false); } }
  const kinds: Record<string, string> = { conversation: tr("会话更新"), mention: tr("被点名"), work: tr("任务更新"), dependency: tr("关联结果更新") };
  const memberSpaces = agent.spaces.filter(s => s.active && s.member !== false);
  return <details><summary>{tr("关注与待处理变化")}</summary>
    <p className="muted small">{tr("查看通知不会接下任务。标记已读只确认当前版本，之后的新变化仍会保留。")}</p>
    {error && <p className="error-text small" role="alert">{error}</p>}
    <button className="btn small" disabled={busy} onClick={() => refresh(v => v + 1)}>{tr("刷新")}</button>
    {!entries.length && <p className="muted small">{tr("没有待处理变化")}</p>}
    {entries.map(e => <div className="org-item-row" key={`${e.space_id}:${e.id}`}><a className="org-grow" href={spaceHash(`#/c/${e.conversation_id}${e.work_item_id ? `/w/${e.work_item_id}` : e.seq ? `/m/${e.seq}` : ""}`, e.space_id)}>
      {kinds[e.kind]} · {e.title} · {e.space_id == null ? tr("我的空间") : agent.spaces.find(s => s.space_id === e.space_id)?.name}
    </a><button className="btn small" disabled={busy} onClick={() => void run(() => api("POST", `/api/agents/${agent.id}/inbox/seen`, { space_id: e.space_id, entries: [{ id: e.id, version: e.version }] }))}>{tr("标记已读")}</button></div>)}
    {more && <p className="muted small">{tr("处理当前通知后可继续查看后续变化。")}</p>}
    <label className="field" style={{ marginTop: 10 }}><span>{tr("关注会话")}</span><select value={scope} onChange={e => { setError(""); setScope(e.target.value); }}><option value="">{tr("我的空间")}</option>{memberSpaces.map(s => <option key={s.space_id} value={s.space_id}>{s.name}</option>)}</select></label>
    <div className="org-conversations">{follows.map(c => <label key={c.id}><input type="checkbox" checked={c.following} disabled={busy} onChange={() => void run(() => api("PUT", `/api/agents/${agent.id}/follows`, { conversation_id: c.id, space_id: scope ? Number(scope) : null, enabled: !c.following }))} />{c.title}</label>)}</div>
  </details>;
}
