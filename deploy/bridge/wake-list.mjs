// A hint only. The executor still assesses and independently accepts or declines.
// Never use webhook content, task text or unvalidated IDs in the queue command.
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export async function sessionList() {
  const client = process.env.CONVAULT_BRIDGE_LIST_CLIENT;
  if (!client || !path.isAbsolute(client)) return;
  const {stdout} = await run('/usr/bin/python3', [
    client, 'call', 'list_my_work', '{}',
  ], {timeout:3500, maxBuffer:512*1024, cwd:path.dirname(client)});
  const result=JSON.parse(stdout);
  if (result.isError===false) return result.structuredContent;
}

function clear(scope) {
  const briefs=scope?.requirement_briefs;
  const empty=items=>Array.isArray(items) && items.length===0;
  return scope && !scope.capacity && empty(scope.steward) && empty(scope.requests) &&
    (empty(briefs) || (empty(briefs?.draft_requests) && empty(briefs?.confirm_requests)));
}
function simple(list) {
  return clear(list) && Array.isArray(list.items) && list.count===list.items.length &&
    (list.waiting===undefined || (Array.isArray(list.waiting) && !list.waiting.length)) &&
    (list.project_workspaces===undefined ||
      (Array.isArray(list.project_workspaces) && list.project_workspaces.every(clear)));
}
export function noPendingWork(list) {
  return !!simple(list) && list.count===0;
}
export async function singleAssignment(kind, read=sessionList) {
  if (kind!=='work_assigned' && kind!=='work_answered') return;
  try {
    const list=await read();
    if (!simple(list) || list.count!==1) return;
    const w=list.items[0];
    if (w.status!=='pending' || w.not_offered || w.waiting || w.current_run || w.handoff_request ||
        typeof w.work_item_id!=='string' || !/^wi_[a-f0-9]{32}$/.test(w.work_item_id)) return;
    const target={work_item_id:w.work_item_id};
    if (w.space_id!=null) {
      if (!Number.isSafeInteger(w.space_id) || w.space_id<1 ||
          !list.project_workspaces?.some(x=>x.space_id===w.space_id)) return;
      target.space_id=w.space_id;
    }
    return target;
  } catch {
    // Fall back to the normal inbox workflow on timeouts or malformed responses.
  }
}
