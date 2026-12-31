"""Executor capacity: what an executor reports about itself, what a task needs, and whether a claim fits.

Some executors run on a single core with 1 GB of RAM. Convault does not assume any of them can run
OCR, browsers, video processing or compilation. It keeps:

  * ExecutorStatus: one row per executor token, as its runtime last reported it with the helper's
    `status` command: host id (several executors can share one host), capabilities, configured
    concurrency (default 1) and the host's limit, measured limits and free resources (container
    limits from cgroups when present), and the current local workload. Values the runtime could not
    measure are absent and listed as unavailable, never estimated. The server does not verify them.
  * WorkItem.requirements: {capabilities, memory_mb, disk_mb, note}, declared by the requester or
    estimated by an executor that inspected the task (assess_work_item) and declined it.
  * WorkItem.waiting: why a pending task is not being worked on (a decline), shown to the user.

Enforced by the server at claim time (tasks and Steward passes alike):
  * active attempts with a live lease per executor <= its max_concurrent (1 unless reported);
  * active attempts per host <= the host's limit (the smallest reported; 1 if none), serialized by a
    per-host advisory lock, so two executors on one host cannot both take its only slot;
  * declared requirements against the latest fresh report (capabilities, usable memory, free disk).
Enforcement on the machine itself (memory, CPU time, threads, process tree) is the helper's `run`
command, with what it actually applied reported back; see docs/work-items.md.

Nothing is redirected: a task that does not fit stays pending with its executor and a reason.
"""

from __future__ import annotations

import hashlib
import re
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from .. import clock
from ..db import session_scope
from ..models import ApiToken, ExecutorStatus, Message, StewardRun, WorkItem, WorkRun
from ..security.auth import Principal
from ..security.permissions import EXECUTE_WORK, PermissionDenied
from . import recorder as rec
from .conversations import Invalid, NotFound, iso

STALE_AFTER = timedelta(minutes=30)
KNOWN = {
    "text": "text and documents", "python": "Python", "node": "Node.js", "image": "image processing",
    "pdf": "PDF processing", "ocr": "OCR", "browser": "a browser", "video": "video processing",
    "audio": "audio processing", "compile": "compiling", "gpu": "a GPU", "network": "network access",
}
KNOWN_ZH = {
    "text": "文本处理", "python": "Python", "node": "Node.js", "image": "图像处理", "pdf": "PDF 处理", "ocr": "文字识别",
    "browser": "浏览器", "video": "视频处理", "audio": "音频处理", "compile": "编译", "gpu": "GPU", "network": "联网",
}
CAP_RE = re.compile(r"^[a-z][a-z0-9_.-]{0,39}$")
ENFORCED = ("Convault enforces at claim time: at most max_concurrent live attempts per executor (default 1), at most "
            "the host's limit per host (default 1; Steward passes count), and declared requirements against your "
            "latest fresh report. On your machine only the helper's `run` command enforces limits, and it reports "
            "which ones it could apply.")


def clean_caps(caps: Any) -> list[str]:
    out = []
    for c in caps or []:
        c = str(c).strip().lower()
        if not CAP_RE.match(c):
            raise Invalid(f"capability {c!r}: use short lowercase names such as video, ocr, browser, compile")
        if c not in out:
            out.append(c)
    return out[:40]


def clean_requirements(req: dict[str, Any] | None, set_by: dict[str, Any]) -> dict[str, Any] | None:
    if not req:
        return None
    if not isinstance(req, dict):
        raise Invalid("requires is {capabilities?: [...], memory_mb?: int, disk_mb?: int, note?: str}")
    out: dict[str, Any] = {"capabilities": clean_caps(req.get("capabilities"))}
    for k in ("memory_mb", "disk_mb"):
        if req.get(k) is not None:
            v = int(req[k])
            if not 0 < v <= 10_000_000:
                raise Invalid(f"{k} must be a positive number of megabytes")
            out[k] = v
    if req.get("note"):
        out["note"] = str(req["note"]).strip()[:500]
    out["set_by"] = set_by
    return out if out["capabilities"] or len(out) > 2 else None


def describe(caps: list[str], zh: bool = False) -> str:
    names = [(KNOWN_ZH if zh else KNOWN).get(c, c) for c in caps]
    return "、".join(names) if zh else " and ".join(names)


# ------------------------------------------------------------------ report (executor runtime)


def _num(v: Any) -> int | float | None:
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None


def report(p: Principal, status: dict[str, Any]) -> dict[str, Any]:
    """Store what the executor's runtime measured (the helper's `status` output)."""
    if p.kind != "token":
        raise PermissionDenied("only an executor token can report its status")
    return _store_report(p.token_id, status)


def report_project(token_id: str, status: dict[str, Any]) -> dict[str, Any] | None:
    """For a server-resolved project binding. A revoked binding drops out of the fan-out."""
    from ..db import get_current_tenant
    ctx = get_current_tenant()
    if ctx is None or not ctx.is_space:
        raise PermissionDenied("project status requires a space")
    try:
        return _store_report(token_id, status)
    except PermissionDenied:
        return None


def _store_report(token_id: str, status: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(status, dict) or status.get("convault_executor_status") != 1:
        raise Invalid("status must be the JSON printed by `convault_workspace.py status` (convault_executor_status: 1)")
    with session_scope() as db:
        # Resolve the live permission under the token lock. Status has no conversation scope.
        tok = rec.writer_token(db, token_id, EXECUTE_WORK)
        m = status.get("measurements") or {}
        meas = {k: _num(m.get(k)) for k in (
            "cpu_count", "cpu_affinity", "cpu_quota_cores", "memory_limit_bytes", "memory_current_bytes",
            "mem_total_bytes", "mem_available_bytes", "usable_memory_bytes", "headroom_bytes", "disk_free_bytes",
            "load_avg_1")}
        meas = {k: v for k, v in meas.items() if v is not None}
        meas["unavailable"] = [str(x)[:40] for x in (m.get("unavailable") or [])][:20]
        meas["cgroup"] = str(m.get("cgroup"))[:10] if m.get("cgroup") else None
        e = m.get("enforcement") if isinstance(m.get("enforcement"), dict) else {}
        meas["enforcement"] = {"scope": "process_tree" if e.get("scope") == "process_tree" else "none",
                               **{k: _num(e.get(k)) for k in ("memory_max_bytes", "cpu_quota_cores", "tasks_max")
                                  if _num(e.get(k)) is not None},
                               "runner": str(e["runner"])[:60] if e.get("runner") else None}
        host_id = str(status.get("host_id") or "")[:64] or None
        if host_id and not re.fullmatch(r"[0-9a-f]{16,64}", host_id):
            raise Invalid("host_id must be the hex id the helper prints")
        h = status.get("host_max_concurrent")
        w = status.get("workload") or {}
        lp = status.get("last_poll") if isinstance(status.get("last_poll"), dict) else None
        if lp:  # how the runner's previous poll ended (exit code, plain-language problem)
            meas["last_poll"] = {"exit_code": _num(lp.get("exit_code")), "finished_at": str(lp.get("finished_at") or "")[:40],
                                 "problem": str(lp.get("problem") or "")[:200] or None}
        values = dict(
            host_id=host_id, host_label=str(status.get("host_label") or "")[:100] or None,
            capabilities=clean_caps(status.get("capabilities")),
            max_concurrent=max(1, min(int(status.get("max_concurrent") or 1), 16)),
            host_max_concurrent=max(1, min(int(h), 64)) if h else None,
            measurements=meas, runtime=str(status.get("runtime") or "")[:100] or None,
            workload={k: _num(w.get(k)) for k in ("running_jobs", "slots") if _num(w.get(k)) is not None},
            reported_at=clock.now(),
        )
        stmt = insert(ExecutorStatus).values(token_id=tok.id, **values)
        row = db.scalar(stmt.on_conflict_do_update(
            index_elements=[ExecutorStatus.token_id], set_={k: stmt.excluded[k] for k in values}
        ).returning(ExecutorStatus))
        return {"saved": True, "status": status_dict(row), "enforced": ENFORCED}


def status_dict(row: ExecutorStatus | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {"host_id": row.host_id, "host_label": row.host_label, "capabilities": row.capabilities,
            "max_concurrent": row.max_concurrent, "host_max_concurrent": row.host_max_concurrent,
            "measurements": row.measurements, "workload": row.workload, "runtime": row.runtime,
            "reported_at": iso(row.reported_at), "fresh": clock.now() - row.reported_at <= STALE_AFTER,
            "reported_by": "the executor's runtime (not verified by Convault)"}


# An executor counts as polling when its runtime reported this machine's status within this window: the
# runner does that at the start of every poll, and the executor prompt does it before list_my_work. A
# token that was merely used (a chat bot, a manual call) is "connected", which says nothing about
# whether anything will pick up work.
POLLING_WINDOW = timedelta(minutes=30)


def executor_presence(db: Session, tok: ApiToken | None, now) -> str:  # noqa: ANN001
    """polling | connected (used recently, not as an executor) | silent (not for a while) | never |
    unavailable (revoked or expired)."""
    if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
        return "unavailable"
    row = db.get(ExecutorStatus, tok.id)
    if row is not None and now - row.reported_at <= POLLING_WINDOW:
        return "polling"
    if tok.last_used_at is not None and now - tok.last_used_at <= POLLING_WINDOW:
        return "connected"
    return "silent" if row is not None or tok.last_used_at is not None else "never"


def last_poll(db: Session, tok: ApiToken | None) -> str | None:
    row = db.get(ExecutorStatus, tok.id) if tok else None
    return iso(row.reported_at) if row else None


# ------------------------------------------------------------------ fit and capacity


def fit(row: ExecutorStatus | None, req: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Why this executor (as last reported) cannot take a task with these requirements; [] = fits."""
    if not req:
        return []
    need = req.get("capabilities") or []
    if row is None:
        return [{"code": "no_status", "missing": need,
                 "reason": "this task has requirements and the executor has not reported its status"}]
    out = []
    missing = [c for c in need if c not in (row.capabilities or [])]
    if missing:
        out.append({"code": "capability", "missing": missing, "reason": f"needs {describe(missing)}"})
    fresh = clock.now() - row.reported_at <= STALE_AFTER
    m = row.measurements or {}
    for key, measured, label in (("memory_mb", "usable_memory_bytes", "memory"), ("disk_mb", "disk_free_bytes", "disk")):
        if not req.get(key):
            continue
        if not fresh or measured not in m:
            out.append({"code": f"{label}_unknown", "reason": f"needs {req[key]} MB of {label}; the executor's "
                        + ("report is out of date" if not fresh else f"{label} could not be measured")})
        elif m[measured] < req[key] * 1024 * 1024:
            out.append({"code": label, "reason": f"needs {req[key]} MB of {label}, "
                                                 f"{int(m[measured] // (1024 * 1024))} MB usable"})
    return out


def _live_runs(db: Session, token_ids: list[str]) -> int:
    now = clock.now()
    def count(model):
        return select(func.count()).select_from(model).where(
            model.executor_token_id.in_(token_ids), model.status == "active",
            model.lease_expires_at > now).scalar_subquery()

    return db.scalar(select(count(WorkRun) + count(StewardRun)))


def capacity_problem(db: Session, token_id: str, *, lock: bool = False) -> str | None:
    """None if this executor may start one more attempt now. With lock, claims on the same host are
    serialized until the transaction ends (call before creating the run)."""
    from ..db import get_current_tenant
    from .agent_access import claim_host, host_peers, shared_host_usage

    row = db.get(ExecutorStatus, token_id)
    host = claim_host(db, token_id, row.host_id if row else None)
    if lock:
        ctx = get_current_tenant()
        # One key per physical host, whatever tenant the claim comes from: a context-dependent prefix
        # would let two claims for the same host hold different locks and both pass the host limit.
        # Usage counting (below) stays scoped; the lock only serializes claims for a moment.
        lock_name = f"host:{host}" if host else f"tok:{ctx.schema if ctx else 'local'}:{token_id}"
        key = int(hashlib.sha256(lock_name.encode()).hexdigest()[:15], 16)
        db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": key})
    limit = row.max_concurrent if row else 1
    mine = _live_runs(db, [token_id])
    if mine >= limit:
        return (f"this executor is already running {mine} task(s) or Steward pass(es), its limit is {limit}; "
                "finish or report on the current one first")
    if host:
        shared = shared_host_usage(db, host)
        if shared is not None:
            on_host, host_limit = shared
        else:
            peers = host_peers(db, host)
            host_limit = min((x.host_max_concurrent for x in peers if x.host_max_concurrent), default=1)
            on_host = _live_runs(db, [x.token_id for x in peers])
        if on_host >= host_limit:
            label = (row.host_label if row else None) or host[:8]
            return (f"host {label} is already running {on_host} task(s) for its executors, its limit is {host_limit}")
    return None


def claim_problem(db: Session, w: WorkItem, token_id: str) -> str | None:
    """Server-side check before a work claim: requirements, then capacity (with the host lock)."""
    reasons = fit(db.get(ExecutorStatus, token_id), w.requirements)
    if reasons:
        return "; ".join(r["reason"] for r in reasons) + ". It stays waiting for an executor that can do it."
    return capacity_problem(db, token_id, lock=True)


def _has_measurable_constraints(req: dict[str, Any] | None) -> bool:
    return bool(req and (req.get("capabilities") or req.get("memory_mb") or req.get("disk_mb")))


def declined_by(db: Session, w: WorkItem, token_id: str) -> bool:
    """A decline by this executor still stands: no new input since, no newer status that meets the needs."""
    d = w.waiting
    if not d or d.get("code") != "declined" or (d.get("by") or {}).get("token_id") != token_id:
        return False
    # PostgreSQL returns timestamptz values in the connection's zone. The
    # decline is stored as ISO text in JSON, usually in UTC.
    declined_at = datetime.fromisoformat(d["at"])
    newer_input = db.scalar(select(func.max(Message.created_at)).where(Message.work_item_id == w.id))
    if newer_input is not None and newer_input > declined_at:
        return False
    d_needs = d.get("needs") if isinstance(d.get("needs"), dict) else None
    if not _has_measurable_constraints(w.requirements) and not _has_measurable_constraints(d_needs):
        # Free-text decline with no structured needs: routine status heartbeats do not clear it;
        # new input, reassignment, or continue_work_item clears it explicitly.
        return True
    row = db.get(ExecutorStatus, token_id)
    if row is None or row.reported_at <= declined_at:
        return True
    return bool(fit(row, w.requirements) or (d_needs and fit(row, d_needs)))


def waiting_view(db: Session, w: WorkItem) -> dict[str, Any] | None:
    """Why a pending task is not being worked on, for the user and the requester (None if it is not waiting)."""
    if w.status != "pending" or not w.executor_token_id:
        return None
    row = db.get(ExecutorStatus, w.executor_token_id)
    from .work import owner_gate
    gate = owner_gate(w)
    if gate:
        reason = gate.get("reason") or "等待智能体持有者放行后执行。"
        return {**gate, "sentence": reason}
    if w.waiting and w.waiting.get("code") == "declined" and declined_by(db, w, w.executor_token_id):
        missing = w.waiting.get("missing") or []
        return {**w.waiting, "sentence": (f"Waiting for an executor with {describe(missing)} capability."
                                          if missing else "The executor declined it: " + w.waiting.get("reason", ""))}
    reasons = fit(row, w.requirements)
    if reasons:
        missing = [c for r in reasons for c in r.get("missing", [])]
        return {"code": reasons[0]["code"], "reason": "; ".join(r["reason"] for r in reasons), "missing": missing,
                "sentence": (f"Waiting for an executor with {describe(missing)} capability." if missing else
                             "Waiting: " + "; ".join(r["reason"] for r in reasons) + ".")}
    return None


# ------------------------------------------------------------------ assess / decline (executor)


def _assigned(db: Session, p: Principal, work_item_id: str, *, lock: bool = False) -> tuple[ApiToken, WorkItem, bool]:
    from .work import _agent_executor_ids, _handoff_due_for, _settle_expired_handoff

    if p.kind != "token":
        raise PermissionDenied("only an executor token can do this")
    tok = rec.writer_token(db, p.token_id, EXECUTE_WORK)
    q = select(WorkItem).where(WorkItem.id == work_item_id)
    w = db.scalar(q.with_for_update() if lock else q)
    if w is None or not rec._in_scope(db, tok.id, w.conversation_id):
        raise NotFound(f"work item {work_item_id} not found")
    if lock:
        _settle_expired_handoff(db, w, clock.now())
    my_ids = _agent_executor_ids(db, tok.id)
    incoming = w.executor_token_id not in my_ids
    if incoming and not _handoff_due_for(w, my_ids, clock.now()):
        raise PermissionDenied("this work item is not assigned to this executor")
    return tok, w, incoming


def assess(settings, p: Principal, work_item_id: str) -> dict[str, Any]:  # noqa: ANN001
    """Read-only: what a task asks and which files it involves (metadata only, nothing downloaded), its declared
    requirements, and whether this executor fits and has a free slot, so it can decide before claiming."""
    from .work import _handoff_offer, executor_focus, overview

    with session_scope() as db:
        tok, w, incoming = _assigned(db, p, work_item_id)
        ov = overview(db, settings, w)
        if incoming:
            ov["work_item"] = _handoff_offer(db, ov["work_item"], tok.id)
            ov["work_item"].pop("excerpt", None)
            ov["current_run"] = None
        status = ov["work_item"]["status"]
        files = [m for m in ov["materials"] if m["type"] == "attachment" and m.get("available")]
        row = db.get(ExecutorStatus, tok.id)
        reasons = fit(row, w.requirements)
        busy = capacity_problem(db, tok.id) if status == "pending" else None
        # A bridge may summarize this fixed, text-only assignment before the
        # first model turn. Never infer its type from a user-supplied title.
        instructions = ov["instructions"]
        consultation = (
            w.status == "pending" and not w.current_run_id and not w.latest_result_message_id
            and not w.requirements and not w.collaboration and not ov["materials"]
            and not ov.get("safety_notices") and not ov["work_item"].get("risk_signals")
            and len(instructions) == 1 and instructions[0]["kind"] == "instruction"
            and instructions[0].get("consultation")
        )
        return {
            "focus": executor_focus(db, p, ov), "work_item": ov["work_item"], "status": status,
            **({"text_consultation": True} if consultation else {}),
            "instructions": [{k: i[k] for k in ("seq", "kind", "text")} for i in ov["instructions"]],
            "files": [{k: f.get(k) for k in ("attachment_id", "original_name", "size_bytes", "mime")} for f in files],
            "files_total_bytes": sum(f.get("size_bytes") or 0 for f in files),
            **({"safety_notices": ov["safety_notices"]} if ov.get("safety_notices") else {}),
            "declared_requirements": w.requirements,
            "your_status": status_dict(row),
            "fits": not reasons, "fit_problems": reasons, "capacity_problem": busy,
            "decide": ("Work out which tools this needs (video, ocr, browser, compile, ...) and roughly how much memory, "
                       "disk and time, from the instructions and file metadata. If you can do it within your limits, "
                       "claim_work_item. If not, decline_work_item(work_item_id, reason, needs=...) once: the task "
                       "stays pending with that reason for the user, and is not offered to you again until something "
                       "changes. Do not claim work you cannot finish."),
            "enforced": ENFORCED,
        }


def decline(p: Principal, *, work_item_id: str, reason: str, needs: dict[str, Any] | None,
            idempotency_key: str) -> dict[str, Any]:
    """The assigned executor cannot do this task: it stays pending (same executor, nothing redirected) with
    the reason, and the estimated needs become the task's requirements unless the requester declared some."""
    from .work import _event, summary

    key = rec._check_key(idempotency_key)
    digest = rec._digest("decline_work_item", {"work_item_id": work_item_id, "reason": reason, "needs": needs or {}})

    def replay(db: Session) -> dict[str, Any]:
        if p.kind != "token":
            raise PermissionDenied("only an executor token can do this")
        tok = rec.writer_token(db, p.token_id, EXECUTE_WORK)
        wid = rec._replay(db, tok, key, "decline_work_item", digest)
        if wid is None:
            raise Invalid("the earlier decline with this idempotency_key did not complete; retry it.")
        w = db.get(WorkItem, wid)
        if w is None or not rec._in_scope(db, tok.id, w.conversation_id):
            raise NotFound(f"work item {wid} not found")
        return {"saved": True, "replayed": True, "work_item": summary(db, w)}

    def write(db: Session) -> dict[str, Any]:
        if p.kind != "token":
            raise PermissionDenied("only an executor token can do this")
        tok0 = rec.writer_token(db, p.token_id, EXECUTE_WORK)
        replayed_wid = rec._replay(db, tok0, key, "decline_work_item", digest)
        if replayed_wid is not None:
            w0 = db.get(WorkItem, replayed_wid)
            if w0 is None or not rec._in_scope(db, tok0.id, w0.conversation_id):
                raise NotFound(f"work item {replayed_wid} not found")
            return {"saved": True, "replayed": True, "work_item": summary(db, w0)}
        tok, w, _ = _assigned(db, p, work_item_id, lock=True)
        if rec._replay(db, tok, key, "decline_work_item", digest) is not None:
            return {"saved": True, "replayed": True, "work_item": summary(db, w)}
        if w.status != "pending":
            raise Invalid(f"only a pending task can be declined (it is {w.status}); nothing was changed")
        clean_reason = (reason or "").strip()[:500]
        if not clean_reason:
            raise Invalid("say briefly why (e.g. 'needs ffmpeg and about 2 GB of memory; this machine has 1 GB')")
        by = {"token_id": tok.id, "token_name": tok.name}
        est = clean_requirements(needs, {**by, "kind": "executor_estimate"})
        if est and not (w.requirements and (w.requirements.get("set_by") or {}).get("kind") == "requester"):
            w.requirements = est
        row = db.get(ExecutorStatus, tok.id)
        missing = [c for c in ((est or {}).get("capabilities") or []) if c not in ((row.capabilities if row else []) or [])]
        w.waiting = {"code": "declined", "reason": clean_reason, "missing": missing, "needs": est or None,
                     "by": by, "at": iso(clock.now())}
        w.updated_at = clock.now()
        _event(w, "declined", {"kind": "token", **by}, reason=clean_reason[:300])
        rec._remember(db, tok, key, "decline_work_item", digest, w.id)
        from ..events import publish_event
        publish_event(db, "work", w.conversation_id, work_item_id=w.id, action="declined")
        return {"saved": True, "replayed": False, "work_item": summary(db, w),
                "note": "The task stays pending with your reason; it is not offered to you again until its inputs, "
                        "its requirements or your reported status change."}

    return rec._idempotent(write, replay)
