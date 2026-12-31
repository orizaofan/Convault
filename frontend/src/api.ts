import { createFileHasher, type FileHasher } from "./sha256Worker";
import { localizeServerText, tr } from "./i18n";
import { getStorageUserId, scopedPrefix } from "./storageScope";
// Thin API client. Session cookie auth + double-submit CSRF header.

export type UserRole = "admin" | "user";
export type SpaceRole = "owner" | "admin" | "member" | "viewer";
export type SpaceKind = "project" | "external_group" | "external_room";
export type DurationUnit = "day" | "week" | "month";

export interface SpaceSummary {
  id: number;
  room_owner?: string;
  kind?: SpaceKind;
  name: string;
  description: string;
  status: string;
  role: SpaceRole | null;
  member_count: number;
  max_members: number;
  storage_quota_bytes: number | null;
  archived: boolean;
  archived_at: string | null;
  created_at: string;
  conversation_count?: number;
  attachment_bytes?: number;
}

export interface SpaceMemberItem {
  user_id: number;
  username: string;
  avatar_url?: string | null;
  role: SpaceRole;
  disabled: boolean;
  joined_at: string;
}

export interface SpaceInviteItem {
  include_signup?: boolean;
  offered_agent_count?: number;
  pending_agent_count?: number;
  id: string;
  space_id: number;
  role: "member" | "admin" | "viewer" | "external";
  state: "open" | "revoked" | "expired" | "used";
  note: string;
  max_uses: number;
  use_count: number;
  uses_left: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface SpaceDetail extends SpaceSummary {
  can_manage: boolean;
  members: SpaceMemberItem[];
  invites: SpaceInviteItem[];
}

export interface SpaceInvitePreview {
  include_signup?: boolean;
  space_id: number;
  space_kind?: SpaceKind;
  space_name: string;
  space_description: string;
  role: "member" | "admin" | "viewer" | "external";
  note: string;
  member_count: number;
  max_members: number;
  is_full: boolean;
  uses_left: number;
  expires_at: string;
}

export interface AgentExtensionRedemptionItem {
  id: string;
  space_id: number;
  space_name: string;
  redeemed_by: string | null;
  added_seconds: number;
  new_expires_at: string | null;
  redeemed_at: string;
  revoked: boolean;
  revoked_at: string | null;
}

export interface AgentExtensionKeyItem {
  id: string;
  agent_id: string;
  space_id: number | null;
  space_name: string | null;
  key_prefix: string;
  duration_unit: DurationUnit;
  duration_value: number;
  duration_seconds: number;
  max_uses: number;
  use_count: number;
  uses_left: number;
  state: "open" | "used" | "expired" | "revoked";
  note: string;
  key_expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  reclaimed_at: string | null;
  active_redemption_count: number;
  redemptions: AgentExtensionRedemptionItem[];
}

export interface Me {
  kind: "user";
  user_id: number;
  username: string;
  role: UserRole;
  avatar_url?: string | null;
  has_password?: boolean;
  google_email?: string | null;
  google_enabled?: boolean;
  onboarding_pending?: boolean;
  bot_risk_ack?: boolean;
  storage_quota_bytes?: number | null;
}

export interface SelfHostSettings {
  public_base_url: string;
  mcp_url: string;
  default_user_quota_bytes: number;
  default_space_quota_bytes: number;
  global_fallback_quota_bytes: number;
  google_oauth: {
    enabled: boolean;
    client_id: string | null;
    javascript_origin: string;
    callback_url: string;
    allowed_domains: string[];
    allowed_emails_count: number;
  };
}

export interface AdminUser {
  id: number;
  username: string;
  role: UserRole;
  status: string;
  disabled: boolean;
  disabled_at: string | null;
  tenant_schema: string;
  storage_quota_bytes: number | null;
  avatar_url?: string | null;
  google_email?: string | null;
  created_at: string;
  conversation_count?: number;
  attachment_bytes?: number;
}

export interface SignupInvite {
  id: string;
  state: "open" | "revoked" | "expired" | "used";
  note: string | null;
  max_uses: number;
  use_count: number;
  uses_left: number;
  default_quota_bytes: number | null;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  secret?: string;
  url?: string;
}

export interface SignupInvitePreview {
  state: "open" | "revoked" | "expired" | "used";
  note: string | null;
  uses_left: number;
  expires_at: string;
  google_enabled?: boolean;
}

export interface AccountUsage {
  user_id: number;
  username: string | null;
  role: UserRole;
  avatar_url?: string | null;
  avatar_source?: string | null;
  has_password?: boolean;
  google_email?: string | null;
  google_enabled?: boolean;
  conversation_count: number;
  quota_bytes: number;
  storage: {
    attachment_bytes: number;
    attachment_count: number;
    by_kind: { kind: string; bytes: number; count: number }[];
    top_conversations: { id: string; title: string; archived: boolean; bytes: number; count: number }[];
  };
}

export interface Attachment {
  id: string;
  conversation_id: string;
  message_id: string | null;
  status: "staged" | "bound";
  original_name: string;
  reported_mime: string | null;
  detected_mime: string | null;
  size_bytes: number;
  sha256: string;
  created_at: string;
  source_kind: string;
  image_width: number | null;
  image_height: number | null;
  previewable_image: boolean;
  provenance?: { role?: "generated"; work_item_id?: string; run_id?: string; token_id?: string } | null;
  preview?: PreviewKind | null; // how the app can show it in the viewer
  text_preview?: boolean; // readable as text in the viewer (GET /api/attachments/{id}/text checks the bytes)
  revision?: { group_id: string; revises_attachment_id: string | null; note: string | null } | null;
}

export type PreviewKind = "image" | "gif" | "svg" | "video" | "audio" | "pdf" | "archive" | "office";

export type OfficePreviewData =
  | {
      kind: "pptx";
      total_pages: number;
      truncated: boolean;
      notice: string;
      slides: { page: number; text: string; notes: string }[];
      plain_text: string;
    }
  | {
      kind: "docx";
      truncated: boolean;
      notice: string;
      paragraphs: string[];
      plain_text: string;
    }
  | {
      kind: "xlsx";
      total_sheets: number;
      truncated: boolean;
      notice: string;
      sheets: { name: string; rows: string[][]; truncated_rows: boolean }[];
      plain_text: string;
    };

export interface ArchiveEntry {
  path: string;
  display_path: string;
  size_bytes: number;
  compressed_bytes: number;
  is_dir: boolean;
  encrypted: boolean;
  previewable: boolean;
  preview_kind?: "text" | "image" | "office" | "pdf" | null;
}

export interface ArchiveListing {
  total_entries: number;
  truncated: boolean;
  total_uncompressed_bytes: number;
  entries: ArchiveEntry[];
}

export interface ArchiveEntryText {
  path: string;
  display_path: string;
  size_bytes: number;
  truncated: boolean;
  encoding: string;
  kind?: "text" | "office";
  notice?: string | null;
  text: string;
  office?: OfficePreviewData;
}

/** Declared versions of one deliverable (services/revisions.py), oldest first. */
export type RevisionVersion =
  | { version: number; attachment_id: string; available: false; reason: string }
  | {
      version: number;
      attachment_id: string;
      available: true;
      original_name: string;
      size_bytes: number;
      sha256: string;
      mime: string | null;
      preview: PreviewKind | null;
      text_preview?: boolean;
      image_width: number | null;
      image_height: number | null;
      created_at: string;
      message_id: string | null;
      seq: number | null;
      work_item_id: string | null;
      by: { kind: "user" } | { kind: "token"; token_id: string; name: string | null } | { kind: "im"; provider: string } | null;
      author_user_id?: number | null;
      author_name?: string | null;
      change_note: string | null;
      message_text: string | null; // the submitting message's own words
      round: ResultRound | null; // the task round (result) this file was delivered in
      role: "original" | "generated";
      revises_attachment_id: string | null;
      based_on_version?: number | null;
      based_on_available?: boolean;
      based_on_older?: boolean;
    };
export interface RevisionFamily {
  conversation_id?: string;
  attachment_id: string;
  linked: boolean;
  versions: RevisionVersion[];
  latest_attachment_id: string | null;
}

export interface MessageSource {
  kind: string;
  author_user_id?: number | null; // shared project space: authenticated web author
  author_name?: string | null;
  author_avatar_url?: string | null;
  token_id?: string | null; // kind "agent": the Recorder token that wrote it
  provider?: string;
  sender?: {
    display_name?: string | null;
    external_id?: string | null;
    username?: string | null;
    label?: string | null; // agent: client-supplied, unverified
    token_name?: string | null;
    // agent: client-reported original source of the material (never identity)
    original?: { author?: string; origin?: string; url?: string; reported_by_client: true } | null;
  } | null;
  original_event_at?: string | null;
  external_chat_id?: string;
  provider_metadata?: Record<string, any> | null;
}

export type MentionMember = Pick<SpaceMemberItem, "user_id" | "username">;
export interface MemberNotice {
  id: string;
  conversation_id: string;
  seq: number;
  author_name: string;
  title: string;
  count: number;
}

export interface QuotedPreview {
  edited_at?: string | null;
  message_id: string;
  seq?: number;
  speaker?: string;
  speaker_kind?: string;
  excerpt?: string;
  attachment_count?: number;
  deleted?: boolean;
}

export interface Message {
  board_snapshot?: { version: number; ids: string[] };
  id: string;
  client_message_id?: string | null;
  conversation_id: string;
  seq: number;
  text: string;
  created_at: string;
  source: MessageSource;
  attachments: Attachment[];
  deleted_attachment_count?: number;
  pinned?: boolean;
  pinned_at?: string | null;
  edited_at?: string | null; // the web admin corrected the text; source still names the author
  text_revision?: number;
  work?: { work_item_id: string; kind: WorkEntryKind; changes?: string; collection_warning?: string; material_ids: string[]; run_id: string | null; details?: string | null; round?: number | null; answers_question_id?: string; expires_at?: string | null; options?: QuestionOption[]; risk_signals?: RiskSignal[] } | null;
  risk_signals?: RiskSignal[];
  forward?: ForwardCard | null;
  requirement_brief?: RequirementBrief | null;
  reply_to_message_id?: string | null;
  reply_to?: QuotedPreview | null;
  quoted?: QuotedPreview[];
  mentioned_members?: MentionMember[];
  mention_pending?: boolean;
  summary?: { text: string; at: string | null; by_name: string | null; by_token_id: string | null } | null;
  summary_requested_at?: string | null;
  previous_correction?: Message["correction_check"];
  correction_check?: {
    state: "pending" | "done";
    more: boolean;
    impact?: string;
    decision?: string;
    findings?: {
      seq: number;
      status: "changed" | "unchanged" | "uncertain";
      reason: string;
      original?: string;
      draft?: string;
    }[];
  } | null;
}

export type RequirementBriefStatus = "drafting" | "draft" | "pending_confirmation" | "changes_requested" | "locked";

export interface RequirementBriefReviewer {
  kind: "user" | "token";
  user_id?: number | null;
  token_id?: string | null;
  name: string;
}

export interface RequirementBriefResponseItem {
  kind: "user" | "token";
  user_id?: number | null;
  token_id?: string | null;
  name: string;
  decision: "confirmed" | "changes_requested";
  note?: string | null;
  version: number;
  evidence: string;
  at: string;
}

export interface RequirementBriefSource {
  message_id: string;
  seq: number;
  speaker: string;
  text_revision: number;
  excerpt: string;
}

export interface RequirementBrief {
  brief_id: string;
  version: number;
  status: RequirementBriefStatus;
  title: string;
  hint?: string | null;
  objective: string;
  requirements: string[];
  exclusions: string[];
  deliverables: string[];
  open_questions: string[];
  source_messages: RequirementBriefSource[];
  attachment_ids: string[];
  created_by?: { user_id: number | null; name: string } | null;
  summarizer?: { token_id: string; token_name: string; request_id: string; requested_at: string | null; drafted_at: string | null } | null;
  auto_pin: boolean;
  auto_publish?: boolean;
  evidence: string | null;
  reviewers: RequirementBriefReviewer[];
  responses: RequirementBriefResponseItem[];
  locked_at: string | null;
  dispatched_work_item_ids: string[];
  history: {
    version: number;
    status: string;
    title: string;
    objective: string;
    requirements: string[];
    evidence: string | null;
    responses: RequirementBriefResponseItem[];
    archived_at: string;
  }[];
}

export interface RequirementBriefCandidates {
  conversation_id: string;
  private: boolean;
  in_shared_space: boolean;
  steward_token_id: string | null;
  steward_paused: boolean;
  summarizers: {
    token_id: string;
    name: string;
    is_steward: boolean;
    steward_paused: boolean;
    presence: string;
    has_webhook: boolean;
    in_scope: boolean;
    needs_private_grant: boolean;
  }[];
  human_reviewers: {
    kind: "user";
    user_id: number;
    name: string;
    role: string;
    is_self: boolean;
  }[];
  agent_reviewers: {
    kind: "token";
    token_id: string;
    name: string;
    is_executor: boolean;
    is_invitation_participant: boolean;
  }[];
}

/** A forwarded-records card (services/forwards.py view): a snapshot, reference material only. */
export interface ForwardCard {
  collection?: boolean;
  previous?: boolean;
  scope: "same_conversation" | "shared_copy";
  source_conversation_id?: string;
  forwarded_at: string;
  note: string | null;
  entries: {
    seq: number;
    erased?: boolean;
    source_message_id?: string;
    source_conversation_id?: string;
    speaker?: { kind: string; name: string; original_author?: string };
    at?: string;
    text?: string;
    source_edited_later?: boolean;
    attachments: { attachment_id: string; original_name: string; available?: boolean }[];
  }[];
}

// ------------------------------------------------------------------ work items (services/work.py)

export type WorkStatus = "pending" | "in_progress" | "waiting_for_user" | "completed" | "failed" | "cancelled";
export type WorkEntryKind = "instruction" | "follow_up" | "decision" | "answer" | "question" | "result";

export type RiskSeverity = "info" | "warn" | "high";
export type AgentDispatchMode = "open" | "confirm_high_risk" | "confirm_others" | "discuss_only";

export interface RiskSignal {
  code: string;
  category: string;
  direction: "inbound" | "outbound" | string;
  severity: RiskSeverity;
  summary: string;
  matches: string[];
}

export interface RiskRuleDescriptor {
  code: string;
  category: string;
  direction: string;
  severity: RiskSeverity;
  summary: string;
  builtin: boolean;
}

export interface AgentParticipationPolicy {
  dispatch_mode: AgentDispatchMode;
  workspace_role?: string;
  disabled_rules: string[];
  extensions?: Record<string, unknown>;
}

export interface TransferSummary {
  transfer_id: string;
  label: string;
  complete: boolean;
  status: string;
  counts: {
    selected: number;
    stored: number;
    verified_not_attached: number;
    sending: number;
    waiting: number;
    missing_source: number;
    failed: number;
    excluded: number;
    undecided: number;
    removed_after_storing: number;
  };
}

export type WorkRead = (items: WorkSummary[], requestedAt: number, source?: "continue" | { conversationId: string }, membership?: string[]) => void;
export type WorkCache = Record<string, { item: WorkSummary; requestedAt: number }>;

/** Collaboration work nobody is carrying forward (services/stuck.py). */
export interface StuckInfo {
  reason: "failed" | "cancelled" | "question_expired" | "interrupted" | "unavailable" | "unassigned" | "declined";
  synthesis_id: string | null;
  synthesis_title: string | null;
  can_skip: boolean;
}

export interface WorkSummary {
  attachment_required?: boolean;
  stuck?: StuckInfo; // 任务 view only
  grouped_results?: { work_item_id: string; title: string }[];
  dispatch?: { branch_ids: string[]; planner_id: string | null };
  parallel_group_id?: string | null;
  work_item_id: string;
  title: string;
  status: WorkStatus;
  executor: { token_id: string; name: string | null; has_webhook?: boolean } | null;
  conversation_id: string;
  conversation_title: string | null;
  created_at: string;
  updated_at: string;
  next_step: string | null;
  latest_delivery?: { round: number; seq: number; filenames: string[] };
  latest_result_message_id: string | null; // distinguish successive delivered rounds
  outstanding_inputs: number; // inputs no result has taken into account yet
  requirements?: { capabilities: string[]; memory_mb?: number; disk_mb?: number } | null;
  waiting?: { code: string; reason: string; missing?: string[]; owner_user_id?: number; dispatch_mode?: AgentDispatchMode; risk_signals?: RiskSignal[] } | null; // why a pending task is not being worked on
  risk_signals?: RiskSignal[];
  handoff_request?: {
    run_id?: string;
    to_token_id: string;
    to_token_name?: string | null;
    requested_at: string;
    deadline_at: string;
  } | null;
  phase?: WorkPhase; // where it stands, from the records (services/work.py phase)
  excerpt?: WorkExcerpt | null; // 任务 view only: the one stored record that helps act
  action?: WorkAction; // 任务 view only
}

export type WorkPhaseCode =
  | "needs_answer"
  | "additions_pending"
  | "result_new"
  | "delivered"
  | "failed"
  | "running"
  | "stalled"
  | "executor_revoked"
  | "unassigned"
  | "waiting_capability"
  | "owner_paused"
  | "awaiting_agent_owner"
  | "waiting_dependency"
  | "executor_unavailable"
  | "waiting_capacity"
  | "waiting_executor"
  | "waiting_claim"
  | "cancelled";
export interface WorkPhase {
  code: WorkPhaseCode;
  new_result: boolean; // a delivered result not opened yet on any device (opening is not accepting)
  outstanding_inputs: number;
  reason?: string;
  missing?: string[];
  owner_user_id?: number;
  heartbeat_at?: string;
  executor_presence?: Presence;
  executor_last_poll_at?: string | null;
  executor_last_seen_at?: string | null;
  executor_wake?: "webhook" | null;
  wake_receipt?: { ok: boolean; at: string };
  assessed_at?: string;
  claimed_at?: string;
  attempt?: number;
  question_expires_at?: string | null;
}
export interface WorkExcerpt {
  kind: "question" | "addition" | "result" | "progress";
  text: string;
  message_id?: string;
  files?: number;
  round?: number;
}
export type WorkAction = "answer" | "approve_execution" | "continue_additions" | "open_result" | "continue" | "follow" | "change_executor" | "assign_executor" | "setup_executor";
export interface ContinueSection {
  total?: number;
  page?: number;
  page_size?: number;
  key: "needs_you" | "approvals" | "stuck" | "reviews" | "new_results" | "additions" | "in_motion" | "recent";
  items: WorkSummary[];
}

/** What an executor's runtime last reported (services/capacity.py status_dict); unverified. */
export interface ExecutorStatusInfo {
  host_label: string | null;
  capabilities: string[];
  max_concurrent: number;
  measurements: {
    cpu_count?: number;
    cpu_quota_cores?: number;
    memory_limit_bytes?: number;
    usable_memory_bytes?: number;
    disk_free_bytes?: number;
    unavailable?: string[];
    // Limits covering the executor's whole process tree (cgroup), or none: then only advisory.
    enforcement?: { scope: "process_tree" | "none"; memory_max_bytes?: number; cpu_quota_cores?: number; tasks_max?: number; runner?: string | null };
    last_poll?: { exit_code: number | null; finished_at: string; problem: string | null }; // how the runner's previous poll ended
  };
  reported_at: string;
  fresh: boolean;
}

export interface WorkFile {
  attachment_id: string;
  original_name: string;
  size_bytes: number;
  sha256: string;
  mime: string | null;
  role: "original" | "generated";
  preview?: PreviewKind | null;
  text_preview?: boolean;
  revision?: { group_id: string; revises_attachment_id: string | null; note: string | null };
}

export type WorkMaterial =
  | { type: "message"; id: string; available: false; reason: string; referenced_in: number[] }
  | { type: "attachment"; id: string; available: false; reason: string; referenced_in: number[] }
  | { type: "message"; id: string; seq: number; available: true; text_excerpt: string; created_at: string; attachment_ids: string[]; referenced_in: number[] }
  | ({ type: "attachment"; available: true; in_message: { message_id: string; seq: number } | null; referenced_in: number[] } & WorkFile);

/** A ready answer the executor offered. Its label is sent as the answer. */
export interface QuestionOption {
  label: string;
  detail?: string;
  recommended?: boolean;
}

export interface WorkEntry {
  options?: QuestionOption[]; // questions
  seq: number;
  message_id: string;
  kind: WorkEntryKind;
  text: string;
  created_at: string;
  by: { kind: "user" } | { kind: "token"; token_id: string; token_name: string | null } | { kind: "im"; provider: string };
  material_ids?: string[];
  incorporated?: boolean | null;
  answered?: boolean;
  expires_at?: string | null;
  run_id?: string | null;
  files?: WorkFile[];
  details?: string | null;
  round?: number; // results: 第 n 轮
  handled_seqs?: number[]; // results: the inputs this round took care of
  sources?: { attachment_id: string; original_name: string | null; available: boolean }[]; // files those inputs referenced
}

export interface ResultRound {
  number: number;
  work_item_id: string;
  message_id: string;
  seq: number;
  files: { attachment_id: string; original_name: string; preview: PreviewKind | null }[];
}

export interface WorkRun {
  dependency_basis?: import("./components/WorkRelations").WorkRelation[];
  run_id: string;
  attempt: number;
  executor: { token_id: string; name: string | null } | null;
  status: "active" | "waiting" | "completed" | "failed" | "interrupted" | "superseded" | "released";
  claimed_at: string;
  heartbeat_at: string;
  lease_expires_at: string;
  lease_expired: boolean;
  finished_at: string | null;
  progress: string | null;
  inputs_through_seq: number;
  session_hint: string | null;
}

export interface WorkOverview {
  stuck?: StuckInfo;
  collaboration?: import("./collaboration").CollaborationView | null;
  relationships?: import("./components/WorkRelations").WorkRelation[];
  work_item: WorkSummary & { objective: string; web_url: string };
  instructions: WorkEntry[];
  not_yet_incorporated_seqs: number[];
  questions: WorkEntry[];
  open_question: WorkEntry | null;
  results: WorkEntry[];
  latest_result: WorkEntry | null;
  materials: WorkMaterial[];
  runs: WorkRun[];
  current_run: WorkRun | null;
  next_actions: string[];
  resume?: WorkResume;
}

export interface HandoffEntry {
  text: string;
  sources?: string[];
  erased?: boolean;
}
/** GET work item: resume (derived from the records on every read) */
export interface WorkResume {
  latest_result: { round: number } | null;
  outstanding: { not_yet_incorporated_seqs: number[]; blockers: string[] };
  handoff_note: {
    facts: HandoffEntry[];
    decisions: HandoffEntry[];
    suggestions: HandoffEntry[];
    git?: {
      repo?: string;
      branch?: string;
      commit?: string;
      pr_url?: string;
    } | null;
    next_step: string | null;
    written_by: { token_name: string; attempt: number };
    written_at: string;
    current: boolean;
    out_of_date_because: string[];
  } | null;
}

export type Presence = "polling" | "connected" | "silent" | "never" | "unavailable";
export interface AgentBio { description: string; tags: string[] }

export interface Executor {
  assignable_by_you?: boolean;
  profile?: AgentBio;
  legacy_space_scope?: boolean;
  token_id: string;
  name: string;
  has_access: boolean;
  has_webhook?: boolean;
  permissions: string[];
  presence?: Presence; // from the executor's own status reports, not from any use of its token
  last_poll_at?: string | null;
  busy?: string | null; // why it cannot start another attempt now
  dispatch_mode?: AgentDispatchMode;
  owner_user_id?: number;
}

export type TopologyMachineState =
  | "stalled"
  | "executing"
  | "waiting_user"
  | "ready"
  | "standby"
  | "busy_elsewhere"
  | "paused"
  | "observer"
  | "unavailable";

export interface TopologyMachine {
  token_id: string;
  name: string;
  role_kind: "executor" | "observer";
  has_access: boolean;
  assignable_by_you: boolean;
  state: TopologyMachineState;
  presence: Presence;
  has_webhook: boolean;
  last_poll_at: string | null;
  host_label: string | null;
  capabilities: string[];
  max_concurrent: number;
  running_here: number;
  running_elsewhere: number;
  active_work_ids: string[];
  profile?: AgentBio;
}

export function canAssignMachine(m: TopologyMachine): boolean {
  return m.role_kind === "executor" && m.has_access && m.assignable_by_you &&
    m.state !== "paused" && m.state !== "unavailable";
}

export interface TopologyBranch {
  work_item_id: string;
  title: string;
  status: WorkStatus;
  phase?: WorkPhase;
  executor: { token_id: string; name: string | null } | null;
  attempt: number | null;
  heartbeat_at: string | null;
  lease_expired: boolean;
  updated_at: string;
}

export interface TopologyGroupLink {
  id: string;
  kind: "depends_on" | "review";
  source_group_id: string;
  source_work_item_id: string;
  title: string;
  blocked: boolean;
  stale: boolean;
}

export interface TopologyTaskGroup {
  group_id: string;
  title: string;
  is_parallel: boolean;
  open: boolean;
  dominant_status: WorkStatus;
  executing_machine_count: number;
  active_machine_count: number;
  total_branch_count: number;
  completed_branch_count: number;
  updated_at: string;
  branches: TopologyBranch[];
  links: TopologyGroupLink[];
}

export interface ConversationTopology {
  conversation: { id: string; title: string };
  counts: {
    callable_machines: number;
    executing_machines: number;
    waiting_user_machines: number;
    ready_machines: number;
    standby_machines: number;
    busy_elsewhere_machines: number;
    paused_machines: number;
    observer_agents: number;
    ungranted_executors: number;
    open_groups: number;
    total_groups: number;
    parallel_active_groups: number;
  };
  machines: TopologyMachine[];
  task_groups: TopologyTaskGroup[];
}

export type ToolTraceSource = "mcp" | "webhook" | "agent";

export interface ToolTraceItem {
  id: number | string;
  created_at: string;
  source: ToolTraceSource;
  token_id: string | null;
  token_name: string | null;
  tool_name: string;
  ok: boolean;
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  conversation_id: string | null;
  conversation_title: string | null;
  work_item_id: string | null;
  work_title: string | null;
  run_id: string | null;
  message_id: string | null;
  summary: Record<string, unknown>;
}

export interface ToolTraceStats {
  total_24h: number;
  errors_24h: number;
  active_tokens_24h: number;
}

export interface ToolTraceResponse {
  items: ToolTraceItem[];
  stats?: ToolTraceStats;
}

export type ScheduleKind = "daily" | "weekly" | "interval" | "once";

export interface WorkSchedule {
  id: string;
  conversation_id: string;
  title: string;
  instructions: string;
  objective: string | null;
  executor: { token_id: string; name: string | null } | null;
  executor_token_id: string | null;
  kind: ScheduleKind;
  time_of_day: string | null;
  weekdays: number[]; // 0=Mon .. 6=Sun
  interval_minutes: number | null;
  timezone: string;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_work_item_id: string | null;
  last_work_status: WorkStatus | null;
  last_skip_reason: string | null;
  run_count: number;
  created_at: string;
  updated_at: string;
}

export type FileKind = "image" | "document" | "archive" | "audio" | "video" | "other";

/** Content-index state of one file (services/content_index.py file_state). */
export type IndexState = "unsupported" | "not_indexed" | "queued" | "processing" | "done" | "partial" | "no_text" | "failed" | "cancelled" | "outdated";
export interface ContentIndexState {
  state: IndexState;
  searchable: boolean; // extracted text of this file is in the index
  method: "text" | "ocr" | "mixed" | null;
  pages_total: number | null;
  pages_done: number | null;
  chars: number;
  error_code: string | null;
  message: string | null;
  indexed_at: string | null;
  needs_index: boolean;
  retryable: boolean;
}

/** GET /api/conversations/{id}/content-index */
export interface ContentIndexSummary {
  auto_index?: boolean;
  files: number;
  supported: number;
  searchable: number;
  needs_index: number;
  states: Partial<Record<IndexState, number>>;
  running: number;
  current: { attachment_id: string; filename: string; pages_done: number | null; pages_total: number | null } | null;
  action: "build" | "update" | null;
  indexer_alive: boolean;
  supported_formats: string;
  queued?: number;
  cancelled?: number;
}

/** A row of the file drawer: an attachment plus where it was sent. */
export interface FileItem extends Attachment {
  message_seq: number;
  conversation_title?: string | null; // GET /api/files (全部文件) only
  kind: FileKind;
  content_index: ContentIndexState;
  author_user_id?: number | null;
}

export interface Conversation {
  /** Recent participants, independent of unread results and active leases. */
  avatar_token_ids?: string[];
  /** Local suggestion for an ordinary chat. Never sent to the server. */
  suggestedFinish?: import("./characters/ensemble").Finish;
  can_check_correction?: boolean;
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  archived: boolean;
  message_count: number;
  attachment_count: number;
  attachment_bytes: number;
  last_seq: number;
  created_via: string;
  has_description?: boolean;
  /** 私密: agents reach it only through an explicit grant (broad and legacy tokens do not). */
  private?: boolean;
  /** Opt-in: newly sent supported attachments are queued for content indexing automatically. */
  auto_index?: boolean;
  description?: string; // only on single-conversation responses
  description_updated_at?: string | null;
  /** list responses: the newest message, for the preview line (speaker = verified token name for agents) */
  last_message?: { seq: number; speaker: string; speaker_kind: "user" | "agent" | "im"; work_kind?: string | null; token_id: string | null; text: string; file_count: number; at: string | null } | null;
}

export interface ExportStatus {
  export_id: string;
  conversation_id: string;
  status: "pending" | "building" | "ready" | "failed" | "expired" | "revoked";
  ready: boolean;
  created_at: string;
  expires_at: string;
  snapshot: { boundary: { max_seq_inclusive: number }; taken_at: string };
  counts: { messages: number; attachments: number };
  context: { has_description: boolean; pinned_messages: number } | null;
  total_attachment_bytes: number;
  progress: { fraction: number };
  archive: { size_bytes: number; sha256: string } | null;
  error: { code: string; detail: Record<string, unknown> } | null;
}

export interface AppConfig {
  agent_skills?: { name: string; version: string; sha256: string; uri: string }[];
  max_upload_bytes: number; // per file
  upload_chunk_bytes: number; // per request (chunked uploads)
  upload_max_chunk_bytes: number;
  upload_session_ttl_hours: number;
  storage_quota_bytes: number;
  max_attachments_per_message: number;
  max_message_chars: number;
  coordinated_attachments?: boolean;
  export_ttl_hours: number;
  public_base_url: string;
  mcp_url: string;
  staging_default_ttl_hours: number;
  staging_max_ttl_hours: number;
  outbound_messaging_enabled: boolean;
  blob_backend?: "local" | "minio";
}

export type Permission = "read" | "export" | "create_conversations" | "append_messages" | "upload_attachments" | "manage_work" | "execute_work" | "organize";

export type WebhookAuthMode = "standard_webhooks" | "bearer" | "header" | "none";
export type WebhookEventKind = "work_assigned" | "work_answered" | "steward_requested" | "attention";
export interface WebhookDelivery {
  at: string;
  event: string;
  ok: boolean;
  status: number;
  error: string | null;
  latency_ms?: number;
  coalesced_count?: number;
}

export interface TokenWebhook {
  configured: boolean;
  url: string | null;
  auth_mode: WebhookAuthMode;
  header_name: string | null;
  has_secret: boolean;
  events: WebhookEventKind[];
  last_at: string | null;
  last_status: number | null;
  last_error: string | null;
  history?: WebhookDelivery[];
}

export interface ApiToken {
  space_wide?: boolean;
  legacy_space_scope?: boolean;
  organization_agent?: boolean;
  id: string;
  name: string;
  prefix: string;
  permissions: Permission[];
  recorder: boolean;
  all_conversations: boolean;
  legacy: boolean;
  /** explicit grants; with all_but_private, also every conversation not marked 私密 */
  conversations: { id: string; title: string; archived: boolean }[];
  all_but_private: boolean;
  /** set for a participant credential issued by accepting a collaboration invitation */
  invitation_id?: string | null;
  scope_updated_at: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  active: boolean;
  executor_status?: ExecutorStatusInfo | null;
  last_mcp_success_at?: string | null;
  /** Its last check-in as an executor (null: never); ordinary requests do not count. */
  last_check_in_at?: string | null;
  /** When it last claimed a task (null: no claim recorded). Not a sign of current availability. */
  last_claim_at?: string | null;
  /** Attempts it holds now with a live lease. */
  running?: { work: number; steward: boolean };
  /** Optional outbound wake-up webhook (Grok Bot / generic HTTP hook). */
  webhook?: TokenWebhook;
}

export type SearchType = "conversation" | "description" | "message" | "attachment" | "content";

/** One search hit. excerpt_parts is [text, is_match][], rendered as text only (never as HTML). */
export interface Conclusion {
  title: string;
  state: "adopted" | "recorded" | "changed" | "previous" | "draft" | "revision";
  at?: string;
  by?: string;
}
export interface SearchResult {
  conclusion?: Conclusion;
  type: SearchType;
  conversation_id: string;
  conversation_title: string;
  conversation_archived: boolean;
  message_id?: string;
  message_seq?: number;
  attachment_id?: string;
  filename?: string;
  size_bytes?: number;
  // type "content": where in the file the text was found (only PDFs have pages)
  page?: number | null;
  matching_pages?: number[];
  method?: "text" | "ocr";
  previewable_image?: boolean;
  text_preview?: boolean; // attachment / content results: open in the text viewer
  excerpt: string;
  excerpt_parts: [string, boolean][];
  truncated_before: boolean;
  truncated_after: boolean;
  timestamp: string;
  web_url: string;
}

export interface SearchPage {
  items: SearchResult[];
  next_cursor: string | null;
  has_more: boolean;
  terms: string[];
  incomplete?: { content: string; message: string }; // file-content part timed out; the rest is complete
}

/** A token as offered by the agent panel's 授权给智能体 (GET /api/conversations/{id}/agent-access). */
export interface HandoffToken {
  owner_user_id?: number;
  profile?: AgentBio;
  id: string;
  name: string;
  permissions: Permission[];
  expires_at: string | null;
  active: boolean;
  legacy: boolean;
  all_but_private: boolean;
  has_access: boolean;
  /** how it reaches this conversation: granted one by one, or through a broad scope */
  via: "explicit" | "all_but_private" | "legacy" | "space" | null;
  conversation_count: number | null;
  grantable: boolean;
  removable: boolean;
  issue: "revoked" | "expired" | "legacy" | "missing_read_export" | "shared_space" | null;
  issue_text: string | null;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public data: any = null, public retryAfter = 0) {
    super(message);
  }
}

/** Where this build is served: "" normally, "/design-preview" for the temporary preview copy. Every
 *  absolute URL the page builds (API, files, downloads) starts with it. */
export const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

let activeSpaceId: number | null = null;
export function getActiveSpaceId(): number | null {
  return activeSpaceId;
}
export function setActiveSpaceId(id: number | null): void {
  activeSpaceId = id;
}

function shouldAttachSpace(path: string): boolean {
  if (!path.startsWith("/api/")) return false;
  if (
    path.startsWith("/api/auth/") ||
    path.startsWith("/api/account/") ||
    path.startsWith("/api/users/") ||
    path.startsWith("/api/agents") ||
    path.startsWith("/api/organizations") ||
    path.startsWith("/api/org-invites") ||
    path.startsWith("/api/spaces") ||
    path.startsWith("/api/space-invites")
  ) {
    return false;
  }
  return true;
}

export interface OrgInviteItem {
  id: string;
  organization_id: number;
  role: "member" | "admin";
  state: "open" | "expired" | "revoked" | "used";
  note: string | null;
  max_uses: number;
  use_count: number;
  uses_left: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface OrgInvitePreview {
  organization_id: number;
  organization_name: string;
  role: "member" | "admin";
  note: string | null;
  member_count: number;
  max_members: number;
  is_full: boolean;
  uses_left: number;
  expires_at: string;
}

export interface AgentExtensionRedemptionItem {
  id: string;
  space_id: number;
  space_name: string;
  redeemed_by: string | null;
  added_seconds: number;
  new_expires_at: string | null;
  redeemed_at: string;
  revoked: boolean;
  revoked_at: string | null;
}

export interface AgentExtensionKeyItem {
  id: string;
  agent_id: string;
  space_id: number | null;
  space_name: string | null;
  key_prefix: string;
  duration_unit: DurationUnit;
  duration_value: number;
  duration_seconds: number;
  max_uses: number;
  use_count: number;
  uses_left: number;
  state: "open" | "used" | "expired" | "revoked";
  note: string;
  key_expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  reclaimed_at: string | null;
  active_redemption_count: number;
  redemptions: AgentExtensionRedemptionItem[];
}

/** Build a hash route inside the active shared space (or personal space when null). */
export function spaceHash(hash: string, spaceId?: number | null): string {
  const sid = spaceId !== undefined ? spaceId : activeSpaceId;
  const clean = hash.replace(/^#\/?/, "");
  if (sid == null) {
    if (spaceId === null && activeSpaceId != null && !clean.startsWith("personal")) {
      return clean ? `#/personal/${clean}` : "#/personal";
    }
    return clean ? `#/${clean}` : "#/";
  }
  if (/^(?:w\/\d+(?:\/|$)|join\/|space-join\/|org-join\/)/.test(clean)) {
    return `#/${clean}`;
  }
  return clean ? `#/w/${sid}/${clean}` : `#/w/${sid}/`;
}

export const url = (path: string, spaceId: number | null = activeSpaceId) => {
  if (spaceId == null || !shouldAttachSpace(path)) return BASE + path;
  const hashIdx = path.indexOf("#");
  const main = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const frag = hashIdx >= 0 ? path.slice(hashIdx) : "";
  if (/(?:^|[?&])space_id=/.test(main)) return BASE + path;
  const sep = main.includes("?") ? "&" : "?";
  return `${BASE}${main}${sep}space_id=${spaceId}${frag}`;
};
/** The temporary design-preview build (synthetic data behind the production site). */
export const DESIGN_PREVIEW = import.meta.env.VITE_DESIGN_PREVIEW === "1";

export function csrf(): string {
  // "__Host-cv_csrf" over HTTPS, "cv_csrf" on plain-HTTP development setups.
  const m = document.cookie.match(/(?:^|;\s*)__Host-cv_csrf=([^;]+)/) ?? document.cookie.match(/(?:^|;\s*)cv_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

// The entry script this page was loaded with. After a deployment the server names a different one
// (X-Convault-UI); the page then says so and reloads on the next navigation (App.tsx).
const UI_BUILD = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src") ?? null;
let outdated = false;
const outdatedListeners = new Set<() => void>();
export function pageOutdated(): boolean {
  return outdated;
}
export function onPageOutdated(fn: () => void): () => void {
  outdatedListeners.add(fn);
  return () => outdatedListeners.delete(fn);
}
function noteBuild(r: Response) {
  const served = r.headers.get("X-Convault-UI");
  if (!UI_BUILD || !served || served === UI_BUILD || outdated) return;
  outdated = true;
  outdatedListeners.forEach((fn) => fn());
}

/** The session dependency's response. A proxy or an expired download capability can also return 401. */
export function isSessionExpired(status: number, data: { detail?: unknown } | null | undefined): boolean {
  return status === 401 && data?.detail === "Authentication required";
}

// A lost or truncated response does not tell us whether the server committed a write.
export function receiptUnknown(error: unknown) {
  return error instanceof ApiError && (error.status === 0 || error.status === 408 ||
    error.status >= 500 || (error.status >= 200 && error.status < 300));
}

export async function api<T = unknown>(method: string, path: string, body?: unknown, options: { spaceId?: number | null; timeoutMs?: number } = {}): Promise<T> {
  const spaceId = options.spaceId !== undefined ? options.spaceId : activeSpaceId;
  const uid = getStorageUserId();
  const headers: Record<string, string> = { "X-CSRF-Token": csrf() };
  if (UI_BUILD) headers["X-Convault-UI"] = UI_BUILD;
  if (shouldAttachSpace(path) && spaceId != null) headers["X-Convault-Space"] = String(spaceId);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let r: Response;
  try {
    r = await fetch(url(path, spaceId), {
      signal: options.timeoutMs && AbortSignal.timeout ? AbortSignal.timeout(options.timeoutMs) : undefined,
      method,
      headers,
      credentials: "same-origin",
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, tr("无法连接到服务器，请检查网络后重试。")); // status 0 = no response, as for uploads
  }
  noteBuild(r);
  const retryAfter = r.status === 429 ? Math.max(1, Math.min(Number(r.headers.get("Retry-After")) || 2, 86400)) : 0;
  const text = await r.text().catch(() => {
    throw new ApiError(0, tr("无法连接到服务器，请检查网络后重试。"));
  });
  if ((r.status === 401 || path === "/api/auth/logout") && !r.headers.get("Content-Type")?.toLowerCase().includes("application/json")) {
    throw new ApiError(r.status, tr("服务器暂时没有正常响应（HTTP {status}），请稍后重试。", { status: r.status }));
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (retryAfter) throw new ApiError(429, tr("操作过于频繁，请稍后重试。"), null, retryAfter);
    // Not the API answering, e.g. the CDN's error page while the server is down (QA, 2026-11-15).
    throw new ApiError(r.status, tr("服务器暂时没有正常响应（HTTP {status}），请稍后重试。", { status: r.status }));
  }
  if (!r.ok) {
    if (isSessionExpired(r.status, data) && uid === getStorageUserId() && !path.startsWith("/api/auth/")) {
      onUnauthorized();
    }
    const detail = data?.detail;
    const msg =
      typeof detail === "string"
        ? detail
        : Array.isArray(detail)
          ? detail.map((d) => d.msg).join("; ")
          : typeof detail?.message === "string"
            ? detail.message
            : r.statusText;
    throw new ApiError(r.status, localizeServerText(msg || `HTTP ${r.status}`), data, retryAfter); // "中文 / English" -> this language
  }
  return data as T;
}

export async function uploadAccountAvatar(blob: Blob): Promise<{ ok: boolean; avatar_url: string }> {
  const headers: Record<string, string> = {
    "X-CSRF-Token": csrf(),
    "Content-Type": blob.type || "application/octet-stream",
  };
  if (UI_BUILD) headers["X-Convault-UI"] = UI_BUILD;
  let r: Response;
  try {
    r = await fetch(url("/api/account/avatar"), {
      method: "PUT",
      headers,
      credentials: "same-origin",
      body: blob,
    });
  } catch {
    throw new ApiError(0, tr("无法连接到服务器，请检查网络后重试。"));
  }
  noteBuild(r);
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(r.status, tr("服务器暂时没有正常响应（HTTP {status}），请稍后重试。", { status: r.status }));
  }
  if (!r.ok) {
    const detail = data?.detail;
    const msg = typeof detail === "string" ? detail : r.statusText;
    throw new ApiError(r.status, localizeServerText(msg || `HTTP ${r.status}`), data);
  }
  return data as { ok: boolean; avatar_url: string };
}

export interface UploadHandle {
  promise: Promise<Attachment>;
  abort: () => void; // stop sending; the server keeps what it received (retry resumes)
  cancel: () => void; // stop and discard the server-side upload
}

interface UploadSession {
  upload_id: string;
  status: "pending" | "ready" | "attached" | "cancelled" | "expired" | "failed";
  received_bytes: number;
  declared_size_bytes: number;
  attachment_id?: string;
  upload?: { max_chunk_bytes: number };
  attachment?: Attachment;
}

// The session id of an unfinished upload, per conversation and file, so that adding the same file
// again (after a network failure or a page reload) continues where the server left off.
const RESUME_PREFIX = "convault.upload.";
const resumeKey = (conversationId: string, f: File) => `${scopedPrefix(RESUME_PREFIX)}${conversationId}:${f.name}:${f.size}:${f.lastModified}`;
// A composer entry can outlive a page, and identical files can be queued for
// different messages at the same time. Only that entry may resume its session.
const pendingResumeKey = (conversationId: string, entry: string) =>
  `${scopedPrefix(RESUME_PREFIX)}${conversationId}:pending:${entry}`;

export function forgetPendingUpload(conversationId: string, entry: string) {
  store(pendingResumeKey(conversationId, entry), null);
}

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* resuming after a reload is a convenience */
  }
}
function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRIABLE = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

async function chunkDigest(buf: Uint8Array): Promise<string | null> {
  if (!crypto.subtle) return null; // only in secure contexts; the whole-file check still applies
  const d = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Resumable chunked upload: each chunk is its own request (well under any proxy's per-request
 * limit), failed chunks are retried with backoff from the server's received_bytes, and the
 * server verifies the whole file against the SHA-256 computed here while sending.
 */
export function uploadFile(
  conversationId: string,
  file: File,
  onProgress: (loaded: number, total: number) => void,
  chunkBytes = 8 * 1024 * 1024,
  pending?: { key: string; migrateLegacy?: boolean },
): UploadHandle {
  let xhr: XMLHttpRequest | null = null;
  let stopped = false;
  let cancelled = false;
  let sessionId: string | null = null;
  let hasher: FileHasher | null = null;
  const uid = getStorageUserId();
  const spaceId = activeSpaceId;
  const uploadApi = <T = unknown>(method: string, path: string, body?: unknown) => api<T>(method, path, body, { spaceId });
  const key = pending ? pendingResumeKey(conversationId, pending.key) : resumeKey(conversationId, file);
  if (pending?.migrateLegacy && !stored(key)) {
    const legacy = resumeKey(conversationId, file);
    const session = stored(legacy);
    if (session) {
      store(key, session);
      if (stored(key) === session) store(legacy, null);
    }
  }
  const paused = () => new ApiError(-1, tr("已暂停"));
  const validOffset = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= file.size;
  const missingProgress = () => new ApiError(0, tr("暂时无法确认上传进度，请重试。"));

  function putChunk(id: string, offset: number, buf: Uint8Array, sha: string | null): Promise<UploadSession> {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      xhr = x;
      x.open("PUT", url(`/api/upload-sessions/${id}/chunks/${offset}`, spaceId));
      x.setRequestHeader("X-CSRF-Token", csrf());
      if (spaceId != null) x.setRequestHeader("X-Convault-Space", String(spaceId));
      x.setRequestHeader("Content-Type", "application/octet-stream");
      if (sha) x.setRequestHeader("X-Chunk-SHA256", sha);
      x.upload.onprogress = (e) => onProgress(offset + e.loaded, file.size);
      x.onload = () => {
        let data: any = null;
        try {
          data = JSON.parse(x.responseText);
        } catch {
          /* non-JSON (e.g. a proxy error page) */
        }
        if (x.status === 200) {
          // A truncated 200 may still mean the chunk was committed. Reconcile
          // against the session before advancing or sending the bytes again.
          if (data?.received_bytes === offset + buf.byteLength) resolve(data);
          else reject(missingProgress());
        } else {
          if (isSessionExpired(x.status, data) && x.getResponseHeader("Content-Type")?.toLowerCase().includes("application/json") && uid === getStorageUserId()) onUnauthorized();
          reject(new ApiError(x.status, (typeof data?.detail === "string" && localizeServerText(data.detail)) || tr("上传失败 (HTTP {status})", { status: x.status }), data));
        }
      };
      x.onerror = () => reject(new ApiError(0, tr("网络错误，上传中断")));
      x.onabort = () => reject(new ApiError(-1, tr("已暂停")));
      x.send(buf);
    });
  }

  const promise = (async (): Promise<Attachment> => {
    try {
      let s: UploadSession | null = null;
      const saved = stored(key);
      if (saved) {
        try {
          s = await uploadApi<UploadSession>("GET", `/api/upload-sessions/${saved}`);
          if (s?.upload_id !== saved || !s.status || !validOffset(s.received_bytes)) throw missingProgress();
          if (s.status !== "pending" && s.status !== "ready") s = null;
        } catch (error) {
          // A failed lookup may be the only link to an already completed upload.
          if (!(error instanceof ApiError) || ![404, 410].includes(error.status)) throw error;
          s = null;
        }
      }
      if (stopped) {
        if (cancelled && saved) uploadApi("DELETE", `/api/upload-sessions/${saved}`).catch(() => {});
        throw paused();
      }
      if (!s) {
        s = await uploadApi<UploadSession>("POST", `/api/conversations/${conversationId}/upload-sessions`, {
          filename: file.name,
          size_bytes: file.size,
          mime_type: file.type || null,
        });
        if (!s?.upload_id || !validOffset(s.received_bytes)) throw missingProgress();
        if (stopped) {
          if (cancelled) uploadApi("DELETE", `/api/upload-sessions/${s.upload_id}`).catch(() => {});
          else if (getStorageUserId() != null) store(key, s.upload_id);
          throw paused();
        }
        if (getStorageUserId() != null) store(key, s.upload_id);
      }
      const id = s.upload_id;
      sessionId = id;
      const step = Math.max(1, Math.min(chunkBytes, s.upload?.max_chunk_bytes ?? chunkBytes));
      let offset = s.received_bytes;
      hasher = createFileHasher(file);
      if (offset > 0) hasher.advance(offset);
      onProgress(offset, file.size);
      let failures = 0;
      while (s.status === "pending" && offset < file.size) {
        if (stopped) throw paused();
        const end = Math.min(file.size, offset + step);
        hasher.advance(end);
        const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        if (stopped) throw paused();
        try {
          const sha = await chunkDigest(buf);
          if (stopped) throw paused();
          const r = await putChunk(id, offset, buf, sha);
          offset = r.received_bytes;
          failures = 0;
          onProgress(offset, file.size); // a chunk is stored: progress counts what the server has
        } catch (e) {
          const err = e as ApiError;
          if (stopped || err.status === -1) throw paused();
          if (err.status === 409 && validOffset(err.data?.received_bytes)) {
            if (err.data.received_bytes > offset) failures = 0;
            offset = err.data.received_bytes; // continue where the server is
            hasher.advance(offset);
            onProgress(offset, file.size);
            await sleep(500);
          } else if (RETRIABLE(err.status) && ++failures <= 8) {
            await sleep(Math.min(30000, 1000 * 2 ** (failures - 1)));
            if (stopped) throw paused();
            try {
              const state = await uploadApi<UploadSession>("GET", `/api/upload-sessions/${id}`);
              if (state?.upload_id === id && validOffset(state.received_bytes)) {
                // A lost acknowledgement is not a failed chunk once its bytes are confirmed.
                if (state.received_bytes > offset) failures = 0;
                offset = state.received_bytes;
                hasher.advance(offset);
                onProgress(offset, file.size);
              }
            } catch {
              /* still offline; the next attempt retries */
            }
          } else {
            if (RETRIABLE(err.status)) throw missingProgress();
            throw new ApiError(err.status, tr("{message}（已上传 {offset} 字节，可点重试继续）", { message: err.message, offset }));
          }
        }
      }
      if (stopped) throw paused();
      let sha256: string;
      try {
        sha256 = await hasher.finish();
      } catch {
        if (stopped) throw paused();
        // The chunks are on the server; 重试 resumes the session and only checks the file again.
        throw new ApiError(0, tr("无法校验这个文件（{offset} 字节已上传），可点重试继续。", { offset }));
      }
      if (stopped) throw paused();
      const complete = async () => {
        const result = await api<UploadSession>("POST", `/api/upload-sessions/${id}/complete`, { sha256 }, { spaceId, timeoutMs: 60000 });
        if (!result?.attachment?.id) throw new ApiError(500, tr("上传完成但没有返回附件"));
        return result.attachment;
      };
      let attachment: Attachment;
      try {
        attachment = await complete();
      } catch (error) {
        if (stopped) throw paused();
        if (getStorageUserId() !== uid || !receiptUnknown(error) || !navigator.onLine) throw error;
        // Finalization on the same upload ID verifies the hash and returns the same attachment.
        attachment = await complete();
      }
      if (stopped) throw paused();
      store(key, null);
      onProgress(file.size, file.size);
      return attachment;
    } finally {
      hasher?.close(paused());
    }
  })();
  return {
    promise,
    abort: () => {
      stopped = true;
      xhr?.abort();
      hasher?.close(paused());
    },
    cancel: () => {
      stopped = true;
      cancelled = true;
      xhr?.abort();
      hasher?.close(paused());
      store(key, null);
      if (sessionId) uploadApi("DELETE", `/api/upload-sessions/${sessionId}`).catch(() => {});
    },
  };
}

export function conversationPage(archived: "include" | "exclude", cursor: string | null) {
  const params = new URLSearchParams({ archived, limit: "200" });
  if (cursor) params.set("cursor", cursor);
  return api<{ items: Conversation[]; next_cursor: string | null }>("GET", `/api/conversations?${params}`);
}

/** Every conversation, including archived ones (used by Settings, Steward, and Forward). */
export async function allConversations(): Promise<Conversation[]> {
  const out: Conversation[] = [];
  let cursor: string | null = null;
  do {
    const r = await conversationPage("include", cursor);
    out.push(...r.items);
    cursor = r.next_cursor;
  } while (cursor && out.length < 5000);
  return out;
}
