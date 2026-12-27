import { StuckRowActions, stuckLine } from "./StuckWork";
import PhoneConversationRow from "./PhoneConversationRow";
import { useTaskPosition } from "./useTaskPosition";
import { TaskPager, TaskPages, useContinueTasks } from "./ContinueTasks";
import Brand from "./Brand";
import { boardMessage } from "./Whiteboard";
import SlidingGroup from "./SlidingGroup";
import { FirstSteps } from "./FirstSteps";
import { FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError, type MemberNotice, ContinueSection, Conversation, DESIGN_PREVIEW, getActiveSpaceId, SpaceKind, SpaceSummary, spaceHash, WorkSummary, WorkRead, WorkCache } from "../api";
import { listTime } from "../format";
import { notify } from "./Dialog";
import TaskSection from "./TaskSection";
import { backupReminderText, useBackupReminder } from "./BackupStatus";
import Icon from "./Icon";
import { workspaceEntryLink } from "../qr";
import { QrCodeCard, QrScannerModal } from "./QrCode";
import { HelpButton, openFeatureHelp } from "./FeatureHelp";
import ListMotion from "./ListMotion";
import Menu, { menuBlock, type MenuItem } from "./Menu";
import UserAvatar from "./UserAvatar";
import { ACTION_LABEL, conversationStatus, PhaseChip, phaseBadge, progressLine, needsMyApproval } from "./WorkPanel";
import { AgentAvatar, ConversationAvatar } from "./Agent";
import { locale, localized, setLocale, speakerLabel, tk, tr } from "../i18n";
import { MOTION_LABEL, MOTION_STATES, type MotionState, setMotionPreview, useAppearance, useMotionPreview } from "../characters/Character";
import { conversationMotion, taskMotion, type MotionGesture } from "../characters/motion";
import { conversationDraftPreview } from "../drafts";
import { useInstallPrompt } from "../pwa";
import { isSseLive, notifyDesktop, subscribeEvents } from "../events";
import { useLatestRefresh } from "../useLatestRefresh";
import { isPhone, navigate, usePhone } from "../layout";

function roomLabel(sp: SpaceSummary) {
  if (sp.role === "owner") return tr("我的");
  return sp.role === "viewer" ? tr("受邀 · 只读") : tr("受邀 · 可编辑");
}

const GESTURE_MS = { notify: 2200, burst: 1600 };

interface Props {
  activeId: string | null;
  activeSpace?: SpaceSummary | null;
  spaces?: SpaceSummary[];
  onClip?: () => void;
  onInviteProject: (id: number) => void;
  onSelectSpace?: (spaceId: number | null) => void;
  onSpacesChanged?: () => void;
  workCache: WorkCache;
  loadedWorkConversations: ReadonlySet<string>;
  onWorkLoaded: WorkRead;
  onGesturesChanged: (g: Record<string, MotionGesture>) => void;
  version: number;
  messageVersion: number;
  deleted: ReadonlySet<string>; // hidden at once, before the list reloads
  onLoaded: (c: Conversation[]) => void;
  userId?: number | null;
  isAdmin?: boolean;
  username: string;
  avatarUrl?: string | null;
  onLogout: () => void;
  onOpenCommandPalette?: () => void;
}

export default function Sidebar({ onInviteProject, activeId, onClip, activeSpace = null, spaces = [], onSelectSpace, onSpacesChanged, workCache, loadedWorkConversations, onWorkLoaded, onGesturesChanged, version, messageVersion, deleted, onLoaded, userId = null, isAdmin = false, username, avatarUrl = null, onLogout, onOpenCommandPalette }: Props) {
  const [spaceMenuOpen, setSpaceMenuOpen] = useState(false);
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false);
  useEffect(() => {
    const show = () => setCreateSpaceOpen(true);
    window.addEventListener("convault:new-space", show);
    return () => window.removeEventListener("convault:new-space", show);
  }, []);
  const [scanOpen, setScanOpen] = useState(false);
  const [spaceQr, setSpaceQr] = useState<{ id: number; url: string } | null>(null);
  const [spaceQrBusy, setSpaceQrBusy] = useState(false);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [newSpaceDesc, setNewSpaceDesc] = useState("");
  const [newSpaceKind, setNewSpaceKind] = useState<SpaceKind>("project");
  const [creatingSpace, setCreatingSpace] = useState(false);
  const spaceMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!spaceMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (spaceMenuRef.current && !spaceMenuRef.current.contains(e.target as Node)) {
        setSpaceMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSpaceMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [spaceMenuOpen]);

  async function submitCreateSpace(e: FormEvent) {
    e.preventDefault();
    if (!newSpaceName.trim() || creatingSpace) return;
    setCreatingSpace(true);
    try {
      const created = await api<SpaceSummary>("POST", "/api/spaces", {
        name: newSpaceName.trim(),
        description: newSpaceDesc.trim(),
        kind: newSpaceKind,
      });
      setCreateSpaceOpen(false);
      setNewSpaceName("");
      setNewSpaceDesc("");
      setNewSpaceKind("project");
      onSpacesChanged?.();
      if (created.kind !== "external_group") onInviteProject(created.id);
      onSelectSpace?.(created.id);
      notify(
        created.kind === "external_group"
          ? tr("已创建外部协作组「{name}」", { name: created.name })
          : tr("已创建项目空间「{name}」", { name: created.name }),
        "info",
      );
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setCreatingSpace(false);
    }
  }
  const [mention, setMention] = useState<MemberNotice | null>(null);
  const [items, setItems] = useState<Conversation[]>([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [filterText, setFilterText] = useState("");
  const [q, setQ] = useState("");
  const composing = useRef(false);
  // If the window becomes one column mid-filter, keep this pane until the user picks a destination.
  const [keepFilteredList, setKeepFilteredList] = useState(false);
  const filterInput = useRef<HTMLInputElement>(null);
  const phone = usePhone();
  useEffect(() => {
    const active = document.activeElement;
    if (!phone && !active?.closest('[aria-modal="true"]')) setKeepFilteredList(active === filterInput.current);
  }, [phone]);
  useEffect(() => {
    // History navigation in two columns can leave the filter focused and editable.
    const selected = () => setKeepFilteredList(!isPhone() && document.activeElement === filterInput.current);
    window.addEventListener("hashchange", selected);
    window.addEventListener("convault:reselect-route", selected);
    return () => {
      window.removeEventListener("hashchange", selected);
      window.removeEventListener("convault:reselect-route", selected);
    };
  }, []);
  const [mode, setMode] = useState<"conv" | "archived" | "work">("conv");
  const [revealed, reveal] = useState<string | null>(null);
  useEffect(() => reveal(null), [mode, phone, q, activeSpace?.id, activeId]);
  const showArchived = mode === "archived";
  const setShowArchived = (v: boolean) => setMode(v ? "archived" : "conv");
  type Matches = Pick<ContinueSection, "items" | "page" | "page_size" | "total">;
  const [matches, setMatches] = useState<(Matches & { query: string }) | null>(null);
  const work = matches?.query === q ? matches : null;
  const searchPage = useRef(1);
  const { sections, attention, failed: tasksFailed, refresh: loadContinue, showNotice, dismissResults } = useContinueTasks();
  const [queryError, setListError] = useState(false);
  const taskTab = mode === "work" && !q;
  const taskPosition = useTaskPosition(q, mode === "work", q ? work : sections, workCache);
  useLayoutEffect(() => {
    searchPage.current = 1;
    setMatches(null);
  }, [q]);
  const listError = taskTab ? tasksFailed : queryError;
  const [loaded, setLoaded] = useState(false);
  // A cleared filter can still show the previous response while the full list loads.
  const [unfiltered, setUnfiltered] = useState(false);
  const chatState = listError ? "error" : showArchived ? "archive" : q ? "filtered"
    : !loaded || !unfiltered ? "loading" : items.length ? "ready" : "empty";
  const taskState = listError ? "error" : q ? "filtered" : !sections ? "loading"
    : sections.some(section => section.items.length) ? "ready" : "empty";
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const listNode = useRef<HTMLElement>(null);
  const anchor = useRef<{ row: HTMLElement; top: number } | null>(null);
  const depth = useRef(100);
  const [appending, setAppending] = useState(false);
  const reqId = useRef(0);
  useLayoutEffect(() => {
    reqId.current++;
    depth.current = 100;
    anchor.current = null;
    setListError(false);
    setAppending(false);
    if (listNode.current) listNode.current.scrollTop = 0;
  }, [mode, q]);
  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = null;
    if (saved?.row.isConnected && listNode.current) {
      const delta = saved.row.getBoundingClientRect().top - saved.top;
      // The anchor itself may have moved to the most recent position.
      if (Math.abs(delta) < listNode.current.clientHeight) listNode.current.scrollTop += delta;
    }
  }, [items]);
  useEffect(() => () => { reqId.current++; }, []);
  // Only a decision the user must make is surfaced here; routine maintenance is silent.
  // Due work nobody is holding is shown too, quietly: what was observed, not why.
  const [stewardNeeds, setStewardNeeds] = useState(0);
  const [stewardPending, setStewardPending] = useState(false);
  const backupDue = useBackupReminder(isAdmin && !activeSpace);
  const [, setDraftTick] = useState(0);
  useEffect(() => {
    const bump = () => setDraftTick((n) => n + 1);
    window.addEventListener("convault:drafts", bump);
    window.addEventListener("storage", bump);
    return () => {
      window.removeEventListener("convault:drafts", bump);
      window.removeEventListener("storage", bump);
    };
  }, []);
  useEffect(() => {
    const check = () => {
      if (getActiveSpaceId()) {
        setStewardNeeds(0);
        setStewardPending(false);
        return;
      }
      api<{ attention: boolean; open_proposals: number; pending?: boolean }>("GET", "/api/steward/badge")
        .then((b) => {
          setStewardNeeds(b.attention ? Math.max(1, b.open_proposals) : 0);
          setStewardPending(!!b.pending);
        })
        .catch(() => {});
    };
    check();
    const t = setInterval(() => !document.hidden && check(), 60000);
    window.addEventListener("hashchange", check); // e.g. back from deciding in Settings → 管家
    return () => {
      clearInterval(t);
      window.removeEventListener("hashchange", check);
    };
  }, [activeSpace?.id]);

  async function load(cursor?: string) {
    const id = ++reqId.current;
    const requestedAt = performance.now();
    if (mode === "work") {
      if (!q) return;
      const params = new URLSearchParams({ limit: "50", page: String(searchPage.current), q });
      try {
        const r = await api<Matches>("GET", `/api/work-items?${params}`);
        if (id !== reqId.current) return;
        searchPage.current = r.page ?? 1;
        setListError(false);
        setMatches({ ...r, query: q });
        onWorkLoaded(r.items, requestedAt);
      } catch (err) {
        if (id !== reqId.current) return;
        if (err instanceof ApiError && [401, 403, 404].includes(err.status)) setMatches(null);
        setListError(true);
      }
      return;
    }
    // Keep the requested depth even if a live update overtakes "Load more".
    // A fresh cursor chain also drops archived/deleted rows from the older pages.
    if (cursor) {
      depth.current = items.length + 100;
      setAppending(true);
    }
    const params = new URLSearchParams({ archived: showArchived ? "only" : "exclude" });
    const checkMentions = activeSpace && !q && !showArchived && !cursor;
    if (checkMentions) params.set("include_mentions", "true");
    if (q) params.set("q", q);
    if (cursor) params.set("cursor", cursor);
    try {
      const next = cursor ? [...items] : [];
      let r: { mention?: MemberNotice | null; items: Conversation[]; next_cursor: string | null; archived_count?: number };
      do {
        params.set("limit", String(Math.min(200, depth.current - next.length)));
        r = await api<typeof r>("GET", `/api/conversations?${params}`);
        if (id !== reqId.current) return;
        if (params.has("include_mentions")) {
          setMention(r.mention ?? null);
          params.delete("include_mentions");
        }
        next.push(...r.items);
        if (!r.next_cursor || !r.items.length) break;
        params.set("cursor", r.next_cursor);
      } while (next.length < depth.current);
      const nav = listNode.current;
      if (!cursor && nav && nav.scrollTop > 0) {
        const rect = nav.getBoundingClientRect();
        const row = document.elementFromPoint(rect.x + rect.width / 2, rect.top + 12)?.closest<HTMLElement>(".conv-item");
        if (row && nav.contains(row)) anchor.current = { row, top: row.getBoundingClientRect().top };
      }
      setListError(false);
      setLoaded(true);
      setUnfiltered(!showArchived && !q);
      setItems(next);
      setNextCursor(r.next_cursor);
      if (typeof r.archived_count === "number") setArchivedCount(r.archived_count);
      onLoaded(next);
    } catch {
      if (id === reqId.current) setListError(true);
    } finally {
      if (id === reqId.current) setAppending(false);
    }
  }

  const lastRefreshAt = useRef(0);
  const lastTaskRefreshAt = useRef(0);
  useEffect(() => {
    lastTaskRefreshAt.current = Date.now();
    loadContinue();
  }, [version, loadContinue]);

  useEffect(() => {
    const t = setTimeout(() => {
      lastRefreshAt.current = Date.now();
      load();
    }, q ? 200 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, mode, version, messageVersion]);

  // Keep the subscription and any queued work event alive when switching tabs or typing a
  // filter. The scheduled read still needs the latest list, rather than the one that saw the event.
  const currentList = useRef({ load, filteringTasks: false });
  useLayoutEffect(() => { currentList.current = { load, filteringTasks: mode === "work" && !!q }; });
  const refreshList = useLatestRefresh();

  // Batch external updates from SSE. The fallback poll relaxes to 60s while live.
  useEffect(() => {
    // An older response is still useful when a stream is faster than the
    // connection. Apply it, then read the most recent state once.
    const updateList = () => void refreshList(() => {
      lastRefreshAt.current = Date.now();
      return currentList.current.load();
    });
    const tick = () => {
      updateList();
      lastTaskRefreshAt.current = Date.now();
      loadContinue();
    };
    let lastTick = Date.now();
    const t = setInterval(() => {
      if (document.hidden) return;
      const gap = isSseLive() ? 60000 : 15000;
      if (Date.now() - lastTick >= gap - 500) {
        lastTick = Date.now();
        tick();
      }
    }, 5000);
    const onVisible = () => {
      if (document.hidden) return;
      lastTick = Date.now();
      tick();
    };
    let sseSoon: ReturnType<typeof setTimeout> | undefined;
    let lastEventAt = 0;
    let lastTaskEventAt = 0;
    const unsub = subscribeEvents((ev) => {
      if (ev.kind === "mention") {
        updateList();
        return;
      }
      if (ev.kind !== "conversation" && ev.kind !== "message" && ev.kind !== "work") return;
      lastEventAt = Date.now();
      // A plain post cannot change a task. Preserve any work/edits in this batch
      // and keep the independent fallback poll even during continuous chat.
      if (ev.kind !== "message" || ev.action !== "posted" || ev.work_item_id) lastTaskEventAt = lastEventAt;
      if (sseSoon !== undefined) return;
      sseSoon = setTimeout(() => {
        sseSoon = undefined;
        if (lastTaskEventAt && lastTaskRefreshAt.current <= lastTaskEventAt) {
          lastTaskRefreshAt.current = lastTick = Date.now();
          loadContinue();
        }
        const relevantAt = currentList.current.filteringTasks ? lastTaskEventAt : lastEventAt;
        if (lastRefreshAt.current <= relevantAt) updateList();
        lastTaskEventAt = 0;
      }, Math.max(150, lastRefreshAt.current + 350 - Date.now()));
    });
    // Task status is re-read on navigation too, so a row never lags behind the inspector just opened
    // (QA-01): quick successive navigations make one request, after the last of them.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const onNavigate = () => {
      if (currentList.current.filteringTasks) return;
      clearTimeout(soon);
      soon = setTimeout(() => loadContinue(), 300);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    window.addEventListener("hashchange", onNavigate);
    return () => {
      clearInterval(t);
      unsub();
      clearTimeout(sseSoon);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
      window.removeEventListener("hashchange", onNavigate);
      clearTimeout(soon);
    };
  }, [loadContinue, refreshList]);

  // Tab title unread badge + optional browser desktop notification when a task needs attention while hidden.
  const prevAttention = useRef<number | null>(null);
  useEffect(() => {
    const baseTitle = "Convault";
    const syncTitle = () => {
      document.title = document.hidden && attention > 0 ? `(${attention}) ${baseTitle}` : baseTitle;
    };
    syncTitle();
    let notice: Notification | undefined;
    if (prevAttention.current !== null && attention > prevAttention.current && document.hidden) {
      notice = notifyDesktop(
        "Convault",
        tr("{n} 件事需要你处理", { n: attention }),
        spaceHash("#/"),
      );
    }
    prevAttention.current = attention;
    document.addEventListener("visibilitychange", syncTitle);
    return () => {
      notice?.close();
      document.removeEventListener("visibilitychange", syncTitle);
      document.title = baseTitle;
    };
  }, [attention]);

  // Short gestures for what just arrived (a new message elsewhere, a new result), then back to quiet.
  const [gestures, setGestures] = useState<Record<string, { state: MotionGesture }>>({});
  const lastSeen = useRef<Map<string, string>>(new Map());
  const resultsSeen = useRef<Set<string>>(new Set());
  const tasksSeen = useRef<Set<string>>(new Set());
  const resultsPrimed = useRef(false);
  const convsSeen = useRef<ReadonlySet<string>>(new Set());
  function gesture(id: string, g: "notify" | "burst") {
    const entry = { state: g };
    setGestures((cur) => g === "notify" && cur[id]?.state === "burst" ? cur : ({ ...cur, [id]: entry }));
    setTimeout(() => setGestures((cur) => (cur[id] === entry ? Object.fromEntries(Object.entries(cur).filter(([k]) => k !== id)) : cur)), GESTURE_MS[g]);
  }
  useEffect(() => { onGesturesChanged(Object.fromEntries(Object.entries(gestures).map(([id, g]) => [id, g.state]))); }, [gestures, onGesturesChanged]);
  useEffect(() => {
    for (const c of items) {
      const at = c.last_message_at ?? "";
      const before = lastSeen.current.get(c.id);
      if (before !== undefined && at > before && c.last_message?.speaker_kind !== "user" && c.last_message?.speaker_kind !== undefined && !c.last_message.work_kind) gesture(c.id, "notify");
      lastSeen.current.set(c.id, at);
    }
  }, [items]); // eslint-disable-line react-hooks/exhaustive-deps
  const tasksByConv = new Map<string, WorkSummary[]>();
  for (const { item: w } of Object.values(workCache)) {
    if (!showNotice(w)) continue;
    const tasks = tasksByConv.get(w.conversation_id);
    if (tasks) tasks.push(w);
    else tasksByConv.set(w.conversation_id, [w]);
  }
  const currentTask = (w: WorkSummary) => {
    const current = workCache[w.work_item_id]?.item;
    if (!current || current === w) return w;
    // Detail reads omit list-only fields. Keep them for the same revision only.
    if (current.action === undefined && current.updated_at === w.updated_at &&
        current.phase?.code === w.phase?.code && current.latest_result_message_id === w.latest_result_message_id) {
      return { ...w, ...current };
    }
    const row = w.stuck && current.updated_at === w.updated_at ? { ...current, stuck: w.stuck } : current;
    return w.grouped_results && current.latest_result_message_id === w.latest_result_message_id
      ? { ...row, grouped_results: w.grouped_results } : row;
  };
  useEffect(() => {
    const globalTasks = new Set((sections ?? []).flatMap(s => s.items.map(w => w.work_item_id)));
    for (const { item: w } of Object.values(workCache)) {
      const result = w.latest_result_message_id;
      // An old delivered task discovered by opening its conversation is not a fresh delivery.
      if (result && !resultsSeen.current.has(result) && resultsPrimed.current && w.phase?.code === "result_new" && (tasksSeen.current.has(w.work_item_id) || globalTasks.has(w.work_item_id) || convsSeen.current.has(w.conversation_id))) gesture(w.conversation_id, "burst");
      if (result) resultsSeen.current.add(result);
      tasksSeen.current.add(w.work_item_id);
    }
    convsSeen.current = loadedWorkConversations;
    if (sections !== null) resultsPrimed.current = true;
  }, [sections, workCache, loadedWorkConversations]); // eslint-disable-line react-hooks/exhaustive-deps
  const appearance = useAppearance();
  const preview = useMotionPreview();
  const { canInstall, promptInstall } = useInstallPrompt();

  const accountMenuItems: MenuItem[] = [
    ...menuBlock([
      ...(phone && stewardNeeds > 0
        ? [{ label: tr("管家有 {n} 件事需要你决定", { n: stewardNeeds }), icon: "alert" as const, onSelect: () => navigate("#/settings/steward") }]
        : []),
      ...(phone && backupDue
        ? [{ label: backupReminderText(backupDue), icon: "cloud" as const, onSelect: () => navigate("#/settings/status") }]
        : []),
    ]),
    ...menuBlock([
      { label: tr("全部文件"), icon: "folder", onSelect: () => navigate("#/library") },
      {
        label: showArchived
          ? tr("‹ 返回会话")
          : archivedCount > 0
            ? tr("已归档的会话（{n}）", { n: archivedCount })
            : tr("已归档的会话"),
        icon: showArchived ? "chat" : "archive",
        onSelect: () => setShowArchived(!showArchived),
      },
    ]),
    ...menuBlock([
      ...(activeSpace ? [{ label: activeSpace.kind === "external_room" ? tr("可用智能体与续期") : tr("空间成员与设置"), icon: "users" as const, onSelect: () => navigate("#/settings/space") }] : []),
      ...(!activeSpace || (activeSpace.role === "owner" && activeSpace.kind !== "external_room") ? [{ label: tr("设置与智能体接入"), icon: "settings" as const, onSelect: () => navigate("#/settings/tokens") }] : []),
      ...(!activeSpace ? [{ label: tr("账户与密码"), icon: "key" as const, onSelect: () => navigate("#/settings/account") }] : []),
      { label: tr("外观与角色"), icon: "palette", onSelect: () => navigate("#/settings/appearance") },
      // The other language, named in itself, so it can be found whichever language is shown.
      locale() === "zh"
        ? { label: "English", icon: "globe", ariaLabel: "English – 切换为英文界面", onSelect: () => setLocale("en") } // i18n-ignore
        : { label: "简体中文", icon: "globe", ariaLabel: "简体中文 – switch the interface to Chinese", onSelect: () => setLocale("zh") }, // i18n-ignore
      ...(canInstall ? [{ label: tr("安装应用到设备"), icon: "install" as const, onSelect: () => { void promptInstall(); } }] : []),
      ...(phone ? [{ label: tr("使用帮助"), icon: "help" as const, onSelect: () => openFeatureHelp("index") }] : []),
    ]),
    ...menuBlock([DESIGN_PREVIEW
      ? { label: tr("返回正式版"), icon: "back", onSelect: () => { window.location.href = "/"; } }
      : { label: tr("退出登录"), icon: "logout", onSelect: onLogout }]),
  ];

  const ownedRooms = spaces.filter(s => s.kind === "external_room" && s.role === "owner" && !s.archived);
  const renewalRoom = activeSpace ? ownedRooms.find(s => s.id === activeSpace.id)
    : ownedRooms.length === 1 ? ownedRooms[0] : undefined;

  const spaceSwitcherNode = onSelectSpace ? (
    <div className="space-switcher" ref={spaceMenuRef}>
      <button
        type="button"
        data-phone-action="space"
        data-space-id={activeSpace?.id ?? "personal"}
        className={`space-switcher-btn${activeSpace ? " is-shared" : ""}`}
        title={activeSpace?.kind === "external_room"
          ? [roomLabel(activeSpace), activeSpace.name, activeSpace.room_owner].filter(Boolean).join(" · ") : undefined}
        aria-expanded={spaceMenuOpen}
        aria-haspopup="menu"
        onClick={() => setSpaceMenuOpen((v) => !v)}
      >
        <span className="space-switcher-icon" aria-hidden>
          <Icon name={activeSpace ? "users" : "user"} size={14} />
        </span>
        <span className="space-switcher-name">
          {activeSpace?.kind === "external_room"
            ? [roomLabel(activeSpace), activeSpace.room_owner || activeSpace.name].join(" · ")
            : activeSpace ? activeSpace.name : tr("我的空间")}
        </span>
        {activeSpace && activeSpace.kind !== "external_room" && (
          <span className="space-switcher-count">
            {activeSpace.member_count}/{activeSpace.max_members}
          </span>
        )}
        <Icon name="chevronDown" size={13} className="space-switcher-caret" />
      </button>
      {spaceMenuOpen && (
        <div className="space-switcher-menu" role="menu">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!activeSpace}
            className={`space-menu-item${!activeSpace ? " active" : ""}`}
            onClick={() => {
              setSpaceMenuOpen(false);
              onSelectSpace(null);
            }}
          >
            <Icon name="user" size={15} />
            <span className="space-menu-label">{tr("我的空间")}</span>
            {!activeSpace && <Icon name="check" size={14} />}
          </button>
          <div className="space-menu-sep" />
          <div className="space-menu-heading">{tr("共享项目空间（≤8人）")}</div>
          {spaces.length === 0 ? (
            <div className="space-menu-empty muted small">{tr("暂无项目空间")}</div>
          ) : (
            spaces.map((sp) => {
              const isCurrent = activeSpace?.id === sp.id;
              return (
                <button
                  key={sp.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isCurrent}
                  className={`space-menu-item${isCurrent ? " active" : ""}`}
                  onClick={() => {
                    setSpaceMenuOpen(false);
                    onSelectSpace(sp.id);
                  }}
                >
                  <Icon name="users" size={15} />
                  {sp.kind === "external_room" ? (
                    <span className="room-menu-label">
                      <strong>{roomLabel(sp)}{sp.room_owner && <> · <bdi>{sp.room_owner}</bdi></>}</strong>
                      <span>{sp.name}</span>
                    </span>
                  ) : <>
                    <span className="space-menu-label">
                      {sp.name}{sp.kind === "external_group" ? ` · ${tr("外部组")}` : ""}
                    </span>
                    <span className="space-menu-badge">{sp.member_count}/{sp.max_members}</span>
                  </>}
                  {isCurrent && <Icon name="check" size={14} />}
                </button>
              );
            })
          )}
          <div className="space-menu-sep" />
          {activeSpace && !activeSpace.archived && (activeSpace.role === "owner" || activeSpace.role === "admin") && (
            <button
              type="button"
              role="menuitem"
              className="space-menu-item"
              disabled={spaceQrBusy}
              onClick={async () => {
                setSpaceMenuOpen(false);
                if (activeSpace.kind === "external_group") {
                  navigate("#/settings/space/invite");
                  return;
                }
                if (activeSpace.kind !== "external_room") {
                  onInviteProject(activeSpace.id);
                  return;
                }
                setSpaceQrBusy(true);
                try {
                  const res = await api<{ url: string }>(`POST`, `/api/spaces/${activeSpace.id}/invites`, {
                    role: "viewer",
                    max_uses: 1,
                    expires_in_hours: 168,
                    note: "",
                  });
                  setSpaceQr({ id: activeSpace.id, url: workspaceEntryLink(res.url) });
                } catch (err) {
                  notify((err as Error).message);
                } finally {
                  setSpaceQrBusy(false);
                }
              }}
            >
              <Icon name="qr" size={15} />
              <span className="space-menu-label">{activeSpace.kind === "external_room" ? tr("邀请他人查看工作区") : activeSpace.kind === "external_group" ? tr("外部成员入组码") : tr("邀请同事")}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="space-menu-item"
            onClick={() => {
              setSpaceMenuOpen(false);
              setScanOpen(true);
            }}
          >
            <Icon name="scan" size={15} />
            <span className="space-menu-label">{tr("扫码或输入入组 Key")}</span>
          </button>
          {activeSpace && (
            <button
              type="button"
              role="menuitem"
              className="space-menu-item"
              onClick={() => {
                setSpaceMenuOpen(false);
                navigate("#/settings/space");
              }}
            >
              <Icon name="settings" size={15} />
              <span className="space-menu-label">
                {activeSpace.kind === "external_group"
                  ? tr("成员、智能体与续期 Key")
                  : activeSpace.kind === "external_room" ? tr("可用智能体与续期") : tr("空间成员与设置")}
              </span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="space-menu-item create"
            onClick={() => {
              setSpaceMenuOpen(false);
              setCreateSpaceOpen(true);
            }}
          >
            <Icon name="plus" size={15} />
            <span className="space-menu-label">{tr("新建项目空间 / 外部协作组")}</span>
          </button>
        </div>
      )}
    </div>
  ) : null;

  const searchBox = (
    <div className="search">
      <div className="input-icon">
        <Icon name="search" size={16} />
        <input
          data-phone-action="filter"
          ref={filterInput}
          type="search"
          placeholder={mode === "work" ? tr("筛选任务") : tr("筛选会话")}
          value={filterText}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(e) => {
            composing.current = false;
            setFilterText(e.currentTarget.value);
            setQ(e.currentTarget.value.trim());
          }}
          onChange={(e) => {
            setFilterText(e.target.value);
            if (!composing.current) setQ(e.target.value.trim());
          }}
          onFocus={() => setKeepFilteredList(true)}
          onBlur={(e) => {
            // A dialog temporarily owns focus. Keep its opener available if the viewport changes.
            if (!isPhone() && !e.relatedTarget?.closest('[aria-modal="true"]')) setKeepFilteredList(false);
          }}
          aria-label={mode === "work" ? tr("按名称筛选任务") : tr("搜索会话名称")}
        />
      </div>
      {q && (
        <a className="small search-all" data-phone-part="search-all" href={spaceHash(`#/search?${new URLSearchParams({ q })}`)}>{tr("在消息、文件和会话说明中搜索「{v}」›", { v: q })}</a>
      )}
    </div>
  );

  return (
    <aside
      className="sidebar"
      data-phone-navigation={phone ? "1" : undefined}
      data-account-name={phone && !activeSpace ? username : undefined}
      data-keep-filtered-list={keepFilteredList || undefined}
      onClick={(event) => {
        // An ordinary click on the current conversation won't dispatch a hashchange.
        const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#/"]');
        if (link?.hash === window.location.hash && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) setKeepFilteredList(false);
      }}
    >
      <div className="sidebar-head">
        <a href={spaceHash("#/")} className="brand" title={tr("继续工作（Ctrl+1 / ⌘1）")}><Brand compact /></a>
        {phone && (
          <div className="sidebar-mobile-lead">
            <Menu
              label={tr("账户：{username}", { username })}
              phoneMenu="account"
              className="mobile-account-menu"
              sheet
              align="start"
              placement="below"
              triggerClassName="mobile-account-btn"
              grouped
              items={accountMenuItems}
            >
              <UserAvatar userId={userId} name={username} avatarUrl={avatarUrl} size={30} className="account-avatar" />
              {(stewardNeeds > 0 || stewardPending || backupDue) && (
                <span className={`mobile-avatar-dot${stewardNeeds > 0 ? " urgent" : ""}`} aria-hidden />
              )}
            </Menu>
            {spaceSwitcherNode}
          </div>
        )}
        <div className="sidebar-tools">
          <HelpButton />
          {onOpenCommandPalette && (
            <button className="icon-btn cmd-btn" title={tr("快速跳转与命令面板（Ctrl+K / ⌘K）")} aria-label={tr("快速跳转")} aria-haspopup="dialog" onClick={e => {
              e.currentTarget.focus({ preventScroll: true });
              onOpenCommandPalette();
            }}>
              <Icon name="command" />
            </button>
          )}
          {phone && onClip && (
            <button type="button" className="icon-btn" data-phone-action="clip" title={tr("剪藏网页")} aria-label={tr("剪藏网页")} onClick={onClip}>
              <Icon name="globe" />
            </button>
          )}
          <a data-phone-action="search" className="icon-btn" href={spaceHash("#/search")} title={tr("搜索消息、文件和会话")} aria-label={tr("搜索")}>
            <Icon name="search" />
          </a>
          {/* Phones: 新建会话 sits here instead of the full-width row, as in the Claude app. */}
          <button type="button" data-phone-action="create" className="icon-btn new-conv-head" disabled={activeSpace?.archived || activeSpace?.role === "viewer"} title={tr("新建会话")} aria-label={tr("新建会话")} onClick={() => navigate("#/new")}>
            <Icon name="plus" />
          </button>
        </div>
      </div>
      {!phone && (
        <div className="sidebar-actions-row">
          {spaceSwitcherNode}
          {onClip && (
            <button type="button" className="btn sidebar-clip" onClick={onClip}>
              <Icon name="globe" size={16} /> {tr("剪藏网页")}
            </button>
          )}
          <button type="button" className="new-conv-btn" disabled={activeSpace?.archived || activeSpace?.role === "viewer"} onClick={() => navigate("#/new")}>
            <span className="new-conv-icon" aria-hidden>
              <Icon name="plus" size={15} />
            </span>
            {tr("新建会话")}
          </button>
        </div>
      )}
      {renewalRoom && (
        <button type="button" className="sidebar-room-agents"
          onClick={() => navigate(spaceHash("#/settings/space", renewalRoom.id))}>
          <Icon name="agent" size={17} />
          <span>{tr("智能体接入与续期")}</span>
          {!activeSpace && <small>{renewalRoom.name}</small>}
        </button>
      )}
      {createSpaceOpen && (
        <div
          className="dialog-backdrop"
          onClick={() => !creatingSpace && setCreateSpaceOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing && !creatingSpace) {
              e.preventDefault();
              setCreateSpaceOpen(false);
            }
          }}
        >
          <div className="dialog space-create-dialog" role="dialog" aria-modal="true" aria-label={tr("新建项目空间")} onClick={(e) => e.stopPropagation()}>
            <h3>{newSpaceKind === "external_group" ? tr("新建外部协作组") : tr("新建共享项目空间")}</h3>
            <p className="muted small">
              {newSpaceKind === "external_group"
                ? tr("适合将自己的 Bot 限时共享给家人、朋友或外部合作方：组内 Bot 默认带共享期限，成员可输入持有者生成的续期 Key 按天/周/月延时。")
                : tr("为团队创建一个独立的协作空间（最多 8 人），拥有专属会话、附件与协作智能体。")}
            </p>
            <form onSubmit={submitCreateSpace} className="space-form">
              <label className="field">
                <span>{tr("空间类型")}</span>
                <select value={newSpaceKind} onChange={(e) => setNewSpaceKind(e.target.value as SpaceKind)}>
                  <option value="project">{tr("标准共享项目空间（Bot 默认长期有效）")}</option>
                  <option value="external_group">{tr("外部协作组（Bot 限时共享 + 支持续期 Key 延时）")}</option>
                </select>
              </label>
              <label className="field">
                <span>{tr("空间名称")}</span>
                <input
                  autoFocus
                  value={newSpaceName}
                  onChange={(e) => setNewSpaceName(e.target.value)}
                  maxLength={100}
                  placeholder={tr("例如：产品研发组 / 客户项目 A")}
                  required
                />
              </label>
              <label className="field">
                <span>{tr("简介（可选）")}</span>
                <input
                  value={newSpaceDesc}
                  onChange={(e) => setNewSpaceDesc(e.target.value)}
                  maxLength={500}
                  placeholder={tr("简短描述空间用途")}
                />
              </label>
              <div className="dialog-actions">
                <button type="button" className="btn" onClick={() => setCreateSpaceOpen(false)} disabled={creatingSpace}>
                  {tr("取消")}
                </button>
                <button type="submit" className="btn primary" disabled={creatingSpace || !newSpaceName.trim()}>
                  {creatingSpace ? tr("创建中…") : tr("创建空间")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <QrScannerModal open={scanOpen} onClose={() => setScanOpen(false)} />
      {spaceQr && activeSpace && spaceQr.id === activeSpace.id && (
        <div
          className="dialog-backdrop"
          onClick={() => setSpaceQr(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setSpaceQr(null);
            }
          }}
        >
          <div className="dialog qr-modal" role="dialog" aria-modal="true" aria-label={tr("空间邀请二维码")} onClick={(e) => e.stopPropagation()}>
            <div className="qr-modal-head">
              <h3>{tr("扫码加入项目空间")}</h3>
              <button type="button" autoFocus className="icon-btn" onClick={() => setSpaceQr(null)} aria-label={tr("关闭")}>
                <Icon name="close" size={18} />
              </button>
            </div>
            <QrCodeCard
              value={spaceQr.url}
              title={activeSpace.name}
              subtitle={tr("仅限一人使用，接受后可查看本工作区全部会话和文件。")}
              size={196}
            />
          </div>
        </div>
      )}
      {searchBox}
      {listError && <div className="list-empty" role="alert">
        {mode === "work" ? tr("暂时无法更新任务列表。") : tr("暂时无法更新会话列表。")}{" "}
        <button className="link-btn" onClick={() => taskTab ? loadContinue() : void load()}>{tr("重试")}</button>
      </div>}
      <SlidingGroup className="list-tabs" label={tr("会话列表")} selected={mode === "work" ? 1 : 0}>
        <button data-phone-action="chats" className={mode !== "work" ? "active" : ""} aria-pressed={mode !== "work"} onClick={() => setShowArchived(false)}>{tr("会话")}</button>
        <button data-phone-action="tasks" data-attention={attention} className={mode === "work" ? "active" : ""} aria-pressed={mode === "work"} onClick={() => setMode("work")} aria-label={tr("任务")} title={attention ? tr("{attention} 项需要你处理", { attention }) : undefined}>
          {tr("任务")}{attention > 0 && <span className="tab-count" aria-hidden>{attention}</span>}
        </button>
      </SlidingGroup>
      {mode === "work" && (
        <nav {...taskPosition} data-phone-list="tasks" data-list-state={taskState} className="conv-list work-list" aria-label={q ? tr("匹配的任务") : tr("继续工作")}>
          {q ? (
            <>
              {!listError && !work && <div className="list-empty" role="status">{tr("加载中…")}</div>}
              {!listError && work && work.items.length === 0 && <div className="list-empty">{tr("没有匹配的任务")}</div>}
              {work?.items.map((w) => <TaskRow key={w.work_item_id} w={currentTask(w)} active={w.conversation_id === activeId && window.location.hash.includes(w.work_item_id)} />)}
              {work && <TaskPager {...work} onPage={page => {
                searchPage.current = page;
                void load();
              }} />}
            </>
          ) : (
            <>
              {!listError && !sections && <div className="list-empty" role="status">{tr("加载中…")}</div>}
              {!listError && sections && sections.every((x) => x.items.length === 0) && <div className="list-empty">{tr("暂无任务")}</div>}
              {sections && <ListMotion container={taskPosition.ref} signature={taskSignature(sections, currentTask)} scope={activeSpace?.id.toString()}>
                {sections.filter((x) => x.items.length > 0)
                .map((x) => (
                  <TaskSection key={x.key} section={x} place="sidebar" label={SECTION_LABEL[x.key]} heading="h4">
                    {x.items.map((w) => (
                      <TaskRow key={w.work_item_id} w={currentTask(w)} recent={x.key === "recent"} active={w.conversation_id === activeId && window.location.hash.includes(w.work_item_id)} />
                    ))}
                    <TaskPages section={x} />
                  </TaskSection>
                ))}</ListMotion>}
            </>
          )}
        </nav>
      )}
      {/* Phones have no main area beside the list: say here when something needs the user. */}
      {mode === "conv" && !q && attention > 0 && (
        <button type="button" className="attention-row" onClick={() => setMode("work")}>
          <span className="foot-dot" aria-hidden />
          {tr("{n} 件事需要你处理", { n: attention })}
          <span className="muted">›</span>
        </button>
      )}
      {/* With no open conversation, two recent companions keep the list alive. Their
          independent gaze/blink timers stagger the gestures; task states retain priority. */}
      <nav ref={listNode} data-phone-list="chats" data-list-state={chatState} className="conv-list" hidden={mode === "work"} onScroll={() => { if (revealed) reveal(null); }}>
        {activeSpace && !q && !showArchived && mention && !deleted.has(mention.conversation_id) && (
          <a className="member-notice" href={spaceHash(`#/c/${mention.conversation_id}/m/${mention.seq}`)}>
            <span>{tr("{name} 提到了你", { name: mention.author_name })}{mention.count > 1 && ` · ${mention.count}`}</span>
            <span className="muted small">{mention.title} · #{mention.seq}</span>
          </a>
        )}
        {showArchived && (
          <div className="archived-list-head">
            <button type="button" className="link-btn small archived-back" onClick={() => setShowArchived(false)}>
              {tr("‹ 返回会话")}
            </button>
            <span className="muted small">{tr("已归档的会话")}</span>
          </div>
        )}
        {!loaded && !listError && <div className="list-empty" role="status">{tr("加载中…")}</div>}
        {loaded && !listError && items.length === 0 && <div className="list-empty">{q ? tr("没有匹配的会话") : showArchived ? tr("没有已归档的会话") : tr("暂无会话")}</div>}
        {phone && loaded && !listError && !q && !showArchived && !activeSpace && !items.length &&
          <FirstSteps onSpace={() => setCreateSpaceOpen(true)} />}
        {items.filter((c) => !deleted.has(c.id)).map((c, index) => {
          // Detail reads can still populate the task cache while browsing the archive.
          const quiet = showArchived || c.archived;
          const tasks = quiet ? [] : tasksByConv.get(c.id) ?? [];
          const readOnly = activeSpace?.archived || activeSpace?.role === "viewer";
          const badge = conversationStatus(tasks, readOnly);
          const auto = conversationMotion(tasks, quiet ? undefined : gestures[c.id]?.state);
          const shown: MotionState = preview?.target === c.id ? preview.state : auto.state;
          const draft = c.id !== activeId ? conversationDraftPreview(c.id) : null;
          const link = (
            <a
              key={c.id}
              href={spaceHash(`#/c/${c.id}`)}
              onClick={e => {
                if (!e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) dismissResults(tasks);
              }}
              className={`conv-item ${c.id === activeId ? "active" : ""}`}
              data-conversation-id={c.id}
              data-private={c.private || undefined}
              data-message-count={c.message_count}
              data-file-count={c.attachment_count}
              aria-current={c.id === activeId ? "page" : undefined}
              title={tr("{message_count} 条消息{v}{v2}", { message_count: c.message_count, v: c.attachment_count ? tr(" · {attachment_count} 个文件", { attachment_count: c.attachment_count }) : "", v2: c.created_via === "im" ? " · IM" : "" })}
            >
              <ConversationAvatar id={c.id} size={36} state={shown} live={shown !== "idle" || c.id === activeId || (!activeId && index < 2)} priority={preview?.target === c.id ? 9 : c.id === activeId ? 4 + auto.priority : auto.priority + (gestures[c.id] ? 2 : 0)} />
              <div className="conv-meta">
                <div className="conv-top">
                  <span className="conv-title" data-phone-preview="title">{c.title}</span>
                  {badge && (
                    <span className={`conv-work-pill ${badge.tone}`} title={badge.line}>
                      <PhaseChip w={badge.item} readOnly={readOnly} />
                      {badge.alsoRunning > 0 && <span className="conv-also" title={tr("另有 {n} 项进行中", { n: badge.alsoRunning })}>
                        <span aria-hidden>+{badge.alsoRunning}</span>
                        <span className="sr-only">{tr("另有 {n} 项进行中", { n: badge.alsoRunning })}</span>
                      </span>}
                    </span>
                  )}
                  {c.private && !activeSpace && (
                    <span className="conv-private" title={tr("私密")}>
                      <Icon name="lock" size={13} />
                      <span className="sr-only">{tr("私密")}</span>
                    </span>
                  )}
                </div>
                <span className="conv-time">{listTime(c.last_message_at ?? c.updated_at)}</span>
                <div className="conv-sub">
                  {badge?.tone === "attention" && !draft && (
                    <span className="conv-state" aria-hidden>{phaseBadge(badge.item, readOnly)[0]} · </span>
                  )}
                  {draft ? (
                    <>
                      <span className="conv-draft">{tr("[草稿]")}</span>
                      {draft.text || tr("待发送 {n} 个附件", { n: draft.stagedFiles })}
                    </>
                  ) : (
                    lastLine(c)
                  )}
                </div>
              </div>
            </a>
          );
          return phone ? (
            <PhoneConversationRow key={c.id} id={c.id} title={c.title} open={revealed === c.id} reveal={reveal}>
              {link}
            </PhoneConversationRow>
          ) : link;
        })}
        {nextCursor && (
          <button className="btn small block" disabled={appending} onClick={() => load(nextCursor)}>{appending ? tr("加载中…") : tr("加载更多")}</button>
        )}
      </nav>
      {(!phone || (DESIGN_PREVIEW && appearance.demo)) && (
        <div className="sidebar-foot">
          {DESIGN_PREVIEW && appearance.demo && <DemoControls activeId={activeId} />}
          {!phone && stewardNeeds > 0 && (
            <a href={spaceHash("#/settings/steward")} className="foot-link small">
              {tr("管家有 {n} 件事需要你决定", { n: stewardNeeds })}
              <span className="foot-dot" aria-hidden />
            </a>
          )}
          {!phone && backupDue && (
            <a href="#/settings/status" className="foot-link small">
              {backupReminderText(backupDue)}
              <span className="foot-dot" aria-hidden />
            </a>
          )}
          {!phone && (
            <Menu
              label={tr("账户：{username}", { username })}
              className="account-menu"
              align="start"
              placement="above"
              triggerClassName="account-row"
              grouped
              items={accountMenuItems}
            >
              <UserAvatar userId={userId} name={username} avatarUrl={avatarUrl} size={32} className="account-avatar" />
              <span className="account-text">
                <span className="account-name">{username}</span>
                {stewardPending && <span className="account-sub">{tr("管家：有整理待处理")}</span>}
              </span>
              <Icon name="more" size={18} className="account-more" />
            </Menu>
          )}
        </div>
      )}
    </aside>
  );
}

export const SECTION_LABEL: Record<ContinueSection["key"], string> = localized({
  needs_you: tk("需要你回答"),
  approvals: tk("需要你放行"),
  stuck: tk("协作卡住了"),
  reviews: tk("需要你核对"),
  new_results: tk("新结果"),
  additions: tk("补充待处理"),
  in_motion: tk("进行中与等待"),
  recent: tk("最近"),
});
const EXCERPT_LABEL: Record<string, string> = localized({ question: tk("问题"), addition: tk("补充"), result: tk("结果"), progress: tk("进展") });

// Preserve a short distinguishing suffix without changing the accessible title.
function TaskTitle({ title }: { title: string }) {
  const tail = title.match(/(?:\s*[·•｜|—–]\s*[^·•｜|—–]{1,10}|\s+[-–]\s+.{1,10}|\s*(?:第[一二三四五六七八九十0-9]+[版轮期]|[vV]\d+(?:\.\d+)*|[（(【][^）)】]{1,8}[）)】]))$/u);
  return tail && tail.index ? (
    <span className="conv-title task-title-split" data-phone-preview="title" title={title}>
      <span>{title.slice(0, tail.index)}</span><span>{tail[0]}</span>
    </span>
  ) : <span className="conv-title" data-phone-preview="title" title={title}>{title}</span>;
}

/** What the task list shows and in which order; ListMotion moves rows when it changes. */
export const taskSignature = (sections: ContinueSection[], current: (w: WorkSummary) => WorkSummary = w => w) =>
  sections.map(x => x.key + ":" + x.items.map(w => w.work_item_id + phaseBadge(current(w), false)[0]).join()).join("|");

/** A task as one compact row: title, status, the record that matters, and the next step. */
export function TaskRow({ w, active, recent = false }: { w: WorkSummary; active: boolean; recent?: boolean }) {
  const { answer, refresh } = useContinueTasks();
  const canAnswer = answer && w.action === "answer" && w.status === "waiting_for_user"
    && w.excerpt?.kind === "question" && w.excerpt.message_id;
  // Waiting states say why; the others show the stored record that matters (question, addition, result).
  const stuck = answer ? w.stuck : undefined;
  const why = !stuck && w.phase && ["stalled", "executor_revoked", "unassigned", "waiting_capability", "owner_paused", "awaiting_agent_owner", "waiting_dependency", "executor_unavailable", "waiting_capacity", "waiting_executor", "waiting_claim"].includes(w.phase.code);
  const ex = why ? null : w.excerpt;
  const line = stuck ? stuckLine(stuck) : w.phase ? progressLine(w, !answer) : null;
  const action = needsMyApproval(w, !answer) ? "approve_execution" :
    !answer || w.action === "approve_execution" ? (w.action === "open_result" ? "open_result" : "follow") : w.action;
  const compact = recent && ex?.kind === "result" && w.phase?.code === "delivered" && !w.phase.new_result && !w.outstanding_inputs;
  const details = (
    <a data-task-id={w.work_item_id} title={line ?? undefined} href={spaceHash(`#/c/${w.conversation_id}/w/${w.work_item_id}`)} data-motion-id={w.work_item_id} data-motion-state={phaseBadge(w, !answer)[0]} className={`conv-item work-item-row ${active ? "active" : ""}`} aria-current={active ? "page" : undefined}>
      {w.executor && <AgentAvatar seed={w.executor.token_id} size={20} state={taskMotion(w).state} live={taskMotion(w).state !== "idle"} priority={taskMotion(w).priority} />}
      <div className="conv-meta">
        <div className="conv-top">
          <TaskTitle title={w.title} />
          <PhaseChip w={w} readOnly={!answer} variant="list" />
        </div>
        <span className="conv-time">
          {w.phase?.new_result && <span className="row-unread" aria-hidden />}
          {listTime(w.updated_at)}
        </span>
        <div className="conv-sub">
          <span className="work-row-where">
            {why && <span aria-hidden="true">{phaseBadge(w, !answer)[0]} · </span>}
            {w.executor?.name ?? tr("未指定执行者")} · {w.conversation_title}
          </span>
        </div>
        {stuck && <div className="stuck-line">{line}</div>}
        {ex && (
          <div className={compact ? "work-row-excerpt compact" : "work-row-excerpt"}>
            <span className="muted">{ex.kind === "result" && ex.round ? tr("第 {round} 轮", { round: ex.round }) : EXCERPT_LABEL[ex.kind]}{tr("：")}</span>
            {ex.text || (ex.files ? tr("{files} 个文件", { files: ex.files }) : "")}
          </div>
        )}
        {action && !canAnswer && <span className="sr-only">
          {ACTION_LABEL[action]}
          {w.phase?.code === "additions_pending" && w.phase.new_result && <> · {tr("新结果")}</>}
        </span>}
      </div>
    </a>
  );
  if (w.grouped_results?.length) return <div className="grouped-deliveries">
    {details}
    <details>
      <summary>{tr("另有 {n} 份分工交付", { n: w.grouped_results.length })}</summary>
      {w.grouped_results.map(b => <a key={b.work_item_id} href={spaceHash(`#/c/${w.conversation_id}/w/${b.work_item_id}`)}>
        {b.title}
      </a>)}
    </details>
  </div>;
  if (stuck) return <div className="stuck-task">
    {details}
    <StuckRowActions id={w.work_item_id} title={w.title} stuck={stuck} onDone={refresh}
      href={spaceHash(`#/c/${w.conversation_id}/w/${w.work_item_id}`)} />
  </div>;
  if (!canAnswer) return details;
  return <div className="answer-task">
    {details}
    <button type="button" className="btn small" onClick={() => answer(w)}>{tr("回答")}</button>
  </div>;
}

// The latest speaker and what they said (or sent), so a conversation can be recognised before opening it.
function lastLine(c: Conversation): string {
  const m = c.last_message;
  if (!m) return tr("还没有消息");
  const board = boardMessage(m.text);
  const what = board ? `${tr("白板")} · ${board.name}` :
    m.text || (m.file_count ? tr("发送了 {file_count} 个文件", { file_count: m.file_count }) : tr("（无文字）"));
  return tr("{speaker}：{what}", { speaker: speakerLabel(m.speaker), what });
}

/** 演示控制 › 预览动效 (prototype tooling, labelled as such): shows any of the fourteen expressions on the
 *  open conversation's companion. It changes nothing else: no task, message or record; 停止 returns the
 *  companion to the state its tasks' records give it. Shown only when enabled in Settings › 外观. */
function DemoControls({ activeId }: { activeId: string | null }) {
  const preview = useMotionPreview();
  return (
    <details className="demo-controls">
      <summary>{tr("演示控制")}</summary>
      <label className="small">
        {tr("预览动效")}
        <select
          value={preview?.state ?? ""}
          disabled={!activeId}
          onChange={(e) => setMotionPreview(e.target.value && activeId ? { target: activeId, state: e.target.value as MotionState } : null)}
          aria-label={tr("预览动效（只改变外观，不改变任务）")}
        >
          <option value="">{tr("自动（按任务记录）")}</option>
          {MOTION_STATES.map((st) => (
            <option key={st} value={st}>{`${MOTION_LABEL[st]} · ${st}`}</option>
          ))}
        </select>
      </label>
      {preview && (
        <button className="btn small" onClick={() => setMotionPreview(null)}>{tr("停止预览")}</button>
      )}
      <p className="muted small">{!activeId ? tr("先打开一个会话。") : tr("只改变这个会话角色的外观；任务和记录都不受影响。")}</p>
    </details>
  );
}
