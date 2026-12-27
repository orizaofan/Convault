import Staging from "./Staging";
import { useActionCooldown, useSingleAction } from "../useActionCooldown";
import { BotCheck, BotConnect } from "./BotConnect";
import FeishuInbox from "./FeishuInbox";
import { getActiveSpaceId } from "../api";
import WorkerHealth from "./WorkerHealth";
import { navigate, RouteVisible, useWebPhone } from "../layout";
import { useMobileBack } from "./useMobileBack";
import { HelpButton } from "./FeatureHelp";
import { SettingsReadNotice, useSettingsRead } from "./SettingsRead";
import { useContext, ChangeEvent, FormEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccountUsage, api, ApiToken, AppConfig, Conversation, Permission, SpaceSummary, spaceHash, ToolTraceItem, ToolTraceResponse, ToolTraceStats, uploadAccountAvatar, UserRole, WebhookAuthMode, WebhookEventKind } from "../api";
import { confirmDialog, notify } from "./Dialog";
import { enforcementLine } from "./RunnerSetup";
import { AgentAvatar, lastPollProblem } from "./Agent";
import { activity, EXECUTOR, PRESETS, READ_ONLY, RECORDER, roleSummary, samePermissions } from "./tokenSummary";
import Icon, { type IconName } from "./Icon";
import "./TokenCreation.css";
import HelpLink from "./HelpLink";
import { ensureBotRiskAcknowledged } from "./OnboardingGuide";
import Steward from "./Steward";
import ProjectSteward from "./ProjectSteward";
import OrganizationSettings, { SHARED_UPGRADE_NOTE } from "./OrganizationSettings";
import MyAgents from "./MyAgents";
import SpaceSettings from "./SpaceSettings";
import UsersAdmin from "./UsersAdmin";
import TraceExport from "./TraceExport";
import TraceRow, { formatDuration } from "./TraceRow";
import TraceWaterfall, { AgentCallStrip, traceRange } from "./TraceWaterfall";
import { formatBytes, formatDateTime } from "../format";
import { intlLocale, tr, tk, localized } from "../i18n";
import LangSwitch from "./LangSwitch";
import GoogleAuthButton, { useGoogleAuthNotice } from "./GoogleAuthButton";
import UserAvatar, { prepareAvatarUploadBlob } from "./UserAvatar";
import AppearanceSettings from "../characters/AppearanceSettings";
import BreakableName from "./BreakableName";
import BackupStatus from "./BackupStatus";
import LocalCacheManager from "./LocalCacheManager";
import LoginSessions from "./LoginSessions";
import "./account-usage.css";
import "./SettingsDetails.css";
import { desktopNotifyEnabled, notificationsSupported, toggleDesktopNotify } from "../events";

import { ADMIN_ONLY_TABS, SETTINGS_TABS, SPACE_TABS } from "./settingsTabs";

const TAB_META: Record<string, { icon: IconName; color: string }> = {
  agents: { icon: "users", color: "c-blue" },
  organizations: { icon: "users", color: "c-green" },
  space: { icon: "users", color: "c-blue" },
  tokens: { icon: "key", color: "c-orange" },
  appearance: { icon: "palette", color: "c-purple" },
  steward: { icon: "sparkle", color: "c-indigo" },
  traces: { icon: "activity", color: "c-teal" },
  account: { icon: "user", color: "c-slate" },
  users: { icon: "users", color: "c-green" },
  staging: { icon: "cloud", color: "c-blue" },
  im: { icon: "chat", color: "c-pink" },
  status: { icon: "server", color: "c-gray" },
};

export default function Settings({
  tab,
  arg,
  config,
  role = "user",
  userId = null,
  onAvatarChange,
  activeSpace = null,
  onSpacesChanged,
  onExitSpace,
  backHash = "#/",
}: {
  tab: string;
  arg?: string;
  config: AppConfig | null;
  role?: UserRole;
  userId?: number | null;
  onAvatarChange?: (url: string | null) => void;
  activeSpace?: SpaceSummary | null;
  onSpacesChanged?: () => void;
  onExitSpace?: () => void;
  backHash?: string;
}) {
  const visible = useContext(RouteVisible);
  const isAdmin = role === "admin";
  const inSpace = activeSpace != null;
  const privateRoom = activeSpace?.kind === "external_room";
  const userTabs = privateRoom ? SETTINGS_TABS.filter(([k]) => k === "space" || k === "appearance") : inSpace
    ? SETTINGS_TABS.filter(([k]) => SPACE_TABS.has(k) && (activeSpace.role === "owner" || !["tokens", "steward"].includes(k)))
    : SETTINGS_TABS.filter(([k]) => k !== "space" && !ADMIN_ONLY_TABS.has(k));
  const adminTabs = !inSpace && isAdmin ? SETTINGS_TABS.filter(([k]) => ADMIN_ONLY_TABS.has(k)) : [];
  const allowedTabs = new Set([...userTabs.map(([k]) => k), ...adminTabs.map(([k]) => k)]);
  const activeTab = allowedTabs.has(tab) ? tab : inSpace ? "space" : "tokens";
  const traceTab = userTabs.find(([k]) => k === "traces");
  const [maintenanceOpen, setMaintenanceOpen] = useState(activeTab === "traces");
  useEffect(() => {
    if (activeTab === "traces") setMaintenanceOpen(true);
  }, [activeTab]);
  const activeLink = useRef<HTMLAnchorElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const webPhone = useWebPhone();
  const [directory, setDirectory] = useState(false);
  const showDirectory = webPhone && visible && directory;
  const closeDirectory = () => {
    setDirectory(false);
    requestAnimationFrame(() => title.current?.focus({ preventScroll: true }));
  };
  useMobileBack(showDirectory, closeDirectory, true);
  useEffect(() => { setDirectory(false); }, [activeTab, visible, webPhone]);
  useEffect(() => {
    if (!showDirectory) return;
    activeLink.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      // The mounted form underneath must not discard its draft on the same Escape.
      event.preventDefault();
      closeDirectory();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [showDirectory]);

  useEffect(() => {
    const link = activeLink.current;
    const nav = link?.parentElement;
    if (!link || !nav || (webPhone && !showDirectory)) return;
    const reveal = () => link.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(nav);
    return () => resize.disconnect();
  }, [activeTab, activeTab === "traces" && maintenanceOpen, webPhone, showDirectory]);
  const returnTo = backHash && !backHash.includes("/settings") ? backHash : spaceHash("#/");
  const pageTitle = privateRoom ? tr("独立工作区") : inSpace ? tr("{name} · 空间设置", { name: activeSpace.name }) : tr("设置");
  const phoneLabels: Record<string, string> = {
    account: tr("头像与账户"), agents: tr("我的机器人"), tokens: tr("机器人接入"),
  };
  const activeLabel = phoneLabels[activeTab] ?? (privateRoom && activeTab === "space"
    ? tr("独立工作区") : SETTINGS_TABS.find(([k]) => k === activeTab)?.[1]);
  const renderTab = ([k, label]: [string, string]) => {
    const meta = TAB_META[k] ?? { icon: "settings" as IconName, color: "c-gray" };
    return (
      <a
        key={k}
        ref={activeTab === k ? activeLink : undefined}
        data-phone-label={phoneLabels[k]}
        href={spaceHash(`#/settings/${k}`)}
        className={activeTab === k ? "active" : ""}
        aria-current={activeTab === k ? "page" : undefined}
      >
        <span className={`settings-tab-icon ${meta.color}`} aria-hidden="true">
          <Icon name={meta.icon} size={14} />
        </span>
        <span>{privateRoom && k === "space" ? tr("独立工作区") : label}</span>
      </a>
    );
  };
  return (
    <div className="settings" data-cv-settings={webPhone ? activeTab : undefined}
      data-cv-index={showDirectory || undefined} data-cv-team={webPhone && inSpace ? true : undefined}
      data-phone-settings={visible ? "1" : undefined}
      data-settings-tab={activeTab} data-settings-title={activeLabel} data-settings-directory={tr("全部设置")}
      data-settings-space={inSpace ? pageTitle : undefined}>
      <header className="conv-header">
        <div className="title-wrap">
          <h2 data-phone-part="settings-heading">
            {showDirectory ? (
              <button type="button" className="icon-btn" aria-label={tr("返回")} onClick={closeDirectory}>
                <Icon name="back" size={18} />
              </button>
            ) : <a className="icon-btn" data-phone-part="settings-back" href={returnTo} aria-label={tr("返回会话")} title={tr("返回会话")}>
              <Icon name="back" size={18} />
            </a>}
            <span>{pageTitle}</span>
            {webPhone && (
              <button ref={title} type="button" className="cv-settings-title"
                aria-label={showDirectory ? tr("全部设置") : activeLabel + " · " + tr("全部设置")}
                aria-expanded={showDirectory} disabled={showDirectory} onClick={() => setDirectory(true)}>
                {showDirectory ? tr("全部设置") : activeLabel}
              </button>
            )}
          </h2>
        </div>
        <div className="header-actions">
          {inSpace && onExitSpace && (
            <button type="button" className="btn small ghost" aria-label={tr("返回我的空间")} onClick={onExitSpace}>
              <Icon name="user" size={15} />
              {tr("返回我的空间")}
            </button>
          )}
          <a className="btn small ghost" data-phone-part="settings-help" href="#/help"
            onClick={showDirectory ? e => { e.preventDefault(); navigate("#/help"); } : undefined} aria-label={tr("帮助文档")} title={tr("帮助文档")}>
            <Icon name="book" size={15} />
            {!privateRoom && tr("帮助文档")}
          </a>
        </div>
      </header>
      <div className="settings-body">
        <nav className="settings-tabs" data-phone-part="settings-tabs" aria-label={tr("设置分类")}
          data-cv-space={showDirectory && inSpace ? pageTitle : undefined}
          onClick={event => {
            if (!showDirectory || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            const link = (event.target as Element).closest("a");
            if (!link) return;
            event.preventDefault();
            if (link.hash !== location.hash) navigate(link.hash);
            closeDirectory();
          }}>
          {userTabs.filter(([k]) => k !== "traces").map(renderTab)}
          {adminTabs.length > 0 && <div className="settings-tabs-sep" aria-hidden="true" />}
          {adminTabs.map(renderTab)}
          {traceTab && <>
            <button type="button" className="maintenance-toggle" aria-expanded={maintenanceOpen}
              onClick={(e) => {
                const trigger = e.currentTarget;
                if (!maintenanceOpen) requestAnimationFrame(() =>
                  trigger.nextElementSibling?.scrollIntoView({ block: "nearest", inline: "nearest" }));
                setMaintenanceOpen(open => !open);
              }}>
              <span className="settings-tab-icon" aria-hidden="true"><Icon name="settings" /></span>
              {tr("维护工具")}
              <Icon name={maintenanceOpen ? "chevronDown" : "chevron"} size={14} />
            </button>
            {maintenanceOpen && renderTab(traceTab)}
          </>}
        </nav>
        {/* Keyed by section: each one starts at the top of the shared scrolling surface. */}
        <div className="settings-content" data-phone-part="settings-content" key={activeTab}>
          {activeTab === "space" && activeSpace && (
            <SpaceSettings key={activeSpace.id}
              showInvite={arg === "invite"}
              spaceId={activeSpace.id}
              currentUserId={userId}
              systemRole={role}
              onSpacesChanged={() => onSpacesChanged?.()}
              onExitSpace={() => onExitSpace?.()}
            />
          )}
          {activeTab === "organizations" && !inSpace && <OrganizationSettings currentUserId={userId} />}
          {activeTab === "agents" && !inSpace && <MyAgents />}
          {activeTab === "tokens" && <Tokens config={config} preselect={arg} />}
          {activeTab === "appearance" && <AppearanceSettings />}
          {activeTab === "steward" && (activeSpace ? <ProjectSteward key={activeSpace.id} spaceId={activeSpace.id} /> : <Steward />)}
          {activeTab === "users" && !inSpace && isAdmin && <UsersAdmin currentUserId={userId} />}
          {activeTab === "staging" && !inSpace && isAdmin && <Staging />}
          {activeTab === "im" && !inSpace && isAdmin && <Im />}
          {activeTab === "traces" && <Traces canExport={!activeSpace || activeSpace.role === "owner" || activeSpace.role === "admin"} />}
          {activeTab === "status" && !inSpace && isAdmin && <Status config={config} />}
          {activeTab === "account" && !inSpace && <Account onAvatarChange={onAvatarChange} />}
        </div>
      </div>
    </div>
  );
}

const EXPIRY_CHOICES = [7, 30, 90, 180, 365];

const PERMS: [Permission, string, string][] = localized([
  ["read", tk("读取"), tk("读取所选会话的消息与附件")],
  ["export", tk("导出"), tk("生成并下载所选会话的快照导出")],
  ["create_conversations", tk("创建会话"), tk("新建会话（仅自动获得自己创建的会话）")],
  ["append_messages", tk("追加消息"), tk("向可访问的会话追加笔记")],
  ["upload_attachments", tk("上传附件"), tk("上传原始文件并附加到消息")],
  ["manage_work", tk("管理任务"), tk("创建、更新或指派任务给执行者")],
  ["execute_work", tk("执行任务"), tk("领取指派的任务、提问并提交结果")],
  ["organize", tk("整理会话"), tk("按要求归档、恢复、改标题、写说明或建立索引，可在管家撤销")],
]);
const permLabel = (p: string) => PERMS.find(([k]) => k === p)?.[1] ?? p;

function togglePermIn(perms: Set<Permission>, p: Permission): Set<Permission> {
  const next = new Set(perms);
  if (next.has(p)) next.delete(p);
  else next.add(p);
  if (p === "upload_attachments" && next.has(p)) next.add("append_messages");
  if (p === "append_messages" && !next.has(p)) next.delete("upload_attachments");
  if ((p === "manage_work" || p === "execute_work" || p === "organize") && next.has(p)) next.add("read");
  if (p === "read" && !next.has(p)) ["manage_work", "execute_work", "organize"].forEach((x) => next.delete(x as Permission));
  return next;
}

/** What a token can do: presets first with one explanation; the individual permissions fold away. */
function PermissionChooser({ perms, onChange, legacy = false }: { perms: Set<Permission>; onChange: (p: Set<Permission>) => void; legacy?: boolean }) {
  const allowed = (k: Permission) => !legacy || READ_ONLY.includes(k);
  const preset = PRESETS.find(([, set]) => samePermissions(perms, set));
  const listed = PERMS.filter(([k]) => perms.has(k)).map(([, label]) => label);
  return (
    <>
      {!legacy && (
        <div className="preset-row" role="group" aria-label={tr("权限预设")}>
          {PRESETS.map(([label, set]) => (
            <button key={label} type="button" className={`chip ${samePermissions(perms, set) ? "active" : ""}`} aria-pressed={samePermissions(perms, set)} onClick={() => onChange(new Set(set))}>
              {label}
            </button>
          ))}
        </div>
      )}
      <p className="perm-explain">
        {legacy
          ? tr("旧版全会话令牌只能有读取 / 导出权限。需要其他权限时，请创建限定会话的替代令牌。")
          : preset
            ? preset[2]
            : listed.length
              ? tr("自定义：{v}。", { v: listed.join(tr("、")) })
              : tr("还没有选择任何权限。")}
      </p>
      <details className="perm-details">
        <summary>{tr("逐项调整权限（已选 {n} 项）", { n: perms.size })}</summary>
        {PERMS.filter(([k]) => allowed(k)).map(([k, label, hint]) => (
          <label key={k} className="check">
            <input type="checkbox" checked={perms.has(k)} onChange={() => onChange(togglePermIn(perms, k))} />
            <span>
              <strong>{label}</strong> <span className="muted">{hint}</span>
            </span>
          </label>
        ))}
      </details>
    </>
  );
}

/** What an empty conversation selection means for these permissions (never "everything"). */
function emptyScopeNote(perms: ReadonlySet<Permission> | Permission[]): string {
  const has = (p: Permission) => (Array.isArray(perms) ? perms.includes(p) : perms.has(p));
  if (has("execute_work") && has("create_conversations")) return tr("可以不选：令牌只获得它创建的会话和指派给它的任务所在的会话。");
  if (has("execute_work")) return tr("可以不选：执行端只获得指派给它的任务所在的会话，不是全部会话。");
  if (has("create_conversations")) return tr("可以不选：令牌只获得它自己创建的会话，不是全部会话。");
  return tr("至少选择一个会话：这个令牌只能访问这里选中的会话。");
}

export { allConversations } from "../api";
import { allConversations } from "../api";

export function ConversationPicker({ all, selected, onChange }: { all: Conversation[]; selected: ReadonlySet<string>; onChange: (s: Set<string>) => void }) {
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLowerCase();
  const shown = all.filter((c) => !q || c.title.toLowerCase().includes(q));
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  return (
    <div className="picker">
      <div className="picker-head">
        <input type="search" placeholder={tr("搜索会话")} value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={tr("筛选会话")} />
        <span className="picker-count" aria-live="polite">{tr("已选 {n} 个", { n: selected.size })}</span>
        {selected.size > 0 && (
          <button type="button" className="link-btn" onClick={() => onChange(new Set())}>{tr("清空")}</button>
        )}
      </div>
      <div className="picker-list" role="group" aria-label={tr("可访问的会话")}>
        {all.length === 0 && <div className="muted small">{tr("还没有会话")}</div>}
        {all.length > 0 && shown.length === 0 && <div className="muted small">{tr("没有标题包含「{v}」的会话", { v: filter.trim() })}</div>}
        {shown.map((c) => (
          <label key={c.id} className="check">
            <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
            <span className="picker-title">{c.title}</span>
            {c.private && <span className="tag"><Icon name="lock" size={12} /> {tr("私密")}</span>}
            {c.archived && <span className="tag">{tr("已归档")}</span>}
          </label>
        ))}
      </div>
    </div>
  );
}

function ScopeCell({ t }: { t: ApiToken }) {
  if (t.space_wide) return <span>{tr("当前空间的全部会话（包括以后新建的）")}</span>;
  if (t.all_conversations)
    return (
      <span>
        <span className="pill legacy">{tr("旧版令牌")}</span> {tr("可访问全部会话，私密的除外（包括以后新建的）")}
      </span>
    );
  const names = t.conversations.map((c) => c.title);
  if (t.all_but_private)
    return (
      <span title={names.join("\n")}>
        {tr("全部会话，私密的除外（包括以后新建的）")}
        {names.length > 0 && <span className="muted small fact-note">{tr("另单独授权 {length} 个：{v}{v2}", { length: names.length, v: names.slice(0, 3).join(tr("、")), v2: names.length > 3 ? tr(" 等") : "" })}</span>}
      </span>
    );
  return (
    <span title={names.join("\n")}>
      {names.length
        ? tr("{n} 个会话：{names}{more}", { n: t.conversations.length, names: names.slice(0, 3).join(tr("、")), more: names.length > 3 ? tr(" 等") : "" })
        : tr("{n} 个会话", { n: t.conversations.length })}
      {t.permissions.includes("create_conversations") && <span className="muted small fact-note">{tr("另可创建新会话（只获得它自己创建的会话，不是全部会话）")}</span>}
      {t.permissions.includes("execute_work") && <span className="muted small fact-note">{tr("被指派任务时获得任务所在的会话")}</span>}
    </span>
  );
}

/** What the executor's machine reported (helper `status`): resources, abilities, then when it said so.
 *  Unmeasured values are left out. */
function MachineReport({ st }: { st: ApiToken["executor_status"] }) {
  if (!st) return <>{tr("还没有报告机器状态，按默认每次只做一个任务。")}</>;
  const m = st.measurements;
  const memory = m.usable_memory_bytes === undefined ? null : `${(m.usable_memory_bytes / 1024 ** 3).toFixed(1)} GB`;
  const resources = [
    st.host_label && tr("主机 {host_label}", { host_label: st.host_label }),
    m.cpu_quota_cores ? tr("CPU {cpu_quota_cores} 核（容器限制）", { cpu_quota_cores: m.cpu_quota_cores }) : m.cpu_count ? tr("CPU {cpu_count} 核", { cpu_count: m.cpu_count }) : null,
    memory && tr("可用内存约 {v}", { v: memory }),
    tr("同时 {max_concurrent} 个任务", { max_concurrent: st.max_concurrent }),
  ].filter(Boolean).join(" · ");
  const problem = lastPollProblem(st);
  return (
    <>
      <div>{resources}</div>
      {st.capabilities.length > 0 && <div>{tr("能力 {v}", { v: st.capabilities.join(tr("、")) })}</div>}
      <div className="muted small">{st.fresh ? tr("报告于") : tr("上次报告（已过时）")} {formatDateTime(st.reported_at)} · {enforcementLine(st)}</div>
      {problem && <div className="error-text small">{problem}</div>}
    </>
  );
}

function PermCell({ t }: { t: ApiToken }) {
  const role = PRESETS.find(([, set]) => samePermissions(t.permissions, set) && !samePermissions(set, READ_ONLY));
  return (
    <>
      {role && <div>{role[0].replace(/（.*）/, "").replace(/ \(.*\)$/, "")}</div>}
      <div className={`perm-list${role ? " muted small" : ""}`}>{t.permissions.map(p => <span key={p}>{permLabel(p)}</span>)}</div>
    </>
  );
}

/** Escape closes the open editor (unless a dialog or menu above it handles it) and focus goes back. */
function useEscape(active: boolean, close: () => void) {
  const routeVisible = useContext(RouteVisible);
  useEffect(() => {
    if (!active || !routeVisible) return;
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      close();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [active, close, routeVisible]);
}

function Tokens({ config, preselect }: { config: AppConfig | null; preselect?: string }) {
  const sharedSpace = !!getActiveSpaceId();
  const [rawConvId, rawQs] = (preselect ?? "").split("?");
  const convPreselect = rawConvId || undefined;
  const presetParam = rawQs ? new URLSearchParams(rawQs).get("preset") : null;
  const initialPerms = (): Set<Permission> =>
    presetParam === "executor" ? new Set(EXECUTOR) : presetParam === "recorder" ? new Set(RECORDER) : new Set(READ_ONLY);
  const tokens = useSettingsRead<{ items: ApiToken[] }>("/api/tokens");
  const items = tokens.data?.items;
  const load = tokens.reload;
  const conversations = useSettingsRead(allConversations);
  // The creation form is its own view; what is typed there stays while the list is shown again.
  const [creating, setCreating] = useState(!!(convPreselect || presetParam));
  const [name, setName] = useState("");
  const [days, setDays] = useState(30);
  const [perms, setPerms] = useState<Set<Permission>>(initialPerms);
  const [selected, setSelected] = useState<Set<string>>(new Set(convPreselect ? [convPreselect] : []));
  // New tokens reach every conversation not marked 私密 unless "only selected" is chosen.
  const [broad, setBroad] = useState((!convPreselect || presetParam === "executor") && !getActiveSpaceId());
  const [created, setCreated] = useState<{ id?: string; token: string; name: string } | null>(null);
  const [replacing, setReplacing] = useState<ApiToken | null>(null);
  // `base`: what the editor started from; the server applies only this editor's changes to it.
  const [editing, setEditing] = useState<{ id: string; ids: Set<string>; base: string[] } | null>(null);
  const [permEdit, setPermEdit] = useState<{ id: string; perms: Set<Permission>; base: Permission[] } | null>(null);
  // A late save still completes, but its confirmation belongs to the originating view.
  const visible = useContext(RouteVisible);
  const expiryNotice = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const scope = new AbortController();
    expiryNotice.current = scope;
    return () => scope.abort();
  }, [visible, preselect]);
  const [expEdit, setExpEdit] = useState<{ id: string; days: number } | null>(null);
  const [whEdit, setWhEdit] = useState<{
    id: string;
    url: string;
    auth_mode: WebhookAuthMode;
    header_name: string;
    secret: string;
    events: Set<WebhookEventKind>;
    has_secret: boolean;
  } | null>(null);
  const webhookTest = useActionCooldown();
  const [whBusy, setWhBusy] = useState(false);
  const [whTest, setWhTest] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  const [error, setError] = useState("");
  const [editError, setEditError] = useState("");
  const [permNotice, setPermNotice] = useState("");
  // The value just saved is tinted briefly, so the change is seen where it happened.
  const [saved, setSaved] = useState<{ id: string; fact: "permissions" | "scope" | "expiry" | "webhook" } | null>(null);
  const factClass = (t: ApiToken, fact: string) => `fact-value${saved?.id === t.id && saved.fact === fact ? " fact-saved" : ""}`;
  // Rows whose details are shown; an open editor keeps its row open.
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const toggle = (id: string) => {
    if (saved?.id === id) setSaved(null);
    setOpened((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const createBtn = useRef<HTMLButtonElement>(null);
  // Where focus goes back after an editor closes: the button that opened it (re-rendered, so found again).
  const back = useRef<{ id: string; label: string } | null>(null);
  const restore = () =>
    requestAnimationFrame(() => {
      const b = back.current;
      if (!b) return;
      const btn = [...document.querySelectorAll<HTMLButtonElement>(`[data-token-id="${b.id}"] .token-actions button`)].find((x) => x.textContent === b.label);
      btn?.focus({ preventScroll: true });
    });
  const focusEditor = useCallback((group: HTMLDivElement | null) => group?.focus(), []);
  const closeEditors = useCallback(() => {
    setPermEdit(null);
    setExpEdit(null);
    setEditing(null);
    setWhEdit(null);
    setEditError("");
    restore();
  }, []);
  const closeForm = useCallback(() => {
    setCreating(false);
    setError("");
    requestAnimationFrame(() => createBtn.current?.focus({ preventScroll: true }));
  }, []);
  useEscape(!!permEdit || !!editing || !!expEdit || !!whEdit, closeEditors);
  useEscape(creating, closeForm);

  function refreshToken(previous: ApiToken, saved: ApiToken, changes: Partial<ApiToken>) {
    // The server also returns grants made in other tabs. Use its full snapshot unless a newer
    // local update has replaced this row, in which case apply only this mutation's fields.
    tokens.setData(current => current && {
      ...current, items: current.items.map(t => {
        if (t.id !== previous.id) return t;
        return t === previous ? saved : { ...t, ...changes };
      }),
    });
    void load();
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!(await ensureBotRiskAcknowledged())) return;
    setError("");
    try {
      const r = await api<{ id?: string; token: string; name: string }>("POST", "/api/tokens", {
        name: name.trim(),
        expires_in_days: days,
        ...(!sharedSpace ? {
          conversation_ids: broad ? [] : [...selected],
          scope: broad ? "all_but_private" : "selected",
          permissions: PERMS.map(([k]) => k).filter((k) => perms.has(k)),
        } : {}),
      });
      if (!sharedSpace && broad && convPreselect && r.id) {
        await api("PUT", `/api/tokens/${r.id}/conversations/${convPreselect}`).catch(() => {});
      }
      setCreated({ id: r.id, token: r.token, name: r.name });
      setName("");
      setSelected(new Set());
      setBroad(!getActiveSpaceId());
      setPerms(new Set(READ_ONLY));
      setCreating(false);
      load();
      notify(tr("已创建令牌「{name}」", { name: r.name }), "info");
    } catch (err) {
      setError(tr("未创建：{message}（填写的内容已保留）", { message: (err as Error).message }));
    }
  }

  const canCreate = perms.has("create_conversations") || perms.has("execute_work");
  const formOk = name.trim() && (sharedSpace || perms.size > 0 && (broad || selected.size > 0 || canCreate));

  function revoke(t: ApiToken) {
    confirmDialog({
      title: tr("吊销令牌「{name}」？", { name: t.name }),
      body: <p>{tr("使用它的智能体将立即失去访问权限，它签发的下载链接也会失效。吊销后不能恢复，需要时请新建令牌。")}</p>,
      danger: true,
      confirmLabel: tr("确认吊销"),
      busyLabel: tr("吊销中…"),
      action: async () => {
        try {
          await api("DELETE", `/api/tokens/${t.id}`);
        } catch (e) {
          throw new Error(tr("吊销失败：{message}。令牌仍然有效。", { message: (e as Error).message }));
        }
        load();
      },
    });
  }

  // The new expiry counts from today; a revoked or expired token is never revived.
  async function saveExpiry() {
    if (!expEdit) return;
    const signal = expiryNotice.current?.signal;
    setEditError("");
    try {
      await api("PUT", `/api/tokens/${expEdit.id}/expiry`, { expires_in_days: expEdit.days });
      setSaved({ id: expEdit.id, fact: "expiry" });
      setExpEdit(null);
      restore();
      load();
      notify(tr("已更新有效期"), "info", signal);
    } catch (err) {
      setEditError(tr("未保存：{message}", { message: (err as Error).message }));
    }
  }

  async function saveScope(t: ApiToken) {
    if (!editing) return;
    setEditError("");
    try {
      const saved = await api<ApiToken>("PUT", `/api/tokens/${editing.id}/conversations`, { conversation_ids: [...editing.ids], base_conversation_ids: editing.base });
      setSaved({ id: t.id, fact: "scope" });
      setEditing(null);
      restore();
      refreshToken(t, saved, { conversations: saved.conversations, scope_updated_at: saved.scope_updated_at });
      notify(tr("已保存会话范围"), "info");
    } catch (err) {
      setEditError(tr("未保存：{message}（你的选择已保留）", { message: (err as Error).message }));
    }
  }

  async function saveWebhook() {
    if (!whEdit || whBusy) return;
    setWhBusy(true);
    setEditError("");
    try {
      await api("PUT", `/api/tokens/${whEdit.id}/webhook`, {
        url: whEdit.url.trim(),
        auth_mode: whEdit.auth_mode,
        header_name: whEdit.auth_mode === "header" ? whEdit.header_name.trim() : null,
        secret: whEdit.auth_mode === "none" ? "" : whEdit.secret.trim() ? whEdit.secret.trim() : null,
        events: [...whEdit.events],
      });
      setSaved({ id: whEdit.id, fact: "webhook" });
      setWhEdit(null);
      setWhTest(null);
      restore();
      await load();
      notify(tr("已保存 Webhook 配置"), "info");
    } catch (err) {
      setEditError(tr("未保存：{message}", { message: (err as Error).message }));
    } finally {
      setWhBusy(false);
    }
  }

  async function clearWebhook(t: ApiToken) {
    if (whBusy) return;
    setWhBusy(true);
    setEditError("");
    try {
      await api("PUT", `/api/tokens/${t.id}/webhook`, { url: "" });
      setWhEdit(null);
      setWhTest(null);
      restore();
      await load();
      notify(tr("已停用并清除 Webhook"), "info");
    } catch (err) {
      setEditError(tr("未保存：{message}", { message: (err as Error).message }));
    } finally {
      setWhBusy(false);
    }
  }

  const testWebhook = useSingleAction(async (t: ApiToken) => {
    if (whBusy || webhookTest.label(t.id)) return;
    setWhBusy(true);
    setWhTest(null);
    try {
      const r = await webhookTest.post<{ ok: boolean; status: number; error: string | null }>(t.id, `/api/tokens/${t.id}/webhook/test`);
      setWhTest({
        id: t.id,
        ok: r.ok,
        text: r.ok
          ? tr("测试唤醒已送达（HTTP {status}）", { status: r.status })
          : tr("测试唤醒失败：{err}", { err: r.error || `HTTP ${r.status}` }),
      });
      await load();
    } catch (err) {
      setWhTest({ id: t.id, ok: false, text: tr("测试唤醒失败：{err}", { err: (err as Error).message }) });
    } finally {
      setWhBusy(false);
    }
  });

  async function savePermissions(t: ApiToken) {
    if (!permEdit) return;
    // Permissions this page does not list (added by a later version) are kept, never dropped.
    const next = [...PERMS.map(([k]) => k).filter((k) => permEdit.perms.has(k)), ...permEdit.base.filter((k) => !PERMS.some(([p]) => p === k))];
    const added = next.filter((k) => !permEdit.base.includes(k));
    const removed = permEdit.base.filter((k) => !next.includes(k));
    const put = async () => {
      const saved = await api<ApiToken>("PUT", `/api/tokens/${t.id}/permissions`, { permissions: next, base_permissions: permEdit.base });
      setSaved({ id: t.id, fact: "permissions" });
      setPermEdit(null);
      setPermNotice(
        added.length > 0
          ? tr("已更新令牌「{name}」的权限。如该令牌已在 Codex / Claude 等 MCP 客户端中连接，请重连 MCP 或新开对话以刷新工具列表。", { name: t.name })
          : tr("已更新令牌「{name}」的权限，立即生效。", { name: t.name }),
      );
      restore();
      refreshToken(t, saved, { permissions: saved.permissions, recorder: saved.recorder, executor_status: saved.executor_status });
    };
    setEditError("");
    if (added.length === 0) {
      try {
        await put();
      } catch (err) {
        setEditError(tr("未保存：{message}", { message: (err as Error).message }));
        load();
      }
      return;
    }
    // Any increase is confirmed with the exact list of changes.
    confirmDialog({
      title: tr("增加令牌「{name}」的权限？", { name: t.name }),
      confirmLabel: tr("确认修改权限"),
      busyLabel: tr("保存中…"),
      body: (
        <>
          <p>
            {tr("新增：")}<strong>{added.map(permLabel).join(tr("、"))}</strong>
            {removed.length > 0 && (
              <>
                <br />
                {tr("移除：")}{removed.map(permLabel).join(tr("、"))}
              </>
            )}
          </p>
          <p>{tr("同一个令牌从下一次请求起按新权限工作，无需更换令牌密钥；但 Codex / Claude 等会缓存工具列表的 MCP 客户端，新增权限后需重连 MCP 或新开对话才会看到新工具。令牌密钥、名称、到期时间、会话范围和它已写入的内容都不变。 {v} {v2} {v3}", { v: added.includes("manage_work") && tr(" 它将能在可访问的会话中创建、补充、继续、改派和取消任务，并把这些会话交给它权限范围内的执行者。"), v2: added.includes("execute_work") && tr(" 它将能被指派任务；被指派时会获得任务所在的整个会话。"), v3: added.includes("organize") && tr(" 它将能按要求立即归档、恢复和改写可访问会话的标题与说明（不能删除，可撤销）。") })}</p>
        </>
      ),
      action: async () => {
        try {
          await put();
        } catch (err) {
          load();
          throw new Error(tr("未保存：{message}", { message: (err as Error).message }));
        }
      },
    });
  }

  // Switching a token between "all but private" and "only selected". Widening names what it will reach
  // and what it may write there; its explicit grants, permissions and secret stay.
  function switchScope(t: ApiToken) {
    const widen = !t.all_but_private;
    const writes = t.permissions.filter((p) => !["read", "export", "create_conversations"].includes(p)); // what it may do inside them
    const reach = conversations.data?.filter((c) => !c.private).length;
    confirmDialog({
      title: widen ? tr("让「{name}」访问全部会话（私密的除外）？", { name: t.name }) : tr("把「{name}」改为只限选定的会话？", { name: t.name }),
      confirmLabel: widen ? tr("改为全部会话") : tr("改为只限选定"),
      busyLabel: tr("保存中…"),
      body: widen ? (
        <>
          <p>{reach === undefined
            ? tr("全部会话，私密的除外（包括以后新建的）")
            : tr("从下一次请求起，它能访问所有未设为私密的会话（目前 {reach} 个），包括以后新建的。设为私密的会话仍然只有单独授权才能访问。", { reach })}</p>
          {writes.length > 0 && (
            <p>
              {tr("它还有这些权限，在这些会话中同样适用：")}<strong>{writes.map(permLabel).join(tr("、"))}</strong>{tr("。")}
            </p>
          )}
          <p className="muted small">{tr("令牌密钥、权限、到期时间和已单独授权的会话都不变；随时可以改回。")}</p>
        </>
      ) : (
        <p>{tr("改回后只能访问单独授权的 {length} 个会话{v}。", { length: t.conversations.length, v: t.conversations.length === 0 ? tr("（目前没有，需要时在「编辑范围」中选择）") : "" })}</p>
      ),
      action: async () => {
        try {
          setSaved(null);
          const saved = await api<ApiToken>("PUT", `/api/tokens/${t.id}/scope-mode`, { all_but_private: widen });
          refreshToken(t, saved, { all_but_private: saved.all_but_private, scope_updated_at: saved.scope_updated_at });
          setSaved({ id: t.id, fact: "scope" });
        } catch (err) {
          throw new Error(tr("未保存：{message}", { message: (err as Error).message }));
        }
      },
    });
  }

  function startCreate(replace: ApiToken | null = null) {
    setCreated(null);
    setError("");
    if (replace) {
      setReplacing(replace);
      setName(tr("{name}（限定会话）", { name: replace.name }));
      setSelected(new Set());
      setBroad(false);
      setDays(30);
    }
    setCreating(true);
  }

  const url = config?.mcp_url ?? "—";
  const active = items?.filter((t) => t.active) ?? [];
  const inactive = items?.filter((t) => !t.active) ?? [];
  const legacyActive = active.filter((t) => t.all_conversations);

  if (creating) {
    const chosen = PERMS.filter(([key]) => sharedSpace ? ["read", "append_messages", "upload_attachments", "execute_work"].includes(key) : perms.has(key));
    const reach = [];
    if (sharedSpace) {
      reach.push(tr("当前空间的全部会话（包括以后新建的）"));
    } else if (broad) {
      reach.push(tr("全部会话，私密的除外（包括以后新建的）"));
    } else {
      if (selected.size) reach.push(tr("{n} 个选中的会话", { n: selected.size }));
      if (perms.has("create_conversations")) reach.push(tr("它创建的会话"));
      if (perms.has("execute_work")) reach.push(tr("指派给它的任务所在的会话"));
      if (!reach.length) reach.push(tr("（还没有选择会话）"));
    }
    return (
      <div className="settings-page">
        <button type="button" className="link-btn settings-back" onClick={closeForm}>{tr("‹ 返回令牌列表")}</button>
        <form className="token-form" onSubmit={create}>
          <div className="row">
            <h3>{replacing ? tr("为「{name}」创建替代令牌", { name: replacing.name }) : tr("创建令牌")}</h3>
            <HelpButton topic="agents" />
          </div>
          {replacing && (
            <div className="notice">
              <ol className="small replace-steps">
                <li>{tr("选择这个智能体实际需要的会话，创建新令牌。")}</li>
                <li>{tr("把新令牌配置到智能体，替换旧令牌。")}</li>
                <li>{tr("确认智能体能正常加载会话。")}</li>
                <li>{tr("回到此页手动吊销旧令牌「{name}」。在你吊销之前，旧令牌保持不变。", { name: replacing.name })}</li>
              </ol>
            </div>
          )}
          <div className="settings-group padded">
            <div className="form-grid">
              <label>
                {tr("名称")}
                <input placeholder={tr("如 Codex 笔记本")} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} autoFocus />
              </label>
              <label>
                {tr("有效期")}
                <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  {EXPIRY_CHOICES.map((d) => (
                    <option key={d} value={d}>{tr("{d} 天{v}", { d, v: d === 30 ? tr("（默认）") : "" })}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          {!sharedSpace && <><section className="form-sec settings-group padded" aria-label={tr("权限")}>
            <h4>{tr("权限")}</h4>
            <PermissionChooser perms={perms} onChange={setPerms} />
          </section>
          <section className="form-sec settings-group padded" aria-label={tr("会话范围")}>
            <h4>{tr("会话范围")}</h4>
            <div className="scope-choice token-scope-options" role="radiogroup" aria-label={tr("会话范围")}>
              <label className="check">
                <input type="radio" name="scope" disabled={!!getActiveSpaceId()} checked={broad} onChange={() => setBroad(true)} aria-describedby={broad ? "token-scope-note" : undefined} />
                {tr("全部会话，私密的除外")}
              </label>
              <label className="check">
                <input type="radio" name="scope" checked={!broad} onChange={() => setBroad(false)} aria-describedby={!broad ? "token-scope-note" : undefined} />
                {tr("只限选定的会话")}
              </label>
            </div>
            <p id="token-scope-note" className="muted small">
              {broad
                ? tr("包括以后新建的会话。私密会话需要在会话的「导出与智能体」中单独授权。")
                : selected.size ? tr("其他新会话不会自动加入。") : emptyScopeNote(perms)}
            </p>
            {!broad && (
              <>
                <SettingsReadNotice label={tr("会话")} read={conversations} />
                {conversations.data && <ConversationPicker all={conversations.data} selected={selected} onChange={setSelected} />}
              </>
            )}
          </section>
          </>}
          <div className="token-summary token-create-summary" aria-live="polite">
            <strong>{name.trim() || tr("这个令牌")}</strong>
            <dl>
              <dt>{tr("权限")}</dt>
              <dd>
                {chosen.length ? (
                  <ul className="token-grant-list">
                    {chosen.map(([key, label]) => <li key={key}><Icon name="check" size={13} />{label}</li>)}
                  </ul>
                ) : tr("（还没有选择权限）")}
              </dd>
              <dt>{tr("范围")}</dt>
              <dd>{reach.map(line => <div key={line}>{line}</div>)}</dd>
              <dt>{tr("有效期")}</dt>
              <dd>{tr("{days} 天后到期", { days })}</dd>
            </dl>
          </div>
          {error && <div className="error-text small" role="alert">{error}</div>}
          <div className="row">
            <button className="btn primary" disabled={!formOk}>{tr("创建令牌")}</button>
            <button type="button" className="btn" onClick={() => (replacing ? setReplacing(null) : closeForm())}>
              {replacing ? tr("取消替代") : tr("取消")}
            </button>
            {!sharedSpace && !broad && selected.size === 0 && !canCreate && <span className="muted small">{tr("请至少选择一个会话")}</span>}
            {!sharedSpace && perms.size === 0 && <span className="muted small">{tr("请至少选择一项权限")}</span>}
          </div>
        </form>
      </div>
    );
  }

  const card = (t: ApiToken) => {
    const editingPerms = permEdit?.id === t.id;
    const editingScope = editing?.id === t.id;
    const editingExp = expEdit?.id === t.id;
    const editingWh = whEdit?.id === t.id;
    const open = opened.has(t.id) || editingPerms || editingScope || editingExp || editingWh;
    const isExecutor = t.permissions.includes("execute_work");
    const wh = t.webhook;
    const canEdit = t.active && !t.organization_agent && !editingPerms && !editingScope && !editingExp && !editingWh;
    return (
      <article key={t.id} className={`token-item${t.active ? "" : " inactive"}${open ? " open" : ""}`} data-token-id={t.id}>
        <button type="button" className="token-row" aria-expanded={open} aria-controls={`token-${t.id}`} onClick={() => !editingPerms && !editingScope && !editingExp && !editingWh && toggle(t.id)}>
          <AgentAvatar seed={t.id} size={30} />
          <span className="token-row-text">
            <span className="token-name">{t.name}</span>
            <span className="token-role">{t.legacy_space_scope ? `${tr("保留原范围")} · ` : ""}{roleSummary(t)}</span>
          </span>
          <span className={`token-activity${t.active ? "" : " token-state off"}`}>{activity(t)}</span>
          <Icon name="chevron" size={16} className="token-chevron" />
        </button>
        {open && (
        <div className="token-detail" id={`token-${t.id}`}>
        {t.active && created?.id !== t.id && <BotCheck token={t} refresh={load} loading={tokens.loading} />}
        <dl className="token-facts token-options">
          <dt>{tr("能做什么")}</dt>
          <dd>
            <div className={factClass(t, "permissions")}><PermCell t={t} /></div>
            {canEdit && !t.space_wide && !t.legacy_space_scope && (
              <div className="token-actions">
                <button
              className="link-btn"
              onClick={() => {
                back.current = { id: t.id, label: tr("编辑权限") };
                setEditing(null);
                setWhEdit(null);
                setEditError("");
                setSaved(null);
                setPermEdit({ id: t.id, perms: new Set(t.permissions), base: [...t.permissions] });
              }}
            >{tr("编辑权限")}</button>
              </div>
            )}
          </dd>
          <dt>{tr("能访问")}</dt>
          <dd>
            <div className={factClass(t, "scope")}><ScopeCell t={t} /></div>
            {canEdit && !t.space_wide && !t.legacy_space_scope && !t.all_conversations && (
              <div className="token-actions">
                <button
                className="link-btn"
                onClick={() => {
                  back.current = { id: t.id, label: tr("编辑范围") };
                  setPermEdit(null);
                  setEditError("");
                  setSaved(null);
                  setEditing({ id: t.id, ids: new Set(t.conversations.map((c) => c.id)), base: t.conversations.map((c) => c.id) });
                }}
              >{tr("编辑范围")}</button>
                <button className="link-btn" onClick={() => switchScope(t)}>
                {t.all_but_private ? tr("改为只限选定") : tr("改为全部会话")}
              </button>
              </div>
            )}
          </dd>
          <dt>{t.active ? tr("到期") : t.revoked_at ? tr("吊销于") : tr("到期于")}</dt>
          <dd>
            <div className={factClass(t, "expiry")}>{t.revoked_at ? formatDateTime(t.revoked_at) : t.expires_at ? formatDateTime(t.expires_at) : tr("永不过期")}</div>
            {canEdit && (
              <div className="token-actions">
                <button
              className="link-btn"
              onClick={() => {
                back.current = { id: t.id, label: tr("修改有效期") };
                setPermEdit(null);
                setEditing(null);
                setEditError("");
                setSaved(null);
                setExpEdit({ id: t.id, days: 30 });
              }}
            >{tr("修改有效期")}</button>
              </div>
            )}
          </dd>
          {(t.active || wh?.configured) && (
            <>
              <dt>{tr("唤醒 Webhook")}</dt>
              <dd>
                <div className={factClass(t, "webhook")}>
                {!wh?.configured ? <span className="muted">{tr("未配置，可选")}</span> : <>
                {t.organization_agent ? <span className="tag ok">{tr("沿用个人 Webhook")}</span> : <div className="webhook-fact-row">
                  <span className="tag ok">{wh.auth_mode === "standard_webhooks" ? "Grok Bot / Standard" : wh.auth_mode === "bearer" ? "Bearer" : wh.auth_mode === "header" ? (wh.header_name || "Header") : tr("无密钥")}</span>
                  <span className="mono webhook-url-preview">{wh.url}</span>
                </div>}
                {wh.last_at && (
                  <div className={wh.last_error ? "error-text small" : "muted small"}>
                    {wh.last_error
                      ? tr("上次唤醒失败（{at}）：{err}", { at: formatDateTime(wh.last_at), err: wh.last_error })
                      : tr("上次唤醒成功（{at} · HTTP {status}）", { at: formatDateTime(wh.last_at), status: wh.last_status ?? 200 })}
                  </div>
                )}
                {whTest?.id === t.id && (
                  <div className={whTest.ok ? "ok-text small" : "error-text small"} role="status">
                    {whTest.text}
                  </div>
                )}
                {(wh.history?.length ?? 0) > 0 && (
                  <details className="webhook-history">
                    <summary className="muted small">{tr("最近唤醒记录（{n} 条）", { n: wh.history!.length })}</summary>
                    <ul className="webhook-history-list">
                      {wh.history!.map((h, idx) => (
                        <li key={`${h.at}-${idx}`} className="small">
                          <span className={h.ok ? "tag ok" : "tag danger"}>{h.ok ? `HTTP ${h.status}` : h.status ? `HTTP ${h.status}` : tr("失败")}</span>
                          <span className="mono">{h.event}</span>
                          {h.coalesced_count && h.coalesced_count > 1 && <span className="tag">{tr("合并 {n} 次", { n: h.coalesced_count })}</span>}
                          <span className="muted">{formatDateTime(h.at)}{h.latency_ms !== undefined ? ` · ${h.latency_ms}ms` : ""}</span>
                          {h.error && <span className="error-text">{h.error}</span>}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                </>}
                </div>
                {canEdit && (
                  <div className="token-actions">
                    <button
              className="link-btn"
              onClick={() => {
                back.current = { id: t.id, label: tr("唤醒 Webhook") };
                setPermEdit(null);
                setExpEdit(null);
                setEditing(null);
                setEditError("");
                setWhTest(null);
                setSaved(null);
                setWhEdit({
                  id: t.id,
                  url: wh?.url ?? "",
                  auth_mode: wh?.auth_mode ?? "standard_webhooks",
                  header_name: wh?.header_name ?? "X-Webhook-Secret",
                  secret: "",
                  events: new Set(wh?.events ?? ["work_assigned", "work_answered", "steward_requested", "attention"]),
                  has_secret: !!wh?.has_secret,
                });
              }}
            >{tr("唤醒 Webhook")}</button>
                    {wh?.configured && (
                      <button className="link-btn" disabled={whBusy || !!webhookTest.label(t.id)} onClick={() => testWebhook(t)}>
                {webhookTest.pending === t.id ? tr("发送中…") : webhookTest.label(t.id) || tr("测试唤醒")}
              </button>
                    )}
                  </div>
                )}
              </dd>
            </>
          )}
        </dl>
        <details className="token-log">
          <summary>{tr("活动记录")}</summary>
          <dl className="token-facts">
            <dt>{tr("最近请求")}</dt>
            <dd>{t.last_used_at ? formatDateTime(t.last_used_at) : tr("还没有使用过")}</dd>
            {(isExecutor || t.last_check_in_at) && (
              <>
                <dt>{tr("执行端轮询")}</dt>
                <dd>{t.last_check_in_at ? tr("上次 {v}", { v: formatDateTime(t.last_check_in_at) }) : tr("从未作为执行端轮询")}</dd>
              </>
            )}
            {(isExecutor || t.last_claim_at) && (
              <>
                <dt>{tr("最近一次领取任务")}</dt>
                <dd>{t.last_claim_at ? formatDateTime(t.last_claim_at) : tr("没有领取任务的记录")}</dd>
              </>
            )}
            {isExecutor && (
              <>
                <dt>{tr("机器报告")}</dt>
                <dd><MachineReport st={t.executor_status} /></dd>
              </>
            )}
          </dl>
        </details>
        {t.organization_agent && <p className="muted small">{tr("组织共享智能体")} · {tr("唤醒设置由持有者在原连接管理。")} · <a href={spaceHash("#/settings/space")}>{tr("管理项目授权")}</a></p>}
        {canEdit && (
          <div className="token-actions token-end">
            {!t.space_wide && !t.legacy_space_scope && t.all_conversations && (
              <button className="btn small" onClick={() => startCreate(t)}>{tr("创建替代令牌")}</button>
            )}
            <button className="link-btn danger" onClick={() => revoke(t)}>{tr("吊销")}</button>
          </div>
        )}
        {editingPerms &&
          (() => {
            const next = PERMS.map(([k]) => k).filter((k) => permEdit.perms.has(k));
            const added = next.filter((k) => !permEdit.base.includes(k));
            const removed = permEdit.base.filter((k) => !next.includes(k));
            return (
              <div className="token-editor perm-edit" role="group" ref={focusEditor} tabIndex={-1} aria-label={tr("编辑令牌「{name}」的权限", { name: t.name })}>
                <PermissionChooser perms={permEdit.perms} onChange={(perms) => setPermEdit((cur) => cur && { ...cur, perms })} legacy={t.all_conversations} />
                <div className="small perm-diff" aria-live="polite">
                  {added.length === 0 && removed.length === 0 ? (
                    <span className="muted">{tr("没有改动")}</span>
                  ) : (
                    <>
                      {added.length > 0 && <span className="tag warn">{tr("新增：{v}", { v: added.map(permLabel).join(tr("、")) })}</span>}
                      {removed.length > 0 && <span className="tag">{tr("移除：{v}", { v: removed.map(permLabel).join(tr("、")) })}</span>}
                    </>
                  )}
                </div>
                {editError && <div className="error-text small" role="alert">{editError}</div>}
                <div className="row">
                  <button className="btn primary small" disabled={next.length === 0 || (added.length === 0 && removed.length === 0)} onClick={() => savePermissions(t)}>{tr("保存权限")}</button>
                  <button className="btn small" onClick={closeEditors}>{tr("取消")}</button>
                </div>
              </div>
            );
          })()}
        {editingWh && whEdit && (
          <div className="token-editor webhook-edit" role="group" ref={focusEditor} tabIndex={-1} aria-label={tr("配置令牌「{name}」的唤醒 Webhook", { name: t.name })}>
            <div className="muted small settings-head-title">
              <span>{tr("仅发送事件 ID 触发外部唤醒，不泄露正文或文件链接。")}</span>
              <HelpLink topic="mcp" anchor="webhooks" label={tr("Webhook 配置说明")} />
            </div>
            <label className="small webhook-field">
              <span>{tr("鉴权方式")}</span>
              <select
                value={whEdit.auth_mode}
                onChange={(e) => setWhEdit((cur) => cur && { ...cur, auth_mode: e.target.value as WebhookAuthMode })}
              >
                <option value="standard_webhooks">{tr("Grok Bot / Standard Webhooks（whsec_ 签名）")}</option>
                <option value="bearer">{tr("Bearer Token（Authorization: Bearer）")}</option>
                <option value="header">{tr("自定义请求头")}</option>
                <option value="none">{tr("无密钥（URL 自带令牌）")}</option>
              </select>
            </label>
            <label className="small webhook-field">
              <span>{tr("Webhook 地址（HTTPS）")}</span>
              <input
                type="url"
                value={whEdit.url}
                onChange={(e) => setWhEdit((cur) => cur && { ...cur, url: e.target.value })}
                placeholder="https://grok.com/api/..."
                autoComplete="off"
              />
            </label>
            {whEdit.auth_mode === "header" && (
              <label className="small webhook-field">
                <span>{tr("请求头名称")}</span>
                <input
                  type="text"
                  value={whEdit.header_name}
                  onChange={(e) => setWhEdit((cur) => cur && { ...cur, header_name: e.target.value })}
                  placeholder="X-Webhook-Secret"
                  autoComplete="off"
                />
              </label>
            )}
            {whEdit.auth_mode !== "none" && (
              <label className="small webhook-field">
                <span>{tr("发送密钥")}</span>
                <input
                  type="password"
                  value={whEdit.secret}
                  onChange={(e) => setWhEdit((cur) => cur && { ...cur, secret: e.target.value })}
                  placeholder={whEdit.has_secret ? tr("已加密保存，留空保持不变") : whEdit.auth_mode === "standard_webhooks" ? "whsec_..." : tr("粘贴密钥")}
                  autoComplete="new-password"
                />
              </label>
            )}
            <div className="webhook-events small">
              <span className="muted">{tr("自动唤醒时机")}</span>
              {(
                [
                  ["work_assigned", tr("有新任务指派或改派给它")],
                  ["work_answered", tr("它的提问收到回答，或任务被继续")],
                  ["attention", tr("关注的会话、点名或关联结果发生变化")],
                  ["steward_requested", tr("被要求总结长消息或立即运行管家")],
                ] as [WebhookEventKind, string][]
              ).map(([k, label]) => (
                <label key={k} className="webhook-event-check">
                  <input
                    type="checkbox"
                    checked={whEdit.events.has(k)}
                    onChange={(e) =>
                      setWhEdit((cur) => {
                        if (!cur) return cur;
                        const next = new Set(cur.events);
                        if (e.target.checked) next.add(k);
                        else next.delete(k);
                        return { ...cur, events: next };
                      })
                    }
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {editError && <div className="error-text small" role="alert">{editError}</div>}
            <div className="row">
              <button className="btn primary small" disabled={whBusy || !whEdit.url.trim()} onClick={saveWebhook}>
                {whBusy ? tr("保存中…") : tr("保存配置")}
              </button>
              {wh?.configured && (
                <button className="btn small danger" disabled={whBusy} onClick={() => clearWebhook(t)}>
                  {tr("停用并清除")}
                </button>
              )}
              <button className="btn small" disabled={whBusy} onClick={closeEditors}>{tr("取消")}</button>
            </div>
          </div>
        )}
        {editingExp && (
          <div className="token-editor exp-edit" role="group" ref={focusEditor} tabIndex={-1} aria-label={tr("修改令牌「{name}」的有效期", { name: t.name })}>
            <label className="small">
              {tr("新的到期时间（从今天起算）")}
              <select value={expEdit.days} onChange={(e) => setExpEdit((cur) => cur && { ...cur, days: Number(e.target.value) })} aria-label={tr("新的有效期")}>
                {EXPIRY_CHOICES.map((d) => (
                  <option key={d} value={d}>{tr("{d} 天后（{v}）", { d, v: new Date(Date.now() + d * 86400000).toLocaleDateString(intlLocale()) })}</option>
                ))}
              </select>
            </label>
            <div className="muted small">{tr("当前：{v}", { v: t.expires_at ? tr("{v} 到期", { v: formatDateTime(t.expires_at) }) : tr("永不过期（旧版令牌）") })}</div>
            {editError && <div className="error-text small" role="alert">{editError}</div>}
            <div className="row">
              <button className="btn primary small" onClick={saveExpiry}>{tr("保存有效期")}</button>
              <button className="btn small" onClick={closeEditors}>{tr("取消")}</button>
            </div>
          </div>
        )}
        {editingScope && (
          <div className="token-editor scope-edit" role="group" ref={focusEditor} tabIndex={-1} aria-label={tr("编辑令牌「{name}」的会话范围", { name: t.name })}>
            <p className="muted small">
              {t.all_but_private ? tr("它已能访问全部非私密会话；这里选的是单独授权的会话（私密会话只能这样授权）。") : editing.ids.size ? tr("只能访问选中的会话。") : emptyScopeNote(t.permissions)}
            </p>
            <SettingsReadNotice label={tr("会话")} read={conversations} />
            {conversations.data && <ConversationPicker all={conversations.data} selected={editing.ids} onChange={(ids) => setEditing((cur) => cur && { ...cur, ids })} />}
            {editError && <div className="error-text small" role="alert">{editError}</div>}
            <div className="row">
              <button
                className="btn primary small"
                disabled={editing.ids.size === 0 && !t.all_but_private && !t.permissions.includes("create_conversations") && !t.permissions.includes("execute_work")}
                onClick={() => saveScope(t)}
              >{tr("保存范围")}</button>
              <button className="btn small" onClick={closeEditors}>{tr("取消")}</button>
            </div>
          </div>
        )}
        </div>
        )}
      </article>
    );
  };

  return (
    <div className="settings-page">
      <header className="settings-page-head">
        <div className="settings-head-title">
          <h3>{tr("智能体访问令牌")}</h3>
          <HelpButton topic="agents" />
        </div>
        <button ref={createBtn} className="btn primary" onClick={() => startCreate()}>{tr("创建令牌")}</button>
      </header>
      {sharedSpace && <details className="muted small shared-note"><summary>{tr("旧令牌和旧邀请怎么处理")}</summary><p>{tr(SHARED_UPGRADE_NOTE)}</p></details>}
      {created && <div className="notice">
        <strong>{tr("新令牌「{name}」（仅显示一次，请立即保存）：", { name: created.name })}</strong>
        <BotConnect key={created.id} secret={created.token} endpoint={config?.mcp_url || "/mcp"} />
        {items?.filter(t => t.id === created.id).map(t =>
          <BotCheck key={t.id} token={t} loading={tokens.loading} refresh={load} expanded />)}
        {convPreselect && <a className="btn small" href={spaceHash(`#/c/${convPreselect}`)}>{tr("返回刚才的会话")}</a>}
        {replacing && <div className="small">{tr("确认智能体已换用新令牌并能正常工作后，再在下面吊销旧令牌「{name}」。", { name: replacing.name })}</div>}
        <button className="btn small" onClick={() => setCreated(null)}>{tr("已保存，隐藏密钥")}</button>
      </div>}
      {legacyActive.length > 0 && (
        <details className="notice small legacy-summary">
          <summary>{tr("有 {n} 个旧版令牌可以访问全部会话（私密的除外，包括以后新建的）。建议逐个创建替代令牌。", { n: legacyActive.length })}</summary>
          <p>{tr("旧版令牌仅限只读 / 导出，换用替代令牌后请手动吊销。")}</p>
        </details>
      )}
      {permNotice && (
        <p className="notice small" role="status">{permNotice}</p>
      )}
      <section className="token-list" aria-label={tr("有效的令牌")}>
        <SettingsReadNotice label={tr("令牌")} read={tokens} />
        {items && <h4 className="settings-group-title">{tr("有效（{n}）", { n: active.length })}</h4>}
        {items && active.length === 0 && (
          <div className="settings-group padded">
            <p className="muted small" style={{ margin: 0 }}>{tr("还没有有效的令牌。")}</p>
          </div>
        )}
        {active.length > 0 && <div className="token-rows">{active.map(card)}</div>}
      </section>
      {inactive.length > 0 && (
        <details className="token-inactive">
          <summary>{tr("已吊销或已过期（{n}）", { n: inactive.length })}</summary>
          <div className="token-rows">{inactive.map(card)}</div>
        </details>
      )}
      <div className="settings-group-title" style={{ marginTop: 26 }}>{tr("MCP 接入")}</div>
      <div className="settings-group">
        <div className="settings-row mcp-endpoint">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("MCP 端点")}</span>
            <span className="settings-row-sub mono">{url}</span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {url !== "—" && (
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  navigator.clipboard?.writeText(url).then(
                    () => notify(tr("已复制 MCP 端点地址"), "info"),
                    () => notify(tr("浏览器未允许访问剪贴板，请手动复制。")),
                  )
                }
              >
                <Icon name="copy" size={14} /> {tr("复制地址")}
              </button>
            )}
            <HelpLink topic="mcp" anchor="endpoint" variant="link" label={tr("客户端配置指南 ↗")} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Keep wide tabular data scrollable independently of the section heading and controls. */
function SettingsTable({ label, loaded, children }: { label: string; loaded: boolean; children: ReactNode }) {
  if (!loaded) return null;
  return (
    <div className="table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="table">{children}</table>
    </div>
  );
}


interface Adapter {
  provider: string;
  label: string;
  implementation_status: string;
  status_note: string;
}

interface ImConnectionItem {
  private_inbox?: string;
  id: string;
  provider: string;
  external_account_id?: string;
  display_name: string;
  enabled?: boolean;
  auto_create_conversations?: boolean;
  mode?: string;
  allowed_chat_ids?: string[];
  api_base_url?: string | null;
  secret_env: Record<string, string>;
  secrets_present?: Record<string, boolean>;
  webhook_url?: string;
}

interface ImBindingItem {
  id: string;
  external_chat_id: string;
  external_chat_title: string | null;
  conversation_id: string;
  created_at: string;
}

interface TelegramStatusInfo {
  ok: boolean;
  bot_username?: string | null;
  bot_name?: string | null;
  webhook_url?: string;
  pending_update_count?: number;
  last_error_message?: string | null;
}

function Im() {
  const adapters = useSettingsRead<{ items: Adapter[]; outbound_messaging_enabled: boolean }>("/api/im/adapters");
  const connections = useSettingsRead<{ items: ImConnectionItem[] }>("/api/im/connections");
  const events = useSettingsRead<{ items: { id: string; provider: string; status: string; dedupe_key: string; last_error: string | null; received_at: string }[] }>("/api/im/events");
  const label: Record<string, string> = { private_only: tr("仅限私聊文本"), working: tr("可用"), partial: tr("部分实现（不可实际接入）"), unimplemented: tr("未实现") };

  const [addingTg, setAddingTg] = useState(false);
  const [tgDisplay, setTgDisplay] = useState("");
  const [tgAccount, setTgAccount] = useState("");
  const [tgMode, setTgMode] = useState<"webhook" | "polling">("webhook");
  const [tgTokenEnv, setTgTokenEnv] = useState("TELEGRAM_BOT_TOKEN");
  const [tgSecretEnv, setTgSecretEnv] = useState("TELEGRAM_WEBHOOK_SECRET");
  const [tgAllowedChats, setTgAllowedChats] = useState("");
  const [tgApiBase, setTgApiBase] = useState("");
  const [tgAutoCreate, setTgAutoCreate] = useState(true);
  const [tgBusy, setTgBusy] = useState(false);
  const [imErr, setImErr] = useState("");
  const [imNotice, setImNotice] = useState("");
  const [connBusy, setConnBusy] = useState<string | null>(null);
  const [tgStatus, setTgStatus] = useState<Record<string, TelegramStatusInfo>>({});

  // Chat bindings drawer for a chosen connection
  const bindingRequest = useRef(0);
  const [bindConnId, setBindConnId] = useState<string | null>(null);
  const [bindings, setBindings] = useState<ImBindingItem[]>([]);
  const [bindLoading, setBindLoading] = useState(false);
  const [bindChatId, setBindChatId] = useState("");
  const [bindConvId, setBindConvId] = useState("");
  const [allConvs, setAllConvs] = useState<Conversation[] | null>(null);

  const tgAvailable = adapters.data?.items.some((a) => a.provider === "telegram" && a.implementation_status === "working") ?? false;

  async function submitTelegram(e: FormEvent) {
    e.preventDefault();
    setImErr("");
    setImNotice("");
    setTgBusy(true);
    try {
      const secret_env: Record<string, string> = { bot_token: tgTokenEnv.trim() };
      if (tgMode === "webhook" && tgSecretEnv.trim()) secret_env.webhook_secret = tgSecretEnv.trim();
      const allowed_chat_ids = tgAllowedChats
        .split(/[\s,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await api<ImConnectionItem>("POST", "/api/im/connections", {
        provider: "telegram",
        display_name: tgDisplay.trim(),
        external_account_id: tgAccount.trim(),
        mode: tgMode,
        auto_create_conversations: tgAutoCreate,
        secret_env,
        allowed_chat_ids,
        api_base_url: tgApiBase.trim() || null,
      });
      setAddingTg(false);
      setTgDisplay("");
      setTgAccount("");
      setTgAllowedChats("");
      setTgApiBase("");
      setImNotice(
        created.mode === "webhook"
          ? tr("已创建 Telegram 连接「{name}」。下一步请点击「注册 Webhook」。", { name: created.display_name })
          : tr("已创建 Telegram 轮询连接「{name}」，后台 Worker 将自动拉取新消息。", { name: created.display_name }),
      );
      connections.reload();
    } catch (err) {
      setImErr((err as Error).message);
    } finally {
      setTgBusy(false);
    }
  }

  async function registerWebhook(c: ImConnectionItem) {
    setImErr("");
    setImNotice("");
    setConnBusy(`reg:${c.id}`);
    try {
      const res = await api<TelegramStatusInfo>("POST", `/api/im/connections/${c.id}/telegram/register-webhook`);
      setTgStatus((prev) => ({ ...prev, [c.id]: res }));
      setImNotice(tr("已为「{name}」注册 Telegram Webhook。", { name: c.display_name }));
    } catch (err) {
      setImErr((err as Error).message);
    } finally {
      setConnBusy(null);
    }
  }

  async function checkTelegramStatus(c: ImConnectionItem) {
    setImErr("");
    setConnBusy(`chk:${c.id}`);
    try {
      const res = await api<TelegramStatusInfo>("GET", `/api/im/connections/${c.id}/telegram/status`);
      setTgStatus((prev) => ({ ...prev, [c.id]: res }));
    } catch (err) {
      setImErr((err as Error).message);
    } finally {
      setConnBusy(null);
    }
  }

  async function toggleConnectionEnabled(c: ImConnectionItem) {
    setImErr("");
    setConnBusy(`tog:${c.id}`);
    try {
      await api("PATCH", `/api/im/connections/${c.id}`, { enabled: c.enabled === false });
      connections.reload();
    } catch (err) {
      setImErr((err as Error).message);
    } finally {
      setConnBusy(null);
    }
  }

  async function removeConnection(c: ImConnectionItem) {
    if (!(await confirmDialog({
      title: tr("删除连接「{name}」？", { name: c.display_name }),
      body: tr("将同时删除该连接的聊天绑定与入站事件日志，已存入会话的消息和文件会完整保留。"),
      confirmLabel: tr("删除"),
      danger: true,
    }))) return;
    setImErr("");
    setConnBusy(`del:${c.id}`);
    try {
      await api("DELETE", `/api/im/connections/${c.id}`);
      if (bindConnId === c.id) closeBindings();
      connections.reload();
      events.reload();
    } catch (err) {
      setImErr((err as Error).message);
    } finally {
      setConnBusy(null);
    }
  }

  function closeBindings() {
    bindingRequest.current++;
    setBindConnId(null);
    setBindings([]);
    setBindLoading(false);
    setConnBusy(previous => previous === "bind:add" ? null : previous);
  }

  async function openBindings(c: ImConnectionItem) {
    if (bindConnId === c.id) {
      closeBindings();
      return;
    }
    const request = ++bindingRequest.current;
    setBindConnId(c.id);
    setBindings([]);
    setBindChatId("");
    setConnBusy(previous => previous === "bind:add" ? null : previous);
    setBindLoading(true);
    setImErr("");
    try {
      const [bRes, convList] = await Promise.all([
        api<{ items: ImBindingItem[] }>("GET", `/api/im/connections/${c.id}/bindings`),
        allConvs ? Promise.resolve(allConvs) : allConversations(),
      ]);
      if (request !== bindingRequest.current) return;
      setBindings(bRes.items);
      if (!allConvs) setAllConvs(convList);
      if (!bindConvId && convList.length > 0) setBindConvId(convList[0].id);
    } catch (err) {
      if (request === bindingRequest.current) setImErr((err as Error).message);
    } finally {
      if (request === bindingRequest.current) setBindLoading(false);
    }
  }

  async function addBinding(e: FormEvent) {
    e.preventDefault();
    if (!bindConnId || !bindChatId.trim() || !bindConvId) return;
    setImErr("");
    const request = bindingRequest.current;
    setConnBusy("bind:add");
    try {
      await api("POST", `/api/im/connections/${bindConnId}/bindings`, {
        external_chat_id: bindChatId.trim(),
        conversation_id: bindConvId,
      });
      if (request !== bindingRequest.current) return;
      setBindChatId("");
      const bRes = await api<{ items: ImBindingItem[] }>("GET", `/api/im/connections/${bindConnId}/bindings`);
      if (request !== bindingRequest.current) return;
      setBindings(bRes.items);
    } catch (err) {
      if (request === bindingRequest.current) setImErr((err as Error).message);
    } finally {
      if (request === bindingRequest.current) setConnBusy(null);
    }
  }

  async function removeBinding(bindingId: string) {
    if (!bindConnId) return;
    const request = bindingRequest.current;
    setImErr("");
    try {
      await api("DELETE", `/api/im/connections/${bindConnId}/bindings/${bindingId}`);
      if (request !== bindingRequest.current) return;
      setBindings((prev) => prev.filter((b) => b.id !== bindingId));
    } catch (err) {
      if (request === bindingRequest.current) setImErr((err as Error).message);
    }
  }

  async function retryEvent(eventId: string) {
    setImErr("");
    setImNotice("");
    setConnBusy(`retry:${eventId}`);
    try {
      const res = await api<{ status: string; error?: string }>("POST", `/api/im/events/${eventId}/retry`);
      if (res.status === "failed") setImErr(res.error || tr("重试失败"));
      else setImNotice(tr("入站事件已重新处理。"));
      events.reload();
    } catch (err) {
      setImErr((err as Error).message);
    } finally {
      setConnBusy(null);
    }
  }

  const convTitleById = new Map((allConvs ?? []).map((c) => [c.id, c.title]));
  const activeBindConn = connections.data?.items.find((c) => c.id === bindConnId) ?? null;

  return (
    <div className="settings-page">
      <header className="settings-page-head">
        <div className="settings-head-title">
          <h3>{tr("IM 平台接入")}</h3>
          <HelpLink topic="admin" anchor="im" label={tr("IM 接入说明")} />
        </div>
        <div className="row" style={{ gap: 8 }}>
          {adapters.data && (
            <span className={`pill ${adapters.data.outbound_messaging_enabled ? "active" : ""}`}>
              {adapters.data.outbound_messaging_enabled ? tr("主动外发消息已启用。") : tr("主动外发消息已关闭。")}
            </span>
          )}
          {tgAvailable && (
            <button type="button" className="btn small primary" onClick={() => { setAddingTg((v) => !v); setImErr(""); }}>
              {addingTg ? tr("取消") : tr("添加 Telegram 连接")}
            </button>
          )}
        </div>
      </header>
      {imErr && <div className="notice error-text small" role="alert">{imErr}</div>}
      {imNotice && <div className="notice small" role="status">{imNotice}</div>}

      {addingTg && (
        <section className="settings-group padded" aria-label={tr("添加 Telegram 连接")}>
          <form onSubmit={submitTelegram} className="narrow-form im-tg-form">
            <div className="users-form-row">
              <label>
                {tr("显示名称")}
                <input
                  value={tgDisplay}
                  onChange={(e) => setTgDisplay(e.target.value)}
                  placeholder={tr("例如：个人资料收集 Bot")}
                  maxLength={200}
                  required
                />
              </label>
              <label>
                {tr("Bot 账号标识")}
                <input
                  value={tgAccount}
                  onChange={(e) => setTgAccount(e.target.value)}
                  placeholder={tr("例如：@my_convault_bot")}
                  maxLength={200}
                  required
                />
              </label>
            </div>
            <div className="users-form-row">
              <label>
                {tr("接入方式")}
                <select value={tgMode} onChange={(e) => setTgMode(e.target.value as "webhook" | "polling")}>
                  <option value="webhook">{tr("Webhook（需公网 HTTPS）")}</option>
                  <option value="polling">{tr("后台轮询（无公网域名适用）")}</option>
                </select>
              </label>
              <label>
                {tr("Bot Token 环境变量名")}
                <input
                  value={tgTokenEnv}
                  onChange={(e) => setTgTokenEnv(e.target.value)}
                  placeholder="TELEGRAM_BOT_TOKEN"
                  required
                />
              </label>
              {tgMode === "webhook" && (
                <label>
                  {tr("Webhook 密钥环境变量名")}
                  <input
                    value={tgSecretEnv}
                    onChange={(e) => setTgSecretEnv(e.target.value)}
                    placeholder="TELEGRAM_WEBHOOK_SECRET"
                    required
                  />
                </label>
              )}
            </div>
            <p className="muted small" style={{ margin: 0 }}>
              {tr("此处只填服务器 .env 中的环境变量名，不要粘贴原始 Bot Token。")}
            </p>
            <label>
              {tr("允许的 Chat ID（可选）")}
              <span className="field-hint">{tr("用逗号分隔。留空则接受所有发给 Bot 的聊天。")}</span>
              <input
                value={tgAllowedChats}
                onChange={(e) => setTgAllowedChats(e.target.value)}
                placeholder={tr("例如：123456789, -1001987654321")}
              />
            </label>
            <label>
              {tr("自定义 Bot API 地址（可选）")}
              <span className="field-hint">{tr("只在自建 Bot API Server 时填写。")}</span>
              <input
                value={tgApiBase}
                onChange={(e) => setTgApiBase(e.target.value)}
                placeholder="https://api.telegram.org"
              />
            </label>
            <label className="check small" style={{ justifyContent: "space-between" }}>
              <span>{tr("未绑定的聊天自动创建新会话")}</span>
              <input
                type="checkbox"
                className="apple-switch"
                checked={tgAutoCreate}
                onChange={(e) => setTgAutoCreate(e.target.checked)}
              />
            </label>
            <div className="row">
              <button className="btn primary" disabled={tgBusy || !tgDisplay.trim() || !tgAccount.trim() || !tgTokenEnv.trim()}>
                {tgBusy ? tr("保存中…") : tr("保存连接")}
              </button>
              <button type="button" className="btn" onClick={() => setAddingTg(false)}>{tr("取消")}</button>
            </div>
          </form>
        </section>
      )}

      {connections.data && <FeishuInbox connections={connections.data.items} reload={() => connections.reload()} />}
      <SettingsReadNotice label={tr("IM 平台接入")} read={adapters} />
      <SettingsTable label={tr("IM 平台接入")} loaded={adapters.data !== null}>
        <thead>
          <tr>
            <th>{tr("平台")}</th>
            <th>{tr("实现状态")}</th>
            <th>{tr("说明")}</th>
          </tr>
        </thead>
        <tbody className="im-adapters">
          {adapters.data?.items
            .filter((a) => a.implementation_status === "working" || a.implementation_status === "private_only")
            .map((a) => (
              <tr key={a.provider}>
                <td><strong>{a.label}</strong></td>
                <td>
                  <span className={`pill ${a.implementation_status === "working" ? "ok" : ""}`}>
                    {label[a.implementation_status] ?? a.implementation_status}
                  </span>
                </td>
                <td className="small muted">{a.status_note}</td>
              </tr>
            ))}
        </tbody>
      </SettingsTable>
      <h4 className="settings-group-title">{tr("连接")}</h4>
      <SettingsReadNotice label={tr("连接")} read={connections} />
      {connections.data?.items.length === 0 ? (
        <div className="settings-group">
          <div className="settings-row">
            <span className="muted small">{tr("尚无连接。")}</span>
            <HelpLink topic="admin" anchor="im" variant="link" label={tr("查看 IM 接入指南 ↗")} />
          </div>
        </div>
      ) : (
        <SettingsTable label={tr("连接")} loaded={connections.data !== null}>
          <thead>
            <tr>
              <th>{tr("名称")}</th>
              <th>{tr("平台")}</th>
              <th>{tr("接入方式")}</th>
              <th>{tr("密钥环境变量")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {connections.data?.items.map((c) => {
              const st = tgStatus[c.id];
              const isEnabled = c.enabled !== false;
              const isPolling = c.mode === "polling";
              const secretEntries = Object.entries(c.secret_env || {});
              return (
                <tr key={c.id}>
                  <td>
                    <strong>{c.display_name}</strong>
                    {!isEnabled && <span className="pill" style={{ marginLeft: 6 }}>{tr("已停用")}</span>}
                    {c.allowed_chat_ids && c.allowed_chat_ids.length > 0 && (
                      <div className="small muted">{tr("白名单：{n} 个聊天", { n: c.allowed_chat_ids.length })}</div>
                    )}
                    {st && (
                      <div className="small muted im-tg-status">
                        {st.bot_username ? `@${st.bot_username}` : st.bot_name || "OK"}
                        {st.webhook_url ? ` · Webhook ✓` : ` · ${tr("未注册 Webhook")}`}
                        {typeof st.pending_update_count === "number" && st.pending_update_count > 0 && ` · ${tr("待处理 {n}", { n: st.pending_update_count })}`}
                        {st.last_error_message && <div className="error-text">{st.last_error_message}</div>}
                      </div>
                    )}
                  </td>
                  <td><span className="pill">{c.provider}</span></td>
                  <td className="mono small">
                    {isPolling ? <span className="pill ok">{tr("后台轮询")}</span> : `/api/im/webhooks/${c.id}`}
                  </td>
                  <td className="small muted">
                    {secretEntries.length === 0 ? "—" : (
                      <div className="im-env-list">
                        {secretEntries.map(([k, envName]) => {
                          const present = c.secrets_present ? c.secrets_present[k] : undefined;
                          return (
                            <span key={k} className="mono">
                              {envName}
                              {present === true && <span className="ok"> ✓</span>}
                              {present === false && <span className="error-text"> ✗</span>}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </td>
                  <td className="actions">
                    <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                      {c.provider === "telegram" && !isPolling && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={connBusy === `reg:${c.id}`}
                          onClick={() => registerWebhook(c)}
                        >
                          {connBusy === `reg:${c.id}` ? tr("注册中…") : tr("注册 Webhook")}
                        </button>
                      )}
                      {c.provider === "telegram" && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={connBusy === `chk:${c.id}`}
                          onClick={() => checkTelegramStatus(c)}
                        >
                          {connBusy === `chk:${c.id}` ? tr("检查中…") : tr("检查状态")}
                        </button>
                      )}
                      <button type="button" className="btn small" onClick={() => openBindings(c)}>
                        {bindConnId === c.id ? tr("收起绑定") : tr("聊天绑定")}
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        disabled={connBusy === `tog:${c.id}`}
                        onClick={() => toggleConnectionEnabled(c)}
                      >
                        {isEnabled ? tr("停用") : tr("重新启用")}
                      </button>
                      <button
                        type="button"
                        className="link-btn danger small"
                        disabled={connBusy === `del:${c.id}`}
                        onClick={() => removeConnection(c)}
                      >
                        {tr("删除")}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </SettingsTable>
      )}

      {activeBindConn && (
        <section className="settings-group padded" aria-label={tr("聊天绑定")}>
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
            <strong>{tr("「{name}」的聊天绑定", { name: activeBindConn.display_name })}</strong>
            <button type="button" className="link-btn small" onClick={closeBindings}>{tr("收起")}</button>
          </div>
          {bindLoading ? (
            <p className="muted small">{tr("加载中…")}</p>
          ) : (
            <>
              {bindings.length === 0 ? (
                <p className="muted small">{tr("尚未手动绑定聊天。开启自动建会话时，首次收到消息会自动创建并绑定。")}</p>
              ) : (
                <div className="im-bindings-list">
                  {bindings.map((b) => (
                    <div key={b.id} className="im-binding-row">
                      <span className="mono small">{b.external_chat_id}</span>
                      {b.external_chat_title && <span className="small muted">{b.external_chat_title}</span>}
                      <span className="muted small">→</span>
                      <a className="small link-btn" href={`#/c/${b.conversation_id}`}>
                        {convTitleById.get(b.conversation_id) || b.conversation_id}
                      </a>
                      <button type="button" className="link-btn danger small" style={{ marginLeft: "auto" }} onClick={() => removeBinding(b.id)}>
                        {tr("解除")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <form onSubmit={addBinding} className="users-form-row" style={{ marginTop: 12 }}>
                <label>
                  {tr("外部 Chat ID")}
                  <input value={bindChatId} onChange={(e) => setBindChatId(e.target.value)} placeholder="-1001234567890" required />
                </label>
                <label style={{ flex: 1, minWidth: 180 }}>
                  {tr("目标会话")}
                  <select value={bindConvId} onChange={(e) => setBindConvId(e.target.value)} required>
                    {(allConvs ?? []).map((conv) => (
                      <option key={conv.id} value={conv.id}>{conv.title}</option>
                    ))}
                  </select>
                </label>
                <button className="btn small primary" disabled={connBusy === "bind:add" || !bindChatId.trim() || !bindConvId}>
                  {tr("添加绑定")}
                </button>
              </form>
            </>
          )}
        </section>
      )}

      <h4 className="settings-group-title">{tr("最近入站事件")}</h4>
      <SettingsReadNotice label={tr("最近入站事件")} read={events} />
      {events.data?.items.length === 0 && (
        <div className="settings-group padded muted">{tr("暂无")}</div>
      )}
      <SettingsTable label={tr("最近入站事件")} loaded={!!events.data?.items.length}>
        <thead>
          <tr>
            <th>{tr("时间")}</th>
            <th>{tr("平台")}</th>
            <th>{tr("去重键")}</th>
            <th>{tr("状态")}</th>
            <th>{tr("错误信息")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {events.data?.items.slice(0, 30).map((e) => (
            <tr key={e.id} className={e.status === "failed" ? "warn" : ""}>
              <td className="small muted tabular">{formatDateTime(e.received_at)}</td>
              <td><span className="pill">{e.provider}</span></td>
              <td className="mono small">{e.dedupe_key}</td>
              <td>
                <span className={`pill ${e.status === "failed" ? "err" : e.status === "processed" ? "ok" : e.status === "received" ? "pending" : ""}`}>{e.status}</span>
              </td>
              <td className="small error-text">{e.last_error || "—"}</td>
              <td className="actions">
                {e.status === "failed" && (
                  <button
                    type="button"
                    className="link-btn small"
                    disabled={connBusy === `retry:${e.id}`}
                    onClick={() => retryEvent(e.id)}
                  >
                    {connBusy === `retry:${e.id}` ? tr("重试中…") : tr("重试")}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </SettingsTable>
    </div>
  );
}

const STORAGE_KIND_LABELS: Record<string, string> = {
  video: tk("视频"),
  archive: tk("压缩包"),
  image: tk("图片"),
  document: tk("文档"),
  audio: tk("音频"),
  other: tk("其他"),
};

function Status({ config }: { config: AppConfig | null }) {
  const visible = useContext(RouteVisible);
  const readStatus = useCallback(async () => ({
    ...await api<any>("GET", "/api/ops/status"),
    observed: Math.floor(Date.now() / 60000),
  }), []);
  const status = useSettingsRead(readStatus);
  const { reload } = status;
  useEffect(() => {
    if (!visible) return;
    const refresh = () => { if (!document.hidden) void reload(); };
    // Poll twice per 1-minute bucket so network or timer jitter never skips a minute square.
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [visible, reload]);
  const data = status.data;
  const byKind: { kind: string; bytes: number; count: number }[] = data?.storage?.by_kind ?? [];
  const topConvs: { id: string; title: string; archived: boolean; bytes: number; count: number }[] = data?.storage?.top_conversations ?? [];
  const totalBytes: number = data?.storage?.attachment_bytes ?? 0;
  const totalCount: number = data?.storage?.attachment_count ?? 0;
  const quotaBytes: number = data?.storage?.quota_bytes ?? 0;
  return (
    <div className="settings-page system-dashboard">
      <header className="settings-page-head">
        <h3>{tr("系统状态")}</h3>
        <button className="btn small" disabled={status.loading} onClick={reload}><Icon name="refresh" size={15} />{tr("刷新")}</button>
      </header>
      {(!data || status.error) && <SettingsReadNotice label={tr("系统状态")} read={status} />}
      {data && (
        <>
          <WorkerHealth workers={data.workers} observed={data.observed} />
          {data.backup && <BackupStatus backup={data.backup} />}
          <h4 className="settings-group-title">{tr("运行概况")}</h4>
          <div className="system-metrics">
            {data.users && <div>
              <span>{tr("用户数")}</span><strong>{data.users.total}</strong>
              <small>{tr("活跃 {active} · 停用 {disabled}", data.users)}</small>
            </div>}
            <div>
              <span>{tr("附件占用")}</span><strong>{formatBytes(totalBytes)}</strong>
              <small>{tr("{n} 个文件", { n: totalCount })}{quotaBytes > 0 && " · " + formatQuotaPercent(totalBytes / quotaBytes)}</small>
            </div>
            <div><span>{tr("排队/执行中的任务")}</span><strong>{data.jobs.queued_or_running}</strong></div>
            <div><span>{tr("失败的入站 IM 事件")}</span><strong className={data.im.failed_events ? "error-text" : ""}>{data.im.failed_events}</strong></div>
          </div>

          {byKind.length > 0 && totalBytes > 0 && (
            <section className="storage-breakdown" aria-label={tr("存储空间分布")}>
              <div className="storage-head-row">
                <h4>{tr("存储空间分布")}</h4>
                <a className="small link-btn" href="#/library">{tr("管理全部文件 ›")}</a>
              </div>
              <div className="storage-bar" role="img" aria-label={tr("按文件类型分布")}>
                {byKind.map((k) => {
                  const pct = Math.max(1.5, (k.bytes / totalBytes) * 100);
                  return (
                    <span
                      key={k.kind}
                      className={`storage-seg k-${k.kind}`}
                      style={{ width: `${pct}%` }}
                      title={`${tr(STORAGE_KIND_LABELS[k.kind] ?? k.kind)} · ${formatBytes(k.bytes)} (${k.count})`}
                    />
                  );
                })}
              </div>
              <div className="storage-legend">
                {byKind.map((k) => (
                  <span key={k.kind} className="storage-legend-item small">
                    <span className={`storage-dot k-${k.kind}`} aria-hidden />
                    <span>{tr(STORAGE_KIND_LABELS[k.kind] ?? k.kind)}</span>
                    <span className="muted">
                      {formatBytes(k.bytes)} · {k.count}
                    </span>
                  </span>
                ))}
              </div>
              {topConvs.length > 0 && (
                <>
                  <h4>{tr("空间占用排行（按会话）")}</h4>
                  <ul className="storage-top-list">
                    {topConvs.map((c) => {
                      const pct = Math.max(2, Math.round((c.bytes / totalBytes) * 100));
                      return (
                        <li key={c.id} className="storage-top-row">
                          <a className="storage-top-title" href={`#/c/${c.id}`} title={c.title}>
                            {c.title}
                            {c.archived && <span className="tag">{tr("已归档")}</span>}
                          </a>
                          <span className="storage-top-bar" aria-hidden>
                            <span className="storage-top-fill" style={{ width: `${pct}%` }} />
                          </span>
                          <span className="storage-top-meta muted small">
                            {formatBytes(c.bytes)} · {tr("{n} 个文件", { n: c.count })}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>
          )}

          <h4 className="settings-group-title">{tr("暂存删除异常")}</h4>
          <div className="settings-group">
            {data.staging.deletion_problems.length === 0 ? (
              <div className="settings-row status-ok-row">
                <span className="status-ok-badge" aria-hidden="true"><Icon name="check" size={12} /></span>
                <span className="muted small">{tr("无")}</span>
              </div>
            ) : (
              data.staging.deletion_problems.map((p: any) => (
                <div key={p.id} className="settings-row status-issue-row">
                  <span className="status-dot is-err" aria-hidden="true" />
                  <div className="settings-row-text">
                    <span className="settings-row-title mono">{p.id}</span>
                    <span className="settings-row-sub error-text">
                      {tr("{provider} · 尝试 {delete_attempts} 次 · {v}", {
                        provider: p.provider,
                        delete_attempts: p.delete_attempts,
                        v: p.last_error ?? tr("已逾期"),
                      })}
                    </span>
                  </div>
                  <span className="pill err">{p.state}</span>
                </div>
              ))
            )}
          </div>

          <h4 className="settings-group-title">{tr("最近失败的任务")}</h4>
          <div className="settings-group">
            {data.jobs.recent_failed.length === 0 ? (
              <div className="settings-row status-ok-row">
                <span className="status-ok-badge" aria-hidden="true"><Icon name="check" size={12} /></span>
                <span className="muted small">{tr("无")}</span>
              </div>
            ) : (
              data.jobs.recent_failed.map((j: any) => (
                <div key={j.id} className="settings-row status-issue-row">
                  <span className="status-dot is-err" aria-hidden="true" />
                  <div className="settings-row-text">
                    <span className="settings-row-title">
                      <span className="mono">#{j.id}</span> {j.kind}
                    </span>
                    <span className="settings-row-sub error-text">
                      {String(j.last_error).split("\n")[0]}
                    </span>
                  </div>
                  <span className="pill err">{tr("失败")}</span>
                </div>
              ))
            )}
          </div>
        </>
      )}
      {config && (
        <>
          <h4 className="settings-group-title">{tr("实例配置")}</h4>
          <div className="settings-group">
            <div className="settings-row">
              <span className="settings-row-title">{tr("对外地址")}</span>
              <span className="settings-row-val mono">{config.public_base_url}</span>
            </div>
            <div className="settings-row">
              <span className="settings-row-title">{tr("文件存储后端")}</span>
              <span className="settings-row-val">
                {(data?.storage?.blob_backend ?? config.blob_backend) === "minio"
                  ? data?.storage?.minio_bucket
                    ? tr("MinIO 对象存储（{bucket}）", { bucket: data.storage.minio_bucket })
                    : tr("MinIO 对象存储")
                  : tr("本地磁盘")}
              </span>
            </div>
            <div className="settings-row">
              <span className="settings-row-title">{tr("单文件上限")}</span>
              <span className="settings-row-val">{formatBytes(config.max_upload_bytes)}</span>
            </div>
            <div className="settings-row">
              <span className="settings-row-title">{tr("总存储配额")}</span>
              <span className="settings-row-val">{config.storage_quota_bytes ? formatBytes(config.storage_quota_bytes) : tr("不限")}</span>
            </div>
            <div className="settings-row">
              <span className="settings-row-title">{tr("导出保留")}</span>
              <span className="settings-row-val">{tr("{export_ttl_hours} 小时", { export_ttl_hours: config.export_ttl_hours })}</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function formatQuotaPercent(ratio: number): string {
  const percent = new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: 1 });
  // Preserve the distinction between empty, nearly full, full and over quota when rounding.
  if (ratio > 0 && ratio < 0.001) return `<${percent.format(0.001)}`;
  if (ratio !== 1 && Math.round(ratio * 1000) === 1000) return `${ratio < 1 ? "<" : ">"}${percent.format(1)}`;
  return percent.format(ratio);
}

function Account({ onAvatarChange }: { onAvatarChange?: (url: string | null) => void }) {
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [msg, setMsg] = useState("");
  const [sessionsVersion, setSessionsVersion] = useState(0); // a new password ends the other sessions
  const workspace = useSettingsRead<AccountUsage>("/api/account/usage");
  const usage = workspace.data;
  const [avatarUrl, setAvatarUrl] = useState<string | null | undefined>(undefined);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarErr, setAvatarErr] = useState("");
  const [hasPwOverride, setHasPwOverride] = useState<boolean | undefined>(undefined);
  const [googleEmailOverride, setGoogleEmailOverride] = useState<string | null | undefined>(undefined);
  const [unlinking, setUnlinking] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const googleNotice = useGoogleAuthNotice();
  const [notifyOn, setNotifyOn] = useState(() => desktopNotifyEnabled());
  const [notifyNote, setNotifyNote] = useState("");

  useEffect(() => {
    if (googleNotice.linked) {
      notify(tr("已绑定 Google 账号"), "info");
    }
  }, [googleNotice.linked]);

  const effectiveAvatar = avatarUrl !== undefined ? avatarUrl : (usage?.avatar_url ?? null);
  const effectiveHasPw = hasPwOverride !== undefined ? hasPwOverride : (usage?.has_password ?? true);
  const effectiveGoogleEmail = googleEmailOverride !== undefined ? googleEmailOverride : (usage?.google_email ?? null);

  async function onPickAvatar(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setAvatarBusy(true);
    setAvatarErr("");
    try {
      const prepared = await prepareAvatarUploadBlob(file);
      const res = await uploadAccountAvatar(prepared);
      setAvatarUrl(res.avatar_url);
      onAvatarChange?.(res.avatar_url);
      notify(tr("头像已更新"), "info");
    } catch (err) {
      setAvatarErr((err as Error).message);
    } finally {
      setAvatarBusy(false);
    }
  }

  async function removeAvatar() {
    setAvatarBusy(true);
    setAvatarErr("");
    try {
      await api("DELETE", "/api/account/avatar");
      setAvatarUrl(null);
      onAvatarChange?.(null);
      notify(tr("已移除头像"), "info");
    } catch (err) {
      setAvatarErr((err as Error).message);
    } finally {
      setAvatarBusy(false);
    }
  }

  async function unlinkGoogle() {
    if (!effectiveGoogleEmail || unlinking) return;
    const ok = await confirmDialog({
      title: tr("解绑 Google 账号？"),
      confirmLabel: tr("确认解绑"),
      danger: true,
      body: <p>{tr("解绑后将无法再使用 {email} 一键登录，你仍可使用当前用户名和密码登录。", { email: effectiveGoogleEmail })}</p>,
    });
    if (!ok) return;
    setUnlinking(true);
    googleNotice.clearError();
    try {
      await api("DELETE", "/api/auth/google/link");
      setGoogleEmailOverride(null);
      notify(tr("已解绑 Google 账号"), "info");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setUnlinking(false);
    }
  }

  async function toggleNotify() {
    setNotifyNote("");
    const res = await toggleDesktopNotify();
    setNotifyOn(res.enabled);
    if (res.denied) setNotifyNote(tr("浏览器已阻止通知权限，请在地址栏站点设置中允许通知。"));
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      await api("POST", "/api/auth/password", { current_password: cur, new_password: next });
      setHasPwOverride(true);
      setMsg(effectiveHasPw ? tr("密码已更新，其他设备已退出登录") : tr("登录密码已设置"));
      setSessionsVersion((v) => v + 1);
      setCur("");
      setNext("");
    } catch (err) {
      setMsg((err as Error).message);
    }
  }
  const usedBytes = usage?.storage?.attachment_bytes;
  const quotaBytes = usage?.quota_bytes;
  const usedText = usedBytes != null ? formatBytes(usedBytes) : "—";
  const quotaText = quotaBytes != null ? formatBytes(quotaBytes) : "—";
  const ratio = usedBytes != null && quotaBytes != null && quotaBytes > 0 ? usedBytes / quotaBytes : null;
  const meterPercent = ratio == null ? null : Math.min(100, ratio * 100);
  const usedPercent = ratio == null ? null : formatQuotaPercent(ratio);
  const excessBytes = usedBytes != null && quotaBytes != null && quotaBytes > 0 ? Math.max(0, usedBytes - quotaBytes) : 0;
  return (
    <div className="settings-page">
      <header className="settings-page-head">
        <h3>{tr("账户")}</h3>
      </header>
      <SettingsReadNotice label={tr("我的工作区")} read={workspace} />
      {usage && (
        <section className="account-usage" aria-labelledby="account-workspace-title">
          <div className="account-usage-heading">
            <h3 id="account-workspace-title">{tr("我的工作区")}</h3>
            <a href="#/library">{tr("全部文件")} <span aria-hidden="true">›</span></a>
          </div>
          <div className="account-profile-row" data-phone-profile="avatar">
            <UserAvatar
              userId={usage.user_id}
              name={usage.username}
              avatarUrl={effectiveAvatar}
              size={52}
              className="account-profile-avatar"
            />
            <div className="account-profile-meta">
              <div className="account-usage-owner">
                {usage.username && <bdi><BreakableName name={usage.username} /></bdi>}
                <span className="tag">{usage.role === "admin" ? tr("管理员") : tr("普通用户")}</span>
              </div>
              <div className="account-avatar-actions">
                <input
                  data-phone-action="avatar"
                  disabled={avatarBusy}
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  hidden
                  onChange={(e) => void onPickAvatar(e)}
                />
                <button
                  type="button"
                  className="btn small"
                  disabled={avatarBusy}
                  onClick={() => avatarInputRef.current?.click()}
                >
                  {avatarBusy ? tr("上传中…") : effectiveAvatar ? tr("更换头像") : tr("上传头像")}
                </button>
                {effectiveAvatar && (
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={avatarBusy}
                    onClick={() => void removeAvatar()}
                  >
                    {tr("移除头像")}
                  </button>
                )}
              </div>
              {avatarErr && <div className="error-text small">{avatarErr}</div>}
            </div>
          </div>
          <dl className="account-usage-stats">
            <div><dt>{tr("会话")}</dt><dd>{usage.conversation_count?.toLocaleString(intlLocale()) ?? "—"}</dd></div>
            <div><dt>{tr("文件")}</dt><dd>{usage.storage?.attachment_count?.toLocaleString(intlLocale()) ?? "—"}</dd></div>
            <div><dt>{tr("附件占用")}</dt><dd>{usedText}</dd></div>
          </dl>
          <div className="account-quota-summary">
            <span>{quotaBytes == null ? tr("配额未知") : quotaBytes === 0 ? tr("配额：不限") : tr("配额：{v}", { v: quotaText })}</span>
            {usedPercent && (
              <span className={excessBytes > 0 ? "account-quota-excess" : undefined}>
                {usedPercent}{excessBytes > 0 && ` · ${tr("超出 {v}", { v: formatBytes(excessBytes) })}`}
              </span>
            )}
          </div>
          {meterPercent != null && (
            <div
              className={`account-quota-meter${excessBytes > 0 ? " over" : ""}`}
              role="meter" aria-label={tr("存储配额")} aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={meterPercent}
              aria-valuetext={`${tr("已用 {used} / {max}", { used: usedText, max: quotaText })} · ${usedPercent}`}
            >
              <span style={{ width: `${meterPercent}%` }} />
            </div>
          )}
        </section>
      )}

      <div className="settings-group-title">{tr("偏好设置")}</div>
      <div className="settings-group">
        <div className="settings-row">
          <span className="settings-row-title">{tr("界面语言")}</span>
          <LangSwitch />
        </div>
        {notificationsSupported() && (
          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-row-title">{tr("任务桌面通知")}</span>
              <span className="settings-row-sub">{tr("后台标签页接收智能体提问与交付提醒")}</span>
              {notifyNote && <span className="error-text small">{notifyNote}</span>}
            </div>
            <div className="row">
              <span className="small muted">{notifyOn ? tr("已开启") : tr("已关闭")}</span>
              <button
                type="button"
                className={`switch-btn${notifyOn ? " on" : ""}`}
                role="switch"
                aria-checked={notifyOn}
                aria-label={tr("开启任务桌面通知")}
                onClick={toggleNotify}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>
        )}
      </div>

      <LocalCacheManager />

      {(usage?.google_enabled || effectiveGoogleEmail || googleNotice.error) && (
        <>
          <div className="settings-group-title">{tr("第三方登录")}</div>
          <div className="settings-group">
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-row-title">{tr("Google 账号")}</span>
                <span className="settings-row-sub">
                  {effectiveGoogleEmail
                    ? tr("已绑定 {email}", { email: effectiveGoogleEmail })
                    : tr("绑定后可使用 Google 一键登录并同步头像")}
                </span>
                {effectiveGoogleEmail && !effectiveHasPw && (
                  <span className="muted small">{tr("如需解绑，请先在下方设置本地登录密码。")}</span>
                )}
                {googleNotice.error && <span className="error-text small">{googleNotice.error}</span>}
              </div>
              <div className="row">
                {effectiveGoogleEmail ? (
                  <button
                    type="button"
                    className="btn small"
                    disabled={!effectiveHasPw || unlinking}
                    onClick={() => void unlinkGoogle()}
                  >
                    {unlinking ? tr("解绑中…") : tr("解绑")}
                  </button>
                ) : usage?.google_enabled ? (
                  <GoogleAuthButton post={{ path: "/api/auth/google/link" }} label={tr("绑定 Google")} className="small" />
                ) : null}
              </div>
            </div>
          </div>
        </>
      )}

      <LoginSessions key={sessionsVersion} />

      <div className="settings-group-title">{tr("安全与密码")}</div>
      <form onSubmit={submit} className="settings-group padded">
        <div className="narrow-form">
          {effectiveHasPw && (
            <label>
              {tr("当前密码")}
              <input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" />
            </label>
          )}
          <label>
            {effectiveHasPw ? tr("新密码（至少 10 位）") : tr("设置登录密码（至少 10 位）")}
            <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
          </label>
          <div>
            <button className="btn primary" disabled={(effectiveHasPw && !cur) || next.length < 10}>
              {effectiveHasPw ? tr("更新密码") : tr("设置密码")}
            </button>
          </div>
          {msg && <div className="small">{msg}</div>}
        </div>
      </form>
    </div>
  );
}

function Traces({ canExport }: { canExport: boolean }) {
  const [items, setItems] = useState<ToolTraceItem[]>([]);
  const [stats, setStats] = useState<ToolTraceStats | null>(null);
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [tokenId, setTokenId] = useState("");
  const [toolName, setToolName] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [hideNoise, setHideNoise] = useState(true);
  const [viewMode, setViewMode] = useState<"waterfall" | "timeline">("waterfall");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const reqRef = useRef(0);

  useEffect(() => {
    api<{ items: ApiToken[] }>("GET", "/api/tokens")
      .then((r) => setTokens(r.items))
      .catch(() => {});
  }, []);

  const qs = new URLSearchParams();
  if (tokenId) qs.set("token_id", tokenId);
  if (toolName.trim()) qs.set("tool_name", toolName.trim());
  if (onlyErrors) qs.set("only_errors", "true");
  qs.set("hide_noise", String(hideNoise));
  const query = qs.toString();
  const [loadedQuery, setLoadedQuery] = useState("");
  const load = useCallback(async () => {
    const seq = ++reqRef.current;
    setLoading(true);
    setErr("");
    try {
      const r = await api<ToolTraceResponse>("GET", `/api/ops/traces?${query}&limit=100`);
      if (seq !== reqRef.current) return;
      setLoadedQuery(query);
      setItems(r.items);
      setStats(r.stats ?? null);
    } catch (e) {
      if (seq === reqRef.current) setErr((e as Error).message);
    } finally {
      if (seq === reqRef.current) setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    load();
  }, [load]);

  // Group items for waterfall mode: by work_item_id first, then conversation_id, then general calls
  const groups = (() => {
    const map = new Map<
      string,
      {
        key: string;
        kind: "work" | "conv" | "other";
        title: string;
        conversationId: string | null;
        conversationTitle: string | null;
        workItemId: string | null;
        items: ToolTraceItem[];
        latestAt: number;
      }
    >();
    for (const it of items) {
      const key = it.work_item_id
        ? `w:${it.work_item_id}`
        : it.conversation_id
          ? `c:${it.conversation_id}`
          : "other";
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          kind: it.work_item_id ? "work" : it.conversation_id ? "conv" : "other",
          title: it.work_item_id
            ? (it.work_title || it.work_item_id)
            : it.conversation_id
              ? (it.conversation_title || it.conversation_id)
              : tr("全局 / 其他调用"),
          conversationId: it.conversation_id,
          conversationTitle: it.conversation_title,
          workItemId: it.work_item_id,
          items: [],
          latestAt: 0,
        };
        map.set(key, g);
      }
      g.items.push(it);
      const t = Date.parse(it.created_at);
      if (t > g.latestAt) g.latestAt = t;
    }
    return [...map.values()].sort((a, b) => b.latestAt - a.latestAt);
  })();

  const maxDur = items.reduce((m, x) => Math.max(m, x.duration_ms ?? 0), 0);

  return (
    <div className="traces-page">
      <header className="settings-page-head">
        <div className="settings-head-title">
          <h3>{tr("调用追踪")}</h3>
          <HelpLink topic="admin" anchor="traces" label={tr("调用追踪说明")} />
        </div>
        <span className="muted small">{tr("保留最近 14 天 · 不含正文与密钥")}</span>
      </header>
      {stats && (
        <div className="traces-stats">
          <div className="trace-stat">
            <span className="trace-stat-val">{stats.total_24h}</span>
            <span className="muted small">{tr("24 小时调用")}</span>
          </div>
          <div className="trace-stat">
            <span className={`trace-stat-val ${stats.errors_24h > 0 ? "err-num" : ""}`}>{stats.errors_24h}</span>
            <span className="muted small">{tr("24 小时失败")}</span>
          </div>
          <div className="trace-stat">
            <span className="trace-stat-val">{stats.active_tokens_24h}</span>
            <span className="muted small">{tr("24 小时活跃智能体")}</span>
          </div>
        </div>
      )}
      <AgentCallStrip items={items} selectedTokenId={tokenId} onSelectToken={setTokenId} />
      <div className="traces-filters">
        <select aria-label={tr("按智能体筛选")} value={tokenId} onChange={(e) => setTokenId(e.target.value)}>
          <option value="">{tr("全部智能体")}</option>
          {tokens.map((tok) => (
            <option key={tok.id} value={tok.id}>
              {tok.name}{tok.active ? "" : ` (${tr("已撤销")})`}
            </option>
          ))}
        </select>
        <input
          type="text"
          value={toolName}
          onChange={(e) => setToolName(e.target.value)}
          placeholder={tr("工具名（如 claim_work_item）")}
          aria-label={tr("按工具名筛选")}
        />
        <label className="small trace-check">
          <input type="checkbox" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} />
          {tr("仅看失败")}
        </label>
        <label className="small trace-check">
          <input type="checkbox" checked={hideNoise} disabled={onlyErrors} onChange={(e) => setHideNoise(e.target.checked)} />
          {tr("隐藏心跳轮询")}
        </label>
        <div className="trace-view-switch seg" role="group" aria-label={tr("追踪视图")}>
          <button
            type="button"
            className={viewMode === "waterfall" ? "active" : ""}
            aria-pressed={viewMode === "waterfall"}
            onClick={() => setViewMode("waterfall")}
          >
            {tr("瀑布流")}
          </button>
          <button
            type="button"
            className={viewMode === "timeline" ? "active" : ""}
            aria-pressed={viewMode === "timeline"}
            onClick={() => setViewMode("timeline")}
          >
            {tr("时间流")}
          </button>
        </div>
        <button type="button" className="btn small" onClick={load} disabled={loading}>
          {loading ? tr("刷新中…") : tr("刷新")}
        </button>
        {canExport && <TraceExport key={query} query={query} disabled={loading || !!err || loadedQuery !== query || !items.length} />}
      </div>
      {err && <div className="error-text small" role="alert">{err}</div>}
      {!loading && !err && items.length === 0 ? (
        <div className="settings-group padded">
          <div className="muted small traces-empty">{tr("暂无符合条件的调用记录。")}</div>
        </div>
      ) : viewMode === "waterfall" ? (
        <div className="traces-groups traces-global">
          {groups.map((g) => {
            const errCnt = g.items.filter((x) => !x.ok).length;
            const spanMs = traceRange(g.items).totalMs;
            const seenAgents = new Map<string, string>();
            for (const x of [...g.items].reverse()) {
              if (x.token_id && !seenAgents.has(x.token_id)) seenAgents.set(x.token_id, x.token_name ?? x.token_id);
            }
            const agentList = [...seenAgents.entries()];
            return (
              <details key={g.key} className={`wf-group ${errCnt > 0 ? "has-err" : ""}`}>
                <summary className="wf-group-head">
                  <span className={`tag wf-group-kind wf-kind-${g.kind}`}>
                    {g.kind === "work" ? tr("任务") : g.kind === "conv" ? tr("会话") : tr("全局")}
                  </span>
                  <span className="wf-group-title">{g.title}</span>
                  <span className="wf-group-agents">
                    {agentList.map(([aid, aname], i) => (
                      <span key={aid} className="wf-group-agent">
                        {i > 0 && <span className="muted">→</span>}
                        <AgentAvatar seed={aid} size={18} />
                        <span className="small">{aname}</span>
                      </span>
                    ))}
                  </span>
                  <span className="wf-group-meta muted small">
                    <span>{tr("{n} 步", { n: g.items.length })}</span>
                    {spanMs > 0 && <span>· {formatDuration(spanMs)}</span>}
                    {errCnt > 0 && <span className="tag err">{tr("{n} 失败", { n: errCnt })}</span>}
                  </span>
                </summary>
                {(g.conversationId || g.workItemId) && (
                  <div className="wf-group-links small muted">
                    {g.conversationId && (
                      <a className="link" href={spaceHash(`#/c/${g.conversationId}`)}>
                        {tr("打开会话：{title}", { title: g.conversationTitle || g.conversationId })}
                      </a>
                    )}
                    {g.conversationId && g.workItemId && (
                      <a className="link" href={spaceHash(`#/c/${g.conversationId}/w/${g.workItemId}`)}>
                        {tr("打开任务详情")}
                      </a>
                    )}
                  </div>
                )}
                <TraceWaterfall items={g.items} showAgentsHeader={false} />
              </details>
            );
          })}
        </div>
      ) : (
        <div className="trace-list traces-global">
          {items.map((item) => (
            <TraceRow key={item.id} item={item} showContext maxDurationMs={maxDur} />
          ))}
        </div>
      )}
    </div>
  );
}
