"""Live machine & parallel task execution topology for a single conversation.

Powers the conversation header summary strip and interactive Mindmap / Flow view:
  1. How many machines (`execute_work` agents) are callable in this conversation, plus their
     live capacity slots (`running_here`, `running_elsewhere`, `max_concurrent`), capabilities,
     host labels, and presence (`polling`, `webhook`, `standby`, `paused`).
  2. Which machines are actively executing tasks right now (including multi-slot machines
     executing multiple tasks simultaneously).
  3. Which tasks are being executed concurrently across multiple machines (`parallel_group_id`
     fan-out) and how upstream/downstream tasks connect (`depends_on` / `review` DAG links).
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import clock
from ..models import ApiToken, ExecutorStatus, StewardRun, WorkItem, WorkLink, WorkRun
from ..security.auth import Principal, token_principal_by_id
from ..security.permissions import EXECUTE_WORK
from . import capacity as cap
from . import handoff
from . import work as work_svc
from . import work_links
from .access import visible_conversation
from .agents import accepting
from .conversations import iso

_STATUS_PRIORITY = {
    "in_progress": 0,
    "waiting_for_user": 1,
    "pending": 2,
    "failed": 3,
    "completed": 4,
    "cancelled": 5,
}

_MACHINE_SORT = {
    "stalled": -1,
    "executing": 0,
    "waiting_user": 1,
    "ready": 2,
    "standby": 3,
    "busy_elsewhere": 4,
    "paused": 5,
    "observer": 6,
    "unavailable": 7,
}


def build_conversation_topology(db: Session, p: Principal, conversation_id: str) -> dict[str, Any]:
    conv = visible_conversation(db, p, conversation_id)
    now = clock.now()

    exec_resp = work_svc.list_executors(db, p, conversation_id)
    access_resp = handoff.access_overview(db, conversation_id)

    exec_by_id: dict[str, dict[str, Any]] = {e["token_id"]: e for e in exec_resp.get("executors", [])}
    access_by_id: dict[str, dict[str, Any]] = {t["id"]: t for t in access_resp.get("tokens", [])}

    # Match the pending-task phase. Ordinary MCP traffic is not an executor poll,
    # and a configured webhook with a delivery error cannot signal readiness.
    failed_wakes = set(db.scalars(
        select(ApiToken.id).where(ApiToken.webhook_last_error.is_not(None), ApiToken.webhook_last_error != "")
    ))

    # Batch-load ExecutorStatus rows for slot limits, capabilities & host labels
    status_rows: dict[str, ExecutorStatus] = {
        r.token_id: r for r in db.scalars(select(ExecutorStatus))
    }

    # Batch-load live active WorkRuns across the workspace (distinguishing this conversation vs elsewhere)
    live_runs_here: dict[str, int] = {}
    live_runs_elsewhere: dict[str, int] = {}
    for tok_id, cid, cnt in db.execute(
        select(WorkRun.executor_token_id, WorkItem.conversation_id, func.count())
        .join(WorkItem, WorkItem.id == WorkRun.work_item_id)
        .where(WorkRun.status == "active", WorkRun.lease_expires_at > now)
        .group_by(WorkRun.executor_token_id, WorkItem.conversation_id)
    ).all():
        if not tok_id:
            continue
        if cid == conversation_id:
            live_runs_here[tok_id] = live_runs_here.get(tok_id, 0) + int(cnt)
        else:
            live_runs_elsewhere[tok_id] = live_runs_elsewhere.get(tok_id, 0) + int(cnt)

    for tok_id, cnt in db.execute(
        select(StewardRun.executor_token_id, func.count())
        .where(StewardRun.status == "active", StewardRun.lease_expires_at > now)
        .group_by(StewardRun.executor_token_id)
    ).all():
        if tok_id:
            live_runs_elsewhere[tok_id] = live_runs_elsewhere.get(tok_id, 0) + int(cnt)

    # Bound history, but retain all open work and complete its dependency/parallel groups.
    # Cancelled items are excluded so they do not hang on the conversation topology.
    recent_items = list(
        db.scalars(
            select(WorkItem)
            .where(WorkItem.conversation_id == conversation_id, WorkItem.status != "cancelled")
            .order_by(WorkItem.updated_at.desc(), WorkItem.id.desc())
            .limit(50)
        )
    )
    included = {w.id: w for w in recent_items}
    included.update({w.id: w for w in db.scalars(select(WorkItem).where(
        WorkItem.conversation_id == conversation_id,
        WorkItem.status.in_(work_svc.OPEN),
    ))})
    frontier = list(included.values())
    while frontier:
        source_ids = select(WorkLink.source_work_item_id).where(
            WorkLink.work_item_id.in_([w.id for w in frontier]))
        groups = {w.parallel_group_id for w in frontier if w.parallel_group_id}
        extra = list(db.scalars(select(WorkItem).where(
            WorkItem.conversation_id == conversation_id,
            WorkItem.status != "cancelled",
            or_(WorkItem.id.in_(source_ids), WorkItem.parallel_group_id.in_(groups)),
            WorkItem.id.not_in(included),
        )))
        included.update({w.id: w for w in extra})
        frontier = extra
    recent_items = sorted(included.values(), key=lambda w: (w.created_at, w.id))
    item_ids = [w.id for w in recent_items]

    # Current active run per WorkItem in this conversation (avoid matching old historical 'waiting' runs)
    current_run_ids = [w.current_run_id for w in recent_items if w.current_run_id]
    latest_run_by_item: dict[str, WorkRun] = {}
    if current_run_ids:
        for r in db.scalars(select(WorkRun).where(WorkRun.id.in_(current_run_ids))):
            latest_run_by_item[r.work_item_id] = r

    # Track per-token open task involvement in this conversation
    in_progress_by_tok: dict[str, list[str]] = {}
    waiting_by_tok: dict[str, list[str]] = {}
    pending_by_tok: dict[str, list[str]] = {}
    referenced_tok_ids: set[str] = set()

    for w in recent_items:
        tid = w.executor_token_id
        if not tid:
            continue
        referenced_tok_ids.add(tid)
        if w.status == "in_progress":
            in_progress_by_tok.setdefault(tid, []).append(w.id)
        elif w.status == "waiting_for_user":
            waiting_by_tok.setdefault(tid, []).append(w.id)
        elif w.status == "pending":
            pending_by_tok.setdefault(tid, []).append(w.id)

    # Build machine / companion nodes
    ungranted_executors = 0
    machines: list[dict[str, Any]] = []
    seen_tokens: set[str] = set()

    for tid, ex in exec_by_id.items():
        seen_tokens.add(tid)
        has_access = bool(ex.get("has_access"))
        presence = str(ex.get("presence") or "never")
        if not has_access and tid not in referenced_tok_ids:
            if presence != "unavailable":
                ungranted_executors += 1
            continue

        tp = token_principal_by_id(db, tid)
        is_paused = bool(has_access and tp is not None and not accepting(db, tp))
        srow = status_rows.get(tid)
        max_conc = int(srow.max_concurrent) if srow and srow.max_concurrent else 1
        run_here = live_runs_here.get(tid, 0)
        run_else = live_runs_elsewhere.get(tid, 0)
        wait_here = len(waiting_by_tok.get(tid, ()))
        has_wh = bool(ex.get("has_webhook"))

        if not has_access or presence == "unavailable":
            state = "unavailable"
        elif run_here > 0:
            state = "executing"
        elif in_progress_by_tok.get(tid):
            state = "stalled"
        elif wait_here > 0:
            state = "waiting_user"
        elif is_paused:
            state = "paused"
        elif ex.get("busy") or (run_here + run_else) >= max_conc:
            state = "busy_elsewhere"
        elif presence == "polling" or (has_wh and tid not in failed_wakes):
            state = "ready"
        else:
            state = "standby"

        active_wids = (
            in_progress_by_tok.get(tid, [])
            + waiting_by_tok.get(tid, [])
            + pending_by_tok.get(tid, [])
        )
        node: dict[str, Any] = {
            "token_id": tid,
            "name": ex["name"],
            "role_kind": "executor",
            "has_access": has_access,
            "assignable_by_you": bool(ex.get("assignable_by_you", True)),
            "state": state,
            "presence": presence,
            "has_webhook": has_wh,
            "last_poll_at": ex.get("last_poll_at"),
            "host_label": srow.host_label if srow else None,
            "capabilities": list(srow.capabilities or [])[:8] if srow else [],
            "max_concurrent": max_conc,
            "running_here": run_here,
            "running_elsewhere": run_else,
            "active_work_ids": active_wids,
        }
        if ex.get("profile"):
            node["profile"] = ex["profile"]
        machines.append(node)

    # Also include active non-executor companion bots granted to this conversation (read / collaborate)
    for tid, acc in access_by_id.items():
        if tid in seen_tokens:
            continue
        perms = set(acc.get("permissions") or [])
        if EXECUTE_WORK in perms:
            continue
        if not (acc.get("active") and acc.get("has_access")):
            continue
        seen_tokens.add(tid)
        tok_obj = db.get(ApiToken, tid)
        presence = cap.executor_presence(db, tok_obj, now) if tok_obj else "never"
        node = {
            "token_id": tid,
            "name": acc["name"],
            "role_kind": "observer",
            "has_access": True,
            "assignable_by_you": False,
            "state": "observer",
            "presence": presence,
            "has_webhook": False,
            "last_poll_at": None,
            "host_label": None,
            "capabilities": [],
            "max_concurrent": 0,
            "running_here": 0,
            "running_elsewhere": 0,
            "active_work_ids": [],
        }
        if acc.get("profile"):
            node["profile"] = acc["profile"]
        machines.append(node)

    # Any revoked/deleted historical token still referenced by an open/recent task
    for tid in referenced_tok_ids - seen_tokens:
        tok_obj = db.get(ApiToken, tid)
        machines.append({
            "token_id": tid,
            "name": tok_obj.name if tok_obj else tid[:10],
            "role_kind": "executor",
            "has_access": False,
            "assignable_by_you": False,
            "state": "unavailable",
            "presence": "unavailable",
            "has_webhook": False,
            "last_poll_at": None,
            "host_label": None,
            "capabilities": [],
            "max_concurrent": 1,
            "running_here": 0,
            "running_elsewhere": 0,
            "active_work_ids": (
                in_progress_by_tok.get(tid, [])
                + waiting_by_tok.get(tid, [])
                + pending_by_tok.get(tid, [])
            ),
        })

    machines.sort(key=lambda m: (_MACHINE_SORT.get(m["state"], 9), m["name"].lower()))

    # Group WorkItems by `parallel_group_id` (or standalone `w.id`)
    item_to_group: dict[str, str] = {}
    grouped_items: dict[str, list[WorkItem]] = {}
    group_order: list[str] = []
    # Read old collaboration records without folding synthesis into the peer group.
    legacy_groups = {w.id: w.collaboration['branch_ids'][0] for w in recent_items
                     if w.collaboration and w.collaboration.get('branch_ids')}
    for w in recent_items:
        gid = legacy_groups.get(w.parallel_group_id, w.parallel_group_id) or w.id
        item_to_group[w.id] = gid
        if gid not in grouped_items:
            grouped_items[gid] = []
            group_order.append(gid)
        grouped_items[gid].append(w)

    task_groups: list[dict[str, Any]] = []
    for gid in group_order:
        members = grouped_items[gid]
        branches: list[dict[str, Any]] = []
        raw_links: list[dict[str, Any]] = []
        links_by_key: dict[tuple[str, str], dict[str, Any]] = {}
        exec_running: set[str] = set()
        exec_active: set[str] = set()
        completed_cnt = 0

        for w in members:
            sm = work_svc.summary(db, w)
            run = latest_run_by_item.get(w.id)
            if w.status == "completed" and not sm["outstanding_inputs"]:
                completed_cnt += 1
            if w.executor_token_id:
                if w.status == "in_progress":
                    if sm.get("phase", {}).get("code") == "running":
                        exec_running.add(w.executor_token_id)
                    exec_active.add(w.executor_token_id)
                elif w.status in ("waiting_for_user", "pending"):
                    exec_active.add(w.executor_token_id)

            branches.append({
                "work_item_id": w.id,
                "title": w.title,
                "status": w.status,
                "phase": sm.get("phase"),
                "executor": sm.get("executor"),
                "attempt": int(run.attempt) if run else None,
                "heartbeat_at": iso(run.heartbeat_at) if run else None,
                "lease_expired": bool(w.status == "in_progress" and run and run.lease_expires_at <= now),
                "updated_at": sm["updated_at"],
            })

            for lnk in work_links.describe(db, w):
                src_wid = lnk["source_work_item_id"]
                src_gid = item_to_group.get(src_wid, src_wid)
                if src_gid == gid:
                    continue
                lkey = (src_gid, lnk["kind"])
                if lkey in links_by_key:
                    existing = links_by_key[lkey]
                    existing["blocked"] |= bool(lnk["blocked"])
                    existing["stale"] |= bool(lnk["stale"])
                    continue
                link = {
                    "id": lnk["id"],
                    "kind": lnk["kind"],
                    "source_group_id": src_gid,
                    "source_work_item_id": src_wid,
                    "title": lnk["title"],
                    "blocked": bool(lnk["blocked"]),
                    "stale": bool(lnk["stale"]),
                }
                links_by_key[lkey] = link
                raw_links.append(link)

        dom = min(members, key=lambda x: _STATUS_PRIORITY.get(x.status, 9)).status
        is_open = any(x.status in ("pending", "in_progress", "waiting_for_user") for x in members)
        latest_updated = max(iso(x.updated_at) or "" for x in members)
        is_parallel = len(members) > 1 or members[0].parallel_group_id is not None

        task_groups.append({
            "group_id": gid,
            "title": members[0].title,
            "is_parallel": is_parallel,
            "open": is_open,
            "dominant_status": dom,
            "executing_machine_count": len(exec_running),
            "active_machine_count": len(exec_active),
            "total_branch_count": len(members),
            "completed_branch_count": completed_cnt,
            "updated_at": latest_updated,
            "branches": branches,
            "links": raw_links,
        })

    callable_list = [
        m for m in machines
        if m["role_kind"] == "executor" and m["has_access"] and m["state"] not in ("unavailable", "paused", "stalled")
    ]
    executing_cnt = sum(1 for m in machines if m["state"] == "executing")
    waiting_cnt = sum(1 for m in machines if m["state"] == "waiting_user")
    ready_cnt = sum(1 for m in machines if m["state"] == "ready")
    standby_cnt = sum(1 for m in machines if m["state"] == "standby")
    busy_else_cnt = sum(1 for m in machines if m["state"] == "busy_elsewhere")
    paused_cnt = sum(1 for m in machines if m["state"] == "paused")
    observer_cnt = sum(1 for m in machines if m["role_kind"] == "observer")
    open_groups = sum(1 for g in task_groups if g["open"])
    parallel_active = sum(1 for g in task_groups if g["open"] and g["is_parallel"] and g["active_machine_count"] >= 2)

    return {
        "conversation": {"id": conv.id, "title": conv.title},
        "counts": {
            "callable_machines": len(callable_list),
            "executing_machines": executing_cnt,
            "waiting_user_machines": waiting_cnt,
            "ready_machines": ready_cnt,
            "standby_machines": standby_cnt,
            "busy_elsewhere_machines": busy_else_cnt,
            "paused_machines": paused_cnt,
            "observer_agents": observer_cnt,
            "ungranted_executors": ungranted_executors,
            "open_groups": open_groups,
            "total_groups": len(task_groups),
            "parallel_active_groups": parallel_active,
        },
        "machines": machines,
        "task_groups": task_groups,
    }
