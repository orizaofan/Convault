import { coordinatorFor, type CollaborationDraft } from "./collaboration";
import { api, type WorkOverview } from "./api";
import { readDraft, writeDraft } from "./drafts";
import { getStorageSpaceId, getStorageUserId, onStorageUserChange, scopedPrefix } from "./storageScope";

export interface WorkDraft {
  revision?: string;
  // Only @ → Team up copies the message editor. Never infer ownership from matching text.
  composerSource?: { revision: string | null; quotes: string[]; executor?: string };
  title: string;
  instructions: string;
  executor: string;
  executors?: string[];
  suggestTeam?: boolean;
  grantTokenIds?: string[];
  collaboration?: CollaborationDraft;
  grantPrivate?: boolean;
  materials: { id: string; seq: number; excerpt: string; attachments: number; requirementEvidence?: string }[];
}

export const emptyWorkDraft = (): WorkDraft => ({ title: "", instructions: "", executor: "", materials: [] });
export const workDraftKey = (conversationId: string) => `new-work:${conversationId}`;
export const hasWorkDraft = (draft: WorkDraft | null) => !!draft && !!(draft.title || draft.instructions || draft.executor || draft.executors || draft.materials.length);

export interface WorkSubmission {
  user: number | null;
  result: Promise<{ id: string } | { error: string } | null>;
}

// The drawer and even the conversation may unmount while the POST is in flight.
const pending = new Map<string, WorkSubmission>();
onStorageUserChange(() => pending.clear());
const pendingKey = (conversationId: string, spaceId = getStorageSpaceId()) => `${spaceId ?? "personal"}:${conversationId}`;
export const pendingWork = (conversationId: string) => pending.get(pendingKey(conversationId)) ?? null;

export function submitWorkDraft(conversationId: string, draft: WorkDraft, savedRevision: string | undefined): WorkSubmission {
  const spaceId = getStorageSpaceId();
  const pKey = pendingKey(conversationId, spaceId);
  const previous = pending.get(pKey);
  if (previous) return previous;
  const user = getStorageUserId();
  const originDraftPrefix = scopedPrefix("convault.draft.");
  const key = workDraftKey(conversationId);
  const result: WorkSubmission["result"] = api<WorkOverview>("POST", `/api/conversations/${conversationId}/${draft.executors && draft.collaboration?.automatic ? "coordinated-work" : draft.executors && draft.collaboration ? "collaborations" : draft.executors ? "parallel-work" : "work-items"}`, {
    client_message_id: draft.revision,
    title: draft.title.trim() || Array.from(draft.instructions.trim().split(/\r?\n/)[0]).slice(0, 60).join(""),
    instructions: draft.instructions,
    material_ids: draft.materials.map(material => material.id),
    ...(draft.materials.some(m => m.requirementEvidence) ? {
      requirement_evidence: Object.fromEntries(draft.materials.filter(m => m.requirementEvidence).map(m => [m.id, m.requirementEvidence])),
    } : {}),
    ...(draft.grantPrivate !== false && !(draft.collaboration?.automatic && draft.grantTokenIds?.length === 0)
      ? { grant_private: true } : {}),
    ...(draft.executors && draft.collaboration?.automatic ? {
      grant_token_ids: draft.grantTokenIds,
      executor_token_ids: draft.executors, coordinator_token_id: coordinatorFor(draft.executors, draft.collaboration),
      reviewer_user_id: draft.collaboration.reviewer,
    } : draft.executors && draft.collaboration ? {
      branches: draft.executors.map(id => ({ executor_token_id: id, ...draft.collaboration!.branches[id] })),
      summary_executor_token_id: draft.collaboration.summaryExecutor,
      summary_instructions: draft.collaboration.summaryInstructions, reviewer_user_id: draft.collaboration.reviewer,
    } : draft.executors ? { executor_token_ids: draft.executors } : { executor_token_id: draft.executor || null }),
  }, { spaceId }).then(created => {
    if (getStorageUserId() !== user || pending.get(pKey)?.result !== result) return null;
    // Another tab may have saved a newer draft, even with identical text; clear against the originating space prefix.
    if (savedRevision && readDraft<WorkDraft>(key, originDraftPrefix)?.revision === savedRevision) {
      writeDraft(key, null, undefined, originDraftPrefix);
    }
    return { id: created.work_item.work_item_id };
  }).catch((e: Error) => {
    return pending.get(pKey)?.result === result ? { error: e.message } : null;
  }).finally(() => {
    if (pending.get(pKey)?.result === result) pending.delete(pKey);
  });
  const submission = { user, result };
  pending.set(pKey, submission);
  return submission;
}
