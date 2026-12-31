import { KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { getActiveSpaceId, spaceHash, api, ApiToken, AppConfig, Conversation, ExportStatus, HandoffToken, Permission, url, UserRole } from "../api";
import { buildAgentPrompt, containsCredential } from "../agentPrompt";
import { formatBytes, formatDateTime } from "../format";
import { deleteCopy, destination, offered, type Provider, STAGE_STATE } from "./stagingActions";
import { useSingleAction } from "../useActionCooldown";
import Icon from "./Icon";
import { HelpButton } from "./FeatureHelp";
import ConversationPanel from "./ConversationPanel";
import { AgentAvatar, ConversationAvatar } from "./Agent";
import { activity, roleSummary } from "./tokenSummary";
import ShareLinks from "./ShareLinks";
import IngestStreams from "./IngestStreams";
import { type Locale, locale, localized, tk, tr } from "../i18n";
import LangPick from "./LangPick";
import InvitePanel from "./InvitePanel";
import HelpLink from "./HelpLink";

const PERM_LABEL: Record<Permission, string> = localized({ read: tk("读取"), export: tk("导出"), create_conversations: tk("创建会话"), append_messages: tk("追加消息"), upload_attachments: tk("上传附件"), manage_work: tk("管理任务"), execute_work: tk("执行任务"), organize: tk("整理会话") });

interface Staged {
  id: string;
  provider: string;
  state: string;
  expires_at: string;
  delete_reason: string | null;
  last_error: string | null;
  upload_error: string | null;
  delete_attempts: number;
  overdue: boolean;
}

/** A record of tasks claimed in this conversation (any outcome); not a sign of current availability. */
interface ClaimHere {
  token_id: string;
  name: string | null;
  count: number;
  last_claimed_at: string;
  active: boolean;
}

const STATUS: Record<string, string> = localized({ pending: tk("排队中"), building: tk("生成中"), ready: tk("可下载"), failed: tk("失败"), expired: tk("已过期"), revoked: tk("已失效") });


export default function ExportPanel({
  conversation,
  config,
  readOnly = false,
  isSpaceOwner = true,
  role = "user",
  onClose,
}: {
  conversation: Conversation | null;
  config: AppConfig | null;
  readOnly?: boolean;
  isSpaceOwner?: boolean;
  role?: UserRole;
  onClose: () => void;
}) {
  return (
    <ConversationPanel label={tr("导出与智能体")}>
      <div className="panel-head">
        <h3>{tr("导出与智能体")}</h3>
        <button className="icon-btn" onClick={onClose} aria-label={tr("关闭")} title={tr("关闭（Esc）")}>
          <Icon name="close" />
        </button>
      </div>
      {conversation ? (
        <ExportContents readOnly={readOnly} isSpaceOwner={isSpaceOwner} key={conversation.private ? "private" : "open"} conversation={conversation} config={config} role={role} />
      ) : (
        <p className="muted small" role="status">{tr("加载中…")}</p>
      )}
    </ConversationPanel>
  );
}

function ExportContents({ conversation, config, role, readOnly, isSpaceOwner }: { readOnly: boolean; isSpaceOwner: boolean; conversation: Conversation; config: AppConfig | null; role: UserRole }) {
  const canOwnerManage = !getActiveSpaceId() || isSpaceOwner;
  const [exports, setExports] = useState<ExportStatus[] | null>(null);
  const [listError, setListError] = useState("");
  const [snapshotOpen, setSnapshotOpen] = useState(readOnly);
  const listRequest = useRef(0);
  const snapshotTitle = useRef<HTMLHeadingElement>(null);
  const listRetry = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [tokens, setTokens] = useState<HandoffToken[] | null>(null);
  const [claims, setClaims] = useState<ClaimHere[]>([]);
  const [listed, setListed] = useState<ApiToken[] | null>(null);
  const [accessError, setAccessError] = useState("");
  const [picked, setPicked] = useState("");
  const [confirming, setConfirming] = useState<"grant" | "remove" | null>(null);
  const [granting, setGranting] = useState(false);
  const [grantMsg, setGrantMsg] = useState("");
  const [grantedTo, setGrantedTo] = useState<string | null>(null);
  const [handoffCopied, setHandoffCopied] = useState<{ ok: boolean; text: string } | null>(null);
  const copyTimer = useRef<number>();
  const card = useRef<HTMLDivElement>(null);
  const copyBtn = useRef<HTMLButtonElement>(null);
  // Where focus goes after the confirmation closes (its buttons are replaced, so focus would be lost).
  const focusNext = useRef<"grant" | "remove" | "copy" | null>(null);

  const load = useCallback(async () => {
    const request = ++listRequest.current;
    try {
      const r = await api<{ items: ExportStatus[] }>("GET", `/api/conversations/${conversation.id}/exports`);
      if (request === listRequest.current) {
        // The retry button disappears when the list recovers.
        if (listRetry.current && listRetry.current === document.activeElement) {
          setSnapshotOpen(true);
          snapshotTitle.current?.focus({ preventScroll: true });
        }
        if (r.items.length > 0) setSnapshotOpen(true);
        setExports(r.items);
        setListError("");
      }
    } catch (e) {
      if (request === listRequest.current) {
        setSnapshotOpen(true);
        setListError((e as Error).message);
      }
    }
  }, [conversation.id]);

  const loadAccess = useCallback(async () => {
    try {
      const [r, all] = await Promise.all([
        api<{ tokens: HandoffToken[]; claims: ClaimHere[] }>("GET", `/api/conversations/${conversation.id}/agent-access`),
        api<{ items: ApiToken[] }>("GET", "/api/tokens"),
      ]);
      setTokens(r.tokens);
      setClaims(r.claims ?? []);
      setListed(all.items);
      setAccessError("");
      // Never preselect a token that cannot be granted here: with none, nothing is selected.
      setPicked((cur) => cur || r.tokens.find((t) => t.grantable)?.id || "");
    } catch (e) {
      setAccessError((e as Error).message);
    }
  }, [conversation.id]);

  useEffect(() => {
    load();
    loadAccess();
  }, [load, loadAccess]);

  useEffect(() => {
    if (!exports?.some((e) => e.status === "pending" || e.status === "building")) return;
    const t = setTimeout(load, 1200);
    return () => clearTimeout(t);
  }, [exports, load]);

  async function create() {
    setBusy(true);
    setError("");
    try {
      await api("POST", `/api/conversations/${conversation.id}/exports`, { reuse_existing: true });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const selected = tokens?.find((t) => t.id === picked) ?? null;

  useEffect(() => {
    if (confirming) {
      // The safe choice for a withdrawal, the requested action for a grant.
      card.current?.querySelector<HTMLButtonElement>(confirming === "grant" ? ".confirm-box .btn.primary" : ".confirm-box .btn:not(.danger)")?.focus();
      return;
    }
    const want = focusNext.current;
    if (!want) return;
    const el =
      want === "copy"
        ? copyBtn.current
        : card.current?.querySelector<HTMLButtonElement>(want === "grant" ? ".token-actions .btn.primary" : ".token-actions .btn:not(.primary)") ??
          card.current?.querySelector<HTMLButtonElement>(".token-actions .btn");
    focusNext.current = null;
    el?.focus();
  });

  function cancelConfirm() {
    focusNext.current = confirming;
    setConfirming(null);
  }

  function onConfirmKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Escape" || e.nativeEvent.isComposing || granting) return;
    e.preventDefault(); // the panel closes on Escape only when nothing inside handled it
    cancelConfirm();
  }

  async function changeAccess(kind: "grant" | "remove") {
    if (!selected) return;
    setGranting(true);
    setGrantMsg("");
    try {
      await api(kind === "grant" ? "PUT" : "DELETE", `/api/tokens/${selected.id}/conversations/${conversation.id}`);
      setGrantMsg(kind === "grant" ? tr("已授权令牌「{name}」访问此会话。", { name: selected.name }) : tr("已取消令牌「{name}」对此会话的访问；令牌本身和它的其他会话不受影响。", { name: selected.name }));
      setGrantedTo(kind === "grant" ? selected.name : null);
      setHandoffCopied(null);
      await loadAccess();
      focusNext.current = kind === "grant" ? "copy" : "grant";
      setConfirming(null);
    } catch (e) {
      setGrantMsg(tr("操作失败：{message}（授权未改变）", { message: (e as Error).message }));
      await loadAccess();
      focusNext.current = kind;
      setConfirming(null);
    } finally {
      setGranting(false);
    }
  }

  const [promptLang, setPromptLang] = useState<Locale>(locale());
  const prompt = config
    ? buildAgentPrompt({ baseUrl: config.public_base_url, mcpUrl: config.mcp_url, conversationId: conversation.id, title: conversation.title, tokenName: grantedTo ?? undefined, lang: promptLang, spaceWide: !!getActiveSpaceId() })
    : "";

  // Copying never repeats the grant. A failure stays on screen until the next attempt; only the
  // success notice fades.
  async function copyPrompt(from: "handoff" | "prompt") {
    const report = (ok: boolean, text: string) => {
      window.clearTimeout(copyTimer.current);
      if (from === "handoff") setHandoffCopied({ ok, text });
      else setCopied(text);
      if (ok) copyTimer.current = window.setTimeout(() => (from === "handoff" ? setHandoffCopied(null) : setCopied("")), 2500);
    };
    if (!prompt || containsCredential(prompt)) return report(false, tr("无法复制：指令中出现了疑似凭据的内容"));
    try {
      await navigator.clipboard.writeText(prompt);
      report(true, tr("已复制"));
    } catch {
      report(
        false,
        from === "handoff"
          ? tr("访问已授权，但复制失败：浏览器没有允许写入剪贴板。授权已经生效，无需重新授权；可以再点「复制加载指令」重试，或在下方「加载指令」框中手动选中文字复制。")
          : tr("复制失败：浏览器没有允许写入剪贴板。可以重试，或手动选中上面框中的文字复制。"),
      );
    }
  }

  const withAccess = tokens?.filter((t) => t.active && t.has_access) ?? null;
  const usable = withAccess ? withAccess.length : null;
  const expiry = (t: HandoffToken) => (t.expires_at ? formatDateTime(t.expires_at) : tr("不过期"));
  return (
    <>
      <div className="panel-hero">
        <ConversationAvatar id={conversation.id} members={conversation.avatar_token_ids}
          suggestion={conversation.suggestedFinish} size={64} live />
        <div className="panel-hero-title">{conversation.title}</div>
      </div>
      {!readOnly && <>
      {usable !== null && usable > 0 && (
        <section>
          <h4 className="row-head">
            <span className="settings-head-title">
              {tr("复制给 Codex / Claude 的加载指令")}
              <HelpLink topic="mcp" anchor="endpoint" label={tr("MCP 连接说明")} />
            </span>
            <LangPick value={promptLang} onChange={setPromptLang} />
          </h4>
          <div className="copy-box agent-prompt" aria-label={tr("加载指令")}>
            {prompt || tr("加载中…")}
          </div>
          <button className="btn small primary" onClick={() => copyPrompt("prompt")} disabled={!prompt}>{tr("复制给 Codex / Claude 的加载指令")}</button>
          <span className="small muted" role="status">
            {copied && ` ${copied}`}
          </span>
        </section>
      )}
      <AgentsHere conversationId={conversation.id} isPrivate={!!conversation.private} tokens={listed} claims={claims} error={accessError} />
      <section className="handoff" aria-label={tr("授权给智能体")}>
        <div className="row">
          <h4>{usable === 0 ? tr("第 1 步：创建或授权智能体令牌") : tr("授权给智能体")}</h4>
          <HelpButton topic="sharing" />
        </div>
        {usable === 0 && !getActiveSpaceId() && (
          <p className="small muted">
            {tr("先将一个智能体令牌授权给此会话（或新建令牌），即可复制加载指令或直接指派任务。")}
          </p>
        )}
        {conversation.private && !getActiveSpaceId() && <p className="small private-note">{tr("这是私密会话：只有在这里单独授权的智能体能访问。")}</p>}
        {accessError && <div className="error-text small">{tr("无法读取令牌：{accessError}", { accessError })}</div>}
        {!getActiveSpaceId() && tokens && tokens.length > 0 && !tokens.some((t) => t.grantable) && (
          <p className="muted small">
            {tr("暂无可新授权的令牌，可前往")}{" "}
            <a href={`#/settings/tokens/${conversation.id}`}>{tr("令牌设置")}</a> {tr("创建。")}
          </p>
        )}
        {getActiveSpaceId() && <p className="small"><a href={spaceHash("#/settings/space")}>{tr("管理空间中的智能体 →")}</a></p>}
        {tokens && tokens.length === 0 && !getActiveSpaceId() && (
          <div className="muted small">
            {tr("还没有令牌。请先在")} <a href={`#/settings/tokens/${conversation.id}`}>{tr("设置 › 智能体访问令牌")}</a>{tr("创建一个。")}
          </div>
        )}
        {tokens && tokens.length > 0 && (
          <>
            <label className="small">
              {tr("令牌")}
              <select
                value={picked}
                onChange={(e) => {
                  setPicked(e.target.value);
                  setConfirming(null);
                  setGrantMsg("");
                }}
                aria-label={tr("选择令牌")}
              >
                <option value="">{tr("选择令牌…")}</option>
                {tokens.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.has_access ? tr("（已可访问）") : t.legacy ? tr("（旧版令牌）") : t.grantable ? "" : tr("（不可授权）")}
                  </option>
                ))}
              </select>
            </label>
            {selected && (
              <div ref={card} className="token-card small" data-token-id={selected.id}>
                <div>
                  <strong>{selected.name}</strong>
                  {selected.legacy && <span className="pill legacy">{tr("旧版令牌")}</span>}
                </div>
                <div>{tr("权限：{v}", { v: selected.permissions.map((p) => PERM_LABEL[p] ?? p).join(tr("、")) })}</div>
                <div>{tr("有效期至：{v}{v2}", { v: expiry(selected), v2: !selected.active && tr("（已失效）") })}</div>
                <div className="access-state">{tr("访问此会话：{v}", { v: selected.via === "space"
                    ? tr("当前空间的全部会话（包括以后新建的）")
                    : selected.via === "legacy"
                    ? tr("已可访问（旧版令牌可访问所有非私密会话）")
                    : selected.via === "all_but_private"
                      ? tr("已可访问（它的范围是全部会话，私密的除外）")
                      : selected.has_access
                        ? tr("已可访问（单独授权，共 {conversation_count} 个会话）", { conversation_count: selected.conversation_count })
                        : selected.legacy
                          ? tr("不能访问（私密会话，旧版令牌不能单独授权）")
                          : tr("尚未授权{v}", { v: selected.all_but_private ? tr("（私密会话需要单独授权）") : tr("（目前可访问 {v} 个会话）", { v: selected.conversation_count ?? 0 }) }) })}</div>
                {selected.issue && selected.issue !== "legacy" && !selected.has_access && (
                  <div className="muted">
                    {issueText(selected)} {canOwnerManage && <a href={spaceHash("#/settings/tokens")}>{tr("前往令牌设置")}</a>}
                  </div>
                )}
                {selected.legacy && (
                  <div className="muted">
                    {issueText(selected)} {canOwnerManage && <a href={spaceHash("#/settings/tokens")}>{tr("前往令牌设置")}</a>}
                  </div>
                )}
                {selected.has_access && !selected.legacy && selected.issue && selected.issue !== "shared_space" && <div className="muted">{issueText(selected)}</div>}
                {canOwnerManage && confirming === null && (
                  <div className="row token-actions">
                    {selected.grantable && (
                      <button className="btn primary small" onClick={() => setConfirming("grant")}>{tr("授权给智能体")}</button>
                    )}
                    {selected.removable && (
                      <button className="btn small" onClick={() => setConfirming("remove")}>{tr("取消此会话的授权")}</button>
                    )}
                  </div>
                )}
                {confirming === "grant" && (
                  <div className="confirm-box" role="alertdialog" aria-label={tr("确认授权")} onKeyDown={onConfirmKey}>
                    <div>
                      {tr("将会话「{title}」（{id}）授权给令牌「{name}」？", { title: conversation.title, id: conversation.id, name: selected.name })}
                    </div>
                    <div className="muted">{tr("只添加这一个会话。权限（{v}）、有效期（{v2}）和已单独授权的 {v3} 个会话保持不变。使用该令牌的智能体下次请求时即可搜索、读取和导出此会话。", { v: selected.permissions.map((p) => PERM_LABEL[p] ?? p).join(tr("、")), v2: expiry(selected), v3: selected.conversation_count ?? 0 })}</div>
                    {writePerms(selected).length > 0 && (
                      <div className="write-note">
                        {tr("它还能在此会话中：")}<strong>{writePerms(selected).map((p) => PERM_LABEL[p] ?? p).join(tr("、"))}</strong>{tr("。")}
                      </div>
                    )}
                    <div className="row">
                      <button className="btn primary small" onClick={() => changeAccess("grant")} disabled={granting}>
                        {granting ? tr("授权中…") : tr("确认授权")}
                      </button>
                      <button className="btn small" onClick={cancelConfirm} disabled={granting}>{tr("取消")}</button>
                    </div>
                  </div>
                )}
                {confirming === "remove" && (
                  <div className="confirm-box" role="alertdialog" aria-label={tr("确认取消授权")} onKeyDown={onConfirmKey}>
                    <div>{tr("取消令牌「{name}」对会话「{title}」的访问？", { name: selected.name, title: conversation.title })}</div>
                    <div className="muted">{tr("它将不能再搜索、读取或导出此会话，之前为此会话签发的下载链接也会失效。令牌本身、权限、有效期和其他会话不受影响。 {v}", { v: selected.conversation_count === 1 && tr(" 这是它唯一的会话，取消后它暂时不能访问任何会话。") })}</div>
                    <div className="row">
                      <button className="btn danger small" onClick={() => changeAccess("remove")} disabled={granting}>
                        {granting ? tr("处理中…") : tr("确认取消授权")}
                      </button>
                      <button className="btn small" onClick={cancelConfirm} disabled={granting}>{tr("返回")}</button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {grantMsg && (
              <div className={tr("small {v}", { v: grantMsg.startsWith(tr("操作失败")) ? "error-text" : "notice-inline" })} role="status">
                {grantMsg}
              </div>
            )}
            {grantedTo && (
              <div className="small">
                {tr("下一步：把加载指令交给使用令牌「{name}」的智能体。", { name: grantedTo })}{" "}
                <button ref={copyBtn} className="btn small primary" onClick={() => copyPrompt("handoff")} disabled={!prompt}>{tr("复制加载指令")}</button>
                <div role="status" className={handoffCopied && !handoffCopied.ok ? "error-text" : "muted"}>
                  {handoffCopied?.text}
                </div>
              </div>
            )}
          </>
        )}
      </section>
      <details className="panel-fold">
        <summary>{tr("外部消息流接入（企微 / 自建脚本）")}</summary>
        <IngestStreams conversation={conversation} config={config} />
      </details>
      {canOwnerManage && (
        <>
          <details className="panel-fold">
            <summary>{tr("邀请外部智能体")}</summary>
            <InvitePanel conversation={conversation} config={config} />
          </details>
          <details className="panel-fold">
            <summary>{tr("免登录分享链接")}</summary>
            <ShareLinks conversationId={conversation.id} isPrivate={!!conversation.private} />
          </details>
        </>
      )}
      {usable === 0 && (
        <details className="panel-fold">
          <summary>{tr("预览加载指令（授权后可用）")}</summary>
          <div className="row-head" style={{ marginTop: 8 }}>
            <HelpLink topic="mcp" anchor="endpoint" label={tr("MCP 连接说明")} />
            <LangPick value={promptLang} onChange={setPromptLang} />
          </div>
          <div className="copy-box agent-prompt" aria-label={tr("加载指令")}>
            {prompt || tr("加载中…")}
          </div>
          <button className="btn small" onClick={() => copyPrompt("prompt")} disabled={!prompt}>{tr("复制给 Codex / Claude 的加载指令")}</button>
          <span className="small muted" role="status">
            {copied && ` ${copied}`}
          </span>
        </details>
      )}
      </>}
      <details
        className="panel-fold"
        open={snapshotOpen}
        onToggle={(e) => setSnapshotOpen(e.currentTarget.open)}
      >
        <summary>{tr("快照导出（ZIP）")}</summary>
        <section>
          <div className="settings-head-title">
            <h4 ref={snapshotTitle} tabIndex={-1}>{tr("快照导出（ZIP）")}</h4>
            <HelpLink topic="sharing" anchor="export" label={tr("快照说明")} />
          </div>
          <p className="muted small">{tr("包含文字与全部原始附件，保留 {v} 小时。", { v: config?.export_ttl_hours ?? 24 })}</p>
          <button className="btn primary small" onClick={create} disabled={busy || readOnly}>
            {busy ? tr("创建中…") : tr("创建快照导出")}
          </button>
          {error && <div className="error-text">{error}</div>}
          {listError ? (
            <div className="inline-alert" role="alert">
              <span>{tr("无法加载导出列表：{error}", { error: listError })}</span>
              <button ref={listRetry} className="btn small" onClick={e => {
                e.currentTarget.focus({ preventScroll: true });
                void load();
              }}>{tr("重试")}</button>
            </div>
          ) : !exports ? (
            <div className="muted small pad-y" role="status">{tr("加载中…")}</div>
          ) : exports.length === 0 && <div className="muted small pad-y">{tr("尚无导出")}</div>}
          {exports?.map((e) => (
            <ExportCard key={e.export_id} e={e} config={config} isAdmin={!readOnly && role === "admin"} />
          ))}
        </section>
      </details>
    </>
  );
}

/** Who can reach this conversation and who has claimed tasks in it, from records only. The same
 *  activity wording as the token list; a past claim is shown as a record, never as availability. */
/** What a token may do besides reading and exporting (named before granting it a conversation). */
const writePerms = (t: { permissions: Permission[] }) => t.permissions.filter((p) => p !== "read" && p !== "export");

function AgentsHere({ conversationId, isPrivate, tokens, claims, error }: { conversationId: string; isPrivate: boolean; tokens: ApiToken[] | null; claims: ClaimHere[]; error: string }) {
  // Granted one by one, or (unless 私密) through a broad scope: "all but private" or a legacy token.
  const explicitly = (t: ApiToken) => t.conversations.some((c) => c.id === conversationId);
  const reach = tokens?.filter((t) => t.active && (t.space_wide || explicitly(t) || (!isPrivate && (t.all_conversations || t.all_but_private)))) ?? null;
  const spaceWide = reach?.filter((t) => t.space_wide) ?? [];
  const scoped = reach?.filter((t) => !t.space_wide && !t.all_conversations && explicitly(t)) ?? [];
  const broad = reach?.filter((t) => !t.space_wide && !t.all_conversations && !explicitly(t)) ?? [];
  const legacy = reach?.filter((t) => !t.space_wide && t.all_conversations) ?? [];
  const byToken = new Map(claims.map((c) => [c.token_id, c]));
  const reachIds = new Set(reach?.map((t) => t.id));
  const former = claims.filter((c) => !reachIds.has(c.token_id));
  const claimText = (c: ClaimHere) => tr("在这里领取过 {count} 次任务，最近一次 {v}", { count: c.count, v: formatDateTime(c.last_claimed_at) });
  const row = (t: ApiToken) => {
    const c = byToken.get(t.id);
    return (
      <li key={t.id} className="here-row" data-token-id={t.id}>
        <AgentAvatar seed={t.id} size={26} />
        <span className="here-text">
          <span className="token-name">{t.name}</span>
          <span className="token-role">{roleSummary(t)}</span>
          <span className="here-activity">{activity(t)}</span>
          {c && <span className="here-claims">{claimText(c)}</span>}
        </span>
      </li>
    );
  };
  const worked = claims.map((c) => tr("「{v}」{count} 次", { v: c.name ?? tr("已删除的令牌"), count: c.count })).join(tr("、"));
  return (
    <section className="agents-here" aria-label={tr("这个会话里的智能体")}>
      <h4>
        {tr("这个会话里的智能体")}
        <HelpLink topic="tokens" anchor="activity" label={tr("智能体活动说明")} />
      </h4>
      {error && <div className="error-text small">{tr("无法读取令牌：{error}", { error })}</div>}
      {!reach && !error && <div className="muted small">{tr("加载中…")}</div>}
      {reach && (
        <>
          <p className="small here-summary">
            {reach.length === 0
              ? tr("目前没有有效令牌能访问此会话。")
              : tr("可访问：{v}。", { v: [spaceWide.length && tr("{n} 个空间协作智能体", { n: spaceWide.length }), scoped.length && tr("{n} 个单独授权的令牌", { n: scoped.length }), broad.length && tr("{n} 个「全部会话」令牌", { n: broad.length }), legacy.length && tr("{n} 个旧版令牌", { n: legacy.length })].filter(Boolean).join(tr("、")) })}
            {isPrivate && !getActiveSpaceId() && tr(" 这是私密会话，只有单独授权的令牌能访问。")}
            <br />
            {claims.length ? tr("在这里领取过任务：{worked}。", { worked }) : tr("没有在这里领取任务的记录。")}
          </p>
          {(spaceWide.length > 0 || scoped.length > 0 || broad.length > 0) && <ul className="here-rows">{[...spaceWide, ...scoped, ...broad].map(row)}</ul>}
          {legacy.length > 0 && (
            <details className="panel-fold here-legacy">
              <summary>{tr("{n} 个旧版令牌可访问全部非私密会话", { n: legacy.length })}</summary>
              <ul className="here-rows">{legacy.map(row)}</ul>
            </details>
          )}
          {former.length > 0 && (
            <>
              <div className="muted small">{tr("以前在这里领取过任务、现在不能访问此会话：")}</div>
              <ul className="here-rows">
                {former.map((c) => (
                  <li key={c.token_id} className="here-row" data-token-id={c.token_id}>
                    <AgentAvatar seed={c.token_id} size={26} />
                    <span className="here-text">
                      <span className="token-name">{c.name ?? tr("已删除的令牌")}</span>
                      <span className="here-activity">{c.active ? tr("已不在此会话的访问范围内") : tr("令牌已吊销或过期")}</span>
                      <span className="here-claims">{claimText(c)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="muted small">
            <a href={`#/settings/tokens`}>{tr("管理令牌")}</a>
          </p>
        </>
      )}
    </section>
  );
}

function ExportCard({ e, config, isAdmin }: { e: ExportStatus; config: AppConfig | null; isAdmin: boolean }) {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [staged, setStaged] = useState<Staged[]>([]);
  const [provider, setProvider] = useState("");
  const [ttlHours, setTtlHours] = useState(config?.staging_default_ttl_hours ?? 24);
  const [confirm, setConfirm] = useState(false);
  const [msg, setMsg] = useState("");
  const [open, setOpen] = useState(false);

  const loadStaged = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const r = await api<{ items: Staged[] }>("GET", `/api/staging?export_id=${e.export_id}`);
      setStaged(r.items);
    } catch (err) {
      setMsg((err as Error).message);
    }
  }, [e.export_id, isAdmin]);

  useEffect(() => {
    if (!isAdmin || !open || e.status !== "ready") return;
    let current = true;
    setProviders(null);
    setConfirm(false);
    setMsg("");
    api<{ items: Provider[] }>("GET", "/api/staging/providers")
      .then((r) => {
        if (!current) return;
        const usable = r.items.filter(p => offered(p) && p.configured);
        setProviders(usable);
        setProvider(usable[0]?.provider ?? "");
      })
      .catch((err) => { if (current) setMsg((err as Error).message); });
    loadStaged();
    return () => { current = false; };
  }, [isAdmin, open, e.status, loadStaged]);

  useEffect(() => {
    if (!staged.some((s) => ["pending", "uploading", "deleting"].includes(s.state))) return;
    const t = setTimeout(loadStaged, 2000);
    return () => clearTimeout(t);
  }, [staged, loadStaged]);

  const maxHours = config?.staging_max_ttl_hours ?? 168;
  const canStage = confirm && ttlHours >= 0.1 && ttlHours <= maxHours && providers?.some(p => p.provider === provider);
  const stage = useSingleAction(async () => {
    if (!canStage) return;
    setSubmitting(true);
    setMsg("");
    try {
      await api("POST", "/api/staging", { export_id: e.export_id, provider, ttl_seconds: Math.round(ttlHours * 3600), confirm_transfer: confirm });
      setConfirm(false);
      loadStaged();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  });

  async function link(s: Staged) {
    try {
      const r = await api<{ url: string; url_expires_at: string }>("POST", `/api/staging/${s.id}/download`);
      window.open(r.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  return (
    <div className={`export-card ${e.status}`}>
      <div className="export-top">
        <span className={`pill ${e.status}`}>{STATUS[e.status] ?? e.status}</span>
        <span className="muted small">{formatDateTime(e.created_at)}</span>
      </div>
      <div className="small">
        {tr("快照：截至第 {seq} 条消息 · {messages} 条消息 · {attachments} 个附件 · {size}", { seq: e.snapshot.boundary.max_seq_inclusive, messages: e.counts.messages, attachments: e.counts.attachments, size: formatBytes(e.total_attachment_bytes) })}
        {e.context && (e.context.has_description || e.context.pinned_messages > 0) &&
          tr(" · {v}", { v: [e.context.has_description && tr("含会话说明"), e.context.pinned_messages > 0 && tr("{n} 条置顶", { n: e.context.pinned_messages })].filter(Boolean).join(tr("、")) })}
      </div>
      {(e.status === "pending" || e.status === "building") && (
        <div className="progress">
          <div style={{ width: `${Math.round(e.progress.fraction * 100)}%` }} />
        </div>
      )}
      {e.status === "ready" && e.archive && (
        <>
          <div className="row">
            <a className="btn small" href={url(`/api/exports/${e.export_id}/archive`)}>{tr("下载 ZIP（{v}）", { v: formatBytes(e.archive.size_bytes) })}</a>
            {isAdmin && (
              <button className="btn small" onClick={() => setOpen((v) => !v)}>
                {open ? tr("收起") : tr("暂存副本")}
              </button>
            )}
          </div>
          <details className="panel-fold">
            <summary>{tr("校验值与过期时间")}</summary>
            <div className="small mono" title="ZIP SHA-256">
              SHA-256 {e.archive.sha256.slice(0, 16)}… · {formatBytes(e.archive.size_bytes)}
            </div>
            <div className="small muted">{tr("过期时间 {v}", { v: formatDateTime(e.expires_at) })}</div>
          </details>
        </>
      )}
      {e.status === "revoked" && <div className="muted small">{tr("包含已删除的资料，此导出包已失效且不能再下载；如需导出请重新生成。")}</div>}
      {e.status === "failed" && e.error && (
        <div className="error-text small">
          {e.error.code}{tr("：")}{String((e.error.detail as { message?: string }).message ?? "")}
          {Array.isArray((e.error.detail as { attachments?: unknown[] }).attachments) && (
            <ul>
              {((e.error.detail as { attachments: { original_name: string; problem: string }[] }).attachments).map((a, i) => (
                <li key={i}>{tr("{original_name}：{problem}", { original_name: a.original_name, problem: a.problem })}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {isAdmin && open && e.status === "ready" && (
        <div className="stage-box">
          {providers === null ? (msg ? null : <span className="muted small">{tr("加载中…")}</span>) : providers.length === 0 ? (
            <div className="muted small">{tr("暂无可用的暂存位置，请在设置中检查导出暂存。")}</div>
          ) : (
            <>
              {providers.length === 1 ? (
                <div className="small">{tr("暂存位置")} · <strong>{destination(provider)}</strong></div>
              ) : (
                <label className="small">
                  {tr("暂存位置")}
                  <select disabled={submitting} value={provider} onChange={(ev) => { setProvider(ev.target.value); setConfirm(false); }}>
                    {providers.map((p) => <option key={p.provider} value={p.provider}>{destination(p.provider)}</option>)}
                  </select>
                </label>
              )}
              <label className="small">
                {tr("保留时长（小时，最长")} {maxHours}{tr("）")}
                <input type="number" min={0.1} max={maxHours} step={0.1} disabled={submitting} value={ttlHours} onChange={(ev) => { setTtlHours(Number(ev.target.value)); setConfirm(false); }} />
              </label>
              <label className="check small">
                <input type="checkbox" disabled={submitting} checked={confirm} onChange={(ev) => setConfirm(ev.target.checked)} />
                {tr("我确认将此导出副本传输到所选存储，到期后由系统删除副本")}
              </label>
              <button className="btn primary small" disabled={submitting || !canStage} onClick={stage}>{tr("开始暂存")}</button>
            </>
          )}
          {msg && <div className="error-text small">{msg}</div>}
          {staged.map((s) => (
            <div key={s.id} className="staged-row small">
              <span className={`pill ${s.state}`}>{STAGE_STATE[s.state] ?? s.state}</span> {destination(s.provider)} {tr("· 到期")} {formatDateTime(s.expires_at)}
              {s.upload_error && <div className="error-text">{tr("上传失败：{upload_error}", { upload_error: s.upload_error })}</div>}
              {s.last_error && <div className="error-text">{tr("删除重试 {delete_attempts} 次：{last_error}", { delete_attempts: s.delete_attempts, last_error: s.last_error })}</div>}
              {s.overdue && <div className="error-text">{tr("已超过到期时间仍未确认删除")}</div>}
              {s.state === "active" && (
                <div className="row">
                  <button className="link-btn" onClick={() => link(s)}>{tr("获取下载链接")}</button>
                  <button className="link-btn" onClick={() => deleteCopy(s.id, loadStaged)}>{tr("立即删除")}</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Why a token cannot be granted here, by the server's issue code (its issue_text is Chinese only). */
function issueText(t: HandoffToken): string {
  switch (t.issue) {
    case "shared_space":
      return tr("当前空间的全部会话（包括以后新建的）");
    case "revoked":
      return tr("令牌已吊销，不能授权。");
    case "expired":
      return tr("令牌已过期，不能授权；请创建新令牌。");
    case "legacy":
      return tr("旧版令牌：可访问所有非私密会话，不能单独授权私密会话。不会被自动转换；需要时请在设置中创建替代令牌。");
    case "missing_read_export":
      return tr("缺少“导出”或“执行 / 写入”权限。可在设置中编辑这个令牌的权限后再授权。");
    default:
      return t.issue_text ?? "";
  }
}
