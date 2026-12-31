import { observeResults } from "./visibleResults";
import LiveNote, { LastContact, waitingForProgress } from "./LiveNote";
import TeamProgress, { useCompactTeam } from "./TeamProgress";
import ComposerFeedback from "./ComposerFeedback";
import { useContinueTasks } from "./ContinueTasks";
import { clearReadingPositions, useReadingPosition } from "../readingPosition";
import { CollaborationResult, collectResults, useCurrentResult } from "./CollaborationResult";
import { AskAboutMessage } from "./AskAssistant";
import SlidingGroup from "./SlidingGroup";
import CopySelection from "./CopySelection";
import UserAvatar from "./UserAvatar";
import { getActiveSpaceId, type MentionMember, type SpaceDetail, type SpaceMemberItem } from "../api";
import type { WorkRead, WorkCache } from "../api";
import { ClipboardEvent, DragEvent, KeyboardEvent, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, ApiError, receiptUnknown, AppConfig, Attachment, Conversation, ConversationTopology, Executor, HandoffToken, Message, spaceHash, TransferSummary, forgetPendingUpload, uploadFile, UploadHandle, UserRole, WorkOverview, WorkSummary } from "../api";
import { filesFromDrop, isFileDrag } from "../dnd";
import { formatBytes, formatDate, formatTime, uuid } from "../format";
import { confirmDialog, notify } from "./Dialog";
import FileBadge from "./FileBadge";
import Icon from "./Icon";
import PendingVideoPreview from "./PendingVideoPreview";
import { isPhone, navigate, RouteVisible, usePhone, useWebPhone } from "../layout";
import Menu from "./Menu";
import { boardLink, boardMessage, BoardShortcut, BoardView } from "./Whiteboard";
import { openFeatureHelp } from "./FeatureHelp";
import ExportPanel from "./ExportPanel";
import { ShareSelectedDialog } from "./ShareLinks";
import MessageItem from "./MessageItem";
import DraftQuoteStrip, { type DraftQuote, type QuoteFeedback } from "./DraftQuoteStrip";
import DispatchCard, { collectDispatches } from "./DispatchCard";
import FileViewer, { type ViewerTarget } from "./FileViewer";
import FileDrawer from "./FileDrawer";
import VoiceRecorderBar from "./VoiceRecorderBar";
import { Resizer, usePaneWidth } from "./Resizer";
import ContextBar, { useContextPanel } from "./ContextBar";
import { ConversationQrModal } from "./QrCode";
import TopologyFlow from "./TopologyFlow";
import WorkPanel, { ACTION_LABEL, isOpen, PhaseChip, phaseBadge, WorkListState, liveProgress, progressLine, needsMyApproval } from "./WorkPanel";
import { DISPATCH_MODE_SHORT } from "./RiskSignals";
import { dispatchScope } from "./DispatchReview";
import { AgentAvatar, TaskAvatar, ConversationAvatar, NoExecutors, canDispatch, presenceText } from "./Agent";
import { ForwardDialog } from "./Forward";
import { RequirementBriefDialog } from "./RequirementBrief";
import WebClipModal from "./WebClipModal";
import { tr } from "../i18n";
import { getStorageUserId, scopedPrefix } from "../storageScope";
import { onExternalDraftChange, readDraft, readDraftEntry, updateDraftList, writeDraft } from "../drafts";
import { emptyWorkDraft, hasWorkDraft, pendingWork, submitWorkDraft, type WorkDraft, workDraftKey } from "../newWorkDraft";
import { TeamLooks, conversationMembers } from "../characters/ensemble";
import { useAppearance, useMotionPreview, memberLooks } from "../characters/Character";
import { useCues } from "../characters/PlushMotion";
import { conversationMotion, phaseOf } from "../characters/motion";
import { forgetSearchResults, requestInviteFocus, takeComposerFocus } from "../uiState";
import { isSseLive, subscribeEvents } from "../events";
import { deleteLocalCacheByConversation, removeAttachmentFromLocal } from "../localFileCache";


const AUDIO_EXT_RE = /\.(wav|m4a|mp3|ogg|oga|opus|webm|flac|aac)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
function isLocalVideoFile(file: File): boolean {
  if (file.type?.startsWith("audio/")) return false;
  return file.type?.startsWith("video/") || /\.(mp4|mov|m4v|mkv|avi)$/i.test(file.name);
}
function isLocalAudioFile(file: File): boolean {
  return !isLocalVideoFile(file) && (file.type?.startsWith("audio/") || AUDIO_EXT_RE.test(file.name)) && file.size > 0;
}
function isLocalImageFile(file: File): boolean {
  return (file.type?.startsWith("image/") || IMAGE_EXT_RE.test(file.name)) && file.size > 0;
}

function PendingImageThumb({ file }: { file: File }) {
  const [src, setSrc] = useState<string>("");
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setSrc(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  if (!src) return null;
  return <img src={src} alt="" className="pending-thumb" />;
}

/** Local pre-send audio preview using an Object URL (revoked cleanly on unmount/remove, zero network traffic). */
function PendingAudioPreview({ file }: { file: File }) {
  const [src, setSrc] = useState<string>("");
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setSrc(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [file]);
  if (!src) return null;
  return (
    <audio
      className="pending-audio"
      controls
      preload="metadata"
      src={src}
      aria-label={tr("试听待发送音频：{name}", { name: file.name })}
    />
  );
}

interface PendingUpload {
  answer?: string; // Absent for ordinary uploads (including pre-upgrade drafts).
  key: string;
  conversationId: string; // bound when the file is added, never the "current" conversation
  file: File;
  status: "uploading" | "done" | "error";
  loaded: number;
  addedAt?: number;
  attachment?: Attachment;
  error?: string;
  handle?: UploadHandle;
  restored?: boolean; // listed again after a reload: the browser no longer has the file itself
}

// Size and MIME only identify candidates. Compare every byte before discarding a paste.
// Read in chunks so a large clipboard image does not need two full in-memory copies.
async function sameFileContent(a: File, b: File): Promise<boolean> {
  if (a.size !== b.size || a.type !== b.type) return false;
  try {
    for (let offset = 0; offset < a.size; offset += 64 * 1024) {
      const [left, right] = await Promise.all([
        a.slice(offset, offset + 64 * 1024).arrayBuffer(),
        b.slice(offset, offset + 64 * 1024).arrayBuffer(),
      ]);
      const x = new Uint8Array(left), y = new Uint8Array(right);
      if (x.some((byte, index) => byte !== y[index])) return false;
    }
    return true;
  } catch {
    return false; // Unable to verify: retain the user's file and let upload handle errors.
  }
}

/** Where a link (search result) wants the conversation opened. */
export interface LocateTarget {
  answer?: { workId: string; questionId: string; request: number };
  seq?: number;
  attachmentId?: string;
  description?: boolean;
  files?: boolean;
  work?: string; // a work item to open in the 任务 panel
  boards?: boolean;
  topology?: boolean; // primary stage switched to the machine & task DAG view
}

interface Props {
  conversationId: string;
  currentUserId?: number | null;
  spaceName?: string | null;
  canManageSpace?: boolean;
  projectArchived?: boolean;
  spaceRole?: string | null;
  externalRoom?: boolean;
  onWorkLoaded: WorkRead;
  workCache: WorkCache;
  target?: LocateTarget;
  summary: Conversation | null;
  config: AppConfig | null;
  role?: UserRole;
  onChanged: () => void;
  onMessagePosted: () => void;
  onDeleted: (conversationId: string) => void;
}

// Reserve the full row for longer unbroken drafts too. Only update on
// committed edits, so a composing IME never moves the caret between rows.
function composerSize(text: string) {
  const rows = Math.min(8, text.split("\n", 8).length);
  const wide = text.slice(0, 16).replace(/[^\x00-\x7f]/g, "xx").length >= 16;
  return { rows, wide };
}

const PAGE = 40;
// Match the server's Unicode code point limit without copying a long pasted draft.
function exceedsReviewLimit(text: string) {
  const limit = 500;
  if (text.length <= limit) return false;
  return Array.from(text.trim().slice(0, 2 * (limit + 1))).length > limit;
}
// Allow fractional pixels and mobile overscroll, but never snap a reader back
// just because the new message or task is close to the end of the stream.
const atBottom = (el: HTMLElement) => el.scrollHeight - el.clientHeight - el.scrollTop <= 4;
type PanelMode = "export" | "files" | "work";
const Consultations = lazy(() => import("./Consultations"));
const inspectorOverlaysStream = () => isPhone() || window.matchMedia("(max-width: 1180px)").matches;

// Pending uploads live outside the component, keyed by conversation, so an upload started in one
// conversation keeps its progress and result when the user switches away and back.
const pendingStore = new Map<string, PendingUpload[]>();
const pendingDraftPrefixes = new Map<string, string>();
const composerListeners = new Set<() => void>();
function subscribeComposer(listener: () => void) {
  composerListeners.add(listener);
  return () => { composerListeners.delete(listener); };
}
const NO_PENDING: PendingUpload[] = [];

function composerMapKey(cid: string): string {
  return `${getStorageUserId() ?? "anon"}:${getActiveSpaceId() ?? "personal"}:${cid}`;
}

function updatePending(conversationId: string, fn: (cur: PendingUpload[]) => PendingUpload[], mapKey = composerMapKey(conversationId)) {
  if (!pendingDraftPrefixes.has(mapKey)) pendingDraftPrefixes.set(mapKey, scopedPrefix("convault.draft."));
  const next = fn(pendingStore.get(mapKey) ?? NO_PENDING);
  pendingStore.set(mapKey, next);
  composerListeners.forEach((l) => l());
  rememberPending(conversationId, next, mapKey);
}

// The upload queue is also kept in the browser (drafts.ts), so a reload does not silently drop it: uploaded
// files come back ready to send; unfinished ones are listed, to be chosen again (the upload resumes on the
// server where it stopped). Progress ticks do not rewrite it.
interface StoredPending {
  lastModified?: number;
  answer?: string; // Absent for ordinary uploads (including pre-upgrade drafts).
  key: string;
  name: string;
  size: number;
  type: string;
  attachment?: Attachment;
  error?: string;
}
const lastStored = new Map<string, string>();
function rememberPending(conversationId: string, items: PendingUpload[], mapKey = composerMapKey(conversationId)) {
  // A failed request is still unsent work. Only Send or Remove takes an item out of this queue.
  const v: StoredPending[] = items.map((p) => ({ key: p.key, answer: p.answer, name: p.file.name, size: p.file.size, type: p.file.type, lastModified: p.file.lastModified, attachment: p.status === "done" ? p.attachment : undefined, error: p.status === "error" ? p.error : undefined }));
  const json = JSON.stringify(v);
  if (lastStored.get(mapKey) === json) return;
  const previous: StoredPending[] = JSON.parse(lastStored.get(mapKey) ?? "[]");
  lastStored.set(mapKey, json);
  updateDraftList(`uploads:${conversationId}`, previous, v, p => p.key, pendingDraftPrefixes.get(mapKey));
}

/** A stand-in for a file the browser no longer holds: its name, type and size, no content. */
function placeholderFile(s: StoredPending): File {
  const f = new File([], s.name, { type: s.type, lastModified: s.lastModified ?? -1 });
  Object.defineProperty(f, "size", { value: s.size });
  return f;
}

function restorePending(conversationId: string) {
  const mapKey = composerMapKey(conversationId);
  const spaceId = getActiveSpaceId();
  if (pendingStore.has(mapKey)) return;
  const reserved = readDraft<WorkDraft>(workDraftKey(conversationId))?.uploadKeys ?? [];
  const saved = readDraft<StoredPending[]>(`uploads:${conversationId}`) ?? [];
  if (!saved.length) return;
  pendingDraftPrefixes.set(mapKey, scopedPrefix("convault.draft."));
  lastStored.set(mapKey, JSON.stringify(saved));
  pendingStore.set(
    mapKey,
    saved.map((s) =>
      s.attachment
        ? { key: s.key, answer: s.answer, conversationId, file: placeholderFile(s), status: "done", loaded: s.size, attachment: s.attachment, restored: true }
        : { key: s.key, answer: s.answer, conversationId, file: placeholderFile(s), status: "error", loaded: 0, restored: true, error: s.error ?? tr("页面刷新时还没传完。重新选择这个文件，会从中断处继续。") },
    ),
  );
  // A file uploaded but never sent is removed by the server after a day: check each one is still there.
  for (const s of saved)
    if (s.attachment)
      api<Attachment>("GET", `/api/attachments/${s.attachment.id}`, undefined, { spaceId }).then(
        (a) => {
          // A committed write can lose its response. Keep its exact attachments for the idempotent replay.
          const retryFiles = getComposerState(conversationId, mapKey).retry?.body.attachment_ids;
          if (Array.isArray(retryFiles) && retryFiles.includes(a.id)) return;
          if (a.message_id && !reserved.includes(s.key) && pendingStore.get(mapKey)?.some((p) => p.key === s.key)) {
            updatePending(conversationId, (cur) => cur.filter((p) => p.key !== s.key), mapKey);
          }
        },
        (error) => {
          if (!(error instanceof ApiError) || ![404, 410].includes(error.status)) return;
          if (!pendingStore.get(mapKey)?.some((p) => p.key === s.key)) return;
          updatePending(conversationId, (cur) =>
            cur.map((p) => (p.key === s.key ? { ...p, status: "error", attachment: undefined, error: tr("服务器上已没有这个文件（上传后一天内未发送会被清理），请重新添加。") } : p)),
            mapKey,
          );
        },
      );
}

function usePending(conversationId: string): PendingUpload[] {
  const mapKey = composerMapKey(conversationId);
  return useSyncExternalStore(
    subscribeComposer,
    () => pendingStore.get(mapKey) ?? NO_PENDING,
  );
}

// Unsent drafts, by conversation: leaving for search or another conversation and coming back keeps what
// was typed, and so does a reload (drafts.ts).
interface TextDraft { text: string; revision: string; memoryOnly?: boolean }
const drafts = new Map<string, TextDraft>();
function savedDraft(conversationId: string): string {
  const mapKey = composerMapKey(conversationId);
  if (!drafts.has(mapKey)) {
    const entry = readDraftEntry<string>(`message:${conversationId}`);
    if (entry?.value) drafts.set(mapKey, { text: entry.value, revision: entry.revision });
  }
  return drafts.get(mapKey)?.text ?? "";
}

// A pending request outlives the route that submitted it. Keep its editor mode, retry key
// and feedback with this tab's conversation so navigating back can finish or retry that request.
interface AssignmentHandoff {
  workId: string;
  from: string | undefined;
  to: string;
  grantAccess?: boolean;
  grantPrivate: boolean;
  inputSaved: boolean;
}
interface ComposerRequest {
  key: string;
  path: string;
  body: Record<string, unknown>;
  signature: string;
  // Preserve the original request while a later draft is being typed.
  draftRevision?: string | null;
  handoff?: AssignmentHandoff;
}

// The first POST only adds instructions. A lost reply to the second POST must
// neither repeat the instructions nor undo a switch made by another collaborator.
async function finishHandoff(handoff: AssignmentHandoff, retrying: boolean, spaceId: number | null) {
  const path = `/api/work-items/${handoff.workId}`;
  if (retrying) {
    const { work_item: current } = await api<WorkOverview>("GET", path, undefined, { spaceId });
    const pending = current.handoff_request?.to_token_id;
    if (pending === handoff.to) return "pending";
    if (!pending && current.executor?.token_id === handoff.to) return "switched";
    if (pending || current.executor?.token_id !== handoff.from || current.status !== "in_progress") {
      throw new Error(tr("任务状态已变化，请打开任务核对执行者。"));
    }
  }
  const result = await api<{ switched_immediately: boolean }>("POST", path + "/handoff-request", {
    executor_token_id: handoff.to,
    grace_seconds: 120,
    grant_access: handoff.grantAccess ?? false,
    ...(handoff.grantPrivate ? { grant_private: true } : {}),
  }, { spaceId });
  return result.switched_immediately ? "switched" : "pending";
}

// An edit can arrive for a source outside the loaded page. Refresh the excerpts
// by sequence without inserting that source into the middle of paged history.
function updateSource(rows: Message[], seq: number, updated?: Message) {
  const kept = updated ? rows : rows.filter(m => m.seq !== seq);
  return kept.map(m => {
    if (m.seq === seq && updated) return { ...updated, ...("selectedFile" in m ? { selectedFile: m.selectedFile } : {}), mention_pending: m.mention_pending };
    const quotes = m.quoted ?? (m.reply_to ? [m.reply_to] : []);
    if (!quotes.some(q => q.seq === seq)) return m;
    const text = updated?.text.trim().replace(/\s+/g, " ") ?? "";
    const quoted = quotes.map(q => q.seq !== seq ? q : updated ? {
      ...q, edited_at: updated.edited_at, attachment_count: updated.attachments.length,
      excerpt: text.length > 120 ? text.slice(0, 119) + "…" : text,
    } : { message_id: q.message_id, deleted: true });
    return { ...m, quoted, reply_to: m.reply_to_message_id ? quoted[0] : null };
  });
}

interface ComposerState {
  notifyMembers: MentionMember[];
  notifyTokens: string[];
  quickAssign: Executor | null;
  quoted: DraftQuote[];
  quoteWorkMode: "auto" | "new" | "continue";
  sendError: string;
  replyIssue: ReplyIssue | null;
  retry: ComposerRequest | null;
}
const emptyComposer: ComposerState = { notifyMembers: [], notifyTokens: [], quickAssign: null, quoted: [], quoteWorkMode: "auto", sendError: "", replyIssue: null, retry: null };
const composerStates = new Map<string, ComposerState>();
const composerPrefix = () => scopedPrefix("convault.composer.");
function getComposerState(id: string, mapKey = composerMapKey(id), prefix = composerPrefix()): ComposerState {
  const cached = composerStates.get(mapKey);
  if (cached) return cached;
  let state = emptyComposer;
  try {
    const raw = sessionStorage.getItem(prefix + id);
    if (raw) state = { ...emptyComposer, ...JSON.parse(raw) };
  } catch { /* unavailable storage */ }
  composerStates.set(mapKey, state);
  return state;
}
function updateComposerState(id: string, changes: Partial<ComposerState>, mapKey = composerMapKey(id), prefix = composerPrefix()) {
  const state = { ...getComposerState(id, mapKey, prefix), ...changes };
  composerStates.set(mapKey, state);
  try {
    const key = prefix + id;
    if (!state.notifyMembers.length && !state.notifyTokens.length && !state.quickAssign && !state.quoted.length && !state.retry && !state.sendError && !state.replyIssue) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(state));
    }
  } catch { /* this tab still has the state in memory */ }
  composerListeners.forEach((l) => l());
}
function useComposerField<K extends keyof ComposerState>(id: string, field: K) {
  // A delayed reply belongs to the space that made the request, even after navigation.
  const mapKey = composerMapKey(id);
  const prefix = composerPrefix();
  const get = () => getComposerState(id, mapKey, prefix)[field];
  const value = useSyncExternalStore(subscribeComposer, get);
  function set(next: ComposerState[K] | ((cur: ComposerState[K]) => ComposerState[K])) {
    updateComposerState(id, { [field]: typeof next === "function" ? next(get()) : next }, mapKey, prefix);
  }
  return [value, set] as const;
}

interface ComposerSend {
  mapKey: string;
  draftPrefix: string;
  composerPref: string;
  request: ComposerRequest;
  draft: TextDraft | undefined;
  submittedText: string;
  replyRevision: string | null;
  asideRevision: string | null;
  uploads: Set<string>;
  quotes: Message[];
  materials: Message[];
  reply: ReplyTarget | null;
  executor: Executor | null;
  workMode: "auto" | "new" | "continue";
  taskDraft: string | null;
  startedAt: number;
  recovering: boolean;
  acknowledge: () => void;
}
const pendingSends = new Map<string, ComposerSend>();

interface RecentConvSnapshot {
  conv: Conversation | null;
  messages: Message[];
  hasMore: boolean;
  pins: Message[];
}
const recentConvCache = new Map<string, RecentConvSnapshot>();
const MAX_RECENT_CONVS = 8;
function recentConvKey(cid: string): string {
  return `${getStorageUserId() ?? "anon"}:${getActiveSpaceId() ?? "personal"}:${cid}`;
}
function getRecentConv(cid: string): RecentConvSnapshot | undefined {
  const k = recentConvKey(cid);
  const hit = recentConvCache.get(k);
  if (hit) {
    recentConvCache.delete(k);
    recentConvCache.set(k, hit);
  }
  return hit;
}
function putRecentConv(cid: string, snap: RecentConvSnapshot): void {
  const k = recentConvKey(cid);
  recentConvCache.delete(k);
  recentConvCache.set(k, snap);
  while (recentConvCache.size > MAX_RECENT_CONVS) {
    const oldest = recentConvCache.keys().next().value;
    if (!oldest) break;
    recentConvCache.delete(oldest);
  }
}

/** Signing out: drop what this tab holds too (drafts.ts clears what the browser stores). */
export function forgetUnsentWork(): void {
  drafts.clear();
  recentConvCache.clear();
  composerStates.clear();
  try {
    const uid = getStorageUserId();
    const userPrefix = uid !== null ? `convault.composer.u${uid}.` : composerPrefix();
    for (const key of Object.keys(sessionStorage)) {
      if (uid !== null && key.startsWith(userPrefix)) sessionStorage.removeItem(key);
    }
  } catch { /* unavailable storage */ }
  pendingSends.clear();
  pendingStore.forEach((ps) => ps.forEach((p) => p.handle?.abort()));
  pendingStore.clear();
  lastStored.clear();
  clearReadingPositions();
  composerListeners.forEach((l) => l());
}

/** Something reloading the page would lose: an unsent draft or an upload still sending. */
export function hasUnsavedWork(): boolean {
  return pendingSends.size > 0 || [...drafts.values()].some((d) => d.text.trim() !== "") || [...pendingStore.values()].some((ps) => ps.some((p) => p.status === "uploading"));
}

/** Consecutive messages from the same sender within a few minutes read as one run: one sender line,
 *  one time. */
function sameRun(a: Message, b: Message): boolean {
  const who = (m: Message) => [m.source.kind, m.source.author_user_id ?? "", m.source.token_id, m.source.provider, m.source.sender?.external_id, m.source.sender?.label].join("|");
  return who(a) === who(b) && Math.abs(Date.parse(b.created_at) - Date.parse(a.created_at)) < 5 * 60 * 1000;
}

function mergeWorkDraft(base: WorkDraft, edited: WorkDraft, current: WorkDraft): WorkDraft {
  const previousIds = new Set(base.materials.map(item => item.id));
  const editedIds = new Set(edited.materials.map(item => item.id));
  const materials = new Map(current.materials.map(item => [item.id, item]));
  for (const id of previousIds) if (!editedIds.has(id)) materials.delete(id);
  for (const item of edited.materials) if (!previousIds.has(item.id) && !materials.has(item.id)) materials.set(item.id, item);
  return {
    ...current,
    title: edited.title === base.title ? current.title : edited.title,
    instructions: edited.instructions === base.instructions ? current.instructions : edited.instructions,
    ...(edited.executor === base.executor && edited.suggestTeam === base.suggestTeam &&
      JSON.stringify(edited.executors) === JSON.stringify(base.executors) ? {} : {
        executor: edited.executor, executors: edited.executors, suggestTeam: edited.suggestTeam,
        grantTokenIds: edited.grantTokenIds,
      }),
    uploadKeys: JSON.stringify(edited.uploadKeys) === JSON.stringify(base.uploadKeys) ? current.uploadKeys : edited.uploadKeys,
    grantPrivate: edited.grantPrivate === base.grantPrivate ? current.grantPrivate : edited.grantPrivate,
    collaboration: JSON.stringify(edited.collaboration) === JSON.stringify(base.collaboration) ? current.collaboration : edited.collaboration,
    materials: [...materials.values()],
  };
}

function pastedName(file: File): string {
  const generic = /^(image|blob|clipboard)\.\w+$/i.test(file.name) || !file.name;
  if (!generic) return file.name;
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/\+.*/, "");
  return tr("粘贴图片-{v}{v2}{v3}-{v4}{v5}{v6}.{ext}", { v: String(d.getFullYear()), v2: p(d.getMonth() + 1), v3: p(d.getDate()), v4: p(d.getHours()), v5: p(d.getMinutes()), v6: p(d.getSeconds()), ext });
}

// Keep task-panel sources separate from each individual answer, including after a reload.
function useMaterialDraft(key: string, scope: string) {
  const entries = useRef(new Map<string, Message[]>());
  const [, render] = useState(0);
  if (!entries.current.has(key)) entries.current.set(key, readDraft<Message[]>(key, scope) ?? []);
  const set = (next: Message[] | ((cur: Message[]) => Message[])) => {
    const previous = entries.current.get(key)!;
    const value = typeof next === "function" ? next(previous) : next;
    const stored = (m: Message) => ({
      id: m.id, seq: m.seq, text: m.text.slice(0, 200),
      attachments: m.attachments.map(x => ({ id: x.id, original_name: x.original_name })),
    });
    updateDraftList(key, previous.map(stored), value.map(stored), m => m.id, scope);
    entries.current.set(key, value);
    render(n => n + 1);
  };
  return [entries.current.get(key)!, set] as const;
}

export default function ConversationView({ conversationId, currentUserId = null, spaceName = null, canManageSpace = true, projectArchived, spaceRole, externalRoom, target, summary, config, role = "user", onChanged, onMessagePosted, onDeleted, onWorkLoaded, workCache }: Props) {
  const readOnly = !!projectArchived || spaceRole === "viewer";
  const [qrOpen, setQrOpen] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const cachedInitial = getRecentConv(conversationId);
  const [conv, setConv] = useState<Conversation | null>(cachedInitial?.conv ?? summary);
  const [messages, setMessages] = useState<Message[]>(cachedInitial?.messages ?? []);
  const [hasMore, setHasMore] = useState(cachedInitial?.hasMore ?? false);
  // Only message-dependent links and scroll anchors need the latest page.
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [locatingSeq, setLocatingSeq] = useState<number | null>(null);
  const [text, setTextState] = useState(() => savedDraft(conversationId));
  const textRef = useRef(text);
  textRef.current = text;
  const composingRef = useRef(false);
  const composerExtrasRef = useRef<HTMLDivElement>(null);
  const [composer, setComposerSize] = useState(() => composerSize(text));
  const compKey = composerMapKey(conversationId);
  const draftScope = scopedPrefix("convault.draft.");
  const persistDraftText = useCallback((v: string, persist = true) => {
    const key = `message:${conversationId}`;
    const revision = persist ? writeDraft(key, v, undefined, draftScope) : null;
    // Even a memory-only edit needs a unique identity while a dispatch is in flight.
    if (v) drafts.set(compKey, { text: v, revision: revision ?? uuid(), memoryOnly: !revision });
    else drafts.delete(compKey);
  }, [conversationId, compKey, draftScope]);
  const setText = (v: string, persist = true) => {
    persistDraftText(v, persist);
    setTextState(v);
    setComposerSize(composerSize(v));
  };
  restorePending(conversationId);
  const allUploads = usePending(conversationId);
  const submission = useSyncExternalStore(subscribeComposer, () => pendingSends.get(compKey));
  const sending = !!submission;
  const [savedReceipt, setSavedReceipt] = useState(0);
  const [sendError, setSendError] = useComposerField(conversationId, "sendError");
  const [dragActive, setDragActive] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const [lightbox, setLightbox] = useState<ViewerTarget | null>(null);
  const [clipping, setClipping] = useState<false | "form" | "quick">(false);
  // Right panel (任务 / 文件 / 导出): wider by default on wide screens; the conversation keeps >= 520 px.
  const panelPane = usePaneWidth("panel", () => {
    const side = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w")) || 288;
    // The inspector (task / files / export) is one right-hand region, 320–420 px; under 1180 px it overlays.
    return { min: 320, max: Math.max(320, Math.min(420, window.innerWidth - side - 520)), def: 360 };
  });
  const openViewer = useCallback(
    (a: Attachment | string, nav?: string[], play?: boolean, album?: boolean) => setLightbox({ id: typeof a === "string" ? a : a.id, nav, play, album }),
    [],
  );
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  // ConversationView is keyed by space and conversation. Mount the requested
  // task on the first render so its request precedes the chat's background reads.
  const [panelMode, setPanelMode] = useState<PanelMode | null>(target?.work ? "work" : null);
  const panelOpener = useRef<HTMLElement | null>(null);
  const panelFocusAfterClose = useRef<(HTMLElement | null)[] | null>(null);
  const actionsBtn = useRef<HTMLButtonElement>(null);
  const work = useMemo(() => Object.values(workCache).map(x => x.item)
    .filter(w => w.conversation_id === conversationId)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.work_item_id.localeCompare(b.work_item_id)),
    [workCache, conversationId]);
  const appearance = useAppearance();
  const avatarMembers = useMemo(() => conversationMembers(summary ?? conv, work), [summary, conv, work]);
  const looks = useMemo(() => memberLooks(appearance, avatarMembers, work), [work, appearance, avatarMembers]);
  const dispatches = useMemo(() => collectDispatches(messages, work), [messages, work]);
  const results = useMemo(() => collectResults(messages, work), [messages, work]);
  // A continuation can outlive the detail pane. Suspend approval in both
  // surfaces until the write updates the work list or fails.
  const [continuing, setContinuing] = useState<string[]>([]);
  const [resultRevision, setResultRevision] = useState(0);
  const [expandedDispatches, setExpandedDispatches] = useState<Set<string>>(new Set());
  function toggleDispatch(id: string) {
    setExpandedDispatches(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const [transfers, setTransfers] = useState<TransferSummary[]>([]);
  const routeVisible = useContext(RouteVisible);
  const webPhone = useWebPhone();
  const phone = usePhone(); // the header and the message box have less room
  const compactTeam = useCompactTeam();
  const [workSel, setWorkSel] = useState<string | null>(target?.work ?? null);
  const [workListState, setWorkListState] = useState<WorkListState>("loading");
  const workListRequest = useRef(0);
  const [topology, setTopology] = useState<ConversationTopology | null>(null);
  const [topologyLoading, setTopologyLoading] = useState(false);
  const dagMode = Boolean(target?.topology);
  const boardMode = Boolean(target?.boards);
  const chatHidden = dagMode || boardMode;
  // Scope only the success toast to the sending view. Navigating away must
  // not cancel the write or hide an error if it eventually fails.
  const dispatchNotice = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const scope = new AbortController();
    dispatchNotice.current = scope;
    return () => scope.abort();
  }, [conversationId, routeVisible, panelMode, workSel, chatHidden]);

  const savedChatScrollTop = useRef<number | null>(null);
  const topologyRequest = useRef(0);
  const newWorkKey = workDraftKey(conversationId);
  const [workDraft, setWorkDraft] = useState<WorkDraft | null>(() => readDraft<WorkDraft>(newWorkKey));
  const [creatingWork, setCreatingWork] = useState(false);
  const [workSubmission, setWorkSubmission] = useState(() => pendingWork(conversationId));
  const [createError, setCreateError] = useState("");
  // Preserve the open editor. When it returns to the list, show what the other tab saved.
  const externalDraftChanged = useRef(false);
  const memoryOnlyDraft = useRef<{ draft: WorkDraft | null; savedRevision?: string }>();
  const latestWorkDraft = useCallback(() => memoryOnlyDraft.current === undefined
    ? readDraft<WorkDraft>(newWorkKey) : memoryOnlyDraft.current.draft, [newWorkKey]);
  const editingWork = creatingWork && panelMode === "work";
  useEffect(() => {
    const sync = () => {
      externalDraftChanged.current = editingWork;
      if (editingWork) return;
      const next = readDraft<WorkDraft>(newWorkKey);
      setWorkDraft(next);
      if (!next) setCreatingWork(false);
    };
    if (!editingWork && externalDraftChanged.current) sync();
    return onExternalDraftChange(newWorkKey, () => {
      memoryOnlyDraft.current = undefined;
      sync();
    });
  }, [newWorkKey, editingWork]);

  function editWorkDraft(draft: WorkDraft | null, base = workDraft) {
    if (pendingWork(conversationId) || (workDraft?.awaitingReceipt && draft?.awaitingReceipt !== false)) return;
    const current = latestWorkDraft();
    const changedElsewhere = current && current.revision !== base?.revision;
    if (current?.awaitingReceipt && (changedElsewhere || !base?.awaitingReceipt)) {
      setWorkDraft(current);
      setCreateError(tr("任务草稿已变更，请重新核对。"));
      return;
    }
    let result: WorkDraft | null = null;
    // Both Cancel and emptying the form discard only the version this editor owns.
    if (changedElsewhere && !hasWorkDraft(draft)) {
      externalDraftChanged.current = !!draft;
      setWorkDraft(draft ?? current);
    } else {
      const edited = changedElsewhere && draft ? mergeWorkDraft(base ?? emptyWorkDraft(), draft, current) : draft;
      const next = edited ? { ...edited, revision: uuid() } : null;
      const saved = hasWorkDraft(next) ? next : null;
      // If browser storage fills up, the preceding saved revision still belongs to this edit.
      const savedRevision = memoryOnlyDraft.current ? memoryOnlyDraft.current.savedRevision : current?.revision;
      memoryOnlyDraft.current = undefined;
      writeDraft(newWorkKey, saved, () => { memoryOnlyDraft.current = { draft: saved, savedRevision }; });
      setWorkDraft(next);
      result = next;
    }
    setCreateError("");
    setCreatingWork(!!draft);
    return result;
  }

  function toDraftMaterial(m: DraftQuote) {
    if (m.selectedFile) return { id: m.selectedFile, seq: m.seq, attachments: 1,
      excerpt: (m.attachments.find(a => a.id === m.selectedFile)?.original_name ?? tr("文件不可用")) + " · " + m.selectedFile.slice(-6) };
    return { id: m.id, seq: m.seq, excerpt: (m.text ?? "").slice(0, 80), attachments: m.attachments.length, requirementEvidence: m.requirement_brief?.evidence ?? undefined };
  }

  function openWorkDraft() {
    const base = latestWorkDraft() ?? emptyWorkDraft();
    const existingIds = new Set(base.materials.map((item) => item.id));
    const fromQuotes = quoted.filter((m) => !existingIds.has(m.selectedFile ?? m.id)).map(toDraftMaterial);
    if (fromQuotes.length > 0) {
      const merged: WorkDraft = {
        ...base,
        title: base.title || fromQuotes[0].excerpt.split("\n")[0].slice(0, 60),
        materials: [...base.materials, ...fromQuotes],
      };
      editWorkDraft(merged, base);
      return;
    }
    if (hasWorkDraft(base) && !base.revision) editWorkDraft(base, base);
    else {
      setWorkDraft(base);
      setCreatingWork(true);
    }
  }

  function createDraftedTask(recommended?: WorkDraft) {
    if (!workDraft || !workDraft.instructions.trim() || pendingWork(conversationId)) return;
    if (materialError) { setCreateError(materialError); return; }
    const latest = latestWorkDraft();
    if (latest?.revision !== workDraft.revision || !!latest?.awaitingReceipt !== !!workDraft.awaitingReceipt) {
      setCreateError(tr("任务草稿已变更，请重新核对。"));
      return;
    }
    // Freeze the reviewed team with its own request ID before the first write.
    // A retry must not recalculate participants after presence or profiles change.
    const task = recommended ? editWorkDraft(recommended) : workDraft;
    if (!task) return;
    setCreateError("");
    const savedRevision = memoryOnlyDraft.current ? memoryOnlyDraft.current.savedRevision : task.revision;
    const submitted = submitWorkDraft(conversationId, task, savedRevision, reservedFiles.map(p => p!.attachment!.id));
    if (reservedKeys.length) void submitted.result.then(outcome => {
      if (!outcome || "error" in outcome || submitted.user !== getStorageUserId()) return;
      updatePending(conversationId, cur => cur.filter(p => !reservedKeys.includes(p.key)), compKey);
    });
    setWorkSubmission(submitted);
    const source = task.composerSource;
    if (!source) return;
    // The originating conversation can unmount or change spaces before the POST returns.
    const draftPrefix = scopedPrefix("convault.draft.");
    const statePrefix = composerPrefix();
    const key = `message:${conversationId}`;
    const copied = getComposerState(conversationId, compKey, statePrefix);
    const consumed = copied.quoted.filter(m => source.quotes.includes(m.id) && task.materials.some(ref => ref.id === (m.selectedFile ?? m.id)));
    submitted.result.then(outcome => {
      if (!outcome || "error" in outcome || submitted.user !== getStorageUserId()) return;
      if (source.revision && readDraftEntry(key, draftPrefix)?.revision === source.revision) {
        writeDraft(key, null, undefined, draftPrefix);
      }
      const current = drafts.get(compKey);
      if (source.revision && current?.revision === source.revision) drafts.delete(compKey);
      if (current && current.revision !== source.revision) return;
      const state = getComposerState(conversationId, compKey, statePrefix);
      const clearExecutor = source.executor && copied.quickAssign === state.quickAssign &&
        state.quickAssign?.token_id === source.executor && (task.executors?.includes(source.executor) || task.executor === source.executor);
      const clearNotifications = source.notifyIds?.length && copied.notifyTokens === state.notifyTokens &&
        source.notifyIds.length === state.notifyTokens.length && source.notifyIds.every((id, i) => state.notifyTokens[i] === id);
      if (consumed.length || clearExecutor || clearNotifications) updateComposerState(conversationId, {
        ...(clearNotifications ? { notifyTokens: [] } : {}),
        quoted: state.quoted.filter(m => !consumed.includes(m)),
        ...(clearExecutor ? { quickAssign: null, quoteWorkMode: "auto" } : {}),
      }, compKey, statePrefix);
    });
  }

  function showWorkList() {
    setCreatingWork(false);
    if (!hasWorkDraft(workDraft)) setWorkDraft(null);
    setWorkSel(null);
  }
  const [selecting, setSelecting] = useState<Set<string> | null>(null); // 选择并转发
  const [forwarding, setForwarding] = useState(false);
  const [copying, setCopying] = useState(false);
  const [briefSources, setBriefSources] = useState<Message[] | null>(null);

  async function dispatchFromBrief(msg: Message) {
    const b = msg.requirement_brief;
    if (!b || b.status !== "locked") return;
    const sections: string[] = [];
    if (b.objective) sections.push(`${tr("核心目标")}:\n${b.objective}`);
    if (b.requirements?.length) {
      sections.push(`${tr("明确要求")}:\n${b.requirements.map((r, i) => `${i + 1}. ${r}`).join("\n")}`);
    }
    if (b.exclusions?.length) {
      sections.push(`${tr("排除 / 本次不做")}:\n${b.exclusions.map((x) => `- ${x}`).join("\n")}`);
    }
    if (b.deliverables?.length) {
      sections.push(`${tr("交付与验收标准")}:\n${b.deliverables.map((d) => `- ${d}`).join("\n")}`);
    }
    const fp = b.evidence ? ` · #${b.evidence.slice(0, 8)}` : "";
    sections.push(tr("（请严格按已确认锁定的要求单 #{seq} · v{ver}{fp} 执行）", { seq: msg.seq, ver: b.version, fp }));

    const attLookup = new Map<string, { seq: number; name: string }>();
    for (const m of messages) {
      for (const a of m.attachments) {
        attLookup.set(a.id, { seq: m.seq, name: a.original_name });
      }
    }
    const missingAttIds = (b.attachment_ids ?? []).filter((aid) => !attLookup.has(aid));
    if (missingAttIds.length > 0) {
      try {
        const res = await api<{ items: { id: string; message_seq: number; original_name: string }[] }>(
          "GET",
          `/api/conversations/${conversationId}/files?limit=100`,
        );
        for (const f of res.items) {
          if (!attLookup.has(f.id)) attLookup.set(f.id, { seq: f.message_seq, name: f.original_name });
        }
      } catch {
        /* best-effort lookup for older attachments */
      }
    }
    const mats: WorkDraft["materials"] = [
      { ...toDraftMaterial(msg), excerpt: `${b.title} (v${b.version})`, attachments: 0 },
    ];
    for (const aid of b.attachment_ids ?? []) {
      const found = attLookup.get(aid);
      if (found) {
        mats.push({ id: aid, seq: found.seq, excerpt: found.name, attachments: 0 });
      }
    }
    if (!mountedRef.current || pendingWork(conversationId)) return;
    const base = latestWorkDraft() ?? emptyWorkDraft();
    if (hasWorkDraft(base)) {
      if (!await confirmDialog({
        title: tr("用要求单替换当前任务草稿？"),
        body: tr("替换会清除原草稿的说明、资料和指派选择。取消可保留草稿。"),
        confirmLabel: tr("替换草稿"), danger: true,
      })) return;
      if (!mountedRef.current || pendingWork(conversationId) || latestWorkDraft()?.revision !== base.revision) {
        notify(tr("任务草稿已变更，请重新核对。"));
        return;
      }
    }
    const nextDraft: WorkDraft = {
      ...emptyWorkDraft(),
      title: `${b.title} (v${b.version})`.slice(0, 180),
      instructions: sections.join("\n\n"),
      materials: mats,
    };
    editWorkDraft(nextDraft, base);
    setWorkSel(null);
    setPanelMode("work");
    setCreatingWork(true);
  }
  const [consult, setConsult] = useState<{ cid: string; source: Message[] | null } | null>(null);
  useEffect(() => { if (!routeVisible || (consult && consult.cid !== conversationId)) setConsult(null); },
    [conversationId, routeVisible, consult]);
  const [sharingSelected, setSharingSelected] = useState(false);
  const [filesVersion, setFilesVersion] = useState(0);
  const [pins, setPins] = useState<Message[]>(cachedInitial?.pins ?? []);
  // A second tap on the same target must scroll again before its highlight expires.
  const [locateRequest, setLocateRequest] = useState(0);
  const [highlight, setHighlight] = useState<number | null>(null);
  // Deep links and search results open the original message and keep it open
  // when the temporary highlight disappears.
  const locatedDispatch = highlight === null ? undefined : dispatches.get(highlight)?.records[0].id ?? results.groups.get(highlight)?.[0].id;
  useLayoutEffect(() => {
    if (locatedDispatch) setExpandedDispatches(prev => prev.has(locatedDispatch) ? prev : new Set(prev).add(locatedDispatch));
  }, [locatedDispatch]);
  const focusLocatedMessage = useRef<number | null>(null);
  const [highlightAtt, setHighlightAtt] = useState<string | null>(null);
  const [contextFocus, setContextFocus] = useState(0);
  const context = useContextPanel(conversationId, contextFocus);
  const [contextEdit, setContextEdit] = useState(0); // 添加会话说明 from the history intro
  const contextBtn = useRef<HTMLButtonElement>(null);
  const [locateError, setLocateError] = useState<{ text: string; source: HTMLElement | null } | null>(null);
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set());
  const [deletingConv, setDeletingConv] = useState(false);
  // Away from the latest messages: the pill offers a way back, counting messages that arrived after
  // the reader last saw the bottom (by seq, so repeated polls and loaded history never count).
  const [scrolledUp, setScrolledUp] = useState(false);
  const [readTo, setReadTo] = useState(0);
  // 回复问题: the single composer bound to one executor question (task + question id). The text stays the
  // conversation's draft; the binding is kept with it (drafts.ts) and cancelling it never touches the text.
  const [initialReply] = useState(() => readDraftEntry<ReplyTarget>(`reply:${conversationId}`));
  const [reply, setReplyState] = useState<ReplyTarget | null>(initialReply?.value ?? null);
  const answer = reply ? `answer:${reply.workId}:${reply.questionId}` : undefined;
  const [panelMaterials, setPanelMaterials] = useMaterialDraft("materials:" + conversationId, draftScope);
  const [workAttach, setWorkAttach] = useMaterialDraft("materials:" + conversationId + ":" + (answer ?? "none"), draftScope);
  const reservedKeys = workDraft?.uploadKeys ?? [];
  const reservedFiles = reservedKeys.map(key => allUploads.find(p => p.key === key && !p.answer));
  const pending = allUploads.filter(item => item.answer === answer && !reservedKeys.includes(item.key));
  const materialError = !reservedKeys.length ? "" :
    !config?.coordinated_attachments ? tr("当前服务暂不支持直接携带附件，请移回输入框后再操作。") :
    !workDraft?.collaboration?.automatic || !workDraft.executors ? tr("新附件仅支持自动分工，请切回自动分工或移回输入框。") :
    reservedKeys.length > config.max_attachments_per_message || reservedKeys.length + workDraft.materials.length > 50
      ? tr("材料数量超限，请移除部分文件。") :
    reservedFiles.some(p => !p || p.status === "error") ? tr("部分文件不可用，请重试或移回输入框重新选择。") :
    reservedFiles.some(p => p?.status !== "done" || !p.attachment) ? tr("请等待附件上传完成。") : "";
  const replyRevision = useRef(initialReply?.revision ?? null);
  const setReply = (r: ReplyTarget | null) => {
    setReplyState(r);
    replyRevision.current = writeDraft(`reply:${conversationId}`, r);
  };
  // What the bound question turned out to be when sending (409), or an earlier task draft to reconcile.
  const [replyIssue, setReplyIssue] = useComposerField(conversationId, "replyIssue");
  // A message being written when a reply begins is set aside (kept with the drafts), never turned into the
  // answer or overwritten; it comes back once the answer is sent or the reply is cancelled.
  const [initialAside] = useState(() => readDraftEntry<string>(`aside:${conversationId}`));
  const [setAside, setSetAsideState] = useState<string | null>(initialAside?.value ?? null);
  const asideRevision = useRef(initialAside?.revision ?? null);
  const putAside = (v: string | null) => {
    setSetAsideState(v);
    asideRevision.current = writeDraft(`aside:${conversationId}`, v);
  };
  const scroller = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reselectKey = useRef<string>();
  // Configure the same input synchronously in the tap event so WebKit can
  // present the picker. Every generic add / retry resets the movie filter.
  function chooseAttachment(videos = false, key?: string) {
    const picker = fileInput.current;
    if (!picker) return;
    reselectKey.current = key;
    if (videos) picker.accept = "video/*";
    else picker.removeAttribute("accept");
    picker.click();
  }
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const focusReplyInput = useRef(false);
  const asideSelection = useRef<{ start: number; end: number; value: string } | null>(null);
  const [recording, setRecording] = useState(false);
  const mic = useRef<HTMLButtonElement>(null);
  const restoreMic = useRef(false);
  function endRecording() {
    restoreMic.current = !!document.activeElement?.closest(".voice-rec-wrap");
    setRecording(false);
  }
  useLayoutEffect(() => {
    if (!recording && restoreMic.current) {
      restoreMic.current = false;
      mic.current?.focus({ preventScroll: true });
    }
  }, [recording]);
  // @智能体 quick-assign + batch message quoting
  const [quickAssign, setQuickAssign] = useComposerField(conversationId, "quickAssign");
  const [notifyMembers, setNotifyMembers] = useComposerField(conversationId, "notifyMembers");
  const [notifyTokens, setNotifyTokens] = useComposerField(conversationId, "notifyTokens");
  const [quoted, setQuoted] = useComposerField(conversationId, "quoted");
  const [showDraftSources, setShowDraftSources] = useState(false);
  const [quoteFeedback, setQuoteFeedback] = useState<QuoteFeedback | null>(null);
  useEffect(() => {
    if (!quoteFeedback) return;
    const timer = window.setTimeout(() => setQuoteFeedback(null), 1300);
    return () => window.clearTimeout(timer);
  }, [quoteFeedback]);
  const compactSources = phone && quoted.length > 2 && !quickAssign;
  const sourcesCollapsed = compactSources && !showDraftSources;
  useEffect(() => {
    if (quoted.length < 2) setShowDraftSources(false);
  }, [quoted.length]);
  const [quoteWorkMode, setQuoteWorkMode] = useComposerField(conversationId, "quoteWorkMode");
  const [executors, setExecutors] = useState<Executor[] | null>(null);
  const [executorsLoading, setExecutorsLoading] = useState(false);
  const [readableAgents, setReadableAgents] = useState<HandoffToken[] | null>(null);
  const [readableAgentsLoading, setReadableAgentsLoading] = useState(false);
  const [mention, setMention] = useState<{ start: number; end: number; query: string; agentsOnly?: boolean } | null>(null);
  const [mentionTab, setMentionTab] = useState<"assign" | "notify">("assign");
  const [members, setMembers] = useState<SpaceMemberItem[] | null>(null);
  const [memberError, setMemberError] = useState(false);
  const [memberRetry, retryMembers] = useState(0);
  const mentionSpace = mention ? getActiveSpaceId() : null;
  useEffect(() => {
    if (!mentionSpace) return;
    let current = true;
    setMemberError(false);
    setMembers(null);
    api<Pick<SpaceDetail, "members">>("GET", `/api/spaces/${mentionSpace}?members_only=true`)
      .then(r => { if (current) setMembers(r.members.filter(m => !m.disabled)); })
      .catch(() => { if (current) setMemberError(true); });
    return () => { current = false; };
  }, [mentionSpace, memberRetry]);
  const [mentionIdx, setMentionIdx] = useState(0);
  const keyboardMention = useRef(false);
  const resetMentionIndex = () => {
    keyboardMention.current = false;
    setMentionIdx(0);
  };
  const [executorError, setExecutorError] = useState(false);
  const [readableError, setReadableError] = useState(false);
  const executorsLoadedFor = useRef<string | null>(null);
  const readableAgentsLoadedFor = useRef<string | null>(null);

  const ensureExecutors = useCallback(() => {
    if (executorsLoadedFor.current === conversationId) return;
    executorsLoadedFor.current = conversationId;
    setExecutorsLoading(true);
    setExecutorError(false);
    api<{ executors: Executor[] }>("GET", `/api/conversations/${conversationId}/executors`)
      .then((r) => setExecutors(r.executors))
      .catch(() => {
        executorsLoadedFor.current = null;
        setExecutorError(true);
      })
      .finally(() => setExecutorsLoading(false));
  }, [conversationId]);

  const lastRecord = messages[messages.length - 1];
  const canAskAboutRecord = externalRoom && !readOnly && !conv?.archived && currentUserId != null &&
    lastRecord?.source.kind === "web" && lastRecord.source.author_user_id === currentUserId &&
    !lastRecord.work && !lastRecord.requirement_brief && !lastRecord.forward && !!lastRecord.text.trim();

  const ensureReadableAgents = useCallback(() => {
    if (readableAgentsLoadedFor.current === conversationId) return;
    readableAgentsLoadedFor.current = conversationId;
    setReadableAgentsLoading(true);
    setReadableError(false);
    api<{ tokens: HandoffToken[] }>("GET", `/api/conversations/${conversationId}/agent-access`)
      .then((r) => {
        const readable = r.tokens.filter((t) => t.active && t.has_access && t.permissions.includes("read"));
        setReadableAgents(readable);
        const validIds = new Set(readable.map((t) => t.id));
        setNotifyTokens((cur) => (cur.some((id) => !validIds.has(id)) ? cur.filter((id) => validIds.has(id)) : cur));
      })
      .catch(() => {
        readableAgentsLoadedFor.current = null;
        setReadableError(true);
      })
      .finally(() => setReadableAgentsLoading(false));
  }, [conversationId, setNotifyTokens]);

  useEffect(() => {
    if (notifyTokens.length && !readableError) ensureReadableAgents();
  }, [notifyTokens.length, readableError, ensureReadableAgents]);

  const mentionMatches = mention
    ? (executors ?? []).filter((ex) => {
        const q = mention.query.trim().toLowerCase();
        return canDispatch(ex) && (!q || ex.name.toLowerCase().includes(q));
      })
    : [];
  const notifyMatches = mention
    ? (readableAgents ?? []).filter((t) => {
        const q = mention.query.trim().toLowerCase();
        return !q || t.name.toLowerCase().includes(q);
      })
    : [];

  const memberMatches = mentionSpace && mention && !mention.agentsOnly && mentionTab === "assign"
    ? (members ?? []).filter(u => u.user_id !== currentUserId && u.username.toLowerCase().includes(mention.query.trim().toLowerCase()))
    : [];
  const membersFirst = !!mention?.query;
  const memberOffset = membersFirst ? 0 : mentionMatches.length;
  const agentOffset = membersFirst ? memberMatches.length : 0;
  function agentLabel(agent: Executor | HandoffToken) {
    const owner = members?.find(u => u.user_id === agent.owner_user_id);
    return owner ? tr("{name}的 AI", { name: owner.username }) : "AI";
  }
  const memberOptions = memberMatches.map((u, index) => {
    const idx = index + memberOffset;
    const selected = notifyMembers.some(m => m.user_id === u.user_id);
    return <button type="button" role="option" key={u.user_id} aria-selected={idx === mentionIdx}
      className={`mention-item member-option ${idx === mentionIdx ? "active" : ""}`}
      onMouseDown={e => e.preventDefault()} onMouseEnter={() => setMentionIdx(idx)} onClick={() => pickMember(u)}>
      <UserAvatar name={u.username} userId={u.user_id} avatarUrl={u.avatar_url} size={22} />
      <span className="mention-name">{u.username}</span>
      <span className="mention-status muted small">{selected ? tr("移除提醒") : tr("成员 · 提醒")}</span>
    </button>;
  });
  function pickMember(u: SpaceMemberItem) {
    consumeMention();
    const current = getComposerState(conversationId).notifyMembers;
    updateComposerState(conversationId, {
      quickAssign: null, quoteWorkMode: "auto",
      notifyMembers: current.some(m => m.user_id === u.user_id) ? current.filter(m => m.user_id !== u.user_id)
        : [...current, { user_id: u.user_id, username: u.username }],
    });
    setMention(null);
    requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
  }

  function addQuote(ms: Message[], gesture?: "swipe") {
    if (!ms.length) return;
    if (reply) {
      setWorkAttach((cur) => {
        const seen = new Set(cur.map((x) => x.id));
        const added = ms.filter((x) => !seen.has(x.id));
        return added.length ? [...cur, ...added] : cur;
      });
      setSelecting(null);
      requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
      return;
    }
    if (editingWork) {
      const base = latestWorkDraft() ?? emptyWorkDraft();
      const seen = new Set(base.materials.map((x) => x.id));
      const added = ms.filter((x) => !seen.has(x.id)).map(toDraftMaterial);
      if (added.length) {
        editWorkDraft(
          {
            ...base,
            title: base.title || added[0].excerpt.split("\n")[0].slice(0, 60),
            materials: [...base.materials, ...added],
          },
          base,
        );
      }
      setSelecting(null);
      return;
    }
    const { quoted: current, quoteWorkMode } = getComposerState(conversationId, compKey);
    const byId = new Map(current.map(m => [m.id, m]));
    const repeat = byId.has(ms[0].id);
    for (const m of ms) {
      // Keep a new reference for in-flight acknowledgements, but never widen a
      // single-file assignment to a whole message when the user swipes again.
      byId.set(m.id, { ...m, selectedFile: byId.get(m.id)?.selectedFile });
    }
    const next = [...byId.values()].slice(0, 20);
    if (byId.size > next.length) notify(tr("最多同时引用 20 条消息，超出部分已忽略"), "info");
    if (gesture === "swipe" && next.some(m => m.id === ms[0].id)) {
      if (next.length > 1) setShowDraftSources(true);
      setQuoteFeedback({ id: ms[0].id, repeat });
    }
    updateComposerState(conversationId, {
      quoted: next, quoteWorkMode: next.length === current.length ? quoteWorkMode : "auto",
    });
    setSelecting(null);
    ensureExecutors();
    requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
  }

  function removeQuote(id: string) {
    updateComposerState(conversationId, { quoted: quoted.filter(m => m.id !== id), quoteWorkMode: "auto" });
  }

  function startCollaboration() {
    if (sending || pendingWork(conversationId)) return;
    const base = latestWorkDraft();
    if (hasWorkDraft(base)) {
      consumeMention();
      setWorkDraft(base);
      setCreatingWork(true);
      notify(tr("已打开已有任务草稿，输入框内容未合并。"), "info");
    } else {
      if (pending.length && !config?.coordinated_attachments) {
        notify(tr("请先把附件发送到会话，再引用消息发起协作。"));
        return;
      }
      const goal = consumeMention();
      editWorkDraft({
        ...emptyWorkDraft(), instructions: goal.trim(), uploadKeys: pending.map(p => p.key), materials: quoted.map(toDraftMaterial),
        composerSource: {
          revision: drafts.get(compKey)?.revision ?? null,
          quotes: quoted.map(m => m.id),
          executor: quickAssign?.token_id,
          notifyIds: notifyTokens,
        },
        executors: quickAssign ? [quickAssign.token_id] : [],
        suggestTeam: !quickAssign,
        grantTokenIds: quickAssign && !quickAssign.has_access ? [quickAssign.token_id] : [],
        collaboration: { automatic: true, branches: {}, summaryExecutor: "", summaryInstructions: "" },
      }, null);
      if (goal.trim() || quoted.length) notify(tr("已复制到协作草稿，派发成功后会清除输入框中未改动的原文。"), "info");
    }
    setMention(null);
    setWorkSel(null);
    openPanel("work", composerInput.current ?? undefined);
  }

  function openMentionPicker(tab: "assign" | "notify" = "assign") {
    if (tab === "assign") ensureExecutors();
    else ensureReadableAgents();
    setMentionTab(tab);
    const pos = composerInput.current?.selectionStart ?? text.length;
    setMention((cur) => (cur && cur.start === cur.end && mentionTab === tab ? null : { start: pos, end: pos, query: "", agentsOnly: true }));
    resetMentionIndex();
    requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
  }

  // If any quoted message belongs to a task in this conversation (or, when unquoted, the chosen executor
  // already has an active/recent non-cancelled task here), detect it so @same-bot can continue cleanly.
  const { linkedWork, linkedFromQuote }: { linkedWork: WorkSummary | null; linkedFromQuote: boolean } = (() => {
    for (let i = quoted.length - 1; i >= 0; i--) {
      const wid = quoted[i].work?.work_item_id;
      if (!wid) continue;
      const found = work.find((w) => w.work_item_id === wid);
      if (found && found.status !== "waiting_for_user" && found.status !== "cancelled") {
        return { linkedWork: found, linkedFromQuote: true };
      }
    }
    if (quickAssign) {
      const activeSame = work.find(
        (w) =>
          w.executor?.token_id === quickAssign.token_id &&
          w.status !== "cancelled" &&
          w.status !== "waiting_for_user" &&
          (isOpen(w.status) || w.outstanding_inputs > 0),
      );
      if (activeSame) return { linkedWork: activeSame, linkedFromQuote: false };
      const recentSame = work.find(
        (w) =>
          w.executor?.token_id === quickAssign.token_id &&
          w.status !== "cancelled" &&
          w.status !== "waiting_for_user",
      );
      if (recentSame) return { linkedWork: recentSame, linkedFromQuote: false };
    }
    return { linkedWork: null, linkedFromQuote: false };
  })();

  const sameLinkedExecutor = !!(quickAssign && linkedWork && linkedWork.executor?.token_id === quickAssign.token_id);
  const effectiveAssignMode: "new" | "continue" =
    quickAssign && linkedWork
      ? quoteWorkMode === "auto"
        ? sameLinkedExecutor && (linkedFromQuote || isOpen(linkedWork.status) || linkedWork.outstanding_inputs > 0)
          ? "continue"
          : "new"
        : quoteWorkMode
      : "new";

  // Suggested 1-click @bot shortcut on .quote-bar (from quoted agent author or linked task executor)
  const suggestedExecutor: Executor | null = (() => {
    if (!quoted.length || !executors?.length) return null;
    for (let i = quoted.length - 1; i >= 0; i--) {
      const tid = quoted[i].source.kind === "agent" ? quoted[i].source.token_id : null;
      if (tid) {
        const hit = executors.find((e) => e.token_id === tid);
        if (hit && canDispatch(hit)) return hit;
      }
    }
    if (linkedWork?.executor?.token_id) {
      return executors.find((e) => e.token_id === linkedWork.executor!.token_id && canDispatch(e)) ?? null;
    }
    return null;
  })();
  const canRecordVoice =
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined";
  const motionPreview = useMotionPreview();
  const panel = useRef<HTMLDivElement>(null);
  const filesBtn = useRef<HTMLButtonElement>(null);
  const exportBtn = useRef<HTMLButtonElement>(null);
  const workBtn = useRef<HTMLButtonElement>(null);
  const scrollMode = useRef<"bottom" | { prevHeight: number; prevTop: number } | null>("bottom");
  const lastSeq = messages.length ? messages[messages.length - 1].seq : 0;
  const messagesRef = useRef<Message[]>([]);
  messagesRef.current = messages;
  const hasMoreRef = useRef(false);
  hasMoreRef.current = hasMore;
  // Saving starts only once the opening position (link target, remembered passage or latest
  // messages) has been applied, so the initial scroll to the bottom never overwrites it.
  const reading = useReadingPosition(conversationId);
  const positionReady = useRef(false);
  const pendingRestore = useRef<{ seq: number; offset: number } | null>(null);
  const saveFrame = useRef(0);
  const passage = useRef<{ node: HTMLElement; offset: number; scrollTop: number } | null>(null);

  const merge = useCallback((incoming: Message[]) => {
    setMessages((cur) => {
      const byId = new Map(cur.map((m) => [m.id, m]));
      incoming.forEach((m) => byId.set(m.id, m));
      return [...byId.values()].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  // Refresh messages that are already shown (a change from the drawer or pin list may concern a
  // message outside the loaded window; inserting it would leave a gap in the stream).
  const updateLoadedSource = useCallback((seq: number, updated?: Message) => {
    setMessages(cur => updateSource(cur, seq, updated));
    const selected = getComposerState(conversationId, compKey).quoted;
    if (selected.some(m => m.seq === seq)) {
      updateComposerState(conversationId, { quoted: updateSource(selected, seq, updated) }, compKey);
      if (!updated) notify(tr("已移除被删除的引用"), "info");
    }
  }, [conversationId, compKey]);
  const refreshLoaded = useCallback((updated: Message) => {
    updateLoadedSource(updated.seq, updated);
  }, [updateLoadedSource]);

  // Only the newest request may set the header: an older response (an earlier count) arriving late
  // must not replace a newer one. Responses to the user's own changes count as newest too.
  const convReq = useRef(0);
  const showConv = useCallback((c: Conversation) => {
    convReq.current++;
    setConv(c);
  }, []);
  const reloadConv = useCallback(async () => {
    const id = ++convReq.current;
    try {
      const c = await api<Conversation>("GET", `/api/conversations/${conversationId}`);
      if (id === convReq.current) {
        setLoadError("");
        setConv(c);
      }
    } catch (e) {
      if (id !== convReq.current) return;
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setConv(null);
      setLoadError((e as Error).message);
    }
  }, [conversationId]);

  const loadPins = useCallback(async () => {
    try {
      setPins((await api<{ items: Message[] }>("GET", `/api/conversations/${conversationId}/pins`)).items);
    } catch {
      /* the bar just shows no pins */
    }
  }, [conversationId]);

  // Work items of this conversation. Their state changes (claimed, heartbeat) are not messages, so
  // the list is refreshed on new messages and every 15 s (including results seen on another device).
  const loadTopology = useCallback(async () => {
    const req = ++topologyRequest.current;
    setTopologyLoading(true);
    try {
      const data = await api<ConversationTopology>("GET", `/api/conversations/${conversationId}/topology`);
      if (mountedRef.current && req === topologyRequest.current) {
        setTopology(data);
      }
    } catch {
      // Non-fatal: keep previous snapshot if any
    } finally {
      if (mountedRef.current && req === topologyRequest.current) {
        setTopologyLoading(false);
      }
    }
  }, [conversationId]);

  const boardFocus = useRef<string[]>();
  const switchView = useCallback((view: "chat" | "dag" | "boards", focusIds?: string[]) => {
    if (view === "boards") boardFocus.current = focusIds;
    if (!chatHidden && scroller.current?.clientHeight) savedChatScrollTop.current = scroller.current.scrollTop;
    const suffix = view === "chat" ? "" : "/" + view;
    navigate(`#/c/${conversationId}${suffix}`);
  }, [conversationId, chatHidden]);

  useLayoutEffect(() => {
    if (chatHidden || !scroller.current || savedChatScrollTop.current === null) return;
    scroller.current.scrollTop = savedChatScrollTop.current;
    savedChatScrollTop.current = null;
  }, [chatHidden]);

  const dagModeRef = useRef(dagMode);
  dagModeRef.current = dagMode;
  const lastSeqRef = useRef(lastSeq);
  lastSeqRef.current = lastSeq;
  // The open side panel runs down past the composer, which keeps to the conversation's own column.
  const composerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!panelMode || !el) return;
    const measure = () => el.parentElement?.style.setProperty("--composer-h", `${el.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [panelMode, loading]);
  // Only messages that come in while the page is open move into place; history and reloads stay still.
  const settledSeq = useRef<number | null>(null);
  useEffect(() => {
    if (loading) return;
    if (settledSeq.current === null) {
      settledSeq.current = lastSeq;
      return;
    }
    const t = setTimeout(() => { settledSeq.current = lastSeq; }, 450);
    return () => clearTimeout(t);
  }, [lastSeq, loading]);
  const hasTransfersRef = useRef(false);

  useEffect(() => {
    if (dagMode) void loadTopology();
  }, [dagMode, loadTopology]);

  const hadOpenWorkRef = useRef(false);
  const topologyPrimedFor = useRef<string | null>(null);
  const loadWork = useCallback(async () => {
    const requestedAt = performance.now();
    const request = ++workListRequest.current;
    try {
      const items = (await api<{ items: WorkSummary[] }>("GET", `/api/conversations/${conversationId}/work-items`)).items;
      if (mountedRef.current) {
        onWorkLoaded(items, requestedAt, { conversationId });
        if (request === workListRequest.current) {
          setWorkListState("ready");
          if (items.some(item => item.dispatch && item.latest_result_message_id)) setResultRevision(n => n + 1);
        }
        const hasOpen = items.some((w) => isOpen(w.status));
        // Prime topology once per conversation (unlocks Hub entry when callable machines exist), then refresh only when dagMode is active or open status transitions.
        if (dagModeRef.current || topologyPrimedFor.current !== conversationId || hasOpen !== hadOpenWorkRef.current) {
          topologyPrimedFor.current = conversationId;
          void loadTopology();
        }
        hadOpenWorkRef.current = hasOpen;
      }
    } catch (e) {
      if (mountedRef.current && request === workListRequest.current) setWorkListState({ error: (e as Error).message });
    }
  }, [conversationId, onWorkLoaded, loadTopology]);
  useEffect(() => {
    if (!workSubmission) return;
    let active = true;
    workSubmission.result.then(outcome => {
      if (!active) return;
      setWorkSubmission(null);
      if (!outcome || getStorageUserId() !== workSubmission.user) return;
      if ("error" in outcome) {
        setWorkDraft(cur => cur && cur.revision === workSubmission.revision ? { ...cur, awaitingReceipt: outcome.unknown } : cur);
        setCreateError(outcome.unknown ? outcome.error : tr("创建失败：{message}（内容已保留）", { message: outcome.error }));
        return;
      }
      if (!drafts.has(compKey) && !composingRef.current) {
        setTextState("");
        setComposerSize(composerSize(""));
        setMention(null);
      }
      memoryOnlyDraft.current = undefined;
      const newerDraft = readDraft<WorkDraft>(newWorkKey);
      setWorkDraft(newerDraft);
      if (creatingWork) {
        setCreatingWork(false);
        setWorkSel(outcome.id);
      }
      loadWork();
      onChanged();
    });
    return () => { active = false; };
  }, [workSubmission, compKey, newWorkKey, creatingWork, loadWork, onChanged]);

  // Declared file transfers: how many of the listed originals are actually stored here.
  const loadTransfers = useCallback(async () => {
    try {
      const rows = (await api<{ transfers: TransferSummary[] }>("GET", `/api/conversations/${conversationId}/transfers`)).transfers;
      hasTransfersRef.current = rows.length > 0;
      setTransfers(rows);
    } catch {
      hasTransfersRef.current = false;
      setTransfers([]);
    }
  }, [conversationId]);
  const hasWork = work.length > 0;
  const hasLiveWork = work.some(w => phaseOf(w) === "running" || phaseOf(w) === "waiting_claim");
  useEffect(() => {
    if (!hasWork) return;
    let last = Date.now();
    const t = setInterval(() => {
      if (document.hidden) return;
      // Active conversations recover missed notifications sooner. Idle history
      // keeps its relaxed cadence and hidden tabs don't poll.
      const gap = hasLiveWork ? (isSseLive() ? 15000 : 5000) : (isSseLive() ? 45000 : 15000);
      if (Date.now() - last >= gap - 400) {
        last = Date.now();
        loadWork();
      }
    }, 5000);
    return () => clearInterval(t);
  }, [hasWork, hasLiveWork, loadWork]);

  const [attempt, setAttempt] = useState(0); // 重试 after a failed first load
  const [messagesError, setMessagesError] = useState("");
  const { markSeen, showNotice, dismissResults } = useContinueTasks();
  const openedChat = useRef(false);
  // Keep the visibility timer running while unrelated messages arrive.
  const pendingMentionSeqs = useMemo(() => spaceRole ? messages
    .filter(m => m.mention_pending && (!target?.seq || target.seq === m.seq))
    .map(m => m.seq).join(",") : "", [spaceRole, messages, target?.seq]);
  const acknowledging = useRef(new Set<string>());
  useEffect(() => {
    const root = scroller.current;
    if (!root || !routeVisible || chatHidden || loading || messagesError || selecting || lightbox ||
        (panelMode && inspectorOverlaysStream()) || !spaceRole || projectArchived || conv?.archived) return;
    if (!pendingMentionSeqs) return;
    const targets = pendingMentionSeqs.split(",").flatMap(seq => {
      const node = document.getElementById(`msg-${seq}`);
      return node?.dataset.msgId && root.contains(node) ? [node] : [];
    });
    if (!targets.length) return;
    let stopped = false;
    let retries = 0;
    let retry: number | undefined;
    const recheck = () => {
      clearTimeout(retry);
      retry = undefined;
      stop();
      stop = observeResults(root, targets, acknowledge);
    };
    function acknowledge(node: HTMLElement) {
      const id = node.dataset.msgId!;
      if (acknowledging.current.has(id)) return;
      acknowledging.current.add(id);
      api("POST", `/api/messages/${id}/mention-seen`, undefined, { timeoutMs: 10000 }).then(() => {
        setMessages(cur => cur.map(m => m.id === id ? { ...m, mention_pending: false } : m));
        if (!isSseLive()) onChanged();
      }).catch(e => {
        if (stopped || retry !== undefined || retries >= 3) return;
        if (e instanceof ApiError && e.status > 0 && e.status < 500 && e.status !== 429) return;
        // Retry only after the same message passes the visibility check again.
        retry = window.setTimeout(recheck, Math.max(1000 * 2 ** retries++, (e.retryAfter || 0) * 1000));
      }).finally(() => acknowledging.current.delete(id));
    }
    let stop = observeResults(root, targets, acknowledge);
    window.addEventListener("online", recheck);
    return () => {
      stopped = true;
      clearTimeout(retry);
      window.removeEventListener("online", recheck);
      stop();
    };
  }, [routeVisible, chatHidden, loading, messagesError, selecting, lightbox, panelMode, spaceRole, projectArchived,
    conv?.archived, pendingMentionSeqs, onChanged]);
  // A result read in chat counts just like opening that version in the inspector.
  // Folded branches, offscreen history and background tabs keep their own receipts.
  useEffect(() => {
    const root = scroller.current;
    if (!root || !routeVisible || chatHidden || loading || messagesError || selecting ||
        lightbox || panelMode || workListState !== "ready" || conv?.archived || projectArchived) return;
    const unread = new Map<string, WorkSummary>();
    for (const w of work) {
      if (w.phase?.new_result && w.latest_result_message_id) unread.set(w.latest_result_message_id, w);
    }
    if (!unread.size && openedChat.current) return;
    const visit = () => {
      if (document.hidden || openedChat.current) return;
      openedChat.current = true;
      dismissResults(work);
    };
    visit();
    document.addEventListener("visibilitychange", visit);
    const targets: HTMLElement[] = [];
    if (unread.size) {
      for (const m of messages) {
        if (m.work?.kind !== "result" || unread.get(m.id)?.work_item_id !== m.work.work_item_id) continue;
        const node = document.getElementById(`msg-${m.seq}`);
        if (node?.dataset.msgId === m.id && root.contains(node)) targets.push(node);
      }
    }
    const stop = targets.length ? observeResults(root, targets, node => {
      const item = unread.get(node.dataset.msgId!);
      if (item) markSeen(item);
    }) : undefined;
    return () => {
      document.removeEventListener("visibilitychange", visit);
      stop?.();
    };
  }, [routeVisible, chatHidden, loading, messagesError, selecting, lightbox, panelMode, workListState,
    conv?.archived, projectArchived, work, messages, expandedDispatches, locatedDispatch, markSeen, dismissResults]);
  useEffect(() => {
    if (loading || messagesError) return;
    putRecentConv(conversationId, { conv, messages, hasMore, pins });
  }, [conversationId, conv, messages, hasMore, pins, loading, messagesError]);
  useEffect(() => {
    let cancelled = false;
    // Just created from 新建会话: start typing right away.
    if (takeComposerFocus()) requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus({ preventScroll: true }));
    const warm = attempt === 0 ? getRecentConv(conversationId) : undefined;
    setLoading(true);
    setMessagesError("");
    setScrolledUp(false);
    setReadTo(warm?.messages.length ? warm.messages[warm.messages.length - 1].seq : 0);
    reloadConv();
    loadPins();
    loadWork();
    setTransfers([]);
    loadTransfers();
    // A warm snapshot is only a first paint. Reconcile the latest page as well: edits,
    // deletions and revoked access do not produce a new message sequence number.
    api<{ items: Message[]; has_more: boolean }>("GET", `/api/conversations/${conversationId}/messages?limit=${PAGE}`)
      .then((r) => {
        if (cancelled) return;
        scrollMode.current = "bottom";
        setMessages(r.items);
        // A restored draft may refer to a message changed while this tab was closed.
        // Reconcile the covered page only. Older sources still belong to paged history.
        const selected = getComposerState(conversationId, compKey).quoted;
        if (selected.length && !pendingSends.has(compKey)) {
          const current = new Map(r.items.map(m => [m.id, m]));
          const first = r.has_more ? r.items[0]?.seq ?? Infinity : 0;
          const fresh = selected.flatMap(m => {
            const row = current.get(m.id);
            return row ? [{ ...row, selectedFile: m.selectedFile }] : (m.seq < first || m.selectedFile ? [m] : []);
          });
          if (fresh.length < selected.length) notify(tr("已移除被删除的引用"), "info");
          updateComposerState(conversationId, { quoted: fresh }, compKey);
        }
        setReadTo(r.items.length ? r.items[r.items.length - 1].seq : 0);
        setHasMore(r.has_more);
      })
      .catch((e) => {
        if (cancelled) return;
        recentConvCache.delete(recentConvKey(conversationId));
        setMessages([]);
        setMessagesError((e as Error).message);
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [conversationId, compKey, reloadConv, loadPins, loadWork, loadTransfers, attempt, merge]);

  // Poll for messages that arrive from elsewhere (e.g. IM ingestion, a Recorder agent). New messages
  // also refresh the header counts and the sidebar. A hidden tab does not poll; it catches up as soon
  // as it is shown again.
  useEffect(() => {
    if (loading || messagesError) return; // a failed first load: 重试 loads the latest page, not this
    let checkInFlight = false;
    let checkPending = false;
    let stopped = false;
    // A local send receipt or a single-message edit may arrive out of order.
    // Only chronological pages can advance the incremental read cursor.
    let fetchedThrough = lastSeqRef.current;
    const check = async (refreshWorkOnMessages = true, fromEvent = false) => {
      if (checkInFlight) {
        checkPending = true;
        return;
      }
      checkInFlight = true;
      try {
        const headerRequest = convReq.current;
        type Counts = Pick<Conversation, "last_seq" | "message_count" | "attachment_count" | "attachment_bytes" | "updated_at" | "last_message_at">;
        const r = await api<{ items: Message[]; has_more: boolean; counts?: Counts }>("GET", `/api/conversations/${conversationId}/messages?after_seq=${fetchedThrough}&limit=100`);
        if (stopped) return;
        if (r.items.length) {
          const through = r.items[r.items.length - 1].seq;
          if (through <= fetchedThrough) return;
          fetchedThrough = through;
          if (r.has_more) checkPending = true;
          if (through <= lastSeqRef.current) {
            const visible = new Set(messagesRef.current.map(m => m.id));
            if (r.items.every(m => visible.has(m.id))) return;
          }
          const el = scroller.current;
          if (el && el.clientHeight > 0 && atBottom(el)) scrollMode.current = "bottom";
          merge(r.items);
          const counts = r.counts;
          if (counts && counts.last_seq >= through && headerRequest === convReq.current) {
            // Leave descriptions and local header changes alone. A full request
            // started since this read (e.g. after a deletion) takes precedence.
            setConv(c => c && c.last_seq <= counts.last_seq && c.updated_at <= counts.updated_at
              ? { ...c, ...counts } : c);
          } else if (!counts || counts.last_seq < through) {
            reloadConv();
          }
          if (refreshWorkOnMessages && r.items.some((m) => m.work)) loadWork();
          // The sidebar subscribes to the same event. A second refresh here
          // would fetch both the conversation list and the work queue again.
          if (!fromEvent) onChanged();
          if (r.items.some((m) => m.attachments.length)) {
            setFilesVersion((v) => v + 1);
            if (hasTransfersRef.current) loadTransfers();
          }
        }
      } catch {
        /* ignore transient polling errors */
      } finally {
        checkInFlight = false;
        if (checkPending && !stopped) {
          checkPending = false;
          void check();
        }
      }
    };
    let lastPoll = Date.now();
    const t = setInterval(() => {
      if (document.hidden) return;
      const gap = isSseLive() ? 30000 : 5000;
      if (Date.now() - lastPoll >= gap - 400) {
        lastPoll = Date.now();
        check();
      }
    }, 5000);
    let sseTimer: ReturnType<typeof setTimeout> | undefined;
    let nextBatchAt = 0;
    let needCheck = false;
    let needWork = false;
    let needConv = false;
    let needReview = false;
    const unsub = subscribeEvents((ev) => {
      if (ev.conversation_id && ev.conversation_id !== conversationId) return;
      if (ev.kind === "message" && (ev.action === "summarized" || ev.action === "edited" || ev.action === "correction") && typeof ev.seq === "number") {
        const seq = ev.seq;
        api<{ items: Message[] }>("GET", `/api/conversations/${conversationId}/messages?after_seq=${Math.max(0, seq - 1)}&limit=1`)
          .then((r) => {
            if (!stopped && r.items[0]?.seq === seq) refreshLoaded(r.items[0]);
          })
          .catch(() => {});
      }
      if (ev.kind === "message" && ev.action === "deleted" && typeof ev.seq === "number") {
        const delSeq = ev.seq;
        updateLoadedSource(delSeq);
        loadPins();
        if (ev.work_item_id) needWork = true;
      }
      if (ev.kind === "message") {
        needCheck = true;
        if (ev.action === "edited" || ev.action === "deleted") {
          needReview = true;
          needConv = true;
        }
      } else if (ev.kind === "work") {
        needWork = true;
        // These events change the task record without appending a message.
        if (ev.action !== "progress" && ev.action !== "claimed" && ev.action !== "trace") needCheck = true;
      } else if (ev.kind === "conversation") {
        needConv = true;
      }
      // Show the first message promptly. During a burst keep the deadline
      // fixed and limit follow-up reads to four batches per second.
      if (sseTimer !== undefined || !(needCheck || needWork || needConv)) return;
      sseTimer = setTimeout(() => {
        sseTimer = undefined;
        nextBatchAt = performance.now() + 250;
        const doCheck = needCheck;
        const doWork = needWork;
        const doConv = needConv;
        needCheck = false;
        needWork = false;
        needConv = false;
        if (doCheck) {
          lastPoll = Date.now();
          void check(true, true);
        }
        if (doWork) loadWork();
        else if (needReview) setResultRevision(n => n + 1);
        needReview = false;
        if (doConv) reloadConv();
      }, Math.max(ev.kind === "work" ? 0 : 60, nextBatchAt - performance.now()));
    });
    const onVisible = () => {
      if (document.hidden) return;
      lastPoll = Date.now();
      // Work can change without a message (for example, an executor loses access).
      // Do not wait for the global list or a fallback poll when returning to this tab.
      void loadWork();
      void check(false);
      reloadConv(); // counts can also change without new messages (e.g. a file deleted elsewhere)
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      stopped = true;
      clearInterval(t);
      unsub();
      clearTimeout(sseTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [conversationId, loading, messagesError, merge, reloadConv, onChanged, loadWork, loadTransfers, updateLoadedSource, refreshLoaded]);

  useLayoutEffect(() => {
    function finishScroll() {
      if (!saveFrame.current) return;
      cancelAnimationFrame(saveFrame.current);
      saveFrame.current = 0;
      savePosition();
    }
    window.addEventListener("pagehide", finishScroll, true);
    return () => {
      window.removeEventListener("pagehide", finishScroll, true);
      finishScroll(); // leaving within a frame of the last scroll must not lose the position
    };
  }, [compKey]);

  function savePosition() {
    const el = scroller.current;
    if (!el?.clientHeight || !positionReady.current || !messagesRef.current.length) return;
    passage.current = null;
    if (atBottom(el)) {
      reading.remember({ atBottom: true });
      return;
    }
    const top = el.getBoundingClientRect().top;
    for (const m of messagesRef.current) {
      const node = document.getElementById(`msg-${m.seq}`);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (r.bottom > top + 1) {
        passage.current = { node, offset: r.top - top, scrollTop: el.scrollTop };
        reading.remember({ atBottom: false, seq: m.seq, messageId: m.id, offset: r.top - top });
        return;
      }
    }
  }

  function scrollToBottom() {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight; // the scroll handler updates the pill and the position
  }

  // Put the remembered message back at the same distance from the top of the stream.
  function applyRestore() {
    const want = pendingRestore.current;
    const el = scroller.current;
    const first = want && (dispatches.get(want.seq)?.records[0] ?? results.groups.get(want.seq)?.[0]);
    const node = want && (document.getElementById(`msg-${want.seq}`) ||
      (first && document.getElementById(`msg-${first.seq}`)));
    // A hidden stream has no layout. Keep the anchor until the conversation is visible.
    if (!want || !el?.clientHeight || !node || getComputedStyle(el).overflowY === "visible") return false;
    pendingRestore.current = null;
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - want.offset;
    return true;
  }

  useLayoutEffect(() => {
    if (!routeVisible || chatHidden || !messages.length) return;
    const el = scroller.current;
    if (!el) return;
    let deferred = true;
    const restore = () => {
      // WebKit can execute the module before the stylesheet arrives. An unstyled
      // block grows with its contents, so scrolling it would consume the pending position.
      if (!el.clientHeight || getComputedStyle(el).overflowY === "visible") return;
      deferred = false;
      if (applyRestore()) {
        scrollMode.current = null;
        return;
      }
      const mode = scrollMode.current;
      if (!mode) return;
      if (mode === "bottom") {
        el.scrollTop = el.scrollHeight;
        setScrolledUp(false);
        setReadTo(lastSeq);
      } else el.scrollTop = mode.prevTop + (el.scrollHeight - mode.prevHeight);
      scrollMode.current = null;
    };
    restore();
    // The task strip and the composer can resize after the first scroll. Follow the
    // bottom only if the reader was there before the viewport changed.
    // The conversation intro can also arrive after the messages, changing only
    // the content height. Compare against the previous scroll limit in both cases.
    const limit = () => el.clientHeight ? el.scrollHeight - el.clientHeight : null;
    let previousLimit = limit();
    const observer = new ResizeObserver(() => {
      const pinned = previousLimit !== null && previousLimit - el.scrollTop <= 4;
      // A request queued before setMessages belongs to the next React commit.
      // An old observer must not consume it against the previous DOM.
      if (deferred) restore();
      else if (el.clientHeight && !pendingRestore.current && !scrollMode.current) {
        const saved = passage.current;
        if (pinned) el.scrollTop = el.scrollHeight;
        else if (saved && saved.node.isConnected && Math.abs(el.scrollTop - saved.scrollTop) < 1) {
          // Media above the reader may finish loading after the append. Skip
          // correction if the browser already anchored it or the user moved.
          const delta = saved.node.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset;
          if (Math.abs(delta) > 0.5) el.scrollTop += delta;
        }
      }
      previousLimit = limit();
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [messages, routeVisible, chatHidden]);

  async function loadOlder() {
    if (!hasMore || loadingOlder || !messages.length) return;
    setLoadingOlder(true);
    const el = scroller.current;
    try {
      const r = await api<{ items: Message[]; has_more: boolean }>(
        "GET",
        `/api/conversations/${conversationId}/messages?before_seq=${messages[0].seq}&limit=${PAGE}`,
      );
      if (el) scrollMode.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
      merge(r.items);
      setHasMore(r.has_more);
    } finally {
      setLoadingOlder(false);
    }
  }

  // Load older history until message #seq (or the place where it would be) is present.
  async function loadBackTo(seq: number): Promise<Message[]> {
    let loaded = messagesRef.current;
    let more = hasMoreRef.current;
    let oldest = loaded.length ? loaded[0].seq : lastSeq + 1;
    if (!more || oldest <= seq) return loaded;
    setLoadingOlder(true);
    setLocatingSeq(seq);
    try {
      const older: Message[] = [];
      for (let i = 0; i < 60 && more && oldest > seq; i++) {
        const r = await api<{ items: Message[]; has_more: boolean }>(
          "GET",
          `/api/conversations/${conversationId}/messages?before_seq=${oldest}&limit=500`,
        );
        if (!r.items.length) break;
        older.unshift(...r.items);
        oldest = r.items[0].seq;
        more = r.has_more;
      }
      scrollMode.current = null; // keep the viewport; the caller scrolls to the target
      merge(older);
      setHasMore(more);
      loaded = [...older, ...loaded];
      return loaded;
    } finally {
      setLoadingOlder(false);
      setLocatingSeq((cur) => (cur === seq ? null : cur));
    }
  }

  // Jump to a message (from the file drawer or a pin), loading older history until it is present.
  const [quoteReturn, setQuoteReturn] = useState<{seq: number; offset: number} | null>(null);
  const [draftReturn, setDraftReturn] = useState<{
    anchor: ReturnType<typeof readerAnchor>;
    top: number;
    revision?: string;
    start: number;
    end: number;
    direction: HTMLTextAreaElement["selectionDirection"];
  } | null>(null);
  const locateVersion = useRef(0);
  useEffect(() => {
    if (!quoted.length || reply || !routeVisible) setDraftReturn(null);
  }, [quoted.length, reply, routeVisible]);

  function jumpFromDraft(seq: number, attachmentId?: string) {
    const input = composerInput.current;
    const stream = scroller.current;
    if (!input || !stream) return;
    // Following several sources is one detour. Return to the original reading
    // position, even if more history was prepended while inspecting them.
    if (!draftReturn) {
      setDraftReturn({
        anchor: readerAnchor(), top: stream.scrollTop, revision: drafts.get(compKey)?.revision,
        start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
      });
    }
    setQuoteReturn(null);
    void locate(seq, attachmentId);
  }

  function restorePosition(anchor: ReturnType<typeof readerAnchor>) {
    if (anchor === "bottom") {
      scrollToBottom();
      return true;
    }
    pendingRestore.current = anchor;
    if (applyRestore()) return true;
    pendingRestore.current = null;
    return false;
  }

  function returnToDraft() {
    const input = composerInput.current;
    const stream = scroller.current;
    if (!draftReturn || !input || !stream || reply) return;
    ++locateVersion.current;
    setDraftReturn(null);
    setHighlight(null);
    setHighlightAtt(null);
    setLocateError(null);
    input.focus({ preventScroll: true });
    if (drafts.get(compKey)?.revision === draftReturn.revision) {
      input.setSelectionRange(draftReturn.start, draftReturn.end, draftReturn.direction);
    }
    if (!restorePosition(draftReturn.anchor)) stream.scrollTop = draftReturn.top;
  }

  function jumpToSource(from: number, seq: number) {
    const node = document.getElementById(`msg-${from}`);
    const root = scroller.current;
    if (node && root) setQuoteReturn({ seq: from, offset: node.getBoundingClientRect().top - root.getBoundingClientRect().top });
    void locate(seq);
  }
  function returnToQuote() {
    if (!quoteReturn) return;
    setQuoteReturn(null);
    setHighlight(null);
    setHighlightAtt(null);
    if (!restorePosition(quoteReturn)) {
      void locate(quoteReturn.seq);
    } else {
      document.getElementById(`msg-${quoteReturn.seq}`)?.focus({ preventScroll: true });
    }
  }

  async function locate(seq: number, attachmentId?: string, opts?: { skipIfVisible?: boolean }) {
    const version = ++locateVersion.current;
    const source = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setLocateError(null);
    let loaded = messagesRef.current;
    if (!loaded.some((m) => m.seq === seq)) {
      try {
        loaded = await loadBackTo(seq);
        if (locateVersion.current !== version) return;
      } catch (e) {
        if (locateVersion.current !== version) return;
        setLocateError({ text: tr("无法加载该消息：{message}", { message: (e as Error).message }), source });
        return;
      }
    }
    const found = loaded.find((m) => m.seq === seq);
    if (!found) {
      setLocateError({ text: tr("没有找到消息 #{seq}", { seq }), source });
      return;
    }
    if (attachmentId && !found.attachments.some((a) => a.id === attachmentId)) {
      setLocateError({ text: tr("消息 #{seq} 中的这个附件已被删除", { seq }), source });
    }
    if (chatHidden) switchView("chat");
    if (panelMode && inspectorOverlaysStream()) {
      focusLocatedMessage.current = seq;
      setPanelMode(null);
    }
    if (opts?.skipIfVisible && !chatHidden && !(panelMode && inspectorOverlaysStream())) {
      const el = document.getElementById(`msg-${seq}`);
      const sc = scroller.current;
      if (el && sc) {
        const er = el.getBoundingClientRect();
        const sr = sc.getBoundingClientRect();
        if (er.bottom > sr.top + 32 && er.top < sr.bottom - 32) return;
      }
    }
    setLocateRequest(n => n + 1);
    setHighlight(seq);
    setHighlightAtt(attachmentId ?? null);
  }

  useLayoutEffect(() => {
    if (panelMode || chatHidden || highlight === null || focusLocatedMessage.current !== highlight) return;
    document.getElementById(`msg-${highlight}`)?.focus({ preventScroll: true });
    focusLocatedMessage.current = null;
  }, [panelMode, chatHidden, highlight]);

  useEffect(() => {
    if (highlight === null || chatHidden) return;
    const el = (highlightAtt && document.getElementById(`att-${highlightAtt}`)) || document.getElementById(`msg-${highlight}`);
    el?.scrollIntoView({ block: "center" });
    const t = setTimeout(() => {
      setHighlight(null);
      setHighlightAtt(null);
    }, 2500);
    return () => clearTimeout(t);
  }, [locateRequest, highlight, highlightAtt, messages, chatHidden]);

  // A deep link (#/c/<id>/m/<seq>[/a/<att>] or …/description), e.g. from a search result: once the
  // latest page is loaded, locate it like the file drawer does.
  const targetKey = target ? JSON.stringify(target) : "";
  const handledTarget = useRef(target?.work ? targetKey : "");
  const scrollTarget = !!target && (!!target.seq || !!target.description);
  useEffect(() => {
    if (!target) {
      handledTarget.current = "";
      return;
    }
    if ((loading && !target.work) || handledTarget.current === targetKey) return;
    handledTarget.current = targetKey;
    if (target.topology || target.boards) return;
    if (target.answer) {
      if (!readOnly && conv && !conv.archived && !loadError) {
        void beginReply(target.answer.workId, target.answer.questionId, "list");
      }
      return;
    }
    if (target.files) {
      openPanel("files", filesBtn.current ?? undefined);
      return;
    }
    if (target.work) {
      // Opens the panel only; the reading position is restored as usual.
      setCreatingWork(false);
      setWorkSel(target.work);
      openPanel("work");
      return;
    }
    positionReady.current = true; // an explicit target wins over the remembered position
    if (target.description) setContextFocus((n) => n + 1);
    else if (target.seq) locate(target.seq, target.attachmentId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, targetKey]);

  // A task can now be ready before the chat. Defer only the scroll, not
  // opening the verified reply editor. Discard the jump on a change of context.
  const [workJump, setWorkJump] = useState<{ task: string; seq: number; question?: string } | null>(null);
  useEffect(() => {
    if (!workJump) return;
    const relevant = workJump.question
      ? reply?.workId === workJump.task && reply.questionId === workJump.question &&
        (!panelMode || (panelMode === "work" && workSel === workJump.task && !inspectorOverlaysStream()))
      : panelMode === "work" && workSel === workJump.task;
    if (relevant && routeVisible && !chatHidden) {
      if (loading) return;
      if (messagesError) setLocateError({ text: messagesError, source: null });
      else {
        positionReady.current = true;
        void locate(workJump.seq, undefined, { skipIfVisible: !!workJump.question });
      }
    }
    setWorkJump(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workJump, panelMode, workSel, loading, messagesError, routeVisible, chatHidden, reply?.workId, reply?.questionId]);

  // Without a target: return to the remembered passage, loading older history if new messages
  // pushed it out of the latest page. A message that no longer exists is replaced by the nearest
  // surviving one (the next newer, else the closest older).
  useEffect(() => {
    if (loading || messagesError || scrollTarget || positionReady.current) return;
    const saved = reading.restore();
    if (!saved || saved.atBottom) {
      positionReady.current = true;
      return;
    }
    let cancelled = false;
    (async () => {
      let loaded = messagesRef.current;
      try {
        loaded = await loadBackTo(saved.seq);
      } catch {
        /* show what is loaded */
      }
      if (cancelled) return;
      const anchor =
        loaded.find((m) => m.id === saved.messageId) ?? loaded.find((m) => m.seq >= saved.seq) ?? [...loaded].reverse().find((m) => m.seq < saved.seq);
      if (anchor) {
        pendingRestore.current = { seq: anchor.seq, offset: anchor.id === saved.messageId ? saved.offset : 0 };
        applyRestore(); // already rendered; otherwise the layout effect applies it after the merge
      }
      positionReady.current = true;
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);

  async function togglePin(m: Message) {
    try {
      const updated = await api<Message>("PUT", `/api/messages/${m.id}/pin`, { pinned: !m.pinned });
      refreshLoaded(updated);
      loadPins();
    } catch (e) {
      notify(tr("{v}失败：{message}", { v: m.pinned ? tr("取消置顶") : tr("置顶"), message: (e as Error).message }));
    }
  }

  // ------------------------------------------------------------ editing and deleting messages
  // Where the reader is, so an edit or deletion does not move the passage being read: the first
  // visible message (other than `skip`) and its distance from the top of the stream.
  function readerAnchor(skip?: Message): { seq: number; offset: number } | "bottom" | null {
    const el = scroller.current;
    if (!el) return null;
    if (atBottom(el)) return "bottom";
    const top = el.getBoundingClientRect().top;
    let gapTop: number | null = null; // the deleted message was the first visible one
    for (const m of messagesRef.current) {
      const node = document.getElementById(`msg-${m.seq}`);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (r.bottom <= top + 1) continue;
      if (skip && m.id === skip.id) {
        gapTop = r.top - top;
        continue;
      }
      return { seq: m.seq, offset: gapTop ?? r.top - top };
    }
    return null;
  }

  function keepReader(anchor: ReturnType<typeof readerAnchor>) {
    if (anchor === "bottom") scrollMode.current = "bottom";
    else if (anchor) pendingRestore.current = anchor;
  }

  async function saveText(m: Message, newText: string, baseRevision: number) {
    const updated = await api<Message>("PATCH", `/api/messages/${m.id}`, {
      text: newText, base_revision: baseRevision, check_correction: false,
    });
    const el = scroller.current;
    const node = document.getElementById(`msg-${m.seq}`);
    // The edited message keeps its place; what follows it moves if its height changed.
    if (el && node) pendingRestore.current = { seq: m.seq, offset: node.getBoundingClientRect().top - el.getBoundingClientRect().top };
    refreshLoaded(updated);
    setResultRevision(n => n + 1);
    if (updated.pinned) loadPins();
    forgetSearchResults();
  }

  function adoptCurrent(current: Message) {
    refreshLoaded(current);
    setResultRevision(n => n + 1);
    if (current.pinned) loadPins();
  }

  async function requestSummary(m: Message) {
    try {
      const updated = await api<Message>("POST", `/api/messages/${m.id}/summarize`);
      refreshLoaded(updated);
      notify(tr("已通知管家总结这条消息"), "info");
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409 && err.data?.code === "steward_out_of_scope") {
        const title = String(err.data.conversation_title || conv?.title || tr("当前会话"));
        confirmDialog({
          title: tr("纳入管家范围并总结？"),
          confirmLabel: tr("纳入并总结"),
          busyLabel: tr("提交中…"),
          body: <p>{tr("「{title}」尚未纳入管家范围。是否将其加入管家范围并立即通知管家总结这条消息？", { title })}</p>,
          action: async () => {
            const updated = await api<Message>("POST", `/api/messages/${m.id}/summarize?include_conversation=true`);
            refreshLoaded(updated);
            notify(tr("已纳入管家范围并通知总结"), "info");
          },
        });
        return;
      }
      notify(err.message);
    }
  }

  async function clearSummary(m: Message) {
    try {
      const updated = await api<Message>("DELETE", `/api/messages/${m.id}/summary`);
      refreshLoaded(updated);
    } catch (e) {
      notify((e as Error).message);
    }
  }

  async function deleteMessage(m: Message) {
    try {
      await api("DELETE", `/api/messages/${m.id}`);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e; // already deleted elsewhere: same result
    }
    keepReader(readerAnchor(m));
    updateLoadedSource(m.seq);
    setResultRevision(n => n + 1);
    setLightbox((cur) => (cur && m.attachments.some((a) => a.id === cur.id) ? null : cur));
    setHighlight((h) => (h === m.seq ? null : h));
    if (m.attachments.length) setFilesVersion((v) => v + 1);
    if (m.pinned) loadPins();
    forgetSearchResults();
    reloadConv();
    onChanged();
  }

  // ------------------------------------------------------------ uploads
  function uploadIssue(file: File) {
    const max = config?.max_upload_bytes ?? Infinity;
    if (file.size > max) return tr("超过单文件上限 {v}", { v: formatBytes(max) });
    if (file.size === 0 && isLocalVideoFile(file)) return tr("视频内容为空，请重新选择原片。");
    return null;
  }

  function startUpload(item: PendingUpload, migrateLegacy = false) {
    const mapKey = compKey;
    const updateUpload = (fn: (cur: PendingUpload[]) => PendingUpload[]) => updatePending(item.conversationId, fn, mapKey);
    let lastProgressAt = 0;
    const handle = uploadFile(
      item.conversationId,
      item.file,
      (loaded) => {
        // Avoid storming React re-renders while iOS 9-key Pinyin IME is composing in <textarea>.
        if (composingRef.current) return;
        const now = performance.now();
        if (loaded < item.file.size && now - lastProgressAt < 250) return;
        lastProgressAt = now;
        updateUpload((cur) => cur.map((p) => (p.key === item.key ? { ...p, loaded } : p)));
      },
      config?.upload_chunk_bytes,
      { key: item.key, migrateLegacy },
    );
    updateUpload((cur) => cur.map((p) => (p.key === item.key ? { ...p, status: "uploading", loaded: 0, error: undefined, handle } : p)));
    handle.promise
      .then((attachment) => updateUpload((cur) => cur.map((p) => (p.key === item.key ? { ...p, status: "done", loaded: p.file.size, attachment, handle: undefined } : p))))
      .catch((e: ApiError) =>
        updateUpload((cur) => cur.map((p) => (p.key === item.key ? { ...p, status: "error", error: e.message, handle: undefined } : p))),
      );
  }

  function addFiles(files: File[], deduplicatePaste = false, reselect?: string) {
    const now = Date.now();
    const user = getStorageUserId();
    const space = getActiveSpaceId();
    const previous = pending;
    // Re-selecting after a reload resumes one unfinished entry in this draft.
    // A second selection must never discard all other same-name placeholders.
    const replaced = new Set<string>();
    const legacy = new Set<string>();
    const items: PendingUpload[] = files.map(file => {
      const matches = previous.filter(p => p.restored && p.status === "error" && !replaced.has(p.key) &&
        p.file.name === file.name && p.file.size === file.size &&
        (p.file.lastModified === -1 || p.file.lastModified === file.lastModified));
      const resume = reselect ? matches.find(p => p.key === reselect) : matches.length === 1 ? matches[0] : undefined;
      if (resume) {
        replaced.add(resume.key);
        if (resume.file.lastModified === -1 && !answer && matches.length === 1) legacy.add(resume.key);
      }
      return { key: resume?.key ?? uuid(), answer, conversationId, file, status: "uploading", loaded: 0, addedAt: now };
    });
    updatePending(conversationId, cur => [...cur.filter(p => !replaced.has(p.key)), ...items]);
    for (const [index, it] of items.entries()) {
      const issue = uploadIssue(it.file);
      if (issue) {
        updatePending(conversationId, (cur) =>
          cur.map((p) => (p.key === it.key ? { ...p, status: "error", error: issue } : p)),
        );
      } else {
        const candidates = deduplicatePaste && isLocalImageFile(it.file)
          ? [...previous, ...items.slice(0, index)].filter(p => !p.restored && p.status !== "error" && p.addedAt !== undefined && now - p.addedAt < 4000 && p.file.size === it.file.size && p.file.type === it.file.type)
          : [];
        if (!candidates.length) startUpload(it, legacy.has(it.key));
        else void (async () => {
          for (const candidate of candidates) {
            const same = await sameFileContent(it.file, candidate.file);
            if (getStorageUserId() !== user) return;
            const current = pendingStore.get(compKey) ?? [];
            if (!current.some(p => p.key === it.key)) return; // Removed while checking.
            if (same && current.some(p => p.key === candidate.key && p.status !== "error")) {
              updatePending(conversationId, cur => cur.filter(p => p.key !== it.key), compKey);
              notify(tr("图片已在待发送列表中"), "info");
              return;
            }
          }
          if (getStorageUserId() !== user || !pendingStore.get(compKey)?.some(p => p.key === it.key)) return;
          if (getActiveSpaceId() !== space) {
            updatePending(conversationId, cur => cur.map(p => p.key === it.key ? { ...p, status: "error", error: tr("已暂停") } : p), compKey);
            return; // Never start an upload using a different space's request context.
          }
          startUpload(it, legacy.has(it.key));
        })();
      }
    }
    requestAnimationFrame(() => {
      composerExtrasRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  async function removePending(p: PendingUpload) {
    p.handle?.cancel();
    forgetPendingUpload(p.conversationId, p.key);
    updatePending(p.conversationId, (cur) => cur.filter((x) => x.key !== p.key));
    if (p.attachment) api("DELETE", `/api/uploads/${p.attachment.id}`).catch(() => {});
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(new File([f], pastedName(f), { type: f.type }));
      }
    }
    if (files.length) {
      e.preventDefault();
      addFiles(files, true);
    }
  }

  // File drops anywhere on the panel (stream, composer, header). Text and link drags are
  // left to the browser so they still work in the textarea.
  function onDragOver(e: DragEvent) {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = readOnly || conv?.archived ? "none" : "copy";
    if (!dragActive) setDragActive(true);
  }

  function onDragLeave(e: DragEvent) {
    const to = e.relatedTarget as Node | null;
    if (!to || !panel.current?.contains(to)) setDragActive(false);
  }

  function onDrop(e: DragEvent) {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    setDragActive(false);
    if (readOnly) return;
    // Read the File objects now: the DataTransfer is emptied once this handler returns.
    const { files, skipped } = filesFromDrop(e.dataTransfer);
    if (conv?.archived) {
      setDropNotice(tr("会话已归档，取消归档后才能添加附件"));
      return;
    }
    setDropNotice(
      skipped > 0
        ? tr("有 {skipped} 项无法读取（不支持文件夹），请直接拖入文件", { skipped })
        : files.length === 0
          ? tr("没有读取到拖入的文件，请重试或使用 📎 选择文件")
          : "",
    );
    if (files.length) addFiles(files);
  }

  // The window-level guard in App only runs after this panel; hide the overlay when a drag
  // ends anywhere (Esc, drop outside the window).
  useEffect(() => {
    const clear = () => setDragActive(false);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, []);

  // --------------------------------------------------------------- send
  const uploading = pending.some((p) => p.status === "uploading");
  const failed = pending.some((p) => p.status === "error");
  const ready = pending.filter((p) => p.status === "done");
  // An answer or quick-assigned task needs words (files go with them); an ordinary message needs words or a file.
  const canSend = !readOnly && !sending && !uploading && !failed && (text.trim().length > 0 || (ready.length > 0 && !reply && !quickAssign)) && !conv?.archived;

  // A review is a choice for this one personal reply, not a sticky draft preference.
  const reviewSource = !getActiveSpaceId() && conv?.can_check_correction && !conv.archived && !readOnly &&
    !reply && !quickAssign && !notifyTokens.length && quoted.length === 1 && !quoted[0].forward &&
    quoted[0].text.trim() && !quoted[0].selectedFile ? quoted[0].id : null;
  const [reviewFor, setReviewFor] = useState<string | null>(null);
  const reviewTooLong = !!reviewSource && exceedsReviewLimit(text);
  const reviewUnavailable = reviewTooLong || (ready.length > 0 && !text.trim());
  useEffect(() => {
    if (reviewFor && (reviewUnavailable || reviewFor !== reviewSource)) setReviewFor(null);
  }, [reviewSource, reviewUnavailable, reviewFor]);

  const continuingTask = effectiveAssignMode === "continue" && linkedWork;
  const newAccess = quickAssign && !getActiveSpaceId() && !quickAssign.has_access;
  const actionLabel = reply ? tr("回答") : quickAssign
    ? newAccess ? continuingTask && !sameLinkedExecutor ? tr("授权并改派") : tr("授权并派单")
      : !continuingTask ? tr("派单") : !sameLinkedExecutor ? tr("改派")
      : ["pending", "in_progress"].includes(continuingTask.status) ? tr("补充") : tr("继续")
    : notifyTokens.length || notifyMembers.length ? tr("发送") : "";
  const actionName = reply ? tr("发送回答") : quickAssign && !continuingTask && !newAccess
    ? tr("创建并派发任务") : actionLabel || tr("发送");

  const standaloneUrl = canSend && !quickAssign && !reply && !notifyTokens.length && !notifyMembers.length && !ready.length
    && /^https?:\/\/[^\s]+$/i.test(text.trim()) ? text.trim() : "";
  const clipUrl = quoted.length ? "" : standaloneUrl;
  const clipDraft = drafts.get(compKey);
  const board = boardLink(standaloneUrl);
  const [previousSend] = useComposerField(conversationId, "retry");
  const messagePath = `/api/conversations/${conversationId}/messages`;
  const retryMessage = !reply && !quickAssign && !readOnly && !conv?.archived && previousSend?.path === messagePath &&
    previousSend.draftRevision !== undefined ? previousSend : null;
  const retryBoard = board && boardMessage(String(previousSend?.body.text ?? ""));

  // Reconcile only the submitted draft and entries. Edits remain possible while the server replies.
  function clearSubmitted(sent: ComposerSend) {
    const sameSpace = sent.mapKey === compKey;
    const recipients = sent.request.body.mention_user_ids as number[] | undefined;
    if (sameSpace && recipients) setNotifyMembers(cur => cur.filter(u => !recipients.includes(u.user_id)));
    const notified = sent.request.body.mention_token_ids as string[] | undefined;
    if (sameSpace && notified) setNotifyTokens(cur => cur.filter(id => !notified.includes(id)));
    const sameReply = sameSpace && reply?.questionId === sent.reply?.questionId && (!sent.reply || replyRevision.current === sent.replyRevision);
    const sameText = !composingRef.current && drafts.get(sent.mapKey) === sent.draft &&
      (sent.request.draftRevision === undefined || sent.request.draftRevision === (sent.draft?.revision ?? null));
    const sameExecutor = !sameSpace || quickAssign === sent.executor;
    if (sameText) {
      const canWriteText = (readDraftEntry(`message:${conversationId}`, sent.draftPrefix)?.revision ?? null) === (sent.draft?.revision ?? null);
      if (sameSpace && sameReply && sameExecutor) {
        setText(sent.reply ? setAside ?? "" : "", canWriteText);
        if (sent.reply) {
          setSetAsideState(null);
          if ((readDraftEntry(`aside:${conversationId}`, sent.draftPrefix)?.revision ?? null) === sent.asideRevision) {
            writeDraft(`aside:${conversationId}`, null, undefined, sent.draftPrefix);
          }
        }
        setMention(null);
      } else {
        drafts.delete(sent.mapKey);
        if (canWriteText) writeDraft(`message:${conversationId}`, null, undefined, sent.draftPrefix);
      }
    }
    if (sent.uploads.size) updatePending(conversationId, (cur) => cur.filter((p) => !sent.uploads.has(p.key)), sent.mapKey);
    if (sameSpace && !sent.reply && sent.quotes.length) setQuoted((cur) => cur.filter((m) => !sent.quotes.includes(m)));
    if (!sent.reply && sameSpace && sameExecutor && quoteWorkMode === sent.workMode) {
      if (sent.executor) setQuickAssign(null);
      setQuoteWorkMode("auto");
    }
    if (sent.reply) {
      if (sameReply) {
        setReplyState(null);
        if ((readDraftEntry(`reply:${conversationId}`, sent.draftPrefix)?.revision ?? null) === sent.replyRevision) {
          writeDraft(`reply:${conversationId}`, null, undefined, sent.draftPrefix);
        }
        setReplyIssue(null);
        const ids = new Set(sent.materials.map((m) => m.id));
        if (ids.size) setWorkAttach((cur) => cur.filter((m) => !ids.has(m.id)));
      }
      const key = `task:${sent.reply.workId}`;
      if (sent.taskDraft && readDraftEntry(key, sent.draftPrefix)?.revision === sent.taskDraft) {
        writeDraft(key, null, undefined, sent.draftPrefix);
      }
    }
    updateComposerState(conversationId, { retry: null, sendError: "" }, sent.mapKey, sent.composerPref);
    if (sent.recovering || performance.now() - sent.startedAt >= 650) setSavedReceipt(Date.now());
  }

  // If the conversation is re-opened while sending, its current editor receives the acknowledgement.
  useLayoutEffect(() => {
    if (submission) submission.acknowledge = () => clearSubmitted(submission);
  });

  function captureSend(retry: ComposerRequest, recovering: boolean): ComposerSend {
    const taskDraft = reply ? readDraftEntry<{ text: string }>(`task:${reply.workId}`) : null;
    const sent: ComposerSend = {
      startedAt: performance.now(), recovering,
      mapKey: compKey, draftPrefix: scopedPrefix("convault.draft."), composerPref: composerPrefix(),
      request: retry, draft: drafts.get(compKey), submittedText: text, uploads: new Set(ready.map((p) => p.key)), quotes: quoted,
      replyRevision: replyRevision.current, asideRevision: asideRevision.current,
      materials: workAttach, reply, executor: quickAssign, workMode: quoteWorkMode,
      taskDraft: taskDraft?.value.text === text ? taskDraft.revision : null,
      acknowledge: () => clearSubmitted(sent),
    };
    // A retry must never consume a new draft, quote or attachment added after the original send.
    if (recovering && retry.path === messagePath) {
      sent.submittedText = String(retry.body.text ?? "");
      const ids = retry.body.attachment_ids as string[];
      sent.uploads = new Set(ready.filter(p => ids.includes(p.attachment!.id)).map(p => p.key));
      const sources = new Set([retry.body.reply_to_message_id, ...(retry.body.reference_message_ids as string[] ?? [])]);
      sent.quotes = quoted.filter(m => sources.has(m.id));
    }
    return sent;
  }

  // A message arriving through normal history or live catch-up is also a receipt.
  // Match the request ID and author, never the text. A newer draft keeps its revision.
  useEffect(() => {
    if (sending || !retryMessage || pendingSends.has(compKey) ||
        getComposerState(conversationId, compKey).retry !== retryMessage) return;
    if (messages.some(m => m.client_message_id === retryMessage.key && m.conversation_id === conversationId &&
        m.source.kind === "web" && (!getActiveSpaceId() || m.source.author_user_id === currentUserId))) {
      clearSubmitted(captureSend(retryMessage, true));
    }
  }, [sending, retryMessage, messages, compKey, conversationId, currentUserId]);

  function startSend(path: string, body: Record<string, unknown>, signature = JSON.stringify([path, body]), handoff?: AssignmentHandoff): ComposerSend | null {
    if (pendingSends.has(compKey)) return null;
    let retry = getComposerState(conversationId, compKey).retry;
    const recovering = retry?.signature === signature;
    if (retry?.signature !== signature || (handoff && !retry.handoff)) {
      // A pre-upgrade retry may have only the original input key. Retain that
      // key when the user explicitly confirms the missing handoff.
      retry = retry?.signature === signature
        ? { ...retry, handoff }
        : { signature, key: uuid(), path, body, handoff,
            draftRevision: path === messagePath ? drafts.get(compKey)?.revision ?? null : undefined };
      updateComposerState(conversationId, { retry }, compKey);
    }
    const sent = captureSend(retry, recovering);
    pendingSends.set(compKey, sent);
    ++locateVersion.current;
    setDraftReturn(null);
    setQuoteReturn(null);
    if (retry.draftRevision === undefined || retry.draftRevision === (sent.draft?.revision ?? null)) {
      setTextState("");
      setComposerSize(composerSize(""));
    }
    scrollMode.current = "bottom";
    composerListeners.forEach((l) => l());
    setSendError("");
    setDropNotice("");
    requestAnimationFrame(() => scrollToBottom());
    return sent;
  }

  function restoreFailedSend(sent: ComposerSend) {
    if (!textRef.current && sent.submittedText && !composingRef.current && drafts.get(sent.mapKey) === sent.draft &&
        (sent.request.draftRevision === undefined || sent.request.draftRevision === (sent.draft?.revision ?? null))) {
      setTextState(sent.submittedText);
      setComposerSize(composerSize(sent.submittedText));
    }
  }

  function endSend(sent: ComposerSend) {
    if (pendingSends.get(sent.mapKey) !== sent) return;
    pendingSends.delete(sent.mapKey);
    composerListeners.forEach((l) => l());
  }

  function onComposerChange(val: string, caret: number | null) {
    setText(val);
    answerWhileTyping(val);
    const pos = caret ?? val.length;
    const before = val.slice(0, pos);
    // Chinese prose often has no spaces. Don't open the menu inside an email address.
    const m = /(^|[\s\p{Script=Han}，。！？、：；])([@＠][^\s@＠]*)$/u.exec(before);
    // @ in a reply that only typing began means a new assignment: give the text back to the composer.
    const released = !!m && canMakeMessage;
    if (released) makeMessage();
    if (readOnly || (reply && !released) || conv?.archived) {
      if (mention) setMention(null);
      return;
    }
    if (m) {
      const start = m.index + m[1].length;
      setMention({ start, end: pos, query: m[2].slice(1) });
      resetMentionIndex();
      const tab = mention ? mentionTab : notifyTokens.length ? "notify" : "assign";
      setMentionTab(tab);
      if (tab === "notify") ensureReadableAgents();
      else ensureExecutors();
    } else if (mention) {
      setMention(null);
    }
  }

  function consumeMention() {
    if (!mention || mention.end === mention.start) return text;
    const before = text.slice(0, mention.start);
    const after = text.slice(mention.end);
    const joined = before ? before + after : after.trimStart();
    setText(joined);
    return joined;
  }

  function toggleNotify(id: string) {
    if (!mention) return;
    if (mention.end > mention.start) {
      consumeMention();
      setMention({ ...mention, end: mention.start });
    }
    const current = getComposerState(conversationId).notifyTokens;
    if (current.length >= 20 && !current.includes(id)) return;
    updateComposerState(conversationId, {
      quickAssign: null, quoteWorkMode: "auto",
      notifyTokens: current.includes(id) ? current.filter(t => t !== id) : [...current, id],
    });
  }

  function pickMention(ex: Executor) {
    if (notifyMembers.length) {
      notify(tr("如需派单，请先移除成员提醒。"), "info");
      return;
    }
    consumeMention();
    updateComposerState(conversationId, { notifyTokens: [], quickAssign: { ...ex }, quoteWorkMode: "auto" });
    setMention(null);
    resetMentionIndex();
    requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
  }

  async function send(messageText = text) {
    if (!canSend) return;
    ++replyRequest.current;
    if (reply) return sendAnswer(reply);
    if (quickAssign) {
      if (!conv) return;
      if (newAccess && conv?.private && !(continuingTask && !sameLinkedExecutor && continuingTask.status === "in_progress")) {
        const ok = await confirmDialog({ title: actionLabel, body: dispatchScope([quickAssign], true),
          confirmLabel: actionLabel, danger: true });
        if (!ok || !mountedRef.current || compKey !== composerMapKey(conversationId) ||
            getComposerState(conversationId).quickAssign !== quickAssign || textRef.current !== text) return;
      }
      return sendQuickAssign(quickAssign);
    }
    return postMessage({ text: messageText, attachment_ids: ready.map((p) => p.attachment!.id),
      reply_to_message_id: quoted[0]?.id ?? null, mention_token_ids: notifyTokens,
      ...(quoted.length > 0 && { check_correction: !!reviewSource && reviewFor === reviewSource && !reviewUnavailable }),
      ...(quoted.length > 1 && { reference_message_ids: quoted.slice(1).map(m => m.id) }),
      ...(notifyMembers.length > 0 && { mention_user_ids: notifyMembers.map(u => u.user_id) }) });
  }

  async function postMessage(body: Record<string, unknown>) {
    const sent = startSend(messagePath, body);
    if (!sent) return;
    try {
      const msg = await api<Message>("POST", messagePath, { ...sent.request.body, client_message_id: sent.request.key }, { timeoutMs: 20000 });
      if (!msg?.id || msg.conversation_id !== conversationId || !Number.isSafeInteger(msg.seq) ||
          (msg.client_message_id && msg.client_message_id !== sent.request.key)) {
        throw new ApiError(200, tr("尚未收到消息回执"));
      }
      if (pendingSends.get(sent.mapKey) !== sent) return;
      sent.acknowledge();
      if (!mountedRef.current || sent.mapKey !== composerMapKey(conversationId)) return;
      scrollMode.current = "bottom";
      merge([msg]);
      if (sent.request.body.check_correction && !msg.correction_check) {
        notify(tr("消息已发送。没有可核对的关联稿件，或管家暂不可用。"), "info");
      }
      if (msg.attachments?.length) setFilesVersion((v) => v + 1);
      reloadConv();
      onMessagePosted();
    } catch (e) {
      if (pendingSends.get(sent.mapKey) !== sent) return;
      restoreFailedSend(sent);
      updateComposerState(conversationId, receiptUnknown(e)
        ? { sendError: tr("尚未收到消息回执") }
        : { retry: null, sendError: tr("发送失败：{message}（内容已保留，可重试）", { message: (e as Error).message }) },
        sent.mapKey, sent.composerPref);
    } finally {
      endSend(sent);
    }
  }

  /** @智能体 quick-assign (supports batch quoted messages + auto create vs continue based on target bot). */
  async function sendQuickAssign(target: Executor, handoffMode: "ask" | "graceful" | "force" = "ask") {
    const noticeSignal = dispatchNotice.current?.signal;
    const instructions = text.trim();
    if (!instructions) return;
    const continuing = effectiveAssignMode === "continue" && linkedWork !== null;
    const signature = JSON.stringify(["assign", target.token_id, instructions, quoteWorkMode,
      quoted.map(m => m.selectedFile ?? m.id), ready.map(p => p.attachment!.id)]);
    const previous = getComposerState(conversationId).retry;
    const retry = previous?.signature === signature ? previous : null;
    const retryInput = retry?.path.endsWith("/inputs");
    if ((retryInput && (!continuing || retry?.path !== `/api/work-items/${linkedWork?.work_item_id}/inputs`)) ||
        (retry?.handoff && (linkedWork?.work_item_id !== retry.handoff.workId || target.token_id !== retry.handoff.to))) {
      setSendError(tr("任务状态已变化，请打开任务核对执行者。"));
      return;
    }
    if (
      continuing &&
      linkedWork &&
      handoffMode === "ask" && (!retry || (retryInput && !retry.handoff)) &&
      linkedWork.status === "in_progress" &&
      linkedWork.executor?.token_id !== target.token_id
    ) {
      confirmDialog({
        title: tr("改派正在执行的任务？"),
        confirmLabel: newAccess ? tr("授权并改派") : tr("通知交接并改派"),
        busyLabel: tr("改派中…"),
        body: (
          <p>
            {tr("任务「{title}」当前正由「{from}」执行。将通知当前设备保存 Git 坐标并收尾，释放后自动唤醒「{to}」（2 分钟未响应则自动接管）。", {
              title: linkedWork.title,
              from: linkedWork.executor?.name ?? tr("执行者"),
              to: target.name,
            })}
            {newAccess && dispatchScope([target], !!conv?.private)}
          </p>
        ),
        action: () => sendQuickAssign(target, "graceful"),
      });
      return;
    }
    const unlockedBrief = quoted.find((m) => m.requirement_brief && m.requirement_brief.status !== "locked");
    if (unlockedBrief) {
      notify(tr("所选要求单尚未确认锁定，请先完成确认后再派单"));
      return;
    }
    const reqEvidenceEntries = quoted
      .filter((m) => m.requirement_brief?.status === "locked" && m.requirement_brief.evidence)
      .map((m) => [m.id, m.requirement_brief!.evidence!] as const);
    const reqEvidence = reqEvidenceEntries.length > 0 ? Object.fromEntries(reqEvidenceEntries) : undefined;
    const firstLine = instructions.split(/\r?\n/).find((l) => l.trim())?.trim() || instructions;
    const cleaned = firstLine.replace(/^[#*\-\s]+/, "").trim() || firstLine;
    const title = cleaned.length > 80 ? `${cleaned.slice(0, 77)}…` : cleaned;
    const materialIds = quoted.map((m) => m.selectedFile ?? m.id);
    const attachmentIds = ready.map((p) => p.attachment!.id);
    const needPrivateGrant = Boolean(conv?.private && !target.has_access);
    let path = `/api/conversations/${conversationId}/work-items`;
    const materials = {
      material_ids: materialIds,
      attachment_ids: attachmentIds,
      ...(reqEvidence ? { requirement_evidence: reqEvidence } : {}),
    };
    let body: Record<string, unknown> = { title, instructions, executor_token_id: target.token_id, grant_access: !!newAccess, ...(needPrivateGrant ? { grant_private: true } : {}), ...materials };
    const handoff = retry?.handoff ?? (continuing && linkedWork && handoffMode === "graceful"
      ? { workId: linkedWork.work_item_id, from: linkedWork.executor?.token_id, to: target.token_id, grantAccess: !!newAccess, grantPrivate: needPrivateGrant, inputSaved: false }
      : undefined);
    if (continuing && linkedWork) {
      const followUp = handoff || (linkedWork.executor?.token_id === target.token_id && ["pending", "in_progress"].includes(linkedWork.status));
      path = `/api/work-items/${linkedWork.work_item_id}/${followUp ? "inputs" : "continue"}`;
      body = followUp
        ? { kind: "follow_up", text: instructions, ...materials }
        : { text: instructions, executor_token_id: target.token_id, grant_access: !!newAccess, ...(needPrivateGrant ? { grant_private: true } : {}), ...materials };
    }
    const spaceId = getActiveSpaceId();
    const sent = startSend(path, body, signature, handoff);
    if (!sent) return;
    try {
      let res: { message?: Message } | undefined;
      if (!handoff?.inputSaved) {
        res = await api("POST", sent.request.path, { ...sent.request.body, client_message_id: sent.request.key }, { timeoutMs: 20000 });
        if (!res) throw new ApiError(200, tr("尚未收到消息回执"));
        if (pendingSends.get(sent.mapKey) !== sent) return;
        if (handoff) {
          handoff.inputSaved = true;
          updateComposerState(conversationId, { retry: sent.request }, sent.mapKey, sent.composerPref);
        }
      }
      const handoffState = handoff ? await finishHandoff(handoff, !!retry, spaceId) : null;
      if (pendingSends.get(sent.mapKey) !== sent) return;
      sent.acknowledge();
      if (!mountedRef.current || sent.mapKey !== composerMapKey(conversationId)) return;
      scrollMode.current = "bottom";
      if (res?.message) {
        merge([res.message]);
      } else {
        const fresh = await api<{ items: Message[] }>("GET", `/api/conversations/${conversationId}/messages?after_seq=${lastSeqRef.current}&limit=100`).catch(() => null);
        if (pendingSends.get(sent.mapKey) !== sent) return;
        if (fresh?.items.length) merge(fresh.items);
      }
      if (ready.length) setFilesVersion((v) => v + 1);
      if (needPrivateGrant) executorsLoadedFor.current = null;
      loadWork();
      reloadConv();
      onChanged();
      if (continuing && linkedWork) {
        notify(
          handoffState
            ? handoffState === "switched"
              ? tr("任务已改派给「{name}」", { name: target.name })
              : tr("已发送补充并通知原设备交接，随后自动切换给「{name}」", { name: target.name })
            : target.has_webhook
              ? tr("已继续任务「{title}」，正在唤醒「{name}」", { title: linkedWork.title, name: target.name })
              : tr("已继续任务「{title}」（交由「{name}」）", { title: linkedWork.title, name: target.name }),
          "info", noticeSignal,
        );
      } else {
        notify(
          target.has_webhook
            ? tr("已派单给「{name}」，等待领取。", { name: target.name })
            : tr("已派单给「{name}」", { name: target.name }),
          "info", noticeSignal,
        );
      }
    } catch (e) {
      if (pendingSends.get(sent.mapKey) !== sent) return;
      restoreFailedSend(sent);
      const sendError = handoff?.inputSaved
        ? tr("补充已保存，交接未确认：{message}（原样重试不会重复发送补充）", { message: (e as Error).message })
        : receiptUnknown(e) ? tr("尚未收到派单回执，原样重试不会重复派单。")
        : tr("派单失败：{message}（内容已保留，可重试）", { message: (e as Error).message });
      updateComposerState(conversationId, { sendError }, sent.mapKey, sent.composerPref);
    } finally {
      endSend(sent);
    }
  }

  /** The answer, bound to its question: one input message (with the picked sources and any files uploaded
   *  here), checked on the server against the question that is open right now. Kept on any failure. */
  async function sendAnswer(r: ReplyTarget) {
    const unlockedBrief = workAttach.find((m) => m.requirement_brief && m.requirement_brief.status !== "locked");
    if (unlockedBrief) {
      notify(tr("所选要求单尚未确认锁定，请先完成确认后再派单"));
      return;
    }
    const reqEvidenceEntries = workAttach
      .filter((m) => m.requirement_brief?.status === "locked" && m.requirement_brief.evidence)
      .map((m) => [m.id, m.requirement_brief!.evidence!] as const);
    const path = `/api/work-items/${r.workId}/inputs`;
    const body = {
      kind: "answer",
      text,
      question_id: r.questionId,
      material_ids: workAttach.map((m) => m.id),
      attachment_ids: ready.map((p) => p.attachment!.id),
      ...(reqEvidenceEntries.length > 0 ? { requirement_evidence: Object.fromEntries(reqEvidenceEntries) } : {}),
    };
    const sent = startSend(path, body);
    if (!sent) return;
    plainFor.current.add(r.questionId);
    setReplyIssue(null);
    try {
      const res = await api<{ message?: Message }>("POST", sent.request.path, { ...sent.request.body, client_message_id: sent.request.key }, { timeoutMs: 20000 });
      if (!res) throw new ApiError(200, tr("尚未收到消息回执"));
      if (pendingSends.get(sent.mapKey) !== sent) return;
      sent.acknowledge();
      if (!mountedRef.current || sent.mapKey !== composerMapKey(conversationId)) return;
      scrollMode.current = "bottom";
      if (res?.message) {
        merge([res.message]);
      } else {
        const fresh = await api<{ items: Message[] }>("GET", `/api/conversations/${conversationId}/messages?after_seq=${lastSeqRef.current}&limit=100`).catch(() => null);
        if (pendingSends.get(sent.mapKey) !== sent) return;
        if (fresh?.items.length) merge(fresh.items);
      }
      if (ready.length) setFilesVersion((v) => v + 1);
      loadWork();
      reloadConv();
      onChanged();
    } catch (e) {
      if (pendingSends.get(sent.mapKey) !== sent) return;
      restoreFailedSend(sent);
      const err = e as ApiError;
      if (err.status === 409 && err.data?.code) {
        setReplyIssue({ code: err.data.code, current: err.data.current_question ?? null });
      } else {
        setSendError(receiptUnknown(err) ? tr("尚未收到回答回执，原样重试不会重复提交。")
          : tr("回答没有送达：{message}（内容、问题和资料都已保留，可重试）", { message: err.message }));
      }
    } finally {
      endSend(sent);
    }
  }

  /** One of the question's ready answers, sent at once. Separate from the composer: whatever is being
   *  written there stays. The same tap retried after a lost receipt returns the answer already saved. */
  const optionKeys = useRef(new Map<string, string>());
  async function chooseOption(workId: string, questionId: string, label: string) {
    const tap = `${questionId}:${label}`;
    const key = optionKeys.current.get(tap) ?? uuid();
    optionKeys.current.set(tap, key);
    let res: { message?: Message };
    try {
      res = await api<{ message?: Message }>("POST", `/api/work-items/${workId}/inputs`,
        { kind: "answer", text: label, question_id: questionId, client_message_id: key }, { timeoutMs: 20000 });
      if (!res?.message) throw new ApiError(200, tr("尚未收到消息回执"));
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409 && err.data?.code && mountedRef.current) {
        loadWork();
        onChanged();
        throw new Error(err.data.code === "question_answered" ? tr("这个问题已经有人回答了。")
          : tr("这个问题已经关闭，请查看任务的最新状态。"));
      }
      throw new Error(receiptUnknown(err) ? tr("尚未收到回答回执，再点一次不会重复提交。")
        : tr("回答没有送达：{message}", { message: err.message }));
    }
    if (!mountedRef.current || res.message.conversation_id !== conversationId) return;
    if (reply?.questionId === questionId) {
      if (textRef.current.trim() || workAttach.length || pending.length) setReplyIssue({ code: "question_answered", current: null });
      else {
        ++replyRequest.current;
        setReply(null);
        setReplyIssue(null);
        if (setAside !== null) {
          setText(setAside);
          putAside(null);
        }
      }
    }
    scrollMode.current = "bottom";
    merge([res.message]);
    loadWork();
    reloadConv();
    onChanged();
  }

  // A late verification must not redirect a newer answer or resurrect a cancelled one.
  const replyRequest = useRef(0);
  async function beginReply(workId: string, questionId?: string, source: "chat" | "list" | "rebind" = "chat") {
    if (recording) { notify(tr("请先完成录音。")); return; }
    const request = ++replyRequest.current;
    if (sending) return;
    setSendError("");
    const current = () => mountedRef.current && request === replyRequest.current && !pendingSends.has(compKey);
    function bind(target: ReplyTarget) {
      if (!reply && textRef.current.trim()) {
        const input = composerInput.current;
        asideSelection.current = input && !setAside
          ? { start: input.selectionStart, end: input.selectionEnd, value: input.value } : null;
        putAside([setAside, textRef.current].filter(Boolean).join("\n\n"));
        setText("");
      }
      setReplyIssue(null);
      const earlier = readDraft<{ text: string; decision: boolean }>(`task:${workId}`);
      // A cancelled answer belongs to one question, even if the same task later asks another.
      const pausedKey = `answer:${target.workId}:${target.questionId}`;
      const paused = !reply ? readDraft<string>(pausedKey) : null;
      if (paused) {
        setText(paused);
        writeDraft(pausedKey, null);
      }
      const answer = reply ? textRef.current : paused ?? "";
      if (earlier?.text?.trim()) {
        if (!answer.trim() && !earlier.decision) {
          setText(earlier.text);
          writeDraft(`task:${workId}`, null);
        } else if (earlier.text.trim() !== answer.trim()) {
          setReplyIssue({ code: "earlier_draft", earlier: earlier.text, decision: earlier.decision });
        }
      }
      setMention(null);
      focusReplyInput.current = true;
      setReply(target);
      if (inspectorOverlaysStream()) setPanelMode(null);
      if (loading) setWorkJump({ task: target.workId, seq: target.seq, question: target.questionId });
      else void locate(target.seq, undefined, { skipIfVisible: true });
    }
    // Only the explicit action in the conflict notice may carry a draft to a
    // replacement question. A task shortcut without a question ID must verify it too.
    const rebind = source === "rebind" && reply?.workId === workId && questionId &&
      replyIssue?.code !== "earlier_draft" && replyIssue?.current?.message_id === questionId;
    if (source === "rebind" && !rebind) return;
    if (reply && !rebind && (textRef.current.trim() || workAttach.length || pending.length)) {
      questionId ??= reply.questionId;
      if (reply.workId !== workId || reply.questionId !== questionId) {
        notify(tr("请先发送或取消当前回答，再切换问题。"));
        return;
      }
    }
    const localWork = work.find(w => w.work_item_id === workId);
    const localMsg = [...messagesRef.current].reverse().find(m =>
      m.work?.work_item_id === workId && m.work.kind === "question" && (!questionId || m.id === questionId));
    // A list excerpt may be older than the messages or refer to a previous question.
    // Wait for the authoritative question before touching a draft or moving focus.
    const fast = source === "chat" && localMsg && localWork?.status === "waiting_for_user";
    if (fast) bind({
      workId, questionId: localMsg.id, seq: localMsg.seq, text: localMsg.text, title: localWork.title,
      name: localWork.executor?.name ?? localMsg.source.sender?.token_name ?? tr("执行者"),
    });
    const revision = replyRevision.current;
    const originalText = textRef.current;
    const originalHash = window.location.hash;
    const originalFocus = document.activeElement;
    let ov: WorkOverview;
    try {
      ov = await api<WorkOverview>("GET", `/api/work-items/${workId}`);
    } catch (e) {
      if (current() && !fast) setSendError(tr("无法打开这个问题：{message}", { message: (e as Error).message }));
      return;
    }
    if (!current() || replyRevision.current !== revision) return;
    if (source !== "chat" && (window.location.hash !== originalHash || originalText !== textRef.current ||
        ov.work_item.conversation_id !== conversationId || ov.work_item.work_item_id !== workId ||
        (document.activeElement !== originalFocus && document.activeElement !== document.body))) return;
    const q = ov.open_question;
    const expected = fast ? localMsg.id : questionId;
    if (!q || ov.work_item.status !== "waiting_for_user" || (expected && q.message_id !== expected)) {
      if (fast || rebind) setReplyIssue({
        code: q ? "question_superseded" : "not_waiting",
        current: q ? { message_id: q.message_id, seq: q.seq, text: q.text } : null,
      });
      else setSendError(q ? tr("这个问题已被新问题取代，请回复最新的问题 #{seq}。", { seq: q.seq }) : tr("这个任务现在没有在等回答。"));
      return;
    }
    if (!fast) bind({ workId, questionId: q.message_id, seq: q.seq, name: ov.work_item.executor?.name ?? tr("执行者"), text: q.text, title: ov.work_item.title });
  }

  useLayoutEffect(() => {
    // The hash transition can commit before the pending reply state. Only consume the
    // focus request when the target and its visible composer are both mounted.
    if (!reply) {
      const selection = asideSelection.current;
      asideSelection.current = null;
      const input = composerInput.current;
      if (selection && input && selection.value === input.value) input.setSelectionRange(selection.start, selection.end);
      return;
    }
    if (!focusReplyInput.current || chatHidden || !routeVisible || (panelMode && inspectorOverlaysStream())) return;
    const input = composerInput.current;
    input?.focus({ preventScroll: true });
    focusReplyInput.current = false;
    // WebKit can clear focus as history finishes restoring the chat.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body && input?.isConnected) input.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [reply, chatHidden, routeVisible, panelMode]);

  function applyEarlierDraft(how: "replace" | "append") {
    if (!reply || replyIssue?.code !== "earlier_draft") return;
    setText(how === "replace" ? replyIssue.earlier : `${text.trimEnd()}\n\n${replyIssue.earlier}`);
    writeDraft(`task:${reply.workId}`, null);
    setReplyIssue(null);
    composerInput.current?.focus();
  }

  // Only an explicit conversion may move answer text into an empty ordinary composer.
  // An answer typed without pressing 回复这个问题 used to go out as an ordinary message, and the task kept
  // waiting. In a personal space, writing right under the question answers it: the reply bar says so and
  // offers 改为普通消息. Anywhere else the composer says the message will not reach the task.
  const plainFor = useRef(new Set<string>()); // questions answered here, or whose reply was turned down
  const armedQuestion = useRef<string | null>(null); // the open question when the composer was last empty
  const [autoReply, setAutoReply] = useState<string | null>(null);
  function bindTyped(m: Message) {
    const task = work.find(w => w.work_item_id === m.work?.work_item_id);
    if (!task) return;
    ++replyRequest.current;
    setMention(null);
    setReplyIssue(null);
    setReply({ workId: task.work_item_id, questionId: m.id, seq: m.seq, text: m.text, title: task.title,
      name: task.executor?.name ?? m.source.sender?.token_name ?? tr("执行者") });
  }
  function answerWhileTyping(val: string) {
    const last = messages[messages.length - 1];
    if (reply || !openQuestion || last?.id !== openQuestion.id || armedQuestion.current !== last.id ||
        plainFor.current.has(last.id) || getActiveSpaceId() || !canConvertAnswer || sending ||
        !val.trim() || /^\s*[@＠]/.test(val)) return;
    setAutoReply(last.id);
    bindTyped(last);
  }

  const canConvertAnswer = !setAside && !quickAssign && !quoted.length && !notifyTokens.length &&
    !notifyMembers.length && !allUploads.length && !workAttach.length;

  const canMakeMessage = !!reply && autoReply === reply.questionId && canConvertAnswer && !replyIssue && !sending;
  function makeMessage() {
    if (!reply) return;
    plainFor.current.add(reply.questionId);
    ++replyRequest.current;
    setAutoReply(null);
    setReply(null);
    setSendError("");
    updateComposerState(conversationId, { retry: null });
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || composingRef.current || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Enter" && (e.shiftKey || (isPhone() && !e.ctrlKey && !e.metaKey && !(mention && keyboardMention.current)))) {
      if (mention) setMention(null);
      return;
    }
    if (mention) {
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
      const listLen = mentionTab === "assign" ? memberMatches.length + mentionMatches.length : notifyMatches.length;
      if (listLen > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          keyboardMention.current = true;
          setMentionIdx((i) => (i + 1) % listLen);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          keyboardMention.current = true;
          setMentionIdx((i) => (i - 1 + listLen) % listLen);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          if (mentionTab === "assign") {
            const index = Math.min(mentionIdx, listLen - 1);
            // Don't assign to a same-name agent while a member lookup is in flight.
            if (mentionSpace && membersFirst && !mention.agentsOnly && !members) return;
            const member = memberMatches[index - memberOffset];
            if (member) pickMember(member);
            else pickMention(mentionMatches[index - agentOffset]);
          } else {
            const target = notifyMatches[Math.min(mentionIdx, notifyMatches.length - 1)];
            if (target) {
              toggleNotify(target.id);
              setMention(null);
              resetMentionIndex();
            }
          }
          return;
        }
      } else if (e.key === "Enter" && !e.shiftKey) {
        // An open @query with zero matches must not accidentally submit a half-typed message.
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (e.key === "Backspace" && !text && quickAssign && !reply) {
      setQuickAssign(null);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!e.repeat) void send();
    }
  }

  // ------------------------------------------------------------ deletion
  function deleteAttachment(a: Pick<Attachment, "id" | "original_name" | "size_bytes">, viewer?: ViewerTarget) {
    if (deleting.has(a.id)) return;
    confirmDialog({
      title: tr("删除附件「{original_name}」？", { original_name: a.original_name }),
      danger: true,
      confirmLabel: tr("删除附件"),
      busyLabel: tr("删除中…"),
      body: (
        <>
          <p>{tr("{v} · 删除后无法恢复。", { v: formatBytes(a.size_bytes) })}</p>
          <p>{tr("同一消息里的文字和其他附件会保留；包含此文件的导出包将失效。")}</p>
        </>
      ),
      action: async () => {
        setDeleting((cur) => new Set(cur).add(a.id));
        try {
          const r = await api<{ message?: Message }>("DELETE", `/api/attachments/${a.id}`);
          void removeAttachmentFromLocal(a.id);
          if (r.message) refreshLoaded(r.message);
          setLightbox((cur) => (cur === viewer || cur?.id === a.id ? null : cur));
          setFilesVersion((v) => v + 1);
          if (r.message?.pinned) loadPins();
          reloadConv();
          onChanged();
        } catch (e) {
          throw new Error(tr("删除附件失败：{message}。附件未被删除。", { message: (e as Error).message }));
        } finally {
          setDeleting((cur) => {
            const next = new Set(cur);
            next.delete(a.id);
            return next;
          });
        }
      },
    });
  }

  function deleteConversation() {
    if (!conv || deletingConv) return;
    confirmDialog({
      title: tr("永久删除会话「{title}」？", { title: conv.title }),
      danger: true,
      confirmLabel: tr("永久删除"),
      busyLabel: tr("删除中…"),
      body: (
        <>
          <p>{tr("将删除 {message_count} 条消息和 {attachment_count} 个附件（{v}），无法恢复。该会话的导出包和暂存副本也会失效并被清理。", { message_count: conv.message_count, attachment_count: conv.attachment_count, v: formatBytes(conv.attachment_bytes) })}</p>
          <p className="muted">{tr("如只想隐藏，请改用“归档”。")}</p>
        </>
      ),
      action: async () => {
        setDeletingConv(true);
        try {
          await api("DELETE", `/api/conversations/${conversationId}`);
          void deleteLocalCacheByConversation(conversationId);
        } catch (e) {
          setDeletingConv(false);
          throw new Error(tr("删除会话失败：{message}。会话未被删除。", { message: (e as Error).message }));
        }
        allUploads.forEach((p) => p.handle?.abort());
        recentConvCache.delete(recentConvKey(conversationId));
        drafts.delete(compKey);
        writeDraft(`message:${conversationId}`, null);
        updatePending(conversationId, () => []);
        onDeleted(conversationId);
      },
    });
  }

  // ------------------------------------------------------------- header
  async function saveTitle() {
    try {
      showConv(await api<Conversation>("PATCH", `/api/conversations/${conversationId}`, { title: titleDraft }));
      setRenaming(false);
      onChanged();
    } catch (e) {
      notify(tr("重命名失败：{message}", { message: (e as Error).message }));
    }
  }

  function openContextEditor() {
    context.setOpen(true);
    setContextEdit((n) => n + 1);
  }

  async function setArchived(archived: boolean) {
    try {
      showConv(await api<Conversation>("PATCH", `/api/conversations/${conversationId}`, { archived }));
      onChanged();
    } catch (e) {
      notify(tr("{v}失败：{message}", { v: archived ? tr("归档") : tr("取消归档"), message: (e as Error).message }));
    }
  }

  // For handing the conversation to an agent (MCP tools take conversation_id). Success only once written.
  async function copyConversationId() {
    try {
      if (!navigator.clipboard) throw new Error("unavailable");
      await navigator.clipboard.writeText(conversationId);
    } catch {
      notify(tr("没能复制：浏览器不允许访问剪贴板。会话 ID：{conversationId}", { conversationId }));
      return;
    }
    notify(tr("已复制会话 ID：{conversationId}", { conversationId }), "info");
  }

  // 私密: agents reach it only through a grant made one by one. Marking it lists the agents granted it so
  // far, checked to be withdrawn as well; broad and legacy tokens lose it from their next request.
  async function togglePrivate() {
    if (!conv) return;
    const put = async (on: boolean, withdraw: string[] = []) => {
      const r = await api<Conversation & { withdrawn: string[] }>("PUT", `/api/conversations/${conversationId}/private`, { private: on, withdraw_token_ids: withdraw });
      showConv(r);
      onChanged();
    };
    if (conv.private) {
      await confirmDialog({
        title: tr("取消私密？"),
        body: <p>{tr("取消后，范围是「全部会话（私密的除外）」的令牌和旧版令牌，从下一次请求起又能访问这个会话。")}</p>,
        confirmLabel: tr("取消私密"),
        busyLabel: tr("保存中…"),
        action: () => put(false).catch((e) => Promise.reject(new Error(tr("未保存：{message}", { message: (e as Error).message })))),
      });
      return;
    }
    let granted: HandoffToken[];
    try {
      granted = (await api<{ tokens: HandoffToken[] }>("GET", `/api/conversations/${conversationId}/agent-access`)).tokens.filter((t) => t.active && t.via === "explicit");
    } catch (e) {
      notify(tr("没能读取智能体访问情况：{message}", { message: (e as Error).message }));
      return;
    }
    const withdraw = new Set(granted.map((t) => t.id));
    await confirmDialog({
      title: tr("把「{title}」设为私密？", { title: conv.title }),
      body: <PrivateChoices granted={granted} withdraw={withdraw} />,
      confirmLabel: tr("设为私密"),
      busyLabel: tr("保存中…"),
      action: async () => {
        await put(true, [...withdraw]).catch((e) => Promise.reject(new Error(tr("未保存：{message}", { message: (e as Error).message }))));
        const kept = granted.filter((t) => !withdraw.has(t.id)).map((t) => tr("「{name}」", { name: t.name }));
        notify(kept.length ? tr("已设为私密。仍可访问的智能体：{v}", { v: kept.join("") }) : tr("已设为私密。目前没有智能体能访问它。"), "info");
      },
    });
  }

  async function toggleArchive() {
    if (!conv) return;
    if (conv.archived) return setArchived(false);
    const ok = await confirmDialog({
      title: tr("归档会话「{title}」？", { title: conv.title }),
      body: <p>{tr("归档后将隐藏该会话的任务提醒，进行中的任务会继续执行。可在“已归档的会话”中查看和恢复。")}</p>,
      confirmLabel: tr("归档"),
    });
    if (ok) setArchived(true);
  }

  function openPanel(mode: PanelMode, opener?: HTMLElement) {
    setLocateError(null);
    panelFocusAfterClose.current = null;
    const source = opener ?? document.activeElement;
    panelOpener.current = source instanceof HTMLElement && source !== document.body ? source : null;
    setPanelMode(mode);
  }

  function togglePanel(mode: PanelMode, opener: HTMLElement) {
    if (panelMode === mode) closePanel();
    else openPanel(mode, opener);
  }

  function closePanel() {
    if (panelMode === "work" && creatingWork && !hasWorkDraft(workDraft)) showWorkList();
    if ((panelMode === "files" && window.location.hash === spaceHash(`#/c/${conversationId}/files`)) ||
        (panelMode === "work" && window.location.hash.startsWith(spaceHash(`#/c/${conversationId}/w/`)))) {
      window.history.replaceState(window.history.state, "", spaceHash(`#/c/${conversationId}`));
    }
    setLocateError(null);
    const headerButton = panelMode === "files" ? filesBtn.current : panelMode === "work" ? workBtn.current : exportBtn.current;
    panelFocusAfterClose.current = [panelOpener.current, headerButton, actionsBtn.current];
    setPanelMode(null);
  }

  useEffect(() => {
    if (!selecting || copying || forwarding || sharingSelected) return;
    const onEsc = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === "Escape" && !ev.defaultPrevented && !document.querySelector('[aria-modal="true"]')) {
        ev.preventDefault();
        ev.stopPropagation();
        setSelecting(null);
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [selecting, copying, forwarding, sharingSelected]);

  useLayoutEffect(() => {
    if (panelMode || !panelFocusAfterClose.current) return;
    // Restore as the inspector unmounts, before the user can focus the composer and start typing.
    const target = panelFocusAfterClose.current.find(el => el?.isConnected && el.getClientRects().length);
    panelFocusAfterClose.current = null;
    target?.focus({ preventScroll: true });
  }, [panelMode]);

  useEffect(() => {
    if (!panelMode || !routeVisible || lightbox || clipping || qrOpen || renaming || mention || selecting) return;
    const onPanelEsc = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing) return;
      if (document.querySelector('[aria-modal="true"]:not(.side-panel), .menu-layer')) return;
      ev.preventDefault();
      closePanel();
    };
    window.addEventListener("keydown", onPanelEsc);
    return () => window.removeEventListener("keydown", onPanelEsc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelMode, routeVisible, lightbox, clipping, qrOpen, renaming, mention, selecting]);

  const unread = readTo ? messages.filter((m) => m.seq > readTo).length : 0;

  function openWork(id: string, opener?: HTMLElement) {
    setCreatingWork(false);
    setWorkSel(id);
    openPanel("work", opener);
  }
  function dispatchFromTopology(tokenIds: string[]) {
    if (readOnly || !tokenIds.length) return;
    const base = { ...(latestWorkDraft() ?? emptyWorkDraft()), suggestTeam: false, grantPrivate: false, grantTokenIds: undefined };
    const next: WorkDraft =
      tokenIds.length >= 2
        ? { ...base, executor: "", executors: tokenIds.slice(0, 5), collaboration: base.collaboration ?? { automatic: true, branches: {}, summaryExecutor: '', summaryInstructions: '' } }
        : { ...base, executor: tokenIds[0] ?? "", executors: undefined, collaboration: undefined };
    editWorkDraft(next, base);
    setWorkSel(null);
    openPanel("work");
  }
  function addToWork(m: Message) {
    if (reply) {
      // Answering: the message becomes a source of the answer (shown in the reply bar), nothing else opens.
      setWorkAttach((cur) => (cur.some((x) => x.id === m.id) ? cur : [...cur, m]));
      return;
    }
    if (creatingWork) {
      const base = latestWorkDraft() ?? emptyWorkDraft();
      const material = toDraftMaterial(m);
      editWorkDraft(
        {
          ...base,
          title: base.title || material.excerpt.split("\n")[0].slice(0, 60),
          materials: base.materials.some((item) => item.id === m.id) ? base.materials : [...base.materials, material],
        },
        base,
      );
      openPanel("work");
      return;
    }
    const open = work.filter((w) => isOpen(w.status));
    setCreatingWork(false);
    setPanelMaterials((cur) => (cur.some((x) => x.id === m.id) ? cur : [...cur, m]));
    setWorkSel(open.length === 1 ? open[0].work_item_id : workSel);
    openPanel("work");
  }
  function createWorkFrom(m: Message) {
    setWorkSel(null);
    const draft = latestWorkDraft() ?? emptyWorkDraft();
    const material = toDraftMaterial(m);
    editWorkDraft({
      ...draft,
      title: draft.title || material.excerpt.split("\n")[0].slice(0, 60),
      materials: draft.materials.some(item => item.id === m.id) ? draft.materials : [...draft.materials, material],
    }, draft);
    openPanel("work");
  }
  // Open items, and finished ones with requirements still pending, stay visible in the strip.
  // Cancelled tasks never hang on the conversation strip, header badge, or topology switch.
  const activeOrDoneWork = work.filter((w) => w.status !== "cancelled");
  const openWorkItems = activeOrDoneWork.filter((w) => isOpen(w.status) || w.outstanding_inputs > 0);
  const runningWork = activeOrDoneWork.filter((w) => w.status === "in_progress" && phaseOf(w) === "running");
  // A dispatch card already says what its agents are doing. While selecting, the cards give way to messages.
  const onCards = new Set(selecting ? [] : [...dispatches.values()].flatMap(d => d.branches.map(w => w.work_item_id)));
  const liveBelow = runningWork.filter(w => !onCards.has(w.work_item_id));
  const compactProgress = compactTeam && liveBelow.some(w => w.parallel_group_id &&
    activeOrDoneWork.filter(s => s.parallel_group_id === w.parallel_group_id && s.executor).length >= 3);
  const hasTopologyEntry =
    dagMode ||
    openWorkItems.length > 0 ||
    (topology?.counts.callable_machines ?? 0) > 0 ||
    (topology?.counts.ungranted_executors ?? 0) > 0 ||
    activeOrDoneWork.some((w) => Boolean(w.parallel_group_id));
  const result = useCurrentResult(results.latest && !continuing.includes(results.latest.work_item_id) ? results.latest : undefined, resultRevision, readOnly || !!conv?.archived, () => {
    if (mountedRef.current) { void loadWork(); onChanged(); }
  });
  const workTitles = new Map(work.map((w) => [w.work_item_id, w.title]));
  const cues = useCues();
  // Keep the group together through the final delivery gesture, without reopening a finished task.
  const stripItems = openWorkItems.length ? openWorkItems : activeOrDoneWork.filter(w =>
    w.parallel_group_id && w.status === "completed" && cues.get(w.work_item_id)?.beat === "delivery");
  const archived = !!conv?.archived || projectArchived;
  const arrival = archived ? undefined : cues.get("msg:" + conversationId);
  const headerMotion = motionPreview?.target === conversationId
    ? { state: motionPreview.state, live: true, priority: 12 }
    : archived ? { state: "idle" as const, live: false, priority: 0 }
    : conversationMotion(work.filter(showNotice), cues, arrival);
  // Each loaded question: open (its task waits on it), answered (a later answer or requirement for the same
  // task), or superseded (a later question). Unknown otherwise: nothing is shown rather than a guess.
  const questionState = new Map<string, "open" | "answered" | "superseded" | "expired">();
  const answerTexts = new Map<string, string>();
  {
    const waiting = new Set(work.filter((w) => w.status === "waiting_for_user").map((w) => w.work_item_id));
    const cancelledIds = new Set(work.filter((w) => w.status === "cancelled").map((w) => w.work_item_id));
    const nowMs = Date.now();
    const later = new Map<string, "question" | "input">(); // walking backwards: what follows, per task
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const w = m.work;
      if (!w) continue;
      if (w.kind === "question") {
        const after = later.get(w.work_item_id);
        const expired = cancelledIds.has(w.work_item_id) && !!w.expires_at && Date.parse(w.expires_at) <= nowMs;
        const st = after === "question" ? "superseded" : after === "input" ? "answered" : waiting.has(w.work_item_id) ? "open" : expired ? "expired" : undefined;
        if (st) questionState.set(m.id, st);
        later.set(w.work_item_id, "question");
      } else if (w.kind === "answer" || w.kind === "follow_up" || w.kind === "decision") {
        if (w.answers_question_id) answerTexts.set(w.answers_question_id, m.text);
        later.set(w.work_item_id, "input");
      }
    }
  }
  const openQuestion = readOnly || conv?.archived ? undefined
    : [...messages].reverse().find(m => questionState.get(m.id) === "open");
  useEffect(() => {
    if (!text) armedQuestion.current = openQuestion?.id ?? null;
  }, [text, openQuestion?.id]);
  useEffect(() => {
    if (!reply || workListState !== "ready") return;
    const target = work.find((w) => w.work_item_id === reply.workId);
    if (!target || target.status !== "cancelled") return;
    if (!text.trim() && !workAttach.length && !pending.length) {
      setReply(null);
      setReplyIssue(null);
      updateComposerState(conversationId, { retry: null });
      if (setAside !== null) {
        setText(setAside);
        putAside(null);
      }
    } else if (!replyIssue || replyIssue.code === "earlier_draft") {
      setReplyIssue({ code: "not_waiting", current: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [work, workListState, reply?.workId]);

  if (loadError && !conv) return (
    <div className="empty-main">
      <p role="alert">{tr("无法加载会话：{loadError}", { loadError })}</p>
      <a className="btn" href={spaceHash("#/")}>{tr("返回会话列表")}</a>
    </div>
  );

  const locateAlert = locateError && (
    <div className="inline-alert" role="alert">
      <Icon name="alert" size={16} />
      <span>{locateError.text}</span>
      <button className="icon-btn" onClick={e => {
        const pane = e.currentTarget.closest<HTMLElement>(".side-panel");
        const source = locateError.source;
        setLocateError(null);
        if (source?.isConnected && source !== document.body && source.getClientRects().length && (!pane || pane.contains(source))) source.focus();
        else (pane ?? actionsBtn.current)?.focus({ preventScroll: true });
      }} aria-label={tr("关闭提示")}>
        <Icon name="close" size={14} />
      </button>
    </div>
  );
  const locateInPanel = phone && (panelMode === "files" || panelMode === "work");
  let lastDate = "";
  return (
    <TeamLooks.Provider value={looks}>
    <div
      className="conversation"
      data-phone-conversation={routeVisible ? conversationId : undefined}
      ref={panel}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header className="conv-header">
        <a
          className="mobile-back icon-btn" data-phone-part="chat-back"
          href={chatHidden ? spaceHash(`#/c/${conversationId}`) : spaceHash("#/")}
          aria-label={chatHidden ? tr("返回对话") : tr("返回会话列表")}
          onClick={(e) => {
            if (chatHidden) {
              e.preventDefault();
              switchView("chat");
            }
          }}
        >
          <Icon name="back" size={20} />
        </a>
        <SlidingGroup className="conv-view-switch" label={tr("会话视图")} selected={boardMode ? 1 : dagMode ? 2 : 0}>
          <button
            type="button"
            className={!chatHidden ? "active" : ""}
            aria-pressed={!chatHidden}
            onClick={() => switchView("chat")}
          >
            {tr("对话")}
          </button>
          <button
            type="button"
            className={boardMode ? "active" : ""}
            aria-pressed={boardMode}
            onClick={() => switchView("boards")}
          >
            <Icon name="board" size={14} />
            <span>{tr("白板")}</span>
          </button>
          {hasTopologyEntry && (
            <button
              type="button"
              className={dagMode ? "active" : ""}
              aria-pressed={dagMode}
              onClick={() => switchView("dag")}
              title={tr("机器与任务执行拓扑图")}
            >
              <Icon name="flow" size={14} />
              <span>{tr("拓扑")}</span>
              {(topology?.counts.executing_machines ?? 0) > 0 && (
                <span className="view-switch-count">{topology!.counts.executing_machines}</span>
              )}
            </button>
          )}
        </SlidingGroup>
        {renaming && !readOnly ? (
          <form
            className="rename"
            onSubmit={(e) => {
              e.preventDefault();
              saveTitle();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                setRenaming(false);
              }
            }}
          >
            <input autoFocus value={titleDraft} maxLength={300} onChange={(e) => setTitleDraft(e.target.value)} aria-label={tr("会话名称")} />
            <button className="btn primary small" disabled={!titleDraft.trim()}>{tr("保存")}</button>
            <button type="button" className="btn small" onClick={() => setRenaming(false)}>{tr("取消")}</button>
          </form>
        ) : (
          <div className="title-wrap">
            <h2>
              {/* The title is also the 会话说明 toggle: a real button, so it works from the keyboard too. */}
              <button
                type="button"
                className="conv-title-pill"
                aria-expanded={context.open}
                title={
                  conv
                    ? tr("{title} · {message_count} 条消息 · {attachment_count} 个附件 · {v}{v2}", { title: conv.title, message_count: conv.message_count, attachment_count: conv.attachment_count, v: formatBytes(conv.attachment_bytes), v2: conv.archived ? tr(" · 已归档") : "" })
                    : undefined
                }
                onClick={() => context.setOpen((v) => !v)}
              >
                <ConversationAvatar id={conversationId} members={avatarMembers} suggestion={summary?.suggestedFinish}
                  size={28} {...headerMotion} priority={headerMotion.priority + 4} />
                <span className="conv-title-text">{conv?.title ?? "…"}</span>
                {conv?.private && !spaceRole && (
                  <span className="private-mark" title={tr("私密：只有单独授权的智能体能访问")}>
                    <Icon name="lock" size={14} />
                    <span className="sr-only">{tr("私密")}</span>
                  </span>
                )}
                {conv?.archived && <span className="pill">{tr("已归档")}</span>}
                <Icon name="chevronDown" size={13} className="muted" />
              </button>
            </h2>
            {conv && (
              <span className="muted small header-counts">{tr("{message_count} 条消息 · {attachment_count} 个附件 · {v} {v2}", { message_count: conv.message_count, attachment_count: conv.attachment_count, v: formatBytes(conv.attachment_bytes), v2: conv.archived ? tr(" · 已归档") : "" })}</span>
            )}
            {!phone && transfers.map((t) => (
              <span key={t.transfer_id} className={`transfer-line${t.complete ? " done" : ""}`} title={t.label}>
                {transferLine(t)}
              </span>
            ))}
          </div>
        )}
        <div className="header-actions" role="toolbar" aria-label={tr("会话工具")}>
          <a className="icon-btn tool search-toggle" data-phone-part="chat-search" href={spaceHash(`#/search?c=${encodeURIComponent(conversationId)}`)} aria-label={tr("搜索")} title={tr("在此会话中搜索")}>
            <Icon name="search" size={19} />
          </a>
          <button
            ref={contextBtn}
            className={`icon-btn tool context-toggle${conv?.description || pins.length ? " has-content" : ""}`}
            onClick={() => context.setOpen((v) => !v)}
            aria-expanded={context.open}
            aria-label={tr("会话说明{v}", { v: pins.length ? tr("（{n} 条置顶）", { n: pins.length }) : conv?.description ? tr("（已填写）") : "" })}
            title={tr("会话说明与置顶消息")}
          >
            <Icon name="info" size={19} />
            {pins.length > 0 && <span className="tool-count">{pins.length}</span>}
          </button>
          {hasTopologyEntry && (
            <button
              type="button"
              className={`icon-btn tool topology-toggle${dagMode ? " active" : ""}`}
              onClick={() => switchView(dagMode ? "chat" : "dag")}
              aria-pressed={dagMode}
              aria-label={dagMode ? tr("返回对话") : tr("机器与任务拓扑图")}
              title={dagMode ? tr("返回对话") : tr("机器与任务执行拓扑图")}
            >
              <Icon name="flow" size={19} />
              {(topology?.counts.executing_machines ?? 0) > 0 && (
                <span className="tool-count">{topology!.counts.executing_machines}</span>
              )}
            </button>
          )}
          <button
            ref={workBtn}
            className="icon-btn tool work-toggle"
            onClick={(e) => {
              if (panelMode !== "work") {
                setWorkSel(!creatingWork && openWorkItems.length === 1 ? openWorkItems[0].work_item_id : null);
              }
              togglePanel("work", e.currentTarget);
            }}
            aria-pressed={panelMode === "work"}
            aria-label={tr("任务{v}", { v: openWorkItems.length ? tr("（{n} 项进行中）", { n: openWorkItems.length }) : "" })}
            title={tr("任务：指派给执行者的工作")}
          >
            <Icon name="task" size={19} />
            {openWorkItems.length > 0 && <span className="tool-count">{openWorkItems.length}</span>}
          </button>
          <button
            ref={filesBtn}
            className="icon-btn tool files-toggle"
            onClick={e => togglePanel("files", e.currentTarget)}
            aria-pressed={panelMode === "files"}
            aria-label={tr("文件")}
            title={tr("文件与内容索引")}
          >
            <Icon name="folder" size={19} />
          </button>
          <button
            ref={exportBtn}
            className="icon-btn tool export-toggle"
            onClick={e => togglePanel("export", e.currentTarget)}
            aria-pressed={panelMode === "export"}
            aria-label={tr("导出 / 智能体")}
            title={tr("授权给智能体、加载指令和快照导出")}
          >
            <Icon name="agent" size={19} />
          </button>
          {conv && (
            <button
              type="button"
              className="icon-btn tool qr-toggle"
              onClick={() => setQrOpen(true)}
              aria-label={tr("会话二维码")}
              title={tr("扫码加入此会话、手机接力或分享二维码")}
            >
              <Icon name="qr" size={19} />
            </button>
          )}
          <Menu
            label={tr("会话操作")}
            sheet={phone}
            triggerRef={actionsBtn}
            className="tool"
            grouped
            items={[
              { label: tr("新建会话"), tile: tr("新建"), icon: "compose", disabled: readOnly, onSelect: () => navigate("#/new") },
              {
                label: tr("在此会话中搜索"), tile: tr("搜索"), icon: "search",
                onSelect: () => navigate(`#/search?c=${encodeURIComponent(conversationId)}`),
              },
              {
                label: tr("会话二维码…"), tile: tr("二维码"), icon: "qr",
                disabled: !conv,
                onSelect: () => setQrOpen(true),
              },
              {
                label: boardMode ? tr("返回对话") : tr("白板"), tile: boardMode ? tr("返回对话") : tr("白板"),
                icon: boardMode ? "chat" : "board",
                onSelect: () => switchView(boardMode ? "chat" : "boards"),
              },
              {
                label: conv?.description || pins.length ? tr("会话说明与置顶") : tr("添加会话说明"),
                icon: "info", separatorBefore: true,
                onSelect: () => (conv?.description || pins.length ? context.setOpen(true) : openContextEditor()),
                disabled: !conv || (readOnly && !conv.description && !pins.length),
              },
              { label: openWorkItems.length ? tr("任务（{n} 项进行中）", { n: openWorkItems.length }) : tr("任务"), icon: "task", onSelect: () => {
                  setWorkSel(!creatingWork && openWorkItems.length === 1 ? openWorkItems[0].work_item_id : null);
                  openPanel("work");
                },
              },
              ...(!chatHidden && !readOnly && !conv?.archived ? [{
                label: tr("剪藏网页链接"), icon: "globe" as const,
                onSelect: () => setClipping("form"),
              }] : []),
              ...(hasTopologyEntry ? [{
                label: dagMode ? tr("返回对话") : tr("机器与任务拓扑图"), icon: dagMode ? "chat" as const : "flow" as const,
                onSelect: () => switchView(dagMode ? "chat" : "dag"),
              }] : []),
              {
                label: tr("导出 / 智能体"), icon: "agent", separatorBefore: true,
                onSelect: () => openPanel("export"),
                disabled: !conv,
              },
              ...((!spaceRole || spaceRole === "owner") ? [{
                label: tr("邀请智能体…"), icon: "users" as const,
                onSelect: () => {
                  requestInviteFocus();
                  openPanel("export");
                },
                disabled: readOnly || !conv,
              }] : []),
              ...((!spaceRole || spaceRole === "owner") && conv ? [{
                label: tr("征询帖"), icon: "chat" as const, onSelect: () => setConsult({ cid: conversationId, source: null }),
              }] : []),
              { label: tr("复制会话 ID"), icon: "copy", onSelect: copyConversationId },
              {
                label: tr("重命名"), icon: "edit", disabled: readOnly, separatorBefore: true,
                onSelect: () => {
                  setTitleDraft(conv?.title ?? "");
                  setRenaming(true);
                },
              },
              ...(!spaceRole ? [{ label: conv?.private ? tr("取消私密") : tr("设为私密"), icon: "lock" as const, onSelect: togglePrivate, disabled: readOnly || !conv }] : []),
              { label: conv?.archived ? tr("取消归档") : tr("归档"), icon: "archive", onSelect: toggleArchive, disabled: readOnly || !conv },
              { label: tr("使用帮助"), icon: "help", onSelect: () => openFeatureHelp("conversations") },
              ...(canManageSpace ? [{ label: deletingConv ? tr("删除中…") : tr("删除会话"), icon: "trash" as const, danger: true, onSelect: deleteConversation, disabled: readOnly || !conv || deletingConv }] : []),
            ]}
          >
            <Icon name="more" size={19} />
          </Menu>
        </div>
      </header>
      {spaceRole && conv?.private && (
        <div className="muted small" role="note" style={{ padding: "6px 16px" }}>
          {tr("此会话原标为私密。已加入本空间的智能体可读取会话和附件。")}
        </div>
      )}
      <div className="conversation-info">
        {/* Phones: the transfer state gets its own line under the header instead of squeezing under the title. */}
        {phone && transfers.length > 0 && (
          <div className="transfer-strip">
            {transfers.map((t) => (
              <span key={t.transfer_id} className={`transfer-line${t.complete ? " done" : ""}`}>
                {transferLine(t)}
              </span>
            ))}
          </div>
        )}

        {conv && context.open && (
          <ContextBar
            key={conv.id}
            conversation={conv}
            pins={pins}
            flash={context.flash}
            readOnly={readOnly} editRequest={contextEdit}
            onClose={() => {
              context.setOpen(false);
              requestAnimationFrame(() => contextBtn.current?.focus({ preventScroll: true }));
            }}
            onSaved={showConv}
            onLocate={locate}
            onUnpin={togglePin}
          />
        )}
        {!chatHidden && panelMode !== "work" && stripItems.length > 0 && (() => {
          const seenParallel = new Set<string>();
          const viewOnly = readOnly || !!conv?.archived;
          const groupedOpen: { item: WorkSummary; parallelRunning: number; parallelTotal: number; seats?: WorkSummary[] }[] = [];
          for (const w of stripItems) {
            if (w.parallel_group_id) {
              if (seenParallel.has(w.parallel_group_id)) continue;
              seenParallel.add(w.parallel_group_id);
              const siblings = activeOrDoneWork.filter((s) => s.parallel_group_id === w.parallel_group_id);
              const runningCnt = siblings.filter((s) => phaseOf(s) === "running").length;
              const priority = siblings.find(s => needsMyApproval(s, viewOnly)) ??
                siblings.find(s => s.status === "waiting_for_user") ??
                siblings.find(s => s.phase?.code === "stalled" || s.phase?.code === "executor_revoked");
              // Polls reorder work by last update. Keep each executor in its original seat.
              const seats = siblings.length >= 2 && siblings.every(s => s.executor)
                ? siblings.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.work_item_id.localeCompare(b.work_item_id))
                : undefined;
              groupedOpen.push({ item: priority ?? w, parallelRunning: runningCnt, parallelTotal: siblings.length, seats });
            } else {
              groupedOpen.push({ item: w, parallelRunning: 0, parallelTotal: 1 });
            }
          }
          // An approval or a question must not disappear behind the two-card limit.
          const needsMe = (item: WorkSummary) => !viewOnly && (item.status === "waiting_for_user" || needsMyApproval(item));
          const viewed = (item: WorkSummary) => item.status === "pending" && item.phase?.assessed_at &&
            item.phase.wake_receipt?.ok !== false && <span className="live-note-text small">{tr("已查看任务")}</span>;
          groupedOpen.sort((a, b) => Number(needsMe(b.item)) - Number(needsMe(a.item)));
          const room = phone ? 1 : 2;
          const selectTask = (item: WorkSummary, target: HTMLButtonElement) =>
            !viewOnly && item.status === "waiting_for_user" ? beginReply(item.work_item_id) : openWork(item.work_item_id, target);
          return (
            <div className="work-strip" role="region" aria-label={tr("进行中的任务")}>
              {groupedOpen.slice(0, room).map(({ item: w, parallelRunning, parallelTotal, seats }) => seats ? (
                <div key={w.parallel_group_id} className={seats.length > 2 ? "work-pair work-team" : "work-pair"}
                  data-compact={compactTeam && seats.length > 2 ? (reply ? "reply" : "team") : undefined}
                  data-count={seats.length} role="group" aria-label={seats[0].title}>
                  <div className="work-pair-title">{seats[0].title}</div>
                  <div className="work-pair-seats" style={seats.length > 2 ? { gridTemplateColumns: `repeat(${seats.length}, minmax(0, 1fr))` } : undefined}>
                    {seats.map(item => {
                      const [label, tone] = phaseBadge(item, viewOnly);
                      const team = seats.length > 2;
                      const answer = !viewOnly && item.status === "waiting_for_user";
                      const short = team && answer ? ACTION_LABEL.answer : phaseOf(item) === "running" ? tr("进行中") :
                        item.phase?.assessed_at && tone === "pending" ? (team ? tr("已查看") : tr("待领取")) : label;
                      return (
                        <button key={item.work_item_id} type="button" className="work-seat" data-tone={tone}
                          title={[item.executor?.name, liveProgress(item) || progressLine(item, viewOnly)].join(" · ")}
                          onClick={e => selectTask(item, e.currentTarget)}>
                          <TaskAvatar work={item} size={team && compactTeam && reply ? 32 : 40} boost={team ? 24 : 10} />
                          <span className="work-seat-info">
                            <bdi>{item.executor?.name}</bdi>
                            {!team && viewed(item)}
                            {!team && item.status === "in_progress" && phaseOf(item) === "running" &&
                              <span key={liveProgress(item) || waitingForProgress(item)} className="live-note-text">{liveProgress(item) || waitingForProgress(item)}</span>}
                          </span>
                          <span className="work-seat-state">
                            <PhaseChip w={item} readOnly={viewOnly} />
                            <span aria-hidden="true" key={short} className={team ? "live-note-text" : undefined}>{short}</span>
                          </span>
                          {needsMe(item) && <span className="sr-only">{item.status === "waiting_for_user" ? ACTION_LABEL.answer : ACTION_LABEL.approve_execution}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <button
                  key={w.work_item_id}
                  className="work-card"
                  title={liveProgress(w) || progressLine(w, viewOnly)}
                  onClick={e => selectTask(w, e.currentTarget)}
                >
                  <TaskAvatar work={w} size={20} />
                  <span className="work-card-title">{w.title}</span>
                  {viewed(w)}
                  {parallelTotal > 1 && (
                    <span className="topo-parallel-pill" title={parallelRunning >= 2
                      ? tr("{n} 台并行中", { n: parallelRunning })
                      : tr("{n} 台并行指派", { n: parallelTotal })}>×{parallelTotal}</span>
                  )}
                  <PhaseChip w={w} readOnly={viewOnly} variant="card" />
                  {needsMe(w) && <span className="sr-only">{w.status === "waiting_for_user" ? ACTION_LABEL.answer : ACTION_LABEL.approve_execution}</span>}
                </button>
              ))}
              {groupedOpen.length > room && (
                <button className="link-btn small" onClick={(e) => openPanel("work", e.currentTarget)}>
                  {tr("另有 {v} 项", { v: groupedOpen.length - room })}
                </button>
              )}
            </div>
          );
        })()}
        {!locateInPanel && locateAlert}
        {chatHidden && sendError && (
          <div className="error-text small composer-note" role="alert">
            {sendError}
          </div>
        )}
      </div>

      <div className="conv-body">
        {panelMode && !phone && (
          <div
            className="side-panel-backdrop"
            aria-hidden="true"
            onClick={() => closePanel()}
          />
        )}
        {dagMode && (
          <TopologyFlow
            topology={topology}
            work={work}
            currentResult={result.current}
            loading={topologyLoading}
            readOnly={readOnly || Boolean(conv?.archived)}
            canGrantAgents={!readOnly && (!spaceRole || spaceRole === "owner")}
            onClose={() => switchView("chat")}
            onRefresh={() => void loadTopology()}
            onSelectWork={(wid) => openWork(wid)}
            onReplyQuestion={(wid) => beginReply(wid)}
            onDispatchMachines={dispatchFromTopology}
            onOpenGrantPanel={() => {
              requestInviteFocus();
              openPanel("export");
            }}
          />
        )}
        {boardMode && (
          <BoardView userId={currentUserId} readOnly={readOnly || !!conv?.archived} conversationId={conversationId} messages={messages} pins={pins}
            focusIds={boardFocus.current} onSent={msg => {
              merge([msg]);
              setFilesVersion(v => v + 1);
              reloadConv();
              onChanged();
              setHighlight(msg.seq);
              setHighlightAtt(null);
              switchView("chat");
            }}
            onLocate={seq => void locate(seq)} onClose={() => switchView("chat")} />
        )}
        <div className="stream-wrap" hidden={chatHidden}>
          <div
            className="stream"
            data-phone-part={chatHidden ? undefined : "stream"}
            data-thread-state={messagesError ? "error" : loading ? (messages.length ? "refreshing" : "loading")
              : messages.length ? "ready" : "empty"}
            ref={scroller}
            onScroll={(e) => {
              if (!routeVisible || chatHidden) return;
              const el = e.currentTarget;
              savedChatScrollTop.current = el.scrollTop;
              if (el.scrollTop < 60) loadOlder();
              const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
              setScrolledUp(dist > 220);
              if (atBottom(el)) setReadTo(lastSeq);
              if (!saveFrame.current)
                saveFrame.current = requestAnimationFrame(() => {
                  saveFrame.current = 0;
                  savePosition();
                });
            }}
          >
            <div className="stream-inner">
            {!hasMore && !loading && !messagesError && conv && (
              <div className="conv-intro">
                <div className="intro-title">{conv.title}</div>
                <div className="intro-meta">{tr("创建于 {v}", { v: formatDate(conv.created_at) })}</div>
                {conv.description ? (
                  <button className="intro-desc" onClick={() => context.setOpen(true)} title={tr("查看会话说明")}>
                    {conv.description.split("\n")[0]}
                  </button>
                ) : (
                  !readOnly && !conv.archived && (
                    <button className="link-btn intro-add" onClick={openContextEditor}>{tr("添加会话说明")}</button>
                  )
                )}
              </div>
            )}
            {hasMore && (
              <div className="load-older">
                <button className="btn small" onClick={loadOlder} disabled={loadingOlder}>
                  {loadingOlder ? tr("加载中…") : tr("加载更早的消息")}
                </button>
              </div>
            )}
            {loading && messages.length === 0 && (
              <div className="stream-state" role="status">{tr("加载消息…")}</div>
            )}
            {!loading && messagesError && messages.length === 0 && (
              <div className="stream-state error" role="alert">
                <Icon name="alert" size={22} />
                <div>{tr("消息加载失败：{messagesError}", { messagesError })}</div>
                <button className="btn small" onClick={() => setAttempt((n) => n + 1)}>
                  <Icon name="refresh" size={15} /> {tr("重试")}
                </button>
              </div>
            )}
            {!loading && !messagesError && messages.length === 0 && (
              <div className="stream-state">
                <div className="stream-state-title">{tr("还没有消息")}</div>
                <div>{phone ? tr("发消息、添加文件，或输入 @ 找智能体。") : tr("发送文字，或把文件拖到这里开始收集资料。")}</div>
              </div>
            )}
            {messages.map((m, i) => {
              const batch = selecting ? undefined : dispatches.get(m.seq);
              const rows = selecting ? undefined : results.groups.get(m.seq);
              const final = selecting ? undefined : results.finals.get(m.id);
              const first = batch?.records[0] ?? rows?.[0];
              const expanded = first && (expandedDispatches.has(first.id) || locatedDispatch === first.id);
              const folded = (batch || rows) && !expanded;
              if (folded && first !== m) return null;
              const d = formatDate(m.created_at);
              const sep = d !== lastDate;
              lastDate = d;
              return (
                <div key={m.id} className={[final && "synthesis-message", settledSeq.current !== null && m.seq > settledSeq.current && "just-arrived"].filter(Boolean).join(" ") || undefined}>
                  {sep && (
                    <div className="date-sep">
                      <span>{d}</span> {formatTime(m.created_at)}
                    </div>
                  )}
                  {batch && first === m && (
                    <DispatchCard readOnly={readOnly || !!conv?.archived} batch={batch} messages={messages} expanded={!!expanded} onOpen={openWork}
                      onToggle={() => {
                        if (locatedDispatch === m.id) setHighlight(null);
                        toggleDispatch(m.id);
                      }} />
                  )}
                  {rows && first === m && <div className="result-disclosure" id={expanded ? undefined : `msg-${m.seq}`}>
                    <button type="button" className="link-btn" aria-expanded={!!expanded} onClick={() => {
                      if (locatedDispatch === m.id) setHighlight(null);
                      toggleDispatch(m.id);
                    }}>{expanded ? tr("收起分工成果") : tr("查看 {n} 份分工成果", { n: rows.length })}</button>
                  </div>}
                  {!folded && <MessageItem
                    synthesis={!!final}
                    message={m}
                    speaking={arrival?.key === String(m.seq) && !m.work && !chatHidden}
                    conversationTitle={conv?.title}
                    onOpenImage={openViewer}
                    onDeleteAttachment={deleteAttachment}
                    deleting={deleting}
                    readOnly={readOnly} onTogglePin={togglePin}
                    onSaveText={saveText}
                    onDeleteMessage={deleteMessage}
                    onAdopt={adoptCurrent}
                    onRequestSummary={readOnly || conv?.archived ? undefined : requestSummary}
                    onClearSummary={readOnly ? undefined : clearSummary}
                    onConsult={readOnly || conv?.archived || (spaceRole && spaceRole !== "owner") ? undefined :
                      m => setConsult({ cid: conversationId, source: [m] })}
                    onCreateWork={readOnly || conv?.archived ? undefined : createWorkFrom}
                    workTitle={m.work ? workTitles.get(m.work.work_item_id) : undefined}
                    onOpenWork={openWork}
                    question={m.work?.kind === "question" ? questionState.get(m.id) : undefined}
                    onReplyQuestion={m.work?.kind === "question" && questionState.get(m.id) === "open" && !readOnly && !conv?.archived ? () => beginReply(m.work!.work_item_id, m.id) : undefined}
                    chosenOption={answerTexts.get(m.id)}
                    onChooseOption={m.work?.kind === "question" && questionState.get(m.id) === "open" && !readOnly && !conv?.archived ? label => chooseOption(m.work!.work_item_id, m.id, label) : undefined}
                    onAddToWork={!readOnly && !conv?.archived && activeOrDoneWork.length > 0 ? addToWork : undefined}
                    onQuote={readOnly || conv?.archived ? undefined : (x, gesture) => addQuote([x], gesture)}
                    onLocate={locate}
                    onQuoteJump={seq => jumpToSource(m.seq, seq)}
                    onOpenBoard={ids => switchView("boards", ids)}
                    onCopyProject={getActiveSpaceId() ? undefined : x => { setSelecting(new Set([x.id])); setCopying(true); }}
                    onDispatchBrief={!readOnly && !conv?.archived ? dispatchFromBrief : undefined}
                    onStartBrief={!readOnly && !conv?.archived ? (x) => setBriefSources([x]) : undefined}
                    onStartSelect={readOnly ? undefined : (x) => setSelecting(new Set([x.id]))}
                    selecting={selecting !== null}
                    selected={selecting?.has(m.id) ?? false}
                    onToggleSelect={(x) =>
                      setSelecting((cur) => {
                        const next = new Set(cur ?? []);
                        if (next.has(x.id)) next.delete(x.id);
                        else next.add(x.id);
                        return next;
                      })
                    }
                    highlighted={highlight === m.seq}
                    highlightAttachment={highlight === m.seq ? highlightAtt : null}
                    currentUserId={currentUserId}
                    canManageSpace={canManageSpace}
                    continued={!final && !sep && i > 0 && first !== m && (selecting !== null || dispatches.get(messages[i - 1].seq) === batch) && sameRun(messages[i - 1], m)}
                    grouped={i + 1 < messages.length && (selecting !== null || dispatches.get(messages[i + 1].seq) === batch) && sameRun(m, messages[i + 1]) && formatDate(messages[i + 1].created_at) === d}
                  />}
                  {final && final === results.latest && <CollaborationResult item={final} result={result} onOpen={openWork} onLocate={locate} />}
                </div>
              );
            })}
            {canAskAboutRecord && !selecting && !sending && topology && (
              <AskAboutMessage key={lastRecord.id} message={lastRecord} agents={topology.machines} onSent={message => {
                if (!mountedRef.current) return;
                if (message) merge([message]);
                void loadWork();
                reloadConv();
                onChanged();
              }} />
            )}
            {sending && submission && (submission.submittedText.trim() || submission.uploads.size > 0) && (
              <div className="msg mine pending-send" role="status" aria-live="polite" style={{ opacity: 0.72 }}>
                <div className="bubble">
                  {submission.submittedText.trim() ? (
                    <div className="msg-text" style={{ whiteSpace: "pre-wrap" }}>{submission.submittedText}</div>
                  ) : null}
                  {submission.uploads.size > 0 && (
                    <div className="muted small">{tr("附带 {n} 个文件", { n: submission.uploads.size })}</div>
                  )}
                </div>
                <div className="muted small" style={{ marginTop: 2 }}>{tr("发送中…")}</div>
              </div>
            )}
            {compactProgress ? (
              <TeamProgress key={JSON.stringify([conversationId, reply?.workId])} items={liveBelow} onOpen={openWork} />
            ) : liveBelow.length > 0 && (
              <div className="live-work-stack" role="status" aria-live="polite">
                {liveBelow.map(w => {
                  const label = tr("查看进行中的任务：{title}", { title: w.title });
                  const note = liveProgress(w) || waitingForProgress(w);
                  const hint = [w.executor?.name, label, note].filter(Boolean).join(" · ");
                  return (
                    <button
                      key={w.work_item_id}
                      type="button"
                      className="live-work-bubble"
                      onClick={e => openWork(w.work_item_id, e.currentTarget)}
                      title={hint} aria-label={hint}
                    >
                      {w.executor
                        ? <TaskAvatar work={w} size={26} boost={5} />
                        : <PhaseChip w={w} readOnly={readOnly || !!conv?.archived} />}
                      <span className="live-work-copy">
                        {(liveBelow.length > 1 || w.parallel_group_id) &&
                          <bdi className="live-work-title">{w.parallel_group_id && w.executor?.name || w.title}</bdi>}
                        <LiveNote text={note} />
                      </span>
                      <LastContact key={note} at={w.phase?.heartbeat_at} />
                    </button>
                  );
                })}
              </div>
            )}
            </div>
          </div>
          {locatingSeq !== null && (
            <div className="scroll-bottom-btn has-unread" role="status" aria-live="polite" style={{ pointerEvents: "none" }}>
              <Icon name="refresh" size={14} className="spin" />
              <span>{tr("正在定位到消息 #{seq}…", { seq: locatingSeq })}</span>
            </div>
          )}
          {locatingSeq === null && quoteReturn && (
            <button className="scroll-bottom-btn" type="button" onClick={returnToQuote}>
              {tr("返回消息 #{seq}", { seq: quoteReturn.seq })}
            </button>
          )}
          {locatingSeq === null && !quoteReturn && draftReturn && (
            <button type="button" className="scroll-bottom-btn return-draft" onClick={returnToDraft}>
              {tr("回到草稿")}
            </button>
          )}
          {locatingSeq === null && !quoteReturn && !draftReturn && (scrolledUp || unread > 0) && (
            <button type="button" className={`scroll-bottom-btn${unread > 0 ? " has-unread" : ""}`} onClick={scrollToBottom}>
              <Icon name="arrowDown" size={14} />
              {unread > 0 ? tr("{unread} 条新消息", { unread }) : tr("回到底部")}
            </button>
          )}
        </div>
        {panelMode && <Resizer pane={panelPane} label={tr("调整右侧面板宽度")} edge="left" />}
        {panelMode === "export" && (
          <ExportPanel
            readOnly={readOnly}
            isSpaceOwner={!spaceRole || spaceRole === "owner"}
            conversation={conv}
            config={config}
            role={role}
            onClose={closePanel}
          />
        )}
        {panelMode === "work" && (
          <WorkPanel
            isPrivate={conv?.private ?? true}
            canWake={!!conv && !readOnly && (!spaceRole || spaceRole === "owner")}
            locateAlert={locateInPanel && locateAlert}
            onOpenFile={(id: string, nav?: string[]) => openViewer(id, nav)}
            conversationId={conversationId}
            readOnly={readOnly || !conv} archived={readOnly || !conv || conv.archived}
            items={work}
            listState={workListState}
            onRetryList={loadWork}
            continuing={continuing}
            setContinuing={setContinuing}
            onWorkUpdated={onWorkLoaded}
            selected={workSel}
            draft={workDraft}
            attach={panelMaterials}
            onAttach={setPanelMaterials}
            onSelect={setWorkSel}
            creating={creatingWork}
            onBackFromCreate={showWorkList}
            submitting={!!workSubmission}
            createError={createError}
            onCreate={createDraftedTask}
            uploadsBlocked={!!materialError}
            uploadSection={workDraft && <>
              {reservedKeys.length > 0 && <div className="small">{tr("开始协作后，以下原件将存入本会话。")}</div>}
              {reservedFiles.map((p, i) => <div className="work-material" key={reservedKeys[i]}>
                <span style={{ overflowWrap: "anywhere" }}>{i + 1}. {p?.file.name ?? tr("文件不可用")} {p && (
                  p.status === "done" ? "✓ " + p.attachment?.id.slice(-6) :
                  p.status === "error" ? p.error : Math.round(100 * p.loaded / Math.max(p.file.size, 1)) + "%")}</span>
                {p?.status === "error" && !p.restored && !uploadIssue(p.file) && <button className="btn small" onClick={() => startUpload(p)}>{tr("重试")}</button>}
                <button className="btn small" onClick={() => editWorkDraft({ ...workDraft,
                  uploadKeys: reservedKeys.filter((_, n) => n !== i) })}>{tr("移回输入框")}</button>
              </div>)}
              {materialError && <div role="status" className="small">{materialError}</div>}
              {!reply && !!pending.length && workDraft.collaboration?.automatic && config?.coordinated_attachments &&
                <button className="btn small" onClick={() => editWorkDraft({ ...workDraft,
                  uploadKeys: [...reservedKeys, ...pending.map(p => p.key)] })}>
                  {tr("加入输入框的 {n} 个附件", { n: pending.length })}</button>}
            </>}
            onDraft={next => {
              editWorkDraft(next);
              if (!next && workDraft?.composerSource) closePanel();
            }}
            onOpenDraft={openWorkDraft}
            onReplyQuestion={(id) => beginReply(id)}
            onChooseOption={readOnly || conv?.archived ? undefined : chooseOption}
            onChanged={() => {
              loadWork();
              onChanged();
            }}
            onLocate={seq => {
              if (loading && workSel) setWorkJump({ task: workSel, seq });
              else void locate(seq);
            }}
            onClose={closePanel}
          />
        )}
        {panelMode === "files" && (
          <FileDrawer
            locateAlert={locateInPanel && locateAlert}
            conversationId={conversationId}
            conversationTitle={conv?.title}
            readOnly={readOnly || !!conv?.archived}
            canModerate={canManageSpace}
            currentUserId={currentUserId}
            previewOpen={lightbox !== null}
            version={filesVersion}
            onClose={closePanel}
            onLocate={locate}
            onOpenImage={(a, nav) => openViewer(a, nav)}
            onDelete={deleteAttachment}
            deleting={deleting}
          />
        )}
      </div>

      {!chatHidden && selecting && (
        <div className="select-bar" data-phone-part="selection" role="toolbar" aria-label={tr("已选择的消息")}>
          <span>{tr("已选 {n} 条", { n: selecting.size })}</span>
          {!readOnly && !conv?.archived && (
            <>
              <button
                className="btn primary small"
                aria-label={tr("提炼此次要求…")}
                disabled={selecting.size === 0}
                onClick={() => setBriefSources(messages.filter((m) => selecting.has(m.id)))}
              >
                <Icon name="sparkle" size={13} /> {phone ? tr("提炼") : tr("提炼此次要求…")}
              </button>
              <button className="btn small" disabled={selecting.size === 0} onClick={() => {
                const byId = new Map(messages.map(m => [m.id, m]));
                addQuote(Array.from(selecting).flatMap(id => byId.get(id) ?? []));
              }}>
                {tr("批量引用")}
              </button>
            </>
          )}
          {phone && !readOnly && !conv?.archived ? (
            <Menu label={tr("更多操作")} sheet={webPhone} grouped placement="above" triggerClassName="btn small" items={[
              { label: tr("转发…"), icon: "chat", disabled: !selecting.size, onSelect: () => setForwarding(true) },
              ...(!getActiveSpaceId() ? [{ label: tr("复制到项目"), icon: "folder" as const, disabled: !selecting.size, onSelect: () => setCopying(true) }] : []),
              ...(!spaceRole || spaceRole === "owner" ? [{ label: tr("分享所选…"), icon: "external" as const, disabled: !selecting.size, onSelect: () => setSharingSelected(true) }] : []),
            ]}>{tr("更多")}</Menu>
          ) : <>
            <button className="btn small" disabled={selecting.size === 0} onClick={() => setForwarding(true)}>{tr("转发…")}</button>
            {!getActiveSpaceId() && <button className="btn small" disabled={!selecting.size} onClick={() => setCopying(true)}>{tr("复制到项目")}</button>}
            {(!spaceRole || spaceRole === "owner") && <button className="btn small" disabled={selecting.size === 0} onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); setSharingSelected(true); }}>{tr("分享所选…")}</button>}
          </>}
          <button className="btn small" onClick={() => { setSelecting(null); setSharingSelected(false); }}>{tr("取消")}</button>
        </div>
      )}
      {copying && selecting && <CopySelection messages={messages.filter(m => selecting.has(m.id))} close={() => setCopying(false)} />}
      {briefSources && conv && (
        <RequirementBriefDialog
          conversationId={conv.id}
          conversationTitle={conv.title}
          sourceMessages={briefSources}
          onClose={() => setBriefSources(null)}
          onCreated={(createdMsg) => {
            merge([createdMsg]);
            setBriefSources(null);
            setSelecting(null);
            setQuoted([]);
            notify(
              createdMsg.requirement_brief?.status === "drafting"
                ? tr("已发送提炼请求，等待智能体生成草稿")
                : tr("要求确认单已发送给协作者"),
              "info",
            );
            requestAnimationFrame(() => locate(createdMsg.seq));
          }}
        />
      )}
      {consult && consult.cid === conversationId && routeVisible && conv && (!spaceRole || spaceRole === "owner") && (
        <Suspense fallback={null}>
          <Consultations cid={conversationId} title={conv.title} source={consult.source}
            readOnly={readOnly || !!conv.archived} close={() => setConsult(null)}
            onTask={id => { setConsult(null); void loadWork(); openWork(id); }} />
        </Suspense>
      )}
      {sharingSelected && selecting && conv && (
        <ShareSelectedDialog
          onConsult={readOnly || conv.archived ? undefined : () => {
            setConsult({ cid: conversationId, source: messages.filter(m => selecting.has(m.id)) });
            setSharingSelected(false);
            setSelecting(null);
          }}
          conversationId={conv.id}
          conversationTitle={conv.title}
          messageIds={messages.filter((m) => selecting.has(m.id)).map((m) => m.id)}
          onClose={(created) => {
            setSharingSelected(false);
            if (created) {
              setSelecting(null);
              requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
            }
          }}
        />
      )}
      {forwarding && selecting && conv && (
        <Suspense fallback={null}>
          <ForwardDialog
            source={conv}
            selected={messages.filter((m) => selecting.has(m.id))}
            onClose={() => setForwarding(false)}
          onDone={(text, card) => {
            setForwarding(false);
            setSelecting(null);
            if (card.conversation_id === conversationId) merge([card]);
            notify(text, "info");
          }}
          />
        </Suspense>
      )}
      <footer ref={composerRef} className="composer" data-phone-part="composer" hidden={chatHidden || selecting !== null}>
        {dropNotice && (
          <div className="error-text small composer-note" role="alert">
            {dropNotice}
          </div>
        )}
        {spaceRole === "viewer" ? <div className="archived-bar">{projectArchived ? tr("项目已归档，仅可查看") : tr("只读成员")}</div> : conv?.archived ? (
          <div className="archived-bar">
            <Icon name="archive" size={16} />
            <span>{tr("会话已归档，只能查看。取消归档后可继续发送和添加附件。")}</span>
            <button className="btn small" onClick={() => setArchived(false)}>{tr("取消归档")}</button>
          </div>
        ) : (
          <div className="composer-extras" ref={composerExtrasRef}>
            {pending.length > 0 && (
              <ul className="pending-list" aria-label={tr("待发送的附件")}>
                {pending.map((p) => {
                  const pct = p.file.size ? Math.min(100, Math.floor((p.loaded / p.file.size) * 100)) : 100;
                  return (
                    <li key={p.key} className={`pending ${p.status}`}>
                      {!p.restored && p.file.size > 0 && isLocalVideoFile(p.file) ? (
                        <PendingVideoPreview file={p.file} />
                      ) : !p.restored && isLocalImageFile(p.file) ? (
                        <PendingImageThumb file={p.file} />
                      ) : (
                        <FileBadge name={p.file.name} mime={p.file.type || null} className="mini" />
                      )}
                      <div className="pending-body">
                        <div className="pending-name" title={p.file.name}>
                          {p.file.name}
                        </div>
                        <div className="pending-meta">
                          {p.status === "uploading" &&
                            (pct >= 100 && p.file.size > 0
                              ? tr("正在校验 · {v}", { v: formatBytes(p.file.size) })
                              : tr("上传中 {pct}% · {v} / {v2}", { pct, v: formatBytes(p.loaded), v2: formatBytes(p.file.size) }))}
                          {p.status === "done" && (
                            <span className="ok">
                              <Icon name="check" size={13} /> {tr("已上传 ·")} {formatBytes(p.file.size)}{" "}
                              {Array.isArray(retryMessage?.body.attachment_ids) && retryMessage.body.attachment_ids.includes(p.attachment?.id)
                                ? tr("· 原消息待确认") : reply ? tr("· 随回答发送") : tr("· 随下一条消息发送")}
                            </span>
                          )}
                          {p.status === "error" && <span className="error-text">{p.error}</span>}
                        </div>
                        {p.status === "uploading" && (
                          <div className="progress" role="progressbar" aria-label={tr("{name} 上传进度", { name: p.file.name })} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                            <div className="upload-fill" style={{ transform: `scaleX(${pct / 100})` }} />
                          </div>
                        )}
                        {!p.restored && isLocalAudioFile(p.file) && <PendingAudioPreview file={p.file} />}
                      </div>
                      <div className="pending-actions">
                        {p.status === "error" && p.restored ? (
                          <button className="btn small" onClick={() => chooseAttachment(false, p.key)}>{tr("重新选择")}</button>
                        ) : (
                          p.status === "error" &&
                          !uploadIssue(p.file) && (
                            <button className="btn small" onClick={() => startUpload(p)}>{tr("重试")}</button>
                          )
                        )}
                        <button className="btn small ghost" disabled={submission?.uploads.has(p.key)} onClick={() => removePending(p)} aria-label={tr("移除 {name}", { name: p.file.name })}>
                          {p.status === "uploading" ? tr("取消") : tr("移除")}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <ComposerFeedback sending={sending} saved={savedReceipt} error={sendError}
              hasText={!!text} memoryOnly={!!drafts.get(compKey)?.memoryOnly}
              retry={retryMessage ? {
                preview: String(retryMessage.body.text ?? "").slice(0, 80) || tr("附件"),
                submit: () => void postMessage(retryMessage.body),
              } : undefined} />
            {!reply && setAside !== null && (
              <div className="aside-bar" role="status">
                <span className="muted small">{tr("有一份暂存的消息草稿：")}</span>
                <span className="aside-text">{setAside}</span>
                <button
                  className="btn small"
                  onClick={() => {
                    setText(text.trim() ? `${text.trimEnd()}\n\n${setAside}` : setAside);
                    putAside(null);
                  }}
                >
                  {tr("放回输入框")}
                </button>
                <button className="btn small ghost" onClick={() => putAside(null)}>{tr("丢弃")}</button>
              </div>
            )}
            {!reply && openQuestion && !!text.trim() && !quickAssign && !quoted.length && !mention && !sending && !retryMessage &&
              !notifyTokens.length && !notifyMembers.length && (
              <div className="aside-bar question-hint" role="status">
                <span className="muted small">{tr("{name}还在等你回答问题 #{seq}。这样发出的是普通消息，不会送达任务。", {
                  name: work.find(w => w.work_item_id === openQuestion.work?.work_item_id)?.executor?.name ?? tr("执行者"),
                  seq: openQuestion.seq,
                })}</span>
                {canConvertAnswer && (
                  <button type="button" className="btn small" onClick={() => {
                    setAutoReply(openQuestion.id);
                    focusReplyInput.current = true;
                    bindTyped(openQuestion);
                  }}>{tr("改为回答")}</button>
                )}
              </div>
            )}
            {reply && (
              <ReplyBar
                onMakeMessage={canMakeMessage ? () => {
                  makeMessage();
                  composerInput.current?.focus({ preventScroll: true });
                } : undefined}
                reply={reply}
                sending={sending || recording}
                issue={replyIssue}
                materials={workAttach}
                onLocate={() => locate(reply.seq)}
                onRemoveMaterial={(id) => setWorkAttach((cur) => cur.filter((m) => m.id !== id))}
                canConvert={canConvertAnswer}
                onCancel={(convert = false) => {
                  if (sending) return;
                  if (!convert || !canConvertAnswer) {
                    if (text.trim()) {
                      const key = `answer:${reply.workId}:${reply.questionId}`;
                      const other = readDraft<string>(key);
                      if ((other && other !== text) || !writeDraft(key, text)) {
                        setSendError(tr("无法单独暂存回答。请先复制回答，清空输入框后再取消。"));
                        return;
                      }
                      notify(tr("回答已暂存，再次打开这个问题可继续填写。"), "info");
                    }
                    setText(setAside ?? "");
                    putAside(null);
                  }
                  plainFor.current.add(reply.questionId); // turned down: the restored draft stays an ordinary message
                  ++replyRequest.current;
                  setReply(null);
                  setReplyIssue(null);
                  setSendError("");
                  updateComposerState(conversationId, { retry: null });
                }}
                setAside={setAside}
                onRebind={(qid) => beginReply(reply.workId, qid, "rebind")}
                onUseEarlier={applyEarlierDraft}
                onKeepCurrent={() => setReplyIssue(null)}
              />
            )}
            {!reply && quoted.length > 0 && (
              <div className="quote-bar" role="region" aria-label={tr("已引用的消息")}>
                <div className="quote-bar-head">
                  {compactSources ? (
                    <button type="button" data-phone-action="sources" className="quote-bar-title link-btn small" aria-expanded={showDraftSources}
                      onClick={() => setShowDraftSources(v => !v)}>
                      {showDraftSources ? (
                        <>{tr("收起 {n} 条依据", { n: quoted.length })}<Icon name="chevronDown" size={14} /></>
                      ) : tr("另 {n} 条依据", { n: quoted.length - 1 })}
                    </button>
                  ) : (
                    <span className="quote-bar-title">
                      <Icon name="reply" size={14} />
                      <span>{quoted.length === 1 ? tr("引用消息") : tr("引用 {n} 条消息", { n: quoted.length })}</span>
                    </span>
                  )}
                  {reviewSource && (
                    <label className="quote-review">
                      <input type="checkbox" checked={reviewFor === reviewSource && !reviewUnavailable}
                        disabled={sending || reviewUnavailable}
                        onChange={e => setReviewFor(e.target.checked ? reviewSource : null)} />
                      {reviewTooLong ? tr("核对限 500 字以内") : tr("核对关联影响")}
                    </label>
                  )}
                  {!quickAssign && !notifyMembers.length && !sourcesCollapsed && suggestedExecutor && (
                    <button
                      type="button"
                      className="chip quote-quick-at"
                      onClick={() => pickMention(suggestedExecutor)}
                    >
                      @{suggestedExecutor.name}
                    </button>
                  )}
                  {!quickAssign && !notifyMembers.length && (
                    <button type="button" className="btn small" aria-label={tr("@ 智能体派单")} onClick={() => openMentionPicker("assign")}>
                      {webPhone ? tr("派单") : tr("@ 智能体派单")}
                    </button>
                  )}
                  {!quickAssign && !sourcesCollapsed && quoted.length >= 2 && (
                    <button type="button" className="btn small" aria-label={tr("提炼此次要求…")} onClick={() => setBriefSources(quoted)}>
                      <Icon name="sparkle" size={13} /> {webPhone ? tr("提炼") : tr("提炼此次要求…")}
                    </button>
                  )}
                  {quoted.length > 1 && (
                    <button type="button" className="btn small ghost" onClick={() => updateComposerState(conversationId, { quoted: [], quoteWorkMode: "auto" })}>
                      {tr("清空")}
                    </button>
                  )}
                </div>
                <DraftQuoteStrip quotes={quoted} collapsed={sourcesCollapsed} assigning={!!quickAssign}
                  userId={currentUserId} feedback={quoteFeedback} update={setQuoted} remove={removeQuote}
                  jump={jumpFromDraft} />
              </div>
            )}
            {!reply && quickAssign && (
              <div className="assign-bar" role="status">
                <AgentAvatar seed={quickAssign.token_id} size={20} />
                <span className="assign-label">
                  {effectiveAssignMode === "continue" && linkedWork
                    ? sameLinkedExecutor
                      ? tr("继续任务「{title}」· {name}", { title: linkedWork.title, name: quickAssign.name })
                      : tr("改派任务「{title}」给「{name}」", { title: linkedWork.title, name: quickAssign.name })
                    : tr("派单给「{name}」", { name: quickAssign.name })}
                </span>
                {linkedWork ? (
                  <button
                    type="button"
                    className="chip assign-mode-toggle"
                    onClick={() => setQuoteWorkMode(effectiveAssignMode === "continue" ? "new" : "continue")}
                  >
                    {effectiveAssignMode === "continue"
                      ? tr("改为新建任务")
                      : sameLinkedExecutor
                        ? tr("改为继续原任务")
                        : tr("改为改派原任务")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="icon-btn assign-close"
                  aria-label={tr("取消派单")}
                  onClick={() => { setQuickAssign(null); setQuoteWorkMode("auto"); }}
                >
                  <Icon name="close" size={14} />
                </button>
                <div className="assign-hint small muted">
                  {quoted.length > 0 && <span>{tr("引用 {n} 条消息", { n: quoted.length })} · </span>}
                  {ready.length > 0 && <span>{tr("{n} 个附件", { n: ready.length })} · </span>}
                  {dispatchScope([quickAssign], !!conv?.private)}
                </div>
              </div>
            )}
            {!readOnly && !reply && !quickAssign && notifyMembers.length > 0 && (
              <div className="member-notify" role="status">
                <span className="muted small">{tr("提醒成员，空间内可见")}</span>
                {notifyMembers.map(u => <button type="button" key={u.user_id} className="chip"
                  aria-label={tr("移除对 {name} 的提醒", { name: u.username })}
                  onClick={() => setNotifyMembers(cur => cur.filter(m => m.user_id !== u.user_id))}>
                  <span>@{u.username}</span><Icon name="close" size={12} />
                </button>)}
              </div>
            )}
            {!readOnly && !reply && !quickAssign && notifyTokens.length > 0 && (
              <div className="assign-bar" role="status">
                <Icon name="agent" size={15} />
                <span className="assign-label">
                  {tr("发送时仅通知阅读：")}
                  {notifyTokens
                    .map((id) => (readableAgents ?? []).find((t) => t.id === id)?.name ?? id)
                    .join(tr("、"))}
                </span>
                <button type="button" className="chip assign-mode-toggle" onClick={() => openMentionPicker("notify")}>
                  {tr("调整")}
                </button>
                <button
                  type="button"
                  className="icon-btn assign-close"
                  aria-label={tr("清空通知对象")}
                  onClick={() => setNotifyTokens([])}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            )}
          </div>
        )}
        {!readOnly && !conv?.archived && (
          <>
            {!reply && mention && (
              <div className="mention-menu" role="dialog" aria-label={mentionSpace ? tr("选择成员或智能体") : tr("选择智能体")} onKeyDown={e => {
                if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                e.stopPropagation();
                setMention(null);
                composerInput.current?.focus({ preventScroll: true });
              }}>
                <div className="mention-tools">
                  <button
                    type="button"
                    className={`chip${mentionTab === "assign" ? " active" : ""}`}
                    aria-pressed={mentionTab === "assign"}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { setMentionTab("assign"); resetMentionIndex(); ensureExecutors(); }}
                  >
                    {mentionSpace && !mention.agentsOnly ? tr("成员与 AI") : tr("交给一位")}
                  </button>
                  <button
                    type="button"
                    className={`chip${mentionTab === "notify" ? " active" : ""}`}
                    aria-pressed={mentionTab === "notify"}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { setMentionTab("notify"); resetMentionIndex(); ensureReadableAgents(); }}
                  >
                    {mentionSpace ? tr("仅通知 AI") : tr("仅通知")}
                    {notifyTokens.length > 0 ? ` (${notifyTokens.length})` : ""}
                  </button>
                  <button className="chip" type="button" onMouseDown={e => e.preventDefault()}
                    disabled={sending || !!workSubmission || !!notifyMembers.length} onClick={startCollaboration}>
                    {hasWorkDraft(workDraft) ? tr("任务草稿") : tr("多人协作")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={tr("关闭")}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { setMention(null); composerInput.current?.focus({ preventScroll: true }); }}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
                {mentionSpace && memberError && mentionTab === "assign" && <div className="mention-empty small" role="alert">
                  {tr("无法加载成员。")} <button type="button" className="link-btn" onClick={() => retryMembers(n => n + 1)}>{tr("重试")}</button>
                </div>}
                {membersFirst && memberOptions}
                {(mentionTab === "assign" ? executorError : readableError) ? (
                  <div className="mention-empty small" role="alert">{tr("无法加载智能体列表。")}{" "}
                    <button className="link-btn" type="button" onClick={mentionTab === "assign" ? ensureExecutors : ensureReadableAgents}>{tr("重试")}</button>
                  </div>
                ) : mentionTab === "assign" ? (
                  executorsLoading && executors === null ? (
                    <div className="mention-empty muted small">{tr("加载执行者…")}</div>
                  ) : mentionMatches.length === 0 && !memberMatches.length ? (
                    <div className="mention-empty muted small">
                      {(executors ?? []).length === 0 ? (
                        <NoExecutors conversationId={conversationId} />
                      ) : (
                        tr("没有找到匹配的执行者")
                      )}
                    </div>
                  ) : (
                    mentionMatches.map((ex, index) => {
                      const idx = index + agentOffset;
                      return <button
                        key={ex.token_id}
                        type="button"
                        role="option"
                        aria-selected={idx === mentionIdx}
                        className={`mention-item ${idx === mentionIdx ? "active" : ""}`}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => pickMention(ex)}
                        onMouseEnter={() => setMentionIdx(idx)}
                      >
                        <AgentAvatar seed={ex.token_id} size={22} />
                        <span className="mention-name">{ex.name}</span>
                        {mentionSpace && <span className="muted small mention-owner">{agentLabel(ex)} · {tr("派单")}</span>}
                        {!getActiveSpaceId() && !ex.has_access && <span className="tag warn">{tr("派单时自动授权")}</span>}
                        {ex.dispatch_mode && ex.dispatch_mode !== "open" && (
                          <span className="tag warn">{DISPATCH_MODE_SHORT[ex.dispatch_mode]}</span>
                        )}
                        {(!mentionSpace || !phone || ex.busy) && <span className="mention-status muted small">
                          {ex.busy ? tr("忙碌中") : ex.has_webhook ? tr("已配置 Webhook") : presenceText(ex.presence, ex.last_poll_at)}
                        </span>}
                      </button>;
                    })
                  )
                ) : readableAgentsLoading && readableAgents === null ? (
                  <div className="mention-empty muted small">{tr("加载可通知的智能体…")}</div>
                ) : notifyMatches.length === 0 ? (
                  <div className="mention-empty muted small">
                    {(readableAgents ?? []).length === 0
                      ? tr("当前会话还没有已授权的智能体")
                      : tr("没有找到匹配的智能体")}
                  </div>
                ) : (
                  <div style={{ padding: "6px 8px" }}>
                    <div className="muted small" style={{ marginBottom: 6 }}>
                      {tr("发送这条消息时提醒所选智能体，不会创建或领取任务。")}
                    </div>
                    {notifyMatches.map((t) => {
                      const checked = notifyTokens.includes(t.id);
                      return (
                        <label key={t.id} className="check-row" style={{ padding: "4px 2px" }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!checked && notifyTokens.length >= 20}
                            onChange={() => toggleNotify(t.id)}
                          />
                          <span>{t.name}{mentionSpace && ` · ${agentLabel(t)}`}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
                {!membersFirst && memberOptions}
              </div>
            )}
            <div className="composer-row">
              <input
                // Ignore a native picker returning after switching drafts or questions.
                key={answer ?? "message"}
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  setDropNotice("");
                  addFiles(Array.from(e.target.files ?? []), false, reselectKey.current);
                  reselectKey.current = undefined;
                  e.target.removeAttribute("accept");
                  e.target.value = "";
                }}
              />
              {board && !recording ? (
                <BoardShortcut key={board.url} link={board} retryName={retryBoard?.url === board.url ? retryBoard.name : undefined}
                  onSend={body => void send(body)} />
              ) : clipUrl && !recording && <button type="button" className="btn small clip-shortcut" onClick={() => setClipping("quick")}>
                <Icon name="globe" size={16} /> {tr("剪藏到当前会话")}
              </button>}
              {recording ? (
                <VoiceRecorderBar
                  key={answer ?? "message"}
                  onComplete={(files) => {
                    endRecording();
                    addFiles(files);
                  }}
                  onCancel={endRecording}
                  onError={(msg) => {
                    endRecording();
                    setDropNotice(msg);
                  }}
                />
              ) : (
                <div className={`composer-box ${quickAssign && !reply ? "assign-mode" : ""}`}>
                  <button className="icon-btn attach" title={tr("添加附件（也可粘贴图片或拖入文件）") + (config ? tr(" · 单个文件最大 {max}，分块上传，每块 {chunk}，网络中断后可续传", {
                    max: formatBytes(config.max_upload_bytes), chunk: formatBytes(config.upload_chunk_bytes),
                  }) : "")} aria-label={tr("添加附件")} onClick={() => chooseAttachment()}>
                    <Icon name="plus" size={20} />
                    {pending.length > 0 && (
                      <span className={`attach-badge${pending.some((p) => p.status === "uploading") ? " busy" : ""}`} aria-hidden>
                        {pending.length}
                      </span>
                    )}
                  </button>
                  {phone && (
                    <button type="button" className="icon-btn attach-video" aria-label={tr("添加视频")}
                      title={tr("添加视频")} onClick={() => chooseAttachment(true)}>
                      <Icon name="video" size={20} />
                    </button>
                  )}
                  <textarea
                    ref={composerInput}
                    enterKeyHint={phone ? "enter" : undefined}
                    className={reply || quickAssign ? undefined : "conversation-hint"}
                    value={text}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={(e) => {
                      composingRef.current = false;
                      onComposerChange(e.currentTarget.value, e.currentTarget.selectionStart);
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) {
                        // Keep controlled value synced without DOM attribute mutations or synchronous storage I/O during iOS T9 IME composition.
                        setTextState(val);
                        return;
                      }
                      if (["insertFromPaste", "insertFromDrop"].includes((e.nativeEvent as InputEvent).inputType)) {
                        setMention(null);
                        setText(val);
                        answerWhileTyping(val);
                        return;
                      }
                      onComposerChange(val, e.target.selectionStart);
                    }}
                    onKeyDown={onKey}
                    onPaste={onPaste}
                    placeholder={
                      reply
                        ? tr("回复{name}的问题 #{seq}…", { name: reply.name, seq: reply.seq })
                        : quickAssign
                          ? tr("输入要交给「{name}」的任务说明…", { name: quickAssign.name })
                          : conv?.title && !phone
                            ? tr("给 {title} 发消息", { title: conv.title })
                            : tr("发消息")
                    }
                    aria-label={tr("消息内容")}
                    rows={composer.rows}
                    data-wide={webPhone && composer.wide ? true : undefined}
                    maxLength={config?.max_message_chars}
                  />
                  {canRecordVoice && (
                    <button
                      type="button"
                      ref={mic}
                      disabled={sending}
                      className="icon-btn mic-btn"
                      title={tr("录音速记")}
                      aria-label={tr("录音速记")}
                      onClick={() => {
                        ++replyRequest.current;
                        setDropNotice("");
                        setRecording(true);
                      }}
                    >
                      <Icon name="mic" size={18} />
                    </button>
                  )}
                  <button
                    className={`send ${quickAssign && !reply ? "assign-send" : ""}${actionLabel ? " text-send" : ""}`}
                    onClick={() => send()}
                    disabled={!canSend}
                    aria-label={actionName}
                    aria-busy={sending}
                    title={sending ? tr("发送中…") : actionName}
                  >
                    {actionLabel ? <span className="send-arrow">{actionLabel}</span> : <Icon name="arrowUp" size={17} className="send-arrow" />}
                    {sending && <Icon name="refresh" size={16} className="send-busy" />}
                  </button>
                </div>
              )}
            </div>
            {(uploading || failed) && (
              <div className="limits muted small busy">
                {uploading ? tr("正在上传，完成后才能发送") : pending.some((p) => p.status === "error" && !p.restored) ? tr("有附件上传失败，请重试或移除") : tr("有附件没传完，请重新选择或移除")}
                {config && tr(" · 单个文件最大 {v}", { v: formatBytes(config.max_upload_bytes) })}
              </div>
            )}
          </>
        )}
      </footer>

      {dragActive && (
        <div className="drop-overlay" aria-hidden="true">
          <div>{conv?.archived ? tr("会话「{title}」已归档，不能添加附件", { title: conv.title }) : tr("松开以上传文件到「{v}」", { v: conv?.title ?? tr("当前会话") })}</div>
        </div>
      )}
      {clipping && !readOnly && (
        <WebClipModal initialUrl={clipUrl} quick={clipping === "quick"}
          conversationId={conversationId}
          conversationTitle={conv?.title}
          defaultPrivate={conv?.private}
          defaultAutoIndex={conv?.auto_index}
          onClose={() => setClipping(false)}
          onClipped={(res, submittedUrl) => {
            if (clipUrl === submittedUrl && drafts.get(compKey) === clipDraft) {
              setText("", (readDraftEntry(`message:${conversationId}`)?.revision ?? null) === (clipDraft?.revision ?? null));
            }
            setClipping(false);
            onChanged();
            if (res.conversation_id === conversationId) {
              merge([res.message]);
              scrollToBottom();
            } else {
              window.location.hash = spaceHash(`#/c/${res.conversation_id}`);
            }
          }}
        />
      )}
      {lightbox && (
        <FileViewer
          target={lightbox}
          readOnly={readOnly || !!conv?.archived}
          canModerate={canManageSpace}
          currentUserId={currentUserId}
          conversationId={conversationId}
          conversationTitle={conv?.title}
          onClose={() => setLightbox(null)}
          onLocate={(seq, attachmentId) => { void locate(seq, attachmentId); }}
          onDelete={(att) => deleteAttachment(att, lightbox)}
          deleting={deleting}
        />
      )}
      {conv && (
        <ConversationQrModal
          open={qrOpen}
          onClose={() => setQrOpen(false)}
          conversationId={conversationId}
          conversationTitle={conv.title}
          spaceId={getActiveSpaceId()}
          spaceName={spaceName}
          canManageSpace={canManageSpace}
          isArchived={Boolean(conv.archived)}
          readOnly={readOnly}
          publicBaseUrl={config?.public_base_url}
        />
      )}
    </div>
    </TeamLooks.Provider>
  );
}

// "文件转存：已存 12 / 57 个，未完成（3 个原件缺失）": stored means verified and attached here.
function transferLine(t: TransferSummary): string {
  const c = t.counts;
  const notes = [
    c.missing_source && tr("{missing_source} 个原件找不到", { missing_source: c.missing_source }),
    c.failed && tr("{failed} 个校验失败", { failed: c.failed }),
    c.undecided && tr("{undecided} 个待你决定", { undecided: c.undecided }),
    c.excluded && tr("{excluded} 个已排除", { excluded: c.excluded }),
    c.removed_after_storing && tr("{removed_after_storing} 个存入后被删除", { removed_after_storing: c.removed_after_storing }),
  ].filter(Boolean);
  return tr("文件转存：已存 {stored} / {selected} 个，{v}{v2}", { stored: c.stored, selected: c.selected, v: t.complete ? tr("已完成") : tr("未完成"), v2: notes.length ? tr("（{v}）", { v: notes.join(tr("，")) }) : "" });
}

/** The agents granted this conversation one by one, each checked to be withdrawn when it becomes 私密. */
function PrivateChoices({ granted, withdraw }: { granted: HandoffToken[]; withdraw: Set<string> }) {
  const [, rerender] = useState(0);
  return (
    <>
      <p>{tr("私密后，只有你单独授权的智能体能访问它。范围是「全部会话（私密的除外）」的令牌和旧版令牌，从下一次请求起就访问不到了。私密只限制智能体的访问，不是加密；你自己的使用、搜索和导出不受影响。")}</p>
      {granted.length > 0 ? (
        <fieldset className="private-choices">
          <legend className="small">{tr("已单独授权这个会话的智能体（勾选的将被撤销访问）")}</legend>
          {granted.map((t) => (
            <label key={t.id} className="check-row">
              <input
                type="checkbox"
                checked={withdraw.has(t.id)}
                onChange={(e) => {
                  if (e.target.checked) withdraw.add(t.id);
                  else withdraw.delete(t.id);
                  rerender((n) => n + 1);
                }}
              />
              {tr("撤销「{name}」的访问", { name: t.name })}
            </label>
          ))}
          <p className="muted small">{tr("不勾选的智能体继续能访问。令牌本身不会被吊销。")}</p>
        </fieldset>
      ) : (
        <p className="muted small">{tr("目前没有单独授权这个会话的智能体。")}</p>
      )}
    </>
  );
}

/** The question the composer answers: enough to say so, and to bind the answer on the server. */
interface ReplyTarget {
  workId: string;
  questionId: string;
  seq: number;
  name: string; // the executor's name
  text: string; // the question
  title: string; // the task
}
type ReplyIssue =
  | { code: "question_answered" | "question_superseded" | "question_expired" | "not_waiting"; current: { message_id: string; seq: number; text: string } | null }
  | { code: "earlier_draft"; earlier: string; decision: boolean };

/** Above the composer while it answers a question: whom and which question, the sources going with it, and
 *  what to do when the question changed or an earlier draft exists. Cancelling keeps the text. */
function ReplyBar({ reply, sending, issue, canConvert, materials, onLocate, onRemoveMaterial, onCancel, onRebind, onUseEarlier, onKeepCurrent, setAside, onMakeMessage }: {
  onMakeMessage?: () => void; // the reply began by typing under the question: keep the text, send it as a message
  setAside: string | null;
  reply: ReplyTarget;
  sending: boolean;
  issue: ReplyIssue | null;
  materials: Message[];
  onLocate: () => void;
  onRemoveMaterial: (id: string) => void;
  canConvert: boolean;
  onCancel: (convert?: boolean) => void;
  onRebind: (questionId: string) => void;
  onUseEarlier: (how: "replace" | "append") => void;
  onKeepCurrent: () => void;
}) {
  return (
    <div className={`reply-bar${issue && issue.code !== "earlier_draft" ? " stale" : ""}`} role="group" aria-label={tr("正在回复问题")}>
      <div className="reply-main">
        <Icon name="reply" size={15} />
        <div className="reply-text">
          <button className="link-btn reply-who" onClick={onLocate} title={tr("定位到这个问题")}>
            {tr("回复{name} · 问题 #{seq}", { name: reply.name, seq: reply.seq })}
          </button>
          <span className="reply-q">{reply.text}</span>
          <span className="muted small">{tr("任务：{title}", { title: reply.title })}</span>
        </div>
        {onMakeMessage ? (
          <button type="button" className="btn small" disabled={sending} onClick={onMakeMessage}>{tr("改为普通消息")}</button>
        ) : (
          <button className="icon-btn" disabled={sending} onClick={() => onCancel()} aria-label={tr("取消回复（草稿保留）")} title={tr("取消回复（草稿保留）")}>
            <Icon name="close" size={16} />
          </button>
        )}
      </div>
      {setAside !== null && <p className="muted small reply-aside">{tr("你正在写的消息已暂存，回答发出或取消回复后会放回输入框。")}</p>}
      {materials.length > 0 && (
        <ul className="reply-materials" aria-label={tr("随回答提供的资料")}>
          {materials.map((m) => (
            <li key={m.id}>
              <span>#{m.seq}</span> <span className="work-excerpt">{m.text ? m.text.slice(0, 60) : tr("{n} 个附件", { n: m.attachments.length })}</span>
              <button className="icon-btn" aria-label={tr("移除资料 #{seq}", { seq: m.seq })} onClick={() => onRemoveMaterial(m.id)}>
                <Icon name="close" size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {issue?.code === "earlier_draft" && (
        <div className="reply-issue" role="status">
          <p>{tr("在任务面板里还有一份没发出的回答：")}</p>
          <blockquote>{issue.earlier}</blockquote>
          {issue.decision && <p className="muted small">{tr("它被标记为“已确认的决定”；回答问题时不会带上这个标记。")}</p>}
          <div className="row">
            <button className="btn small" onClick={() => onUseEarlier("replace")}>{tr("改用它")}</button>
            <button className="btn small" onClick={() => onUseEarlier("append")}>{tr("接在后面")}</button>
            <button className="btn small ghost" onClick={onKeepCurrent}>{tr("保留现在的内容")}</button>
          </div>
        </div>
      )}
      {issue && issue.code !== "earlier_draft" && (
        <div className="reply-issue" role="alert">
          <p>
            {issue.code === "question_answered"
              ? tr("这个问题已经有人回答了，你的回答没有发出。内容和资料都已保留。")
              : issue.code === "question_superseded"
                ? tr("执行者提出了新的问题，你的回答没有发出。内容和资料都已保留。")
                : issue.code === "question_expired"
                  ? tr("这个问题已超过回答期限，任务已自动取消，你的回答没有发出。内容和资料都已保留。")
                  : tr("这个任务已不再等待回答，你的回答没有发出。内容和资料都已保留。")}
          </p>
          <div className="row">
            {issue.current && <button className="btn small" onClick={() => onRebind(issue.current!.message_id)}>{tr("改为回复问题 #{seq}", { seq: issue.current.seq })}</button>}
            <button className="btn small ghost" onClick={() => onCancel(canConvert)}>{canConvert ? tr("改为普通消息") : tr("取消回复（草稿保留）")}</button>
          </div>
        </div>
      )}
    </div>
  );
}
