"""Tool Trace: lightweight execution timeline for MCP calls, wake-up webhooks, and agent steps.

Privacy & reliability invariants:
  - Stores ONLY metadata, IDs, timings, error codes, and safe scalar counts (e.g. text_chars,
    files, kind, outcome). NEVER stores message body text, file contents, download URLs, or secrets.
  - Best-effort recording: trace failures are logged and swallowed, never breaking an MCP call.
  - Automatic 14-day / 20,000-row retention pruned by worker maintenance; conversation deletion
    purges associated traces.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import re
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session

from .. import clock
from ..db import session_scope
from ..events import publish_event
from ..models import Conversation, Message, ToolTrace, WorkItem, WorkRun
from .conversations import iso

log = logging.getLogger(__name__)

# High-frequency read-only polls hidden when `hide_noise=True` (unless they failed!).
NOISE_TOOLS = frozenset({"list_my_work", "report_executor_status", "list_conversations"})
RETENTION_DAYS = 14
MAX_ROWS = 20_000
_SECRET_RE = re.compile(
    r"(/dl/[A-Za-z0-9_-]{6,}|\bcv[a-z]_[A-Za-z0-9_-]{12,}|whsec_[A-Za-z0-9+/=_-]{8,}|"
    r"\b(?:sk|ghp|gho|glpat)-[A-Za-z0-9_-]{12,}|Bearer\s+\S{8,}|"
    r"(?:[?&](?:token|key|secret|password|sig)=)[^&\s]{4,})",
    re.I,
)


def redact_text(text: str | None, limit: int = 400) -> str | None:
    if not text:
        return None
    cleaned = _SECRET_RE.sub("[redacted]", str(text).replace("\r\n", " ").replace("\n", " ").strip())
    return cleaned[:limit]


_redact = redact_text


def _classify_error(msg: str | None) -> str | None:
    if not msg:
        return None
    low = msg.lower()
    if "permission" in low or "not allowed" in low or "revoked" in low or "expired" in low or "not the steward" in low:
        return "permission"
    if "not found" in low:
        return "not_found"
    if "quota" in low or "too busy" in low or "rate" in low or "slot" in low or "capacity" in low:
        return "limit"
    if "conflict" in low or "edited since" in low or "changed since" in low or "no longer current" in low:
        return "conflict"
    return "error"


def _extract_meta(
    tool_name: str,
    arguments: dict[str, Any] | None,
    structured: dict[str, Any] | None,
) -> tuple[dict[str, str | None], dict[str, Any]]:
    """Pull resource IDs and strictly non-sensitive scalar summaries from tool args & result."""
    args = arguments or {}
    res = structured if isinstance(structured, dict) else {}
    ids: dict[str, str | None] = {
        "conversation_id": None,
        "work_item_id": None,
        "run_id": None,
        "message_id": None,
    }
    for key in ("conversation_id", "work_item_id", "run_id", "message_id"):
        val = args.get(key) or res.get(key)
        if isinstance(val, str) and val:
            ids[key] = val[:40]
    if not ids["work_item_id"] and isinstance(res.get("work_item"), dict):
        wid = res["work_item"].get("work_item_id")
        if isinstance(wid, str) and wid:
            ids["work_item_id"] = wid[:40]
    if not ids["conversation_id"] and isinstance(res.get("work_item"), dict):
        cid = res["work_item"].get("conversation_id")
        if isinstance(cid, str) and cid:
            ids["conversation_id"] = cid[:40]
    if not ids["conversation_id"] and isinstance(args.get("conversation_ids"), list) and len(args["conversation_ids"]) == 1:
        c0 = args["conversation_ids"][0]
        if isinstance(c0, str) and c0:
            ids["conversation_id"] = c0[:40]

    summary: dict[str, Any] = {}
    for text_key, count_key in (
        ("text", "text_chars"),
        ("instructions", "instructions_chars"),
        ("summary", "summary_chars"),
        ("question", "question_chars"),
        ("note", "note_chars"),
    ):
        if isinstance(args.get(text_key), str) and args[text_key]:
            summary[count_key] = len(args[text_key])
    for list_key, count_key in (
        ("attachment_upload_ids", "files"),
        ("upload_ids", "files"),
        ("material_ids", "materials"),
        ("items", "items"),
    ):
        if isinstance(args.get(list_key), list):
            summary[count_key] = len(args[list_key])
    for scalar_key in ("kind", "outcome", "status", "limit", "since_seq", "after_seq", "before_seq", "attempt", "claimed", "summarized", "replayed"):
        val = res.get(scalar_key) if scalar_key in res else args.get(scalar_key)
        if isinstance(val, (str, int, bool)) and not isinstance(val, dict):
            summary[scalar_key] = val if not isinstance(val, str) else val[:40]
    if isinstance(args.get("filename"), str) and args["filename"]:
        summary["filename"] = args["filename"][:80]
    if isinstance(args.get("query"), str) and args["query"]:
        summary["query_len"] = len(args["query"])
    if tool_name == "read_work_attachment":
        if "section" in res:
            summary["section_selected"] = True
        for key in ("attachment_id", "source_seq", "page", "text_offset", "method", "available", "issue"):
            if isinstance(res.get(key), (str, int, bool)):
                summary[key] = res[key]
    if tool_name == "list_my_work" and isinstance(res, dict):
        summary["work_items"] = len(res.get("items") or []) if isinstance(res.get("items"), list) else 0
        summary["steward_due"] = len(res.get("steward") or []) if isinstance(res.get("steward"), list) else 0
    if isinstance(res.get("new_messages"), list):
        summary["returned"] = len(res["new_messages"])
    elif isinstance(res.get("items"), list) and tool_name in ("get_messages", "list_files", "search_messages", "search_content"):
        summary["returned"] = len(res["items"])
    raw_warnings = res.get("safety_warnings")
    if not raw_warnings and tool_name in ("create_work_item", "add_work_input", "continue_work_item"):
        wi = res.get("work_item")
        if isinstance(wi, dict):
            raw_warnings = wi.get("risk_signals")
    if isinstance(raw_warnings, list) and raw_warnings:
        compact_signals = []
        for s in raw_warnings[:6]:
            if isinstance(s, dict) and s.get("code"):
                compact_signals.append({
                    "code": str(s["code"])[:64],
                    "severity": str(s.get("severity") or "warn")[:12],
                    "category": str(s.get("category") or "custom")[:24],
                    "direction": str(s.get("direction") or "outbound")[:12],
                    "summary": str(s.get("summary") or s["code"])[:160],
                    "matches": [str(m)[:60] for m in (s.get("matches") or [])[:4]],
                })
        if compact_signals:
            summary["risk_signals"] = compact_signals
    return ids, summary


def _backfill_ids(db: Session, ids: dict[str, str | None]) -> None:
    """Resolve missing work_item_id / conversation_id from run_id, work_item_id, or message_id."""
    if ids["run_id"] and (not ids["work_item_id"] or not ids["conversation_id"]):
        r = db.get(WorkRun, ids["run_id"])
        if r is not None:
            ids["work_item_id"] = ids["work_item_id"] or r.work_item_id
    if ids["work_item_id"] and not ids["conversation_id"]:
        w = db.get(WorkItem, ids["work_item_id"])
        if w is not None:
            ids["conversation_id"] = w.conversation_id
    if ids["message_id"] and not ids["conversation_id"]:
        m = db.get(Message, ids["message_id"])
        if m is not None:
            ids["conversation_id"] = m.conversation_id
            if not ids["work_item_id"] and m.work_item_id:
                ids["work_item_id"] = m.work_item_id


def record_in_session(
    db: Session,
    *,
    source: str,
    tool_name: str,
    ok: bool = True,
    token_id: str | None = None,
    token_name: str | None = None,
    duration_ms: int | None = None,
    error_code: str | None = None,
    error_message: str | None = None,
    conversation_id: str | None = None,
    work_item_id: str | None = None,
    run_id: str | None = None,
    message_id: str | None = None,
    summary: dict[str, Any] | None = None,
    emit_sse: bool = False,
) -> ToolTrace:
    ids = {
        "conversation_id": conversation_id,
        "work_item_id": work_item_id,
        "run_id": run_id,
        "message_id": message_id,
    }
    _backfill_ids(db, ids)
    row = ToolTrace(
        created_at=clock.now(),
        source=source[:16],
        token_id=token_id[:40] if token_id else None,
        token_name=token_name[:200] if token_name else None,
        tool_name=tool_name[:80],
        ok=bool(ok),
        duration_ms=duration_ms,
        error_code=error_code[:40] if error_code else (None if ok else _classify_error(error_message)),
        error_message=_redact(error_message) if not ok else None,
        conversation_id=ids["conversation_id"],
        work_item_id=ids["work_item_id"],
        run_id=ids["run_id"],
        message_id=ids["message_id"],
        summary=summary or None,
    )
    db.add(row)
    db.flush()
    if emit_sse and row.work_item_id and row.conversation_id and (not row.ok or row.tool_name not in NOISE_TOOLS):
        publish_event(db, "work", row.conversation_id, work_item_id=row.work_item_id, action="trace")
    return row


def record_mcp_call(
    *,
    token_id: str | None,
    token_name: str | None,
    tool_name: str,
    arguments: dict[str, Any] | None,
    structured: dict[str, Any] | None,
    ok: bool,
    duration_ms: int,
    error_message: str | None = None,
) -> None:
    """Best-effort short transaction recording one MCP tool call; never raises."""
    try:
        ids, summary = _extract_meta(tool_name, arguments, structured)
        with session_scope() as db:
            record_in_session(
                db,
                source="mcp",
                tool_name=tool_name,
                ok=ok,
                token_id=token_id,
                token_name=token_name,
                duration_ms=duration_ms,
                error_message=error_message,
                conversation_id=ids["conversation_id"],
                work_item_id=ids["work_item_id"],
                run_id=ids["run_id"],
                message_id=ids["message_id"],
                summary=summary,
                emit_sse=bool(ids["work_item_id"] or ids["run_id"]),
            )
    except Exception:  # noqa: BLE001 — tracing must never disrupt MCP requests
        log.debug("failed to record tool trace for %s", tool_name, exc_info=True)


def trace_dict(row: ToolTrace, conv_titles: dict[str, str] | None = None, work_titles: dict[str, str] | None = None) -> dict[str, Any]:
    return {
        "id": row.id,
        "created_at": iso(row.created_at),
        "source": row.source,
        "token_id": row.token_id,
        "token_name": row.token_name,
        "tool_name": row.tool_name,
        "ok": row.ok,
        "duration_ms": row.duration_ms,
        "error_code": row.error_code,
        "error_message": row.error_message,
        "conversation_id": row.conversation_id,
        "conversation_title": (conv_titles or {}).get(row.conversation_id) if row.conversation_id else None,
        "work_item_id": row.work_item_id,
        "work_title": (work_titles or {}).get(row.work_item_id) if row.work_item_id else None,
        "run_id": row.run_id,
        "message_id": row.message_id,
        "summary": row.summary or {},
    }


def _trace_query(
    *, token_id: str | None, tool_name: str | None, only_errors: bool, hide_noise: bool,
    conversation_id: str | None = None, work_item_id: str | None = None,
):
    # The cleanup worker may not have pruned expired entries yet.
    q = select(ToolTrace).where(ToolTrace.created_at >= clock.now() - timedelta(days=RETENTION_DAYS))
    if token_id:
        q = q.where(ToolTrace.token_id == token_id)
    if work_item_id:
        q = q.where(ToolTrace.work_item_id == work_item_id)
    if conversation_id:
        q = q.where(ToolTrace.conversation_id == conversation_id)
    if tool_name:
        q = q.where(ToolTrace.tool_name == tool_name)
    if only_errors:
        q = q.where(ToolTrace.ok.is_(False))
    elif hide_noise and not work_item_id:
        q = q.where(
            or_(
                ToolTrace.ok.is_(False),
                ~ToolTrace.tool_name.in_(list(NOISE_TOOLS)),
                ToolTrace.summary.has_key("risk_signals"),
            )
        )

    return q


def export_traces(
    db: Session, *, format: str, token_id: str | None, tool_name: str | None,
    only_errors: bool, hide_noise: bool,
) -> bytes:
    """Export technical fields only. Never join titles or include free-form summaries or errors."""
    columns = (
        ToolTrace.id, ToolTrace.created_at, ToolTrace.source, ToolTrace.tool_name, ToolTrace.ok,
        ToolTrace.duration_ms, ToolTrace.error_code, ToolTrace.token_id, ToolTrace.conversation_id,
        ToolTrace.work_item_id, ToolTrace.run_id, ToolTrace.message_id,
    )
    q = _trace_query(token_id=token_id, tool_name=tool_name, only_errors=only_errors, hide_noise=hide_noise)
    q = q.with_only_columns(*columns).order_by(ToolTrace.created_at.desc(), ToolTrace.id.desc()).limit(MAX_ROWS)
    fields = [column.key for column in columns]
    # Bound the file by retention and finish reading inside the tenant session.
    out = io.BytesIO()
    with io.TextIOWrapper(out, encoding="utf-8", newline="", write_through=True) as text:
        writer = csv.DictWriter(text, fieldnames=fields) if format == "csv" else None
        if writer:
            text.write("\ufeff")
            writer.writeheader()
        for row in db.execute(q.execution_options(yield_per=500)).mappings():
            values = dict(row)
            values["created_at"] = iso(row["created_at"])
            for field, value in values.items():
                if isinstance(value, str):
                    clean = redact_text(value) or ""
                    # Tool names can be supplied by an executor. Keep spreadsheet cells literal.
                    if writer and clean.startswith(("=", "+", "-", "@")):
                        clean = "'" + clean
                    values[field] = clean
            if writer:
                writer.writerow(values)
            else:
                text.write(json.dumps(values, ensure_ascii=False) + "\n")
        return out.getvalue()


def list_traces(
    db: Session,
    *,
    token_id: str | None = None,
    work_item_id: str | None = None,
    conversation_id: str | None = None,
    tool_name: str | None = None,
    only_errors: bool = False,
    hide_noise: bool = True,
    limit: int = 80,
    latest: bool = False,
) -> dict[str, Any]:
    lim = max(1, min(int(limit), 200))
    q = _trace_query(token_id=token_id, tool_name=tool_name, only_errors=only_errors, hide_noise=hide_noise,
                     conversation_id=conversation_id, work_item_id=work_item_id)

    # Select the requested window, keeping the task timeline chronological on the wire.
    order = (ToolTrace.created_at.asc(), ToolTrace.id.asc()) if work_item_id and not latest else (ToolTrace.created_at.desc(), ToolTrace.id.desc())
    rows = list(db.scalars(q.order_by(*order).limit(lim)))
    if work_item_id and latest:
        rows.reverse()

    cids = list({r.conversation_id for r in rows if r.conversation_id})
    wids = list({r.work_item_id for r in rows if r.work_item_id})
    conv_titles = (
        dict(db.execute(select(Conversation.id, Conversation.title).where(Conversation.id.in_(cids))).all())
        if cids else {}
    )
    work_titles = (
        dict(db.execute(select(WorkItem.id, WorkItem.title).where(WorkItem.id.in_(wids))).all())
        if wids else {}
    )

    out: dict[str, Any] = {"items": [trace_dict(r, conv_titles, work_titles) for r in rows]}
    if not work_item_id:
        since_24h = clock.now() - timedelta(hours=24)
        total_24h = int(db.scalar(select(func.count()).select_from(ToolTrace).where(ToolTrace.created_at >= since_24h)) or 0)
        errors_24h = int(db.scalar(select(func.count()).select_from(ToolTrace).where(ToolTrace.created_at >= since_24h, ToolTrace.ok.is_(False))) or 0)
        tokens_24h = int(db.scalar(select(func.count(func.distinct(ToolTrace.token_id))).where(ToolTrace.created_at >= since_24h, ToolTrace.token_id.is_not(None))) or 0)
        out["stats"] = {"total_24h": total_24h, "errors_24h": errors_24h, "active_tokens_24h": tokens_24h}
    return out


def prune_old(db: Session, *, days: int = RETENTION_DAYS, max_rows: int = MAX_ROWS) -> int:
    """Periodic retention cleanup: drop traces older than `days` and trim excess rows."""
    cutoff = clock.now() - timedelta(days=days)
    removed = db.execute(delete(ToolTrace).where(ToolTrace.created_at < cutoff)).rowcount or 0
    total = int(db.scalar(select(func.count()).select_from(ToolTrace)) or 0)
    if total > max_rows:
        cutoff_id = db.scalar(
            select(ToolTrace.id).order_by(ToolTrace.id.desc()).offset(max_rows).limit(1)
        )
        if cutoff_id is not None:
            removed += db.execute(delete(ToolTrace).where(ToolTrace.id <= cutoff_id)).rowcount or 0
    return int(removed)


def forget_conversation(db: Session, conversation_id: str) -> int:
    """Privacy hook: remove traces associated with a deleted conversation."""
    return int(db.execute(delete(ToolTrace).where(ToolTrace.conversation_id == conversation_id)).rowcount or 0)
