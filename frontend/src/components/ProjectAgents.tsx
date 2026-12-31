import { SettingsBlock } from "./SettingsBlock";
import { AgentAvatar } from "./Agent";
import { ChangeLook } from "../characters/AgentChoice";
import { inheritAgentLook } from "../characters/Character";
import { AskAssistant } from "./AskAssistant";
import Icon from "./Icon";
import { QrScannerModal } from "./QrCode";
import { useActionCooldown, useSingleAction } from "../useActionCooldown";
import { confirmStopGroup, SharingControls, useShareRefresh } from "./SharingControls";
import { Profile, WorkspaceRole } from "./AgentProfile";
import { FormEvent, useEffect, useRef, useState } from "react";
import { AgentDispatchMode, AgentParticipationPolicy, api, ApiError, SpaceKind } from "../api";
import { formatDateTime, uuid } from "../format";
import { tr } from "../i18n";
import { KeyFacts } from "./KeyFacts";
import { SHARED_UPGRADE_NOTE } from "./OrganizationSettings";
import type { OwnedAgent } from "./MyAgents";
import { confirmDialog, notify } from "./Dialog";
import ExtensionKeyPanel, {
  formatExtensionDuration,
  InitialLeasePreset,
  parseInitialLeasePreset,
} from "./ExtensionKeyPanel";
import { BotRiskCallout, ensureBotRiskAcknowledged } from "./OnboardingGuide";
import { DISPATCH_MODE_LABEL, DISPATCH_MODE_OPTIONS, DISPATCH_MODE_SHORT } from "./RiskSignals";
import "./Organizations.css";

type Participant = {
  token_id?: string;
  profile?: import("../api").AgentBio;
  has_webhook?: boolean;
  agent_id: string;
  name: string;
  mine: boolean;
  accepting_work: boolean;
  policy?: AgentParticipationPolicy;
  expires_at?: string | null;
  expired?: boolean;
};

type AgentOffer = {
  agent_id: string;
  name: string;
  offer_expires_at: string | null;
  reconnect?: boolean;
  policy_changed?: boolean;
  dispatch_mode?: AgentDispatchMode;
  expires_at?: string | null;
  expired?: boolean;
};

function offerTerm(offer: AgentOffer) {
  if (!offer.reconnect) return tr("首次接入可用 7 天，可用通用续期 Key 延长");
  if (offer.expired) return tr("已到期，重新接入后需用通用续期 Key 恢复使用。");
  return offer.expires_at
    ? tr("重新接入后原有效期不变，至 {time}", { time: formatDateTime(offer.expires_at) })
    : tr("长期有效");
}

export default function ProjectAgents({
  spaceId,
  spaceKind = "project",
  archived,
  role = "owner",
  onReinvite,
}: {
  spaceId: number;
  spaceKind?: SpaceKind;
  archived: boolean;
  role?: string;
  onReinvite?: () => void;
}) {
  const [items, setItems] = useState<Participant[]>([]);
  const [unavailable, setUnavailable] = useState<Pick<Participant, "agent_id" | "name">[]>([]);
  const [serverKind, setServerKind] = useState<SpaceKind>(spaceKind);
  const [own, setOwn] = useState<OwnedAgent[]>([]);
  const [ownError, setOwnError] = useState("");
  const writable = !archived && role !== "viewer";
  const [agent, setAgent] = useState("");
  const [joinMode, setJoinMode] = useState<AgentDispatchMode>("open");
  const [leasePreset, setLeasePreset] = useState<InitialLeasePreset>(
    spaceKind === "external_group" ? "default_7d" : "unlimited",
  );
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [redeeming, setRedeeming] = useState("");
  const tick = useShareRefresh();
  const [redeemKeyInput, setRedeemKeyInput] = useState("");
  const pending = useRef(new Map<string, string>());
  const [error, setError] = useState("");
  const wakeGate = useActionCooldown();
  const [busy, setBusy] = useState(false);
  const [version, refresh] = useState(0);

  const privateRoom = spaceKind === "external_room";
  const canConnect = privateRoom && role === "owner" && writable;
  const [offers, setOffers] = useState<AgentOffer[]>([]);
  const [scanOpen, setScanOpen] = useState(false);
  const [offersLoaded, setOffersLoaded] = useState(false);
  const [offerError, setOfferError] = useState("");
  useEffect(() => {
    if (!canConnect) {
      setOffers([]);
      setOffersLoaded(false);
      return;
    }
    let live = true;
    api<{ items: typeof offers }>("GET", `/api/spaces/${spaceId}/external-agents`)
      .then(data => { if (live) { setOffers(data.items); setOffersLoaded(true); setOfferError(""); } })
      .catch(e => { if (live) { setOffers([]); setOfferError(e.message); } });
    return () => { live = false; };
  }, [spaceId, canConnect, version, tick]);

  const isExternalGroup = (serverKind || spaceKind) === "external_group";

  useEffect(() => {
    setServerKind(spaceKind);
  }, [spaceId, spaceKind]);

  useEffect(() => {
    setLeasePreset(isExternalGroup ? "default_7d" : "unlimited");
  }, [spaceId, isExternalGroup]);

  useEffect(() => {
    let live = true;
    api<{ items: Participant[]; unavailable?: typeof unavailable; space_kind?: SpaceKind }>("GET", `/api/spaces/${spaceId}/participants`)
      .then(p => {
        if (live) {
          setLoaded(true);
          setLoadError("");
          setItems(p.items);
          setUnavailable(p.unavailable ?? []);
          if (p.space_kind) setServerKind(p.space_kind);
        }
      })
      .catch((e) => live && setLoadError((e as Error).message));
    return () => {
      live = false;
    };
  }, [spaceId, version, tick]);

  async function run(fn: () => Promise<unknown>, okMsg?: string) {
    setBusy(true);
    setError("");
    try {
      await fn();
      if (okMsg) notify(okMsg, "info");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      refresh(v => v + 1);
    }
  }

  async function removeAgent(p: Pick<Participant, "agent_id" | "name">) {
    if (isExternalGroup ? await confirmStopGroup(p.name) : await confirmDialog({
      title: tr("从空间移除「{name}」？", { name: p.name }),
      body: privateRoom ? tr("移除后立即停止访问，原有效期继续计算。重新接入需要新的入组邀请和你的确认，不会重置有效期。")
        : tr("智能体将失去本空间的访问权限。"), confirmLabel: tr("移除"), danger: true }))
      await run(() => api("DELETE", `/api/spaces/${spaceId}/participants/${p.agent_id}`));
  }

  async function redeemKey(e: FormEvent) {
    e.preventDefault();
    const raw = redeemKeyInput.trim();
    if (!raw || busy) return;
    // Keep only the random receipt ID across a lost response or a tab reload.
    // The server also scopes it to the authenticated user, workspace and Key.
    const slot = `convault:renew:${spaceId}:${redeeming}`;
    let requestId = pending.current.get(slot) || uuid();
    try {
      requestId = sessionStorage.getItem(slot) || requestId;
      sessionStorage.setItem(slot, requestId);
    } catch { /* Fall back to memory if tab storage is unavailable. */ }
    pending.current.set(slot, requestId);
    setBusy(true);
    setError("");
    try {
      const r = await api<{
        agent_name: string;
        duration_unit: string;
        duration_value: number;
        expires_at: string;
        was_expired: boolean;
        replayed?: boolean;
      }>("POST", `/api/spaces/${spaceId}/extension-keys/redeem`, {
        key: raw, agent_id: redeeming, request_id: requestId,
      });
      pending.current.delete(slot);
      try { sessionStorage.removeItem(slot); } catch { /* In-memory fallback. */ }
      setRedeemKeyInput("");
      setRedeeming("");
      if (r.replayed) {
        notify(tr("已确认上次兑换成功，未重复扣次。"), "info");
        return;
      }
      const durText = formatExtensionDuration(r.duration_unit, r.duration_value);
      notify(
        r.was_expired
          ? tr("已重新激活「{name}」并延长 {dur}（有效期至 {time}）", {
              name: r.agent_name,
              dur: durText,
              time: formatDateTime(r.expires_at),
            })
          : tr("已为「{name}」延长 {dur}（有效期至 {time}）", {
              name: r.agent_name,
              dur: durText,
              time: formatDateTime(r.expires_at),
            }),
        "info",
      );
    } catch (err) {
      setError(err instanceof ApiError && (!err.status || err.status >= 500 || err.status === 408)
        ? tr("暂时无法确认兑换结果。请在本页用原 Key 重试，不会重复扣次。")
        : (err as Error).message);
    } finally {
      setBusy(false);
      refresh(v => v + 1);
    }
  }

  const wake = useSingleAction(async (p: Participant) => {
    if (busy || wakeGate.label(p.agent_id)) return;
    setBusy(true);
    setError("");
    try {
      const r = await wakeGate.post<{ ok: boolean; status: number; error?: string }>(
        p.agent_id,
        `/api/spaces/${spaceId}/participants/${p.agent_id}/wake`,
      );
      if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
      notify(tr("已通过 Webhook 唤醒「{name}」（HTTP {status}）", { name: p.name, status: r.status }), "info");
    } catch (e) {
      setError(tr("唤醒失败：{err}", { err: (e as Error).message }));
    } finally {
      setBusy(false);
      refresh(v => v + 1);
    }
  });

  const joinable = own.filter((a) => a.active && !items.some((p) => p.agent_id === a.id));
  useEffect(() => {
    if (!writable || privateRoom) return;
    let live = true;
    api<{ items: OwnedAgent[] }>("GET", "/api/agents")
      .then(a => {
        if (!live) return;
        setOwn(a.items);
        setOwnError("");
      })
      .catch(e => { if (live) setOwnError(e.message); });
    return () => { live = false; };
  }, [spaceId, writable, version, privateRoom]);

  useEffect(() => {
    if (redeeming && (!writable || !items.some(p => p.agent_id === redeeming && p.expires_at))) {
      setRedeeming("");
      setRedeemKeyInput("");
    }
  }, [items, redeeming, writable]);

  return (
    <SettingsBlock className="card org-card" blockClass="organizations space-bots"
      title={privateRoom ? tr("可用智能体与续期") : tr("空间中的智能体")}
      action={<button className="link-btn small" type="button" disabled={busy} onClick={() => refresh(v => v + 1)}>{tr("刷新")}</button>}>
      {!loaded && !loadError && <p role="status" className="small muted">{tr("正在加载智能体…")}</p>}
      {loadError && <p role="alert" className="error-text small">{loadError}</p>}
      {offerError && <p role="alert" className="error-text small">{offerError}</p>}
      {onReinvite && items.some(p => p.mine) && <div className="agent-invitation">
        <span className="small muted">{tr("新增共享的智能体不会自动出现在老成员的工作区。请生成含智能体的新入组码，私发给需要的成员。")}</span>
        <button type="button" className="btn small" onClick={onReinvite}>
          <Icon name="qr" size={16} />{tr("补邀已有成员")}
        </button>
      </div>}
      {canConnect && offers.filter(o => !items.some(p => p.agent_id === o.agent_id)).map(o =>
        <article key={o.agent_id} className="space-bot">
          <div className="bot-identity">
            <span className="bot-mark"><Icon name="agent" size={21} /></span>
            <div className="org-grow">
              <strong>{o.name}</strong>
              {o.policy_changed && <div className="small">{tr("参与策略已更新，请重新确认接入。")}</div>}
              {o.dispatch_mode && <div className="small">{DISPATCH_MODE_LABEL[o.dispatch_mode]}</div>}
              <div className="muted small">{offerTerm(o)}</div>
            </div>
          </div>
          <button type="button" className="btn primary small" disabled={busy} onClick={async () => {
            if (await confirmDialog({
              title: tr("接入「{name}」？", { name: o.name }),
              body: <>
                {o.dispatch_mode && <p>{DISPATCH_MODE_LABEL[o.dispatch_mode]}</p>}
                {o.reconnect && <p>{offerTerm(o)}</p>}
                {tr("该智能体及其执行端可读取本工作区全部历史和新增会话与附件。请仅接入可信的智能体。")}
              </>,
              confirmLabel: tr("允许接入"),
            })) await run(() => api("POST", `/api/spaces/${spaceId}/external-agents/${o.agent_id}`));
          }}>{o.reconnect ? tr("重新接入") : tr("接入智能体")}</button>
        </article>)}
      {privateRoom && role === "owner" && unavailable.filter(p => !offers.some(o => o.agent_id === p.agent_id)).map(p =>
        <article className="space-bot" key={p.agent_id}>
          <div className="bot-identity">
            <span className="bot-mark"><Icon name="agent" size={21} /></span>
            <div className="org-grow">
              <strong>{p.name}</strong>
              <div className="muted small">{tr("暂不可用，授权仍保留。若持有者已重新共享，请索取新的入组码并确认接入。")}</div>
            </div>
          </div>
          {writable && <button type="button" className="btn small danger ghost" disabled={busy}
            onClick={() => void removeAgent(p)}>{tr("移除")}</button>}
        </article>)}
      {loaded && !items.length && !unavailable.length && !offers.length && !offerError && (
        canConnect ? offersLoaded && <p className="small">{tr("暂无可接入的智能体")}</p>
          : <p className="muted small">{tr("空间中还没有智能体。")}</p>
      )}
      {error && !redeeming && <p role="alert" className="error-text small">{error}</p>}
      {items.map(p => {
        const mode = p.policy?.dispatch_mode ?? "open";
        const managing = p.mine && writable;
        const timed = !!p.expires_at;
        const active = !p.expired;
        const status = p.expired ? tr("共享已到期") : mode === "discuss_only" ? tr("仅参与讨论")
          : p.accepting_work ? tr("可接新任务") : tr("已暂停接新任务");
        return <article key={p.agent_id} className="space-bot">
          <div className="bot-identity">
            {p.token_id ? <AgentAvatar seed={p.token_id} size={36} /> : <span className="bot-mark"><Icon name="agent" size={21} /></span>}
            <div className="org-grow">
              <div className="share-actions">
                <strong>{p.name}</strong>
                <span className={`tag ${p.expired ? "danger" : p.accepting_work ? "ok" : ""}`}>{status}</span>
                {mode !== "open" && mode !== "discuss_only" && active && <span className="tag warn">{DISPATCH_MODE_SHORT[mode]}</span>}
              </div>
              <span className="muted small">{p.expires_at
                ? p.expired ? tr("已于 {time} 到期", { time: formatDateTime(p.expires_at) })
                  : tr("有效期至 {time}", { time: formatDateTime(p.expires_at) })
                : tr("长期有效")}</span>
              <Profile bio={p.profile} />
              {p.policy?.workspace_role && <div className="small" dir="auto">{tr("此空间的职责")} · {p.policy.workspace_role}</div>}
            </div>
          </div>
          {active && p.token_id && <ChangeLook key={p.token_id} agent={{ id: p.token_id, name: p.name }} />}
          {writable && <div className="share-actions">
            {privateRoom && active && p.accepting_work && mode !== "discuss_only" && p.token_id &&
              <AskAssistant key={p.token_id} spaceId={spaceId} agent={{ name: p.name, token_id: p.token_id }} />}
            {timed && <button type="button" className={privateRoom && !active ? "btn primary small" : "btn small"} disabled={busy} aria-expanded={redeeming === p.agent_id}
              onClick={() => { setRedeeming(redeeming === p.agent_id ? "" : p.agent_id); setRedeemKeyInput(""); setError(""); }}>
              {privateRoom && <Icon name="key" size={16} />}{tr("用 Key 续期")}
            </button>}
            {active && p.has_webhook && (p.mine || role === "owner") && <button className="btn small"
              disabled={busy || !!wakeGate.label(p.agent_id)} onClick={() => void wake(p)}>
              {wakeGate.pending === p.agent_id ? tr("唤醒中…") : wakeGate.label(p.agent_id) || tr("立即唤醒")}
            </button>}
            {managing && <SharingControls externalGroup={isExternalGroup} spaceId={spaceId} name={p.name} agentId={p.agent_id}
              expires={p.expires_at} expired={p.expired} busy={busy} run={run} />}
            {managing && timed && <ExtensionKeyPanel agentId={p.agent_id} agentName={p.name}
              fixedSpaceId={spaceId} refreshVersion={version} onChanged={() => refresh(v => v + 1)} />}
          </div>}
          {writable && timed && redeeming === p.agent_id && <form className="share-inset" onSubmit={redeemKey}>
            <label className="field">
              <span>{tr("为「{name}」续期", { name: p.name })}</span>
              {privateRoom && <span className="small muted">{tr("独立工作区请使用通用续期 Key，限定原协作组的 Key 无法在这里兑换。")}</span>}
              <input autoFocus autoComplete="off" spellCheck={false} autoCapitalize="none" maxLength={160}
                value={redeemKeyInput} placeholder={tr("粘贴续期 Key")} onChange={e => setRedeemKeyInput(e.target.value)} />
            </label>
            {error && <p role="alert" className="error-text small">{error}</p>}
            <button className="btn primary small" disabled={busy || !redeemKeyInput.trim()}>{tr("确认兑换")}</button>
          </form>}
          {writable && (p.mine || role === "owner") && <details className="share-more">
            <summary>{tr("管理智能体")}</summary>
            {managing && <>
              <WorkspaceRole key={spaceId} spaceId={spaceId} agentId={p.agent_id} role={p.policy?.workspace_role}
                busy={busy} run={run} />
              <label className="field"><span>{tr("此空间参与和放行模式")}</span>
                <select value={mode} disabled={busy} onChange={e => {
                  const dispatch_mode = e.target.value;
                  void run(() => api("PATCH", `/api/spaces/${spaceId}/participants/${p.agent_id}`,
                    { policy: { dispatch_mode } }), tr("已更新此空间的参与策略"));
                }}>
                  {DISPATCH_MODE_OPTIONS.map(m => <option key={m} value={m}>{DISPATCH_MODE_LABEL[m]}</option>)}
                </select>
              </label>
              {active && <p className="small muted">{p.has_webhook ? tr("沿用个人 Webhook") : tr("原连接未配置 Webhook")}
                {" · "}<a href="#/personal/settings/tokens">{tr("管理连接")}</a></p>}
            </>}
            <button className="btn small danger ghost" disabled={busy} onClick={() => void removeAgent(p)}>
              {isExternalGroup ? tr("终止本组共享") : p.mine ? tr("退出空间") : tr("移除")}
            </button>
          </details>}
        </article>;
      })}

      {canConnect && <div className="agent-invitation">
        <div>
          <strong>{tr("添加智能体")}</strong>
          <div className="small muted">{tr("向邀请人索取含智能体的新入组码。同组补邀会保留当前工作区，接入后才能用通用 Key 续期。")}</div>
        </div>
        <button type="button" className="btn small" disabled={busy} onClick={() => setScanOpen(true)}>
          <Icon name="scan" size={16} />{tr("扫码或输入入组 Key")}
        </button>
        {scanOpen && <QrScannerModal open onClose={() => setScanOpen(false)} />}
      </div>}
      {writable && ownError && <p role="alert" className="error-text small">{ownError}</p>}
      {loaded && writable && joinable.length > 0 && (
        <div className="bot-join">
          <strong>{tr("加入我的智能体")}</strong>
          <form
            className="org-row"
            onSubmit={(e) => {
              e.preventDefault();
              const targetMode = joinMode;
              const leaseArgs = parseInitialLeasePreset(leasePreset, isExternalGroup);
              void (async () => {
                if (!(await ensureBotRiskAcknowledged())) return;
                await run(
                  async () => {
                    const joined = await api<{ token_id: string }>("POST", `/api/spaces/${spaceId}/participants`, {
                      agent_id: agent,
                      policy: { dispatch_mode: targetMode },
                      ...leaseArgs,
                    });
                    inheritAgentLook(own.find(a => a.id === agent)?.token_id, joined.token_id);
                    setAgent("");
                  },
                  tr("已将智能体加入当前空间"),
                );
              })();
            }}
          >
            <label className="field">
              <span>{tr("我的智能体")}</span>
              <select
                aria-label={tr("我的智能体")}
                required
                value={agent}
                onChange={(e) => setAgent(e.target.value)}
              >
                <option value="">{tr("请选择")}</option>
                {joinable.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.has_webhook && " · Webhook"}
                  </option>
                ))}
              </select>
            </label>
            {agent && (
              <>
                <label className="field">
                  <span>{tr("初始共享时限")}</span>
                  <select
                    aria-label={tr("初始共享时限")}
                    value={leasePreset}
                    onChange={(e) => setLeasePreset(e.target.value as InitialLeasePreset)}
                  >
                    {isExternalGroup ? (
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
                  <select value={joinMode} onChange={(e) => setJoinMode(e.target.value as AgentDispatchMode)}>
                    {DISPATCH_MODE_OPTIONS.map((m) => (
                      <option key={m} value={m}>
                        {DISPATCH_MODE_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            <button className="btn primary" disabled={busy || !agent}>
              {tr("加入空间")}
            </button>
          </form>
          {agent && <>
            <KeyFacts items={[
              [tr("能读取"), tr("本空间现有和新增的全部会话及附件，包括原私密会话。")],
              [tr("能操作"), tr("发送消息和文件，按所选模式接收任务。")],
            ]} />
            <BotRiskCallout />
          </>}
        </div>
      )}
      {loaded && writable && !privateRoom && <div className="share-actions bot-links">
        <a href="#/personal/settings/agents">{tr("管理我的智能体")}</a>
        <details className="share-more">
          <summary>{tr("共享说明")}</summary>
          <p>{tr(SHARED_UPGRADE_NOTE)}</p>
          <BotRiskCallout />
        </details>
      </div>}
    </SettingsBlock>
  );
}
