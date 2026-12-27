import { CollectionProvider } from "./components/Collection";
import { lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import ProjectInvite from "./components/ProjectInvite";
import { api, ApiError, AppConfig, Conversation, Me, SpaceSummary, UserRole, WorkCache, WorkRead, WorkSummary, DESIGN_PREVIEW, onPageOutdated, pageOutdated, isSessionExpired, setActiveSpaceId, setUnauthorizedHandler, spaceHash } from "./api";
import HelpDrawer from "./components/HelpDrawer";
import CommandPalette from "./components/CommandPalette";
import RouteContent from "./components/RouteContent";
import Login, { LoginResult } from "./components/Login";
import JoinView from "./components/JoinView";
import OnboardingModal, { setBotRiskAckState } from "./components/OnboardingGuide";
import OrgJoinView from "./components/OrgJoinView";
import SpaceJoinView from "./components/SpaceJoinView";
import { FeatureHelpHost } from "./components/FeatureHelp";
import WebClipModal from "./components/WebClipModal";
import { ContinueTasks } from "./components/ContinueTasks";
import Sidebar from "./components/Sidebar";
import { Resizer, usePaneWidth } from "./components/Resizer";
import ConversationView, { forgetUnsentWork, hasUnsavedWork } from "./components/ConversationView";
import { clearDrafts, hasStoredDrafts } from "./drafts";
import type { LocateTarget } from "./components/ConversationView";
import { clearDialogsAndNotices, confirmDialog, DialogHost, notify } from "./components/Dialog";
import { tr } from "./i18n";
import { useLocale } from "./i18n";
import { useAppearance } from "./characters/Character";
import type { MotionGesture } from "./characters/motion";
import { restartEvents, setSseReconnectHandler, startEvents, stopEvents } from "./events";
import { forgetSearchResults } from "./uiState";
import { AUTH_SYNC_KEY, broadcastAuthChange, clearServiceWorkerShare, clearUserBrowserStorage, setStorageSpaceId, setStorageUserId } from "./storageScope";
import { closeHelp } from "./help/bus";
import { ownsMenuEntry } from "./components/useMobileBack";
import { RouteVisible, useWebPhone } from "./layout";

// Route-level code splitting keeps the initial conversation bundle fast on mobile and slow links.
const Settings = lazy(() => import("./components/Settings"));
const SearchView = lazy(() => import("./components/SearchView"));
const NewConversation = lazy(() => import("./components/NewConversation"));
const ReturnView = lazy(() => import("./components/ReturnView"));
const Library = lazy(() => import("./components/Library"));
const ShareTargetView = lazy(() => import("./components/ShareTargetView"));
const HelpView = lazy(() => import("./components/HelpView"));

type Route =
  | { view: "chat"; id: string | null; target?: LocateTarget; spaceId: number | null }
  | { view: "library"; spaceId: number | null }
  | { view: "settings"; tab: string; arg?: string; spaceId: number | null }
  | { view: "help"; topic: string; section?: string; spaceId: number | null }
  | { view: "search"; query: string; spaceId: number | null }
  | { view: "share"; query: string; spaceId: number | null }
  | { view: "new"; title: string; restarted?: boolean; spaceId: number | null }
  | { view: "join"; secret: string; spaceId: null; nextHash?: string }
  | { view: "space-join"; secret: string; convId?: string; spaceId: null }
  | { view: "org-join"; secret: string; spaceId: null };

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// #/w/<spaceId>/...            any workspace route scoped to shared project space <spaceId>
// #/c/<id>                     a conversation
// #/c/<id>/m/<seq>             … scrolled to message #seq (older history is loaded as needed)
// #/c/<id>/m/<seq>/a/<att_id>  … and that attachment highlighted
// #/c/<id>/description         … with the 会话说明 opened
// #/c/<id>/w/<wi_id>           … with that work item open
// #/c/<id>/dag                 … switched to the machine & task DAG view
// #/c/<id>/boards              … whiteboards shared in this conversation
// #/search?q=…&c=…             search (its state lives in the query string)
// #/share                      Web Share Target landing page
// #/new?title=…                新建会话 (the name optional)
// #/library                    全部文件: every conversation's files
// #/join/<secret>              受邀注册
// #/space-join/<secret>        受邀加入项目空间
function parseHash(hash = window.location.hash): Route {
  let h = hash.replace(/^#\/?/, "");
  if (h === "register" || h.startsWith("register?")) {
    const next = new URLSearchParams(h.slice("register".length)).get("next") ?? "";
    const nextHash = next.length <= 300 && (next.startsWith("/#/space-join/") || next.startsWith("/#/org-join/"))
      ? next : undefined;
    return { view: "join", secret: "", spaceId: null, nextHash };
  }
  if (h.startsWith("join/")) {
    const secret = safeDecode(h.slice(5).split("?")[0] || "");
    const nextHash = secret.startsWith("cvp_") ? "/#/space-join/" + encodeURIComponent(secret) : undefined;
    return { view: "join", secret, spaceId: null, nextHash };
  }
  if (h.startsWith("org-join/")) return { view: "org-join", secret: safeDecode(h.slice(9).split("?")[0] || ""), spaceId: null };
  if (h.startsWith("space-join/")) {
    const [secPart, qs] = h.slice(11).split("?");
    const convId = qs ? new URLSearchParams(qs).get("conv") ?? undefined : undefined;
    return { view: "space-join", secret: safeDecode(secPart || ""), convId: convId || undefined, spaceId: null };
  }
  let spaceId: number | null = null;
  if (h === "personal" || h.startsWith("personal/")) {
    h = h.slice(9);
  } else {
    const wm = h.match(/^w\/([1-9]\d*)(?:\/(.*))?$/);
    if (wm) {
      spaceId = Number(wm[1]);
      h = wm[2] ?? "";
    }
  }
  if (h === "library") return { view: "library", spaceId };
  if (h.startsWith("settings")) {
    const [pathPart, qs] = h.split("?");
    const [, tab, rawArg] = pathPart.split("/");
    const arg = qs ? `${rawArg ?? ""}?${qs}` : rawArg;
    return { view: "settings", tab: tab || (spaceId != null ? "space" : "tokens"), arg, spaceId };
  }
  if (h === "help" || h.startsWith("help/") || h.startsWith("help?")) {
    const [pathPart, qs] = h.split("?");
    const [, topic] = pathPart.split("/");
    const section = qs ? new URLSearchParams(qs).get("section") ?? undefined : undefined;
    return { view: "help", topic: topic || "getting-started", section, spaceId };
  }
  if (h === "search" || h.startsWith("search?")) return { view: "search", query: h.slice(7), spaceId };
  if (h === "share" || h.startsWith("share?")) return { view: "share", query: h.slice(6), spaceId };
  if (h === "new" || h.startsWith("new?")) return { view: "new", title: new URLSearchParams(h.slice(4)).get("title") ?? "", spaceId };
  if (h.startsWith("c/")) {
    const [id, kind, value, sub, att] = h.slice(2).split("/");
    if (kind === "m" && /^\d+$/.test(value ?? "")) return { view: "chat", id, target: { seq: Number(value), attachmentId: sub === "a" ? att : undefined }, spaceId };
    if (kind === "files") return { view: "chat", id, target: { files: true }, spaceId };
    if (kind === "description") return { view: "chat", id, target: { description: true }, spaceId };
    if (kind === "dag" || kind === "topology") return { view: "chat", id, target: { topology: true }, spaceId };
    if (kind === "boards") return { view: "chat", id, target: { boards: true }, spaceId };
    if (kind === "w" && value?.startsWith("wi_")) return { view: "chat", id, target: { work: value }, spaceId };
    return { view: "chat", id, spaceId };
  }
  return { view: "chat", id: null, spaceId };
}

// Help, settings and the new-conversation form can open one another. Each needs its own
// originating route even after the user switches topics, changes tabs or uses browser Back.
function nextReturnTrail(trail: string[], from: string, to: string): string[] {
  const destination = parseHash(to).view;
  if (destination !== "help" && destination !== "settings" && destination !== "new") return [];
  const source = parseHash(from).view;
  if (source === destination) return trail;
  const parent = trail.findIndex(hash => parseHash(hash).view === destination);
  if (parent >= 0) return trail.slice(0, parent);
  return [...trail, source === "join" ? "#/" : from || "#/"];
}

function validSessionUser(me: Me | null): me is Me {
  return !!me && Number.isInteger(me.user_id) && me.user_id > 0 && typeof me.username === "string";
}

export default function App() {
  const webPhone = useWebPhone();
  const { motion } = useAppearance();
  useLocale(); // a language switch re-renders the whole app in place (nothing is reloaded or remounted)
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [sessionCheckFailed, setSessionCheckFailed] = useState(false);
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [userId, setUserId] = useState<number | null>(null);
  const [username, setUsername] = useState("");
  const [inviteSpace, setInviteSpace] = useState<number | null>(null);
  const [userRole, setUserRole] = useState<UserRole>("user");
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configAttempt, setConfigAttempt] = useState(0);
  const [route, setRoute] = useState<Route>(() => {
    const initial = parseHash();
    setActiveSpaceId(initial.spaceId);
    setStorageSpaceId(initial.spaceId);
    return initial;
  });
  // Reply is a single user gesture. Never put the question or a replayable action in the URL.
  const pendingAnswer = useRef<{ hash: string; target: LocateTarget } | null>(null);
  const answerRequest = useRef(0);
  function answerTask(w: WorkSummary) {
    if (w.excerpt?.kind !== "question" || !w.excerpt.message_id || readOnly) return;
    const hash = spaceHash(`#/c/${w.conversation_id}`);
    const target = { answer: { workId: w.work_item_id, questionId: w.excerpt.message_id, request: ++answerRequest.current } };
    if (window.location.hash === hash) {
      setRoute({ view: "chat", id: w.conversation_id, spaceId: activeSpaceId, target });
    } else {
      pendingAnswer.current = { hash, target };
      window.location.hash = hash;
    }
  }
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [spacesChecked, setSpacesChecked] = useState(false);
  const spaceRequest = useRef(0);
  const [spaceError, setSpaceError] = useState("");
  const activeSpaceId = route.spaceId;
  // Sync space routing state before child effects fire on initial mount or space transitions.
  setActiveSpaceId(activeSpaceId);
  setStorageSpaceId(activeSpaceId);
  const activeSpace = activeSpaceId != null ? spaces.find((s) => s.id === activeSpaceId) ?? null : null;
  const canManageSpace = activeSpaceId == null || activeSpace?.role === "owner" || activeSpace?.role === "admin";
  // Opening the manual is a detour. Keep the originating page mounted in this session
  // so returning restores even state which must never be written to browser storage.
  const [helpSource, setHelpSource] = useState<Route | null>(null);
  const page = route.view === "help" ? helpSource : route;
  const activeId = page?.view === "chat" ? page.id : null;
  const helpMain = useRef<HTMLElement>(null);
  const sourceFocus = useRef<HTMLElement | null>(null);
  const sourceHash = useRef<string | null>(null);
  const helpOpener = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const activeWorkId = useRef(activeId);
  activeWorkId.current = activeId;
  const authedRef = useRef(authed);
  authedRef.current = authed;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const [clipRoute, setClipRoute] = useState<typeof route | null>(null);
  const openClip = () => setClipRoute(route);
  const routeRef = useRef(route);
  routeRef.current = route;
  const activeSpaceIdRef = useRef<number | null>(activeSpaceId);
  activeSpaceIdRef.current = activeSpaceId;
  const prevSpaceIdRef = useRef<number | null>(activeSpaceId);
  const sessionEpochRef = useRef(0);
  const logoutPending = useRef<number | null>(null);
  const checkingSession = useRef<number | null>(null);

  const [convs, setConvs] = useState<Conversation[]>([]);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [workCache, setWorkCache] = useState<WorkCache>({});
  const [loadedWorkConversations, setLoadedWorkConversations] = useState<ReadonlySet<string>>(new Set());
  const [motionGestures, setMotionGestures] = useState<Record<string, MotionGesture>>({});
  const [listVersion, setListVersion] = useState(0);
  const [messageVersion, setMessageVersion] = useState(0);
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  const [outdated, setOutdated] = useState(pageOutdated);
  const [cmdOpen, setCmdOpen] = useState(false);
  const returnTrail = useRef<string[]>(history.state?.convaultReturnTrail ?? []);
  const backHash = returnTrail.current[returnTrail.current.length - 1] ?? "#/";
  // Left column: remembered per browser; keeps at least ~600 px for the conversation.
  const sidebar = usePaneWidth("sidebar", () => ({ min: 220, max: Math.max(220, Math.min(320, window.innerWidth - 600)), def: 252 }));

  const applySignedIn = useCallback((u: LoginResult, opts?: { broadcast?: boolean }) => {
    sessionEpochRef.current += 1;
    setStorageUserId(u.user_id);
    userIdRef.current = u.user_id;
    authedRef.current = true;
    setUserId(u.user_id);
    setUsername(u.username);
    setUserRole(u.role);
    setAvatarUrl(u.avatar_url ?? null);
    setBotRiskAckState(u.bot_risk_ack !== false);
    setOnboardingOpen(Boolean(u.onboarding_pending));
    setConvs([]);
    setDeleted(new Set());
    setWorkCache({});
    setLoadedWorkConversations(new Set());
    setMotionGestures({});
    setAuthed(true);
    if (opts?.broadcast !== false) broadcastAuthChange("login", u.user_id);
  }, []);

  const clearClientSession = useCallback((opts?: { broadcast?: boolean; clearStorage?: boolean }) => {
    sessionEpochRef.current += 1;
    const hadUser = userIdRef.current != null;
    clearDialogsAndNotices();
    if (opts?.clearStorage !== false && hadUser) {
      clearDrafts();
      clearUserBrowserStorage();
    }
    forgetUnsentWork();
    forgetSearchResults();
    clearServiceWorkerShare();
    setStorageUserId(null);
    userIdRef.current = null;
    authedRef.current = false;
    pendingAnswer.current = null;
    returnTrail.current = [];
    setHelpSource(null);
    sourceHash.current = null;
    sourceFocus.current = null;
    helpOpener.current = null;
    restoreFocus.current = null;
    closeHelp();
    setCmdOpen(false);
    setAuthed(false);
    setInviteSpace(null);
    setUserId(null);
    setUsername("");
    setUserRole("user");
    setAvatarUrl(null);
    setOnboardingOpen(false);
    setBotRiskAckState(true);
    setConfig(null);
    setConfigLoading(true);
    setConvs([]);
    setDeleted(new Set());
    setWorkCache({});
    setLoadedWorkConversations(new Set());
    setMotionGestures({});
    setClipRoute(null);
    setSpaces([]);
    setSpacesChecked(false);
    spaceRequest.current++;
    setSpaceError("");
    setActiveSpaceId(null);
    setStorageSpaceId(null);
    if (
      !window.location.hash.startsWith("#/register") &&
      !window.location.hash.startsWith("#/join/") &&
      !window.location.hash.startsWith("#/space-join/") &&
      !window.location.hash.startsWith("#/org-join/")
    ) {
      window.history.replaceState(null, "", "#/");
      setRoute({ view: "chat", id: null, spaceId: null });
    }
    if (opts?.broadcast !== false && hadUser) broadcastAuthChange("logout", null);
  }, []);

  const loadSpaces = useCallback(async () => {
    if (!authedRef.current) return;
    const request = ++spaceRequest.current;
    const sid = activeSpaceIdRef.current;
    const uid = userIdRef.current;
    const current = () => authedRef.current && uid === userIdRef.current &&
      sid === activeSpaceIdRef.current && request === spaceRequest.current;
    setSpaceError("");
    let items: SpaceSummary[] | undefined;
    try {
      items = (await api<{ items: SpaceSummary[] }>("GET", "/api/spaces")).items;
    } catch { /* A list outage says nothing about access to the current project. */ }
    if (!current()) return;
    setSpacesChecked(true);
    if (sid == null || items?.some(s => s.id === sid)) {
      if (items) setSpaces(items);
      return;
    }
    try {
      const detail = await api<SpaceSummary>("GET", "/api/spaces/" + sid);
      if (current()) setSpaces(prev => [...(items ?? prev).filter(s => s.id !== sid), detail]);
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiError && err.status === 404 && err.data?.code === "space_not_found") {
        setSpaces(prev => (items ?? prev).filter(s => s.id !== sid));
        notify(tr("你已不在该项目空间中，已返回我的空间"), "info");
        window.location.hash = "#/";
      } else {
        setSpaceError((err as Error).message);
      }
    }
  }, []);

  useEffect(() => {
    if (!authed) return;
    void loadSpaces();
    window.addEventListener("focus", loadSpaces);
    return () => window.removeEventListener("focus", loadSpaces);
  }, [authed, userId, activeSpaceId, loadSpaces]);

  // Switching between personal workspace and a shared space resets in-memory caches and reconnects SSE.
  useEffect(() => {
    if (prevSpaceIdRef.current === activeSpaceId) return;
    prevSpaceIdRef.current = activeSpaceId;
    setConvs([]);
    setDeleted(new Set());
    setWorkCache({});
    setLoadedWorkConversations(new Set());
    setMotionGestures({});
    forgetSearchResults();
    setListVersion((v) => v + 1);
    if (authedRef.current) restartEvents();
  }, [activeSpaceId]);

  const selectSpace = useCallback((sid: number | null) => {
    if (sid === activeSpaceIdRef.current) {
      window.location.hash = sid != null ? `#/w/${sid}/` : "#/";
      return;
    }
    window.location.hash = sid != null ? `#/w/${sid}/` : "#/";
  }, []);

  // Lists and details observe the same tasks. A slower older read cannot replace a newer read.
  const receiveWork = useCallback<WorkRead>((items, requestedAt, source, membership) => {
    if (!authedRef.current) return;
    setWorkCache((cur) => {
      const next = { ...cur };
      if (source === "continue") {
        const listed = new Set(membership ?? items.map((w) => w.work_item_id));
        // The continue list owns membership for inactive conversations. A task omitted from its
        // next snapshot must not leave an old "running"/"needs answer" avatar behind.
        for (const [id, entry] of Object.entries(next)) {
          if (entry.item.conversation_id !== activeWorkId.current && entry.requestedAt < requestedAt && !listed.has(id)) delete next[id];
        }
      }
      for (const item of items) {
        if (!next[item.work_item_id] || next[item.work_item_id].requestedAt <= requestedAt) next[item.work_item_id] = { item, requestedAt };
      }
      return next;
    });
    if (source && source !== "continue") {
      setLoadedWorkConversations((cur) => (cur.has(source.conversationId) ? cur : new Set([...cur, source.conversationId])));
    }
  }, []);

  const verifySessionIdentity = useCallback(async () => {
    if (!authedRef.current) return;
    const epoch = sessionEpochRef.current;
    if (checkingSession.current === epoch) return;
    checkingSession.current = epoch;
    const expectedUid = userIdRef.current;
    try {
      const me = await api<Me>("GET", "/api/auth/me");
      if (sessionEpochRef.current !== epoch || !validSessionUser(me)) return;
      if (me.user_id !== expectedUid) {
        clearClientSession({ broadcast: false, clearStorage: false });
        applySignedIn({ user_id: me.user_id, username: me.username, role: me.role ?? "user", avatar_url: me.avatar_url, onboarding_pending: me.onboarding_pending, bot_risk_ack: me.bot_risk_ack }, { broadcast: false });
      } else if (me.avatar_url !== undefined) {
        setAvatarUrl(me.avatar_url ?? null);
      }
    } catch (err) {
      if (sessionEpochRef.current === epoch && err instanceof ApiError && isSessionExpired(err.status, err.data)) {
        clearClientSession();
      }
    } finally {
      if (checkingSession.current === epoch) checkingSession.current = null;
    }
  }, [applySignedIn, clearClientSession]);

  useEffect(() => {
    let active = true;
    const epoch = sessionEpochRef.current;
    // All sidebar reads wait for this initial account check. A stalled
    // connection must eventually reveal the existing retry screen.
    api<Me>("GET", "/api/auth/me", undefined, { timeoutMs: 25000 }).then(me => {
      if (active && epoch === sessionEpochRef.current) {
        if (!validSessionUser(me)) { setAuthed(false); return; }
        applySignedIn({ user_id: me.user_id, username: me.username, role: me.role ?? "user", avatar_url: me.avatar_url, onboarding_pending: me.onboarding_pending, bot_risk_ack: me.bot_risk_ack }, { broadcast: false });
      }
    }).catch(error => {
      if (!active || epoch !== sessionEpochRef.current) return;
      if (error instanceof ApiError && error.status === 401) setAuthed(false);
      else setSessionCheckFailed(true);
    });
    return () => { active = false; };
  }, [applySignedIn, sessionAttempt]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      void verifySessionIdentity();
    });
    setSseReconnectHandler(() => {
      void verifySessionIdentity();
    });
    const loadSignedInUser = async () => {
      const epoch = sessionEpochRef.current;
      try {
        const me = await api<Me>("GET", "/api/auth/me");
        if (epoch === sessionEpochRef.current) {
          if (!validSessionUser(me)) { setAuthed(false); return; }
          applySignedIn({ user_id: me.user_id, username: me.username, role: me.role ?? "user", avatar_url: me.avatar_url, onboarding_pending: me.onboarding_pending, bot_risk_ack: me.bot_risk_ack }, { broadcast: false });
        }
      } catch {
        if (epoch === sessionEpochRef.current) setAuthed(false);
      }
    };
    // Give the initial history entry an explicit trail so a direct link keeps its fallback
    // when the user later revisits that entry with browser Back or Forward.
    history.replaceState({ ...history.state, convaultReturnTrail: returnTrail.current }, "");
    const onHash = (event: HashChangeEvent) => {
      closeHelp();
      const from = new URL(event.oldURL).hash;
      let to = new URL(event.newURL).hash;
      // Safety net: if a deep subcomponent navigates to an unprefixed workspace route like #/c/... or #/settings/...
      // while inside a shared space, keep the active #/w/<spaceId>/ prefix intact.
      const prevSpace = parseHash(from).spaceId;
      const rawTo = to.replace(/^#\/?/, "");
      if (rawTo === "personal" || rawTo.startsWith("personal/")) {
        to = `#/${rawTo.slice(9)}`;
        history.replaceState(history.state, "", to);
      } else if (
        history.state?.convaultReturnTrail == null &&
        prevSpace != null &&
        rawTo &&
        !rawTo.startsWith("w/") &&
        !rawTo.startsWith("join/") &&
        !rawTo.startsWith("space-join/") &&
        !rawTo.startsWith("org-join/") &&
        !/^settings\/(?:agents|organizations)(?:\/|$)/.test(rawTo) &&
        /^(?:help(?:\/|$|\?)|c\/|settings(?:\/|$)|search(?:$|\?)|library$|new(?:$|\?)|share(?:$|\?))/.test(rawTo)
      ) {
        to = `#/w/${prevSpace}/${rawTo}`;
        history.replaceState(history.state, "", to);
      }
      const previousParent = returnTrail.current[returnTrail.current.length - 1];
      returnTrail.current = history.state?.convaultReturnTrail ?? nextReturnTrail(returnTrail.current, from, to);
      history.replaceState({ ...history.state, convaultReturnTrail: returnTrail.current }, "");
      // A page from before a deployment picks up the new version when the user moves on, unless
      // that would lose a draft or an upload; then the notice below offers the refresh.
      const next = parseHash(to);
      if (next.view === "chat" && pendingAnswer.current?.hash === to) next.target = pendingAnswer.current.target;
      pendingAnswer.current = null;
      const previous = parseHash(from);
      if (previous.view === "library" && next.view === "search" && previous.spaceId === next.spaceId) {
        history.replaceState({ ...history.state, cvFromLibrary: true }, "");
      }
      setActiveSpaceId(next.spaceId);
      setStorageSpaceId(next.spaceId);
      if (next.view === "help" && previous.view !== "help") {
        const parent = returnTrail.current[returnTrail.current.length - 1] ?? spaceHash("/", next.spaceId);
        const keep = previous.view !== "join" && previous.view !== "space-join" && previous.view !== "org-join" && parent === (from || "#/");
        setHelpSource(keep ? previous : null);
        sourceHash.current = keep ? parent : null;
        helpOpener.current = keep ? sourceFocus.current : null;
      } else if (previous.view === "help" && next.view !== "help") {
        const returning = sourceHash.current === (to || "#/");
        restoreFocus.current = returning ? helpOpener.current : null;
        if (!returning && next.view === "new" && to === previousParent) {
          // The manual outlived its in-memory opener (for example, on reload). Reusing
          // the suggested title with fresh privacy defaults could create an unintended grant.
          next.title = "";
          next.restarted = true;
          history.replaceState(history.state, "", spaceHash("#/new", next.spaceId));
        }
        helpOpener.current = null;
        sourceHash.current = null;
        setHelpSource(null);
      }
      if (pageOutdated() && next.view !== "help" && previous.view !== "help" && !hasUnsavedWork()) window.location.reload();
      else setRoute(next);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!authedRef.current || routeRef.current.view === "join" || routeRef.current.view === "space-join" || routeRef.current.view === "org-join") return;
      const modal = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]'))
        .find(element => element.getClientRects().length > 0);
      // Ctrl/⌘+1: 继续工作 (home), from anywhere but a dialog; never while composing text with an IME.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === "1" && !e.isComposing && !modal) {
        e.preventDefault();
        window.location.hash = spaceHash("#/");
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k" || e.isComposing || e.repeat) return;
      if (modal && !modal.classList.contains("cmd-palette")) return;
      e.preventDefault();
      setCmdOpen((v) => !v);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== AUTH_SYNC_KEY || !e.newValue) return;
      try {
        const msg = JSON.parse(e.newValue) as { kind: "login" | "logout"; userId: number | null };
        if (msg.kind === "logout") {
          clearClientSession({ broadcast: false, clearStorage: false });
        } else if (msg.kind === "login") {
          if (msg.userId === userIdRef.current) {
            sessionEpochRef.current += 1; // another tab renewed this user's session
            void verifySessionIdentity();
          } else {
            clearClientSession({ broadcast: false, clearStorage: false });
            void loadSignedInUser();
          }
        }
      } catch {
        /* ignore malformed sync payload */
      }
    };
    const onVisible = () => {
      if (!document.hidden) void verifySessionIdentity();
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("keydown", onKey);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisible);
    const off = onPageOutdated(() => setOutdated(true));
    return () => {
      setSseReconnectHandler(null);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisible);
      off();
    };
  }, [applySignedIn, clearClientSession, verifySessionIdentity]);

  useEffect(() => {
    if (!authed) return;
    let current = true;
    setConfigLoading(true);
    const isCurrent = () => current && authedRef.current && userIdRef.current === userId && activeSpaceIdRef.current === activeSpaceId;
    api<AppConfig>("GET", "/api/config")
      .then(cfg => { if (isCurrent()) setConfig(cfg); })
      .catch(() => { if (isCurrent()) setConfig(null); })
      .finally(() => { if (isCurrent()) setConfigLoading(false); });
    return () => { current = false; };
  }, [authed, userId, activeSpaceId, configAttempt]);

  useEffect(() => {
    if (authed) startEvents();
    else stopEvents();
    return () => stopEvents();
  }, [authed, userId]);

  const refreshList = useCallback(() => setListVersion((v) => v + 1), []);

  const handleLogout = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    if (logoutPending.current === epoch) return;
    logoutPending.current = epoch;
    try {
      if (hasUnsavedWork() || hasStoredDrafts()) {
        const confirmed = await confirmDialog({
          title: tr("退出登录？"),
          body: <p>{tr("还有未发送的内容或正在进行的上传，退出后会丢失。")}</p>,
          confirmLabel: tr("仍然退出"),
          danger: true,
        });
        if (!confirmed || epoch !== sessionEpochRef.current) return;
      }
      const result = await api<{ ok?: boolean } | null>("POST", "/api/auth/logout");
      if (epoch !== sessionEpochRef.current) return;
      if (result?.ok === true) clearClientSession();
      else notify(tr("服务器未确认退出登录，请重试。"));
    } catch (err) {
      if (epoch !== sessionEpochRef.current) return;
      notify(tr("未能确认退出登录，请重试。{message}", { message: (err as Error).message }));
    } finally {
      if (logoutPending.current === epoch) logoutPending.current = null;
    }
  }, [clearClientSession]);

  useLayoutEffect(() => {
    if (route.view === "help") {
      const main = helpMain.current;
      if (main && !main.contains(document.activeElement)) main.focus({ preventScroll: true });
    } else if (restoreFocus.current) {
      const opener = restoreFocus.current;
      restoreFocus.current = null;
      if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
    }
  }, [route, authed]);

  if (authed === null) {
    // Installed iPhone bridges recognize .splash[role=status] while the account is pending.
    if (!sessionCheckFailed) return <div className="splash boot-wait" role="status">{tr("加载中…")}</div>;
    return (
      <div className="splash">
        <div className="route-feedback">
          <strong role="alert">{tr("暂时无法确认登录状态")}</strong>
          <button type="button" className="btn" onClick={() => {
            setSessionCheckFailed(false);
            setSessionAttempt(n => n + 1);
          }}>{tr("重试")}</button>
        </div>
      </div>
    );
  }
  if (route.view === "join") {
    return (
      <>
        <DialogHost />
        <JoinView
          secret={route.secret}
          nextHash={route.nextHash}
          currentUsername={authed ? username : undefined}
          onLogout={authed ? handleLogout : undefined}
          onJoined={(u) => applySignedIn(u)}
        />
      </>
    );
  }
  if (route.view === "space-join") {
    return (
      <>
        <DialogHost />
        <SpaceJoinView
          key={route.secret}
          spaces={spacesChecked ? spaces : null}
          onLogout={handleLogout}
          secret={route.secret}
          targetConvId={route.convId}
          authed={authed}
          username={username}
          onLogin={(u) => applySignedIn(u)}
          onJoined={(sp, convId) => {
            void loadSpaces();
            const home = `#/w/${sp.id}/`;
            window.location.hash = sp.kind === "external_room" && sp.role === "owner"
              ? home + "settings/space"
              : convId ? home + "c/" + encodeURIComponent(convId) : home;
          }}
        />
      </>
    );
  }
  if (route.view === "org-join") {
    return (
      <>
        <DialogHost />
        <OrgJoinView
          key={route.secret}
          secret={route.secret}
          authed={authed}
          username={username}
          onLogin={(u) => applySignedIn(u)}
          onJoined={(org) => {
            notify(tr("已加入工作组织「{name}」", { name: org.name }), "info");
            window.location.hash = "#/settings/organizations";
          }}
        />
      </>
    );
  }
  if (!authed) {
    return <Login onLogin={(u) => applySignedIn(u)} />;
  }

  if (activeSpaceId != null && !activeSpace) {
    return <main className="card" role="status">
      <p>{spaceError || tr("加载中…")}</p>
      {spaceError && <button className="btn" onClick={() => void loadSpaces()}>{tr("重试")}</button>}
      <a className="btn" href="#/">{tr("我的空间")}</a>
    </main>;
  }
  const readOnly = !!activeSpace?.archived || activeSpace?.role === "viewer";
  const spaceKey = activeSpaceId != null ? `s${activeSpaceId}` : "personal";
  const helpConfig = { data: config, loading: configLoading, retry: () => setConfigAttempt(n => n + 1) };
  const hasMain = route.view !== "chat" || !!activeId;
  const fullMain = route.view === "settings" || route.view === "help";
  const active = convs.find((c) => c.id === activeId) ?? null;

  return (
    <div data-motion={motion} data-phone-layout="1" data-web-phone={webPhone || undefined} data-phone-main={hasMain ? "detail" : "list"} className={`layout ${hasMain ? "has-main" : ""} ${fullMain ? "full-main" : ""}`} key={`${userId ?? "anon"}-${spaceKey}`}
      onFocusCapture={event => {
        const target = event.target;
        if (route.view !== "help" && !target.closest(".cmd-palette, .feature-help, .help-drawer, .menu-layer")) {
          sourceFocus.current = target;
        }
      }}>
      <ContinueTasks onLoaded={receiveWork} answer={readOnly ? undefined : answerTask}>
      <DialogHost />
      <OnboardingModal
        open={onboardingOpen && activeSpace?.kind !== "external_room"}
        username={username}
        onDone={() => setOnboardingOpen(false)}
      />
      <FeatureHelpHost />
      <HelpDrawer config={helpConfig} />
      {DESIGN_PREVIEW && (
        <div className="preview-banner" role="note">
          {tr("设计预览 · 测试数据与你的工作区完全隔离 ·")} <a href="/">{tr("返回正式版")}</a>
        </div>
      )}
      {cmdOpen && (
        <CommandPalette readOnly={readOnly} activeId={activeId} role={userRole} spaceRole={activeSpace?.role} onClose={() => setCmdOpen(false)} />
      )}
      {outdated && (
        <div className="notices" role="status">
          <div className="notice-toast update-toast">
            {tr("Convault 已更新。刷新后使用新版本。")}
            <button className="btn small" onClick={() => window.location.reload()}>{tr("刷新")}</button>
          </div>
        </div>
      )}
      {clipRoute === route && !readOnly && (
        <WebClipModal
          onClose={() => setClipRoute(null)}
          onClipped={(res) => {
            if (userIdRef.current !== userId || routeRef.current !== route) return;
            setClipRoute(null);
            refreshList();
            window.location.hash = spaceHash(`#/c/${res.conversation_id}`, activeSpaceId);
          }}
        />
      )}
      {activeSpace && canManageSpace && !activeSpace.archived && (activeSpace.kind ?? "project") === "project" &&
        <ProjectInvite space={activeSpace} admin={userRole === "admin"} open={inviteSpace === activeSpace.id} close={() => setInviteSpace(null)} />}
      <Sidebar
        onInviteProject={setInviteSpace}
        onClip={readOnly || hasMain ? undefined : openClip}
        activeId={activeId}
        activeSpace={activeSpace}
        spaces={spaces}
        onSelectSpace={selectSpace}
        onSpacesChanged={() => void loadSpaces()}
        workCache={workCache}
        loadedWorkConversations={loadedWorkConversations}
        onWorkLoaded={receiveWork}
        onGesturesChanged={setMotionGestures}
        version={listVersion}
        messageVersion={messageVersion}
        deleted={deleted}
        onLoaded={(items) => {
          if (authedRef.current) setConvs(items);
        }}
        userId={userId}
        isAdmin={userRole === "admin"}
        username={username}
        avatarUrl={avatarUrl}
        onOpenCommandPalette={() => setCmdOpen(true)}
        onLogout={handleLogout}
      />
      <Resizer pane={sidebar} label={tr("调整会话列表宽度")} edge="right" />
      <RouteVisible.Provider value={route.view !== "help"}>
        <main className="main" hidden={route.view === "help"}>
          <CollectionProvider enabled={activeSpaceId == null && userId != null} searching={page?.view === "search"} onChanged={refreshList}>
          {page && <RouteContent key={`${spaceKey}-${activeId ?? page.view}`} home={page.view === "chat" && !activeId}>
            {page.view === "library" ? (
              <Library readOnly={readOnly} />
            ) : page.view === "settings" ? (
              <Settings
                tab={page.tab}
                arg={page.arg}
                config={config}
                role={userRole}
                userId={userId}
                onAvatarChange={setAvatarUrl}
                activeSpace={activeSpace}
                onSpacesChanged={() => void loadSpaces()}
                onExitSpace={() => ownsMenuEntry() ? window.location.replace("#/") : selectSpace(null)}
                backHash={backHash}
              />
            ) : readOnly && (page.view === "new" || page.view === "share") ? (
              <div className="archived-bar">{activeSpace?.archived ? tr("项目已归档，仅可查看") : tr("只读成员")}
                <a className="btn" href={spaceHash("#/")}>{tr("返回")}</a>
              </div>
            ) : page.view === "new" ? (
              <NewConversation
                key={page.title}
                initialTitle={page.title}
                restarted={page.restarted}
                canGrantAgents={activeSpaceId == null || activeSpace?.role === "owner"}
                backHash={backHash}
                onCreated={refreshList}
              />
            ) : page.view === "share" ? (
              <ShareTargetView query={page.query} config={config} onCreated={refreshList} />
            ) : page.view === "search" ? (
              <SearchView query={page.query} conversations={convs} readOnly={readOnly} />
            ) : page.view === "chat" && activeId ? (
              <ConversationView
                key={`${spaceKey}-${activeId}`}
                conversationId={activeId}
                currentUserId={userId}
                spaceName={activeSpace?.name}
                canManageSpace={canManageSpace && !activeSpace?.archived}
                projectArchived={activeSpace?.archived}
                externalRoom={activeSpace?.kind === "external_room"}
                spaceRole={activeSpace?.archived ? "viewer" : activeSpace?.role}
                onWorkLoaded={receiveWork}
                workCache={workCache}
                motionGesture={motionGestures[activeId]}
                target={page.target}
                summary={active}
                config={config}
                role={userRole}
                onChanged={refreshList}
                onMessagePosted={() => setMessageVersion(v => v + 1)}
                onDeleted={(id) => {
                  // Open the neighbour in the sidebar order, or the empty state if none is left.
                  const i = convs.findIndex((c) => c.id === id);
                  const rest = convs.filter((c) => c.id !== id);
                  const next = rest[Math.min(Math.max(i, 0), rest.length - 1)];
                  setConvs(rest);
                  setDeleted((cur) => new Set(cur).add(id));
                  window.location.hash = next ? spaceHash(`#/c/${next.id}`) : spaceHash("#/");
                  refreshList();
                }}
              />
            ) : (
              <ReturnView readOnly={readOnly} onClip={openClip} />
            )}
          </RouteContent>}
          </CollectionProvider>
        </main>
      </RouteVisible.Provider>
      </ContinueTasks>
      {route.view === "help" && (
        <main className="main" ref={helpMain} tabIndex={-1}>
          <RouteContent key="help" home={false}>
            <HelpView config={helpConfig} topic={route.topic} section={route.section} backHash={backHash} />
          </RouteContent>
        </main>
      )}
    </div>
  );
}
