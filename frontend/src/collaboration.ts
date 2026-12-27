import type { WorkSummary } from './api';
export interface CollaborationDraft {
  automatic?: boolean;
  allowRework?: boolean;
  branches: Record<string, { title: string; instructions: string }>;
  summaryExecutor: string;
  summaryInstructions: string;
  reviewer?: number;
}
export interface EvidenceChange {
  kind: 'material' | 'file' | 'branch' | 'summary' | 'input';
  branch_id?: string | null;
  seq?: number; previous_seq?: number;
  before?: string; after?: string;
  removed: boolean; files_changed?: boolean;
}
export interface CollaborationView {
  changes?: EvidenceChange[];
  revision_request?: { branch_id: string | null; reason: string; seq: number } | null;
  planning?: boolean;
  candidates?: { token_id: string; name: string }[];
  summary_work_item_id: string;
  summary_title: string;
  reviewer_user_id: number;
  reviewer_name: string;
  can_confirm: boolean;
  can_edit: boolean;
  evidence: string;
  basis_changed: boolean;
  state: 'confirmed' | 'needs_refresh' | 'pending_confirmation' | 'in_progress';
  confirmations: { result_message_id: string; name: string; at: string }[];
  omissions: { work_item_id: string; reason: string }[];
  branches: WorkSummary[];
  summary: WorkSummary;
  missing_branch_count: number;
  stuck?: Record<string, string>;
}

// Continuing a task retains its last result for history. That id alone cannot
// establish that a separately fetched review still belongs to this round.
export function matchesSynthesis(item: WorkSummary, view: CollaborationView): boolean {
  const snapshot = view.summary;
  if (view.summary_work_item_id !== item.work_item_id ||
      snapshot.latest_result_message_id !== item.latest_result_message_id ||
      snapshot.status !== item.status || snapshot.updated_at !== item.updated_at ||
      (snapshot.outstanding_inputs ?? 0) !== (item.outstanding_inputs ?? 0)) return false;
  if (view.state === 'pending_confirmation' || view.state === 'confirmed') {
    return item.status === 'completed' && !!item.latest_result_message_id && !item.outstanding_inputs;
  }
  return true;
}

export const coordinatorFor = (ids: string[], value: CollaborationDraft) => ids.includes(value.summaryExecutor) ? value.summaryExecutor : ids[0] ?? '';
export const validCollaboration = (ids: string[], value?: CollaborationDraft) => !value || value.automatic === true ||
  Boolean(value.summaryExecutor && value.summaryInstructions.trim() && ids.every(id =>
    value.branches[id]?.title.trim() && value.branches[id]?.instructions.trim()));
