import Brand from "./Brand";
import SlidingGroup from "./SlidingGroup";
import { FirstSteps } from "./FirstSteps";
import { FormEvent, useEffect, useRef, useState } from "react";
import { api, ContinueSection, Conversation, DESIGN_PREVIEW, getActiveSpaceId, SpaceKind, SpaceSummary, spaceHash, WorkSummary, WorkRead, WorkCache } from "../api";
import { listTime } from "../format";
import { notify } from "./Dialog";
import Icon from "./Icon";
import { workspaceEntryLink } from "../qr";
import { QrCodeCard, QrScannerModal } from "./QrCode";
import { HelpButton, openFeatureHelp } from "./FeatureHelp";
import Menu from "./Menu";
import UserAvatar from "./UserAvatar";
import { ACTION_LABEL, conversationStatus, PhaseChip, phaseLine } from "./WorkPanel";
import { AgentAvatar, ConversationAvatar } from "./Agent";
import { locale, localized, setLocale, speakerLabel, tk, tr } from "../i18n";
import { MOTION_LABEL, MOTION_STATES, type MotionState, setMotionPreview, useAppearance, useMotionPreview } from "../characters/Character";
import { conversationMotion, taskMotion, type MotionGesture } from "../characters/motion";
import { conversationDraftPreview } from "../drafts";
import { useInstallPrompt } from "../pwa";
import { isSseLive, notifyDesktop, subscribeEvents } from "../events";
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
  onSelectSpace?: (spaceId: number | null) => void;
  onSpacesChanged?: () => void;
  workCache: WorkCache;
  loadedWorkConversations: ReadonlySet<string>;
  onWorkLoaded: WorkRead;
  onGesturesChanged: (g: Record<string, MotionGesture>) => void;
  version: number;
  deleted: ReadonlySet<string>; // hidden at once, before the list reloads
  onLoaded: (c: Conversation[]) => void;
  userId?: number | null;
  username: string;
  avatarUrl?: string | null;
  onLogout: () => void;
  onOpenCommandPalette?: () => void;
}

export default function Sidebar({ activeId, onClip, activeSpace = null, spaces = [], onSelectSpace, onSpacesChanged, workCache, loadedWorkConversations, onWorkLoaded, onGesturesChanged, version, deleted, onLoaded, userId = null, username, avatarUrl = null, onLogout, onOpenCommandPalette }: Props) {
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
  const [items, setItems] = useState<Conversation[]>([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [q, setQ] = useState("");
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
  const showArchived = mode === "archived";
  const setShowArchived = (v: boolean) => setMode(v ? "archived" : "conv");
  const [work, setWork] = useState<WorkSummary[] | null>(null); // filtered by name
  const [sections, setSections] = useState<ContinueSection[] | null>(null); // the default 任务 view
  const [attention, setAttention] = useState(0);
  const [listError, setListError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const reqId = useRef(0);
  // Conversation pagination and the global task snapshot are independent. In particular,
  // the first conversation request starts after the initial task request on a cold load.
  const continueReqId = useRef(0);
  useEffect(() => () => { reqId.current++; continueReqId.current++; }, []);
  // Only a decision the user must make is surfaced here; routine maintenance is silent.
  // Due work nobody is holding is shown too, quietly: what was observed, not why.
  const [stewardNeeds, setStewardNeeds] = useState(0);
  const [stewardPending, setStewardPending] = useState(false);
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
    if (mode === "work" && q.trim()) {
      // A name filter searches all tasks, newest activity first.
      const params = new URLSearchParams({ limit: "50", q: q.trim() });
      try {
        const r = await api<{ items: WorkSummary[] }>("GET", `/api/work-items?${params}`);
        if (id === reqId.current) { setListError(false); setWork(r.items); onWorkLoaded(r.items, requestedAt); }
      } catch {
        if (id === reqId.current) setListError(true);
      }
      return;
    }
    if (mode === "work") {
      await loadContinue(id);
      return;
    }
    const params = new URLSearchParams({ archived: showArchived ? "only" : "exclude", limit: "100" });
    if (q.trim()) params.set("q", q.trim());
    if (cursor) params.set("cursor", cursor);
    try {
      const r = await api<{ items: Conversation[]; next_cursor: string | null; archived_count?: number }>("GET", `/api/conversations?${params}`);
      if (id !== reqId.current) return;
      const next = cursor ? [...items, ...r.items] : r.items;
      setListError(false);
      setLoaded(true);
      setItems(next);
      setNextCursor(r.next_cursor);
      if (typeof r.archived_count === "number") setArchivedCount(r.archived_count);
      onLoaded(next);
    } catch {
      if (id === reqId.current) setListError(true);
    }
  }

  // What needs the user, what arrived, what is moving (services/work.py continue_list). Also feeds the
  // quiet count on the 任务 tab, so it is refreshed whichever list is shown.
  async function loadContinue(listId = reqId.current) {
    const id = ++continueReqId.current;
    const requestedAt = performance.now();
    try {
      const r = await api<{ sections: ContinueSection[]; attention: number }>("GET", "/api/work-items/continue");
      if (id !== continueReqId.current) return;
      setAttention(r.attention);
      if (mode === "work" && listId === reqId.current) setListError(false);
      setSections(r.sections);
      onWorkLoaded(r.sections.flatMap(s => s.items), requestedAt, "continue");
    } catch {
      if (mode === "work" && id === continueReqId.current && listId === reqId.current) setListError(true);
    }
  }
  const lastRefreshAt = useRef(0);
  useEffect(() => {
    if (mode !== "work") {
      lastRefreshAt.current = Date.now();
      loadContinue();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, mode]);

  useEffect(() => {
    const t = setTimeout(() => {
      lastRefreshAt.current = Date.now();
      load();
    }, q ? 200 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, mode, version]);

  // Counts change from outside too (a Recorder agent, IM ingestion, phone uploads). SSE pushes
  // updates immediately (<200ms); fallback polling relaxes to 60s while SSE is live.
  useEffect(() => {
    const tick = () => {
      lastRefreshAt.current = Date.now();
      load();
      if (mode !== "work") loadContinue();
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
    const unsub = subscribeEvents((ev) => {
      if (ev.kind !== "conversation" && ev.kind !== "message" && ev.kind !== "work") return;
      const eventAt = Date.now();
      clearTimeout(sseSoon);
      sseSoon = setTimeout(() => {
        // Skip only when a refresh already started after this event arrived (it will include the change).
        if (lastRefreshAt.current > eventAt) return;
        lastTick = Date.now();
        tick();
      }, 150);
    });
    // Task status is re-read on navigation too, so a row never lags behind the inspector just opened
    // (QA-01): quick successive navigations make one request, after the last of them.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const onNavigate = () => {
      if (mode === "work" && q.trim()) return;
      clearTimeout(soon);
      soon = setTimeout(() => loadContinue(), 300);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("hashchange", onNavigate);
    return () => {
      clearInterval(t);
      unsub();
      clearTimeout(sseSoon);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("hashchange", onNavigate);
      clearTimeout(soon);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, mode]);

  // Tab title unread badge + optional browser desktop notification when a task needs attention while hidden.
  const prevAttention = useRef<number | null>(null);
  useEffect(() => {
    const baseTitle = "Convault";
    const syncTitle = () => {
      document.title = document.hidden && attention > 0 ? `(${attention}) ${baseTitle}` : baseTitle;
    };
    syncTitle();
    if (prevAttention.current !== null && attention > prevAttention.current && document.hidden) {
      notifyDesktop(
        "Convault",
        tr("{n} 件事需要你处理（智能体提问或新结果已交付）", { n: attention }),
        spaceHash("#/"),
      );
    }
    prevAttention.current = attention;
    document.addEventListener("visibilitychange", syncTitle);
    return () => {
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
  for (const { item: w } of Object.values(workCache)) tasksByConv.set(w.conversation_id, [...(tasksByConv.get(w.conversation_id) ?? []), w]);
  const currentTask = (w: WorkSummary) => workCache[w.work_item_id]?.item ?? w;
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

  const accountMenuItems = [
    ...(phone && stewardNeeds > 0
      ? [{ label: tr("管家有 {n} 件事需要你决定", { n: stewardNeeds }), onSelect: () => navigate("#/settings/steward") }]
      : []),
    { label: tr("全部文件"), separatorBefore: phone && stewardNeeds > 0, onSelect: () => navigate("#/library") },
    {
      label: showArchived
        ? tr("‹ 返回会话")
        : archivedCount > 0
          ? tr("已归档的会话（{n}）", { n: archivedCount })
          : tr("已归档的会话"),
      onSelect: () => setShowArchived(!showArchived),
    },
    ...(canInstall ? [{ label: tr("安装应用到设备"), separatorBefore: true, onSelect: () => { void promptInstall(); } }] : []),
    ...(activeSpace ? [{ label: activeSpace.kind === "external_room" ? tr("可用智能体与续期") : tr("空间成员与设置"), separatorBefore: !canInstall, onSelect: () => navigate("#/settings/space") }] : []),
    { label: tr("外观与角色"), separatorBefore: !canInstall && !activeSpace, onSelect: () => navigate("#/settings/appearance") },
    ...(!activeSpace || (activeSpace.role === "owner" && activeSpace.kind !== "external_room") ? [{ label: tr("设置与智能体接入"), onSelect: () => navigate("#/settings/tokens") }] : []),
    ...(!activeSpace ? [{ label: tr("账户与密码"), onSelect: () => navigate("#/settings/account") }] : []),
    ...(phone ? [{ label: tr("使用帮助"), icon: "help" as const, onSelect: () => openFeatureHelp("index") }] : []),
    // The other language, named in itself, so it can be found whichever language is shown.
    locale() === "zh"
      ? { label: "English", ariaLabel: "English – 切换为英文界面", onSelect: () => setLocale("en") } // i18n-ignore
      : { label: "简体中文", ariaLabel: "简体中文 – switch the interface to Chinese", onSelect: () => setLocale("zh") }, // i18n-ignore
    DESIGN_PREVIEW
      ? { label: tr("返回正式版"), separatorBefore: true, onSelect: () => (window.location.href = "/") }
      : { label: tr("退出登录"), separatorBefore: true, onSelect: onLogout },
  ];

  const ownedRooms = spaces.filter(s => s.kind === "external_room" && s.role === "owner" && !s.archived);
  const renewalRoom = activeSpace ? ownedRooms.find(s => s.id === activeSpace.id)
    : ownedRooms.length === 1 ? ownedRooms[0] : undefined;

  const spaceSwitcherNode = onSelectSpace ? (
    <div className="space-switcher" ref={spaceMenuRef}>
      <button
        type="button"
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
                setSpaceQrBusy(true);
                try {
                  const res = await api<{ url: string }>(`POST`, `/api/spaces/${activeSpace.id}/invites`, {
                    role: activeSpace.kind === "external_room" ? "viewer" : "member",
                    max_uses: activeSpace.kind === "external_room" ? 1 : 5,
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
              <span className="space-menu-label">{activeSpace.kind === "external_room" ? tr("邀请他人查看工作区") : activeSpace.kind === "external_group" ? tr("外部成员入组码") : tr("空间邀请二维码…")}</span>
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
          ref={filterInput}
          type="search"
          placeholder={mode === "work" ? tr("筛选任务") : tr("筛选会话")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => setKeepFilteredList(true)}
          onBlur={(e) => {
            // A dialog temporarily owns focus. Keep its opener available if the viewport changes.
            if (!isPhone() && !e.relatedTarget?.closest('[aria-modal="true"]')) setKeepFilteredList(false);
          }}
          aria-label={mode === "work" ? tr("按名称筛选任务") : tr("搜索会话名称")}
        />
      </div>
      {q.trim() && (
        <a className="small search-all" href={spaceHash(`#/search?${new URLSearchParams({ q: q.trim() })}`)}>{tr("在消息、文件和会话说明中搜索「{v}」›", { v: q.trim() })}</a>
      )}
    </div>
  );

  return (
    <aside
      className="sidebar"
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
              className="mobile-account-menu"
              align="start"
              placement="below"
              triggerClassName="mobile-account-btn"
              items={accountMenuItems}
            >
              <UserAvatar userId={userId} name={username} avatarUrl={avatarUrl} size={30} className="account-avatar" />
              {(stewardNeeds > 0 || stewardPending) && (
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
            <button type="button" className="icon-btn" title={tr("剪藏网页")} aria-label={tr("剪藏网页")} onClick={onClip}>
              <Icon name="globe" />
            </button>
          )}
          <a className="icon-btn" href={spaceHash("#/search")} title={tr("搜索消息、文件和会话")} aria-label={tr("搜索")}>
            <Icon name="search" />
          </a>
          {/* Phones: 新建会话 sits here instead of the full-width row, as in the Claude app. */}
          <button type="button" className="icon-btn new-conv-head" disabled={activeSpace?.archived || activeSpace?.role === "viewer"} title={tr("新建会话")} aria-label={tr("新建会话")} onClick={() => navigate("#/new")}>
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
              subtitle={activeSpace.kind === "external_room" ? tr("仅限一人使用，接受后可查看本工作区全部会话和文件。") : tr("7 天内有效 · 可供 5 位成员扫码加入")}
              size={196}
            />
          </div>
        </div>
      )}
      {searchBox}
      {listError && <div className="list-empty" role="alert">
        {mode === "work" ? tr("暂时无法更新任务列表。") : tr("暂时无法更新会话列表。")}{" "}
        <button className="link-btn" onClick={() => void load()}>{tr("重试")}</button>
      </div>}
      <SlidingGroup className="list-tabs" label={tr("会话列表")} selected={mode === "work" ? 1 : 0}>
        <button className={mode !== "work" ? "active" : ""} aria-pressed={mode !== "work"} onClick={() => setShowArchived(false)}>{tr("会话")}</button>
        <button className={mode === "work" ? "active" : ""} aria-pressed={mode === "work"} onClick={() => setMode("work")} aria-label={tr("任务")} title={attention ? tr("{attention} 项需要你处理", { attention }) : undefined}>
          {tr("任务")}{attention > 0 && <span className="tab-count" aria-hidden>{attention}</span>}
        </button>
      </SlidingGroup>
      {mode === "work" && (
        <nav className="conv-list work-list" aria-label={q ? tr("匹配的任务") : tr("继续工作")}>
          {q ? (
            <>
              {!listError && work && work.length === 0 && <div className="list-empty">{tr("没有匹配的任务")}</div>}
              {work?.map((w) => <TaskRow key={w.work_item_id} w={currentTask(w)} active={w.conversation_id === activeId && window.location.hash.includes(w.work_item_id)} />)}
            </>
          ) : (
            <>
              {!listError && sections && sections.every((x) => x.items.length === 0) && <div className="list-empty">{tr("暂无任务")}</div>}
              {sections
                ?.filter((x) => x.items.length > 0)
                .map((x) => (
                  <section key={x.key} className="work-section" aria-label={SECTION_LABEL[x.key]}>
                    <h4 className="work-section-head">
                      {SECTION_LABEL[x.key]}
                      <span className="muted"> {x.items.length}</span>
                    </h4>
                    {x.items.map((w) => (
                      <TaskRow key={w.work_item_id} w={currentTask(w)} active={w.conversation_id === activeId && window.location.hash.includes(w.work_item_id)} />
                    ))}
                  </section>
                ))}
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
      <nav className="conv-list" hidden={mode === "work"}>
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
          const badge = conversationStatus(tasksByConv.get(c.id) ?? []);
          const auto = conversationMotion(tasksByConv.get(c.id) ?? [], gestures[c.id]?.state);
          const shown: MotionState = preview?.target === c.id ? preview.state : auto.state;
          const draft = c.id !== activeId ? conversationDraftPreview(c.id) : null;
          return (
            <a
              key={c.id}
              href={spaceHash(`#/c/${c.id}`)}
              className={`conv-item ${c.id === activeId ? "active" : ""}`}
              aria-current={c.id === activeId ? "page" : undefined}
              title={tr("{message_count} 条消息{v}{v2}", { message_count: c.message_count, v: c.attachment_count ? tr(" · {attachment_count} 个文件", { attachment_count: c.attachment_count }) : "", v2: c.created_via === "im" ? " · IM" : "" })}
            >
              <ConversationAvatar id={c.id} size={36} state={shown} live={shown !== "idle" || c.id === activeId || (!activeId && index < 2)} priority={preview?.target === c.id ? 9 : c.id === activeId ? 4 + auto.priority : auto.priority + (gestures[c.id] ? 2 : 0)} />
              <div className="conv-meta">
                <div className="conv-top">
                  <span className="conv-title">{c.title}</span>
                  {c.private && !activeSpace && (
                    <span className="conv-private" title={tr("私密")}>
                      <Icon name="lock" size={13} />
                      <span className="sr-only">{tr("私密")}</span>
                    </span>
                  )}
                </div>
                <span className="conv-time">{listTime(c.last_message_at ?? c.updated_at)}</span>
                {badge && (
                  <div className="conv-state" title={badge.line}>
                    <span className={`conv-work-pill ${badge.tone}`}>
                      {badge.tone === "attention" && <span className="conv-work-mark" aria-hidden>!</span>}
                      {badge.tone === "running" && <span className="live-dot" aria-hidden />}
                      {badge.label}
                    </span>
                    {badge.alsoRunning > 0 && <span className="conv-also">{tr("另有 {n} 项进行中", { n: badge.alsoRunning })}</span>}
                  </div>
                )}
                <div className="conv-sub">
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
        })}
        {nextCursor && (
          <button className="btn small block" onClick={() => load(nextCursor)}>{tr("加载更多")}</button>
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
          {!phone && (
            <Menu
              label={tr("账户：{username}", { username })}
              className="account-menu"
              align="start"
              placement="above"
              triggerClassName="account-row"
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
  new_results: tk("新结果"),
  additions: tk("补充待处理"),
  in_motion: tk("进行中与等待"),
  recent: tk("最近"),
});
const EXCERPT_LABEL: Record<string, string> = localized({ question: tk("问题"), addition: tk("补充"), result: tk("结果"), progress: tk("进展") });

/** A task as one compact row: title, status, the record that matters, and the next step. */
export function TaskRow({ w, active }: { w: WorkSummary; active: boolean }) {
  // Waiting states say why; the others show the stored record that matters (question, addition, result).
  const why = w.phase && ["stalled", "executor_revoked", "unassigned", "waiting_capability", "owner_paused", "awaiting_agent_owner", "waiting_dependency", "executor_unavailable", "waiting_capacity", "waiting_executor", "waiting_claim"].includes(w.phase.code);
  const ex = why ? null : w.excerpt;
  const line = w.phase ? phaseLine(w.phase, w.executor?.name, w.excerpt?.round) : null;
  return (
    <a href={spaceHash(`#/c/${w.conversation_id}/w/${w.work_item_id}`)} className={`conv-item work-item-row ${active ? "active" : ""}`} aria-current={active ? "page" : undefined}>
      {w.executor ? <AgentAvatar seed={w.executor.token_id} size={30} state={taskMotion(w).state} live={taskMotion(w).state !== "idle"} priority={taskMotion(w).priority} /> : <span className="agent-avatar empty" aria-hidden />}
      <div className="conv-meta">
        <div className="conv-top">
          <span className="conv-title">{w.title}</span>
        </div>
        <span className="conv-time">{listTime(w.updated_at)}</span>
        <div className="conv-sub">
          <PhaseChip w={w} />
          <span className="work-row-where">
            {w.executor?.name ?? tr("未指定执行者")} · {w.conversation_title}
          </span>
        </div>
        {ex ? (
          <div className="work-row-excerpt">
            <span className="muted">{ex.kind === "result" && ex.round ? tr("第 {round} 轮", { round: ex.round }) : EXCERPT_LABEL[ex.kind]}{tr("：")}</span>
            {ex.text || (ex.files ? tr("{files} 个文件", { files: ex.files }) : "")}
          </div>
        ) : (
          line && <div className="work-row-excerpt muted">{line}</div>
        )}
        {w.action && <span className="work-row-action">{ACTION_LABEL[w.action]} ›</span>}
      </div>
    </a>
  );
}

// The latest speaker and what they said (or sent), so a conversation can be recognised before opening it.
function lastLine(c: Conversation): string {
  const m = c.last_message;
  if (!m) return tr("还没有消息");
  const what = m.text || (m.file_count ? tr("发送了 {file_count} 个文件", { file_count: m.file_count }) : tr("（无文字）"));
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
