import { api, ApiError, getActiveSpaceId, receiptUnknown } from "./api";
import type { CollaborationView } from "./collaboration";
import { tr } from "./i18n";
import { getStorageUserId } from "./storageScope";

// Both the chat card and the task panel must confirm the exact evidence on screen.
// When the response disappears, only read back the result. Never approve a newer version.
export async function confirmResult(view: CollaborationView): Promise<CollaborationView> {
  const path = `/api/work-items/${view.summary_work_item_id}`;
  const spaceId = getActiveSpaceId();
  const user = getStorageUserId();
  const body = { result_message_id: view.summary.latest_result_message_id, evidence_token: view.evidence };
  const matches = (v: CollaborationView) => v?.summary_work_item_id === view.summary_work_item_id &&
    v.summary?.latest_result_message_id === body.result_message_id && v.evidence === body.evidence_token;
  try {
    const saved = await api<CollaborationView>("POST", path + "/confirmation", body, { spaceId, timeoutMs: 20000 });
    if (matches(saved) && saved.state === "confirmed") return saved;
  } catch (error) {
    if (!receiptUnknown(error) || user !== getStorageUserId()) throw error;
  }
  const latest = await api<CollaborationView>("GET", path + "/collaboration", undefined, { spaceId, timeoutMs: 12000 })
    .catch(error => {
      if (error instanceof ApiError && !receiptUnknown(error)) throw error;
      return null;
    });
  if (latest && (!matches(latest) || latest.basis_changed)) {
    throw new Error(tr("成果或依据已变化，请重新核对。"));
  }
  if (latest?.state === "confirmed") return latest;
  throw new Error(tr("尚未收到确认回执，请刷新核对后再试。"));
}
