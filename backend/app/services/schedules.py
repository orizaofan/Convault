"""Scheduled and recurring work items (WorkSchedule).

A schedule belongs to one conversation and creates an ordinary WorkItem when `next_run_at` arrives
while `enabled` is true. Convault itself runs no model: the created WorkItem waits for its assigned
executor over MCP just like one created by hand.

Rules:
  * Kinds: `daily` (every day at `time_of_day` in `timezone`), `weekly` (selected `weekdays` 0=Mon..6=Sun
    at `time_of_day` in `timezone`), `interval` (every `interval_minutes`), `once` (one timestamp `run_at`,
    then `enabled` becomes false).
  * Row-locked (`FOR UPDATE SKIP LOCKED`) in `run_due`, so concurrent workers never double-fire a schedule.
  * Overlap guard: if `last_work_item_id` is still open (`pending`, `in_progress`, `waiting_for_user`), a
    periodic trigger advances `next_run_at` and records `last_skip_reason` instead of piling up duplicates.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone as dt_tz
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import get_current_tenant, session_scope
from ..models import ApiToken, Conversation, SpaceMember, User, WorkItem, WorkSchedule, new_id
from ..security import add_token_conversation, explicit_conversation_ids, lock_token, token_reaches
from ..security.auth import Principal
from . import conversations as conv_svc
from . import work as work_svc
from .conversations import Invalid, NotFound, iso

# Only the project steward endpoint creates this subtype. User-editable text
# never determines whether a schedule is subject to the stricter delivery rules.
PROJECT_PREFIX = "wsc_ps"
PROJECT_TASK = "仅整理当前空间的项目资料，在此会话提交摘要和归档建议，交由负责人确认。不得修改、归档或外发资料。"


def project_steward(db: Session) -> dict[str, Any]:
    rows = db.execute(_schedule_with_conversation().where(
        WorkSchedule.id.startswith(PROJECT_PREFIX + "_", autoescape=True),
        Conversation.deleted_at.is_(None),
    ).order_by(WorkSchedule.created_at.desc()))
    destinations = db.execute(select(Conversation.id, Conversation.title).where(
        Conversation.deleted_at.is_(None), Conversation.archived_at.is_(None),
    ).order_by(Conversation.updated_at.desc(), Conversation.id))
    return {
        "destinations": [{"id": cid, "title": title} for cid, title in destinations],
        "items": [{**schedule_dict(db, s), "conversation_title": c.title} for c, s in rows],
        "agents": [{"token_id": t.id, "name": t.name} for t in work_svc.executor_candidates(db)
                   if work_svc.accepts_scheduled_work(db, t.id)],
    }


KINDS = ("daily", "weekly", "interval", "once")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
MIN_INTERVAL = 15
MAX_INTERVAL = 43_200  # 30 days
MAX_SCHEDULES_PER_CONVERSATION = 30


def _clean_tz(tz_name: str | None) -> tuple[str, ZoneInfo]:
    name = (tz_name or "UTC").strip() or "UTC"
    try:
        return name, ZoneInfo(name)
    except (ZoneInfoNotFoundError, KeyError, ValueError):
        raise Invalid(f"无效的时区 {name!r} / unknown timezone {name!r}") from None


def _parse_hhmm(value: str | None) -> tuple[str, int, int]:
    v = (value or "").strip()
    m = TIME_RE.match(v)
    if not m:
        raise Invalid("时间格式应为 HH:MM（如 09:00） / time_of_day must be HH:MM")
    return v, int(m.group(1)), int(m.group(2))


def compute_next_run(
    *,
    kind: str,
    after: datetime,
    tz_name: str = "UTC",
    time_of_day: str | None = None,
    weekdays: list[int] | None = None,
    interval_minutes: int | None = None,
    once_at: datetime | None = None,
) -> datetime | None:
    """Compute the strictly-future UTC `next_run_at` after `after`."""
    _, z = _clean_tz(tz_name)
    base = after.astimezone(dt_tz.utc)
    if kind == "once":
        if once_at is None:
            return None
        dt = once_at if once_at.tzinfo else once_at.replace(tzinfo=z)
        return dt.astimezone(dt_tz.utc)
    if kind == "interval":
        mins = int(interval_minutes or 0)
        if mins < MIN_INTERVAL or mins > MAX_INTERVAL:
            raise Invalid(f"间隔应在 {MIN_INTERVAL} 到 {MAX_INTERVAL} 分钟之间 / interval_minutes out of range")
        return base + timedelta(minutes=mins)
    _, hh, mm = _parse_hhmm(time_of_day)
    local_after = base.astimezone(z)
    if kind == "daily":
        cand = local_after.replace(hour=hh, minute=mm, second=0, microsecond=0)
        if cand <= local_after:
            cand = (local_after + timedelta(days=1)).replace(hour=hh, minute=mm, second=0, microsecond=0)
        return cand.astimezone(dt_tz.utc)
    if kind == "weekly":
        days = sorted({int(d) for d in (weekdays or []) if isinstance(d, int) and 0 <= d <= 6})
        if not days:
            raise Invalid("每周定时任务至少选择一天 / select at least one weekday (0=Mon..6=Sun)")
        for delta in range(0, 8):
            day_dt = local_after + timedelta(days=delta)
            if day_dt.weekday() not in days:
                continue
            cand = day_dt.replace(hour=hh, minute=mm, second=0, microsecond=0)
            if cand > local_after:
                return cand.astimezone(dt_tz.utc)
        # Fallback 7 days out
        cand = (local_after + timedelta(days=7)).replace(hour=hh, minute=mm, second=0, microsecond=0)
        return cand.astimezone(dt_tz.utc)
    raise Invalid(f"未知定时类型 {kind!r} / unknown schedule kind")


def _validate_and_grant_executor(db: Session, conv: Conversation, executor_id: str | None) -> str | None:
    if not executor_id:
        return None
    tok = work_svc._resolve_executor(db, executor_id)
    tok = lock_token(db, tok.id)
    if tok is None:
        raise Invalid("所选执行者不存在 / executor token not found")
    from ..security.permissions import in_shared_space
    if in_shared_space():
        if not token_reaches(db, tok, conv.id) or not work_svc.accepts_scheduled_work(db, tok.id):
            raise Invalid("项目智能体不可用 / Project agent unavailable")
        return tok.id
    if conv.private and conv.id not in explicit_conversation_ids(db, tok):
        raise Invalid(
            f"这个会话是私密的，请先在「导出 / 智能体」或设置里单独授权「{tok.name}」访问此会话 / "
            f"this conversation is private; grant {tok.name!r} access first"
        )
    if not token_reaches(db, tok, conv.id):
        add_token_conversation(db, tok, conv.id)
    return tok.id


def schedule_dict(db: Session, s: WorkSchedule) -> dict[str, Any]:
    tok = db.get(ApiToken, s.executor_token_id) if s.executor_token_id else None
    last_wi = db.get(WorkItem, s.last_work_item_id) if s.last_work_item_id else None
    return {
        "id": s.id,
        "conversation_id": s.conversation_id,
        "title": s.title,
        "instructions": s.instructions,
        "objective": s.objective,
        "executor": {"token_id": tok.id, "name": tok.name} if tok else None,
        "executor_token_id": s.executor_token_id,
        "kind": s.kind,
        "time_of_day": s.time_of_day,
        "weekdays": list(s.weekdays or []),
        "interval_minutes": s.interval_minutes,
        "timezone": s.timezone,
        "enabled": s.enabled,
        "next_run_at": iso(s.next_run_at),
        "last_run_at": iso(s.last_run_at),
        "last_work_item_id": s.last_work_item_id,
        "last_work_status": last_wi.status if last_wi else None,
        "last_skip_reason": s.last_skip_reason,
        "run_count": s.run_count,
        "created_at": iso(s.created_at),
        "updated_at": iso(s.updated_at),
    }


def list_schedules(db: Session, conversation_id: str) -> dict[str, Any]:
    conv_svc.get_conversation(db, conversation_id)
    rows = list(
        db.scalars(
            select(WorkSchedule)
            .where(WorkSchedule.conversation_id == conversation_id)
            .order_by(WorkSchedule.enabled.desc(), WorkSchedule.next_run_at.asc().nulls_last(), WorkSchedule.created_at.asc())
        )
    )
    return {"items": [schedule_dict(db, r) for r in rows]}


def _instructions(value: str, settings: Settings) -> str:
    clean = (value or "").replace("\r\n", "\n").strip()
    if not clean:
        raise Invalid("任务指示不能为空 / instructions must not be empty")
    if len(clean) > settings.recorder_max_note_chars:
        raise Invalid(f"任务指示最多 {settings.recorder_max_note_chars} 个字符 / instructions too long")
    return clean


def create_schedule(
    db: Session,
    settings: Settings,
    *,
    conversation_id: str,
    title: str,
    instructions: str,
    objective: str | None = None,
    executor_token_id: str | None = None,
    kind: str,
    time_of_day: str | None = None,
    weekdays: list[int] | None = None,
    interval_minutes: int | None = None,
    timezone: str = "UTC",
    run_at: str | None = None,
    enabled: bool = True,
    project_review: bool = False,
) -> dict[str, Any]:
    if project_review:
        ctx = get_current_tenant()
        if not ctx or not ctx.is_space or not executor_token_id:
            raise Invalid("请在项目空间选择智能体 / Choose a project agent")
    if executor_token_id:
        lock_token(db, work_svc._resolve_executor(db, executor_token_id).id)
    conv = conv_svc.get_conversation(db, conversation_id, lock=True)
    if conv.archived_at is not None:
        raise Invalid("会话已归档，请先取消归档再创建定时任务 / conversation is archived")
    existing_count = len(list(db.scalars(select(WorkSchedule.id).where(WorkSchedule.conversation_id == conversation_id))))
    if existing_count >= MAX_SCHEDULES_PER_CONVERSATION:
        raise Invalid(f"每个会话最多创建 {MAX_SCHEDULES_PER_CONVERSATION} 个定时任务 / too many schedules in this conversation")

    clean_title = " ".join((title or "").split())[: work_svc.MAX_TITLE]
    if not clean_title:
        raise Invalid("任务标题不能为空 / title must not be empty")
    clean_instr = _instructions(instructions, settings)
    clean_obj = (objective or "").strip()[:2000] or None
    if kind not in KINDS:
        raise Invalid(f"不支持的定时类型 {kind!r} / unsupported schedule kind")

    tz_name, z = _clean_tz(timezone)
    now = clock.now()
    once_dt: datetime | None = None
    hhmm: str | None = None
    clean_days: list[int] = []
    clean_interval: int | None = None

    if kind == "once":
        if not run_at:
            raise Invalid("单次定时任务需要指定运行时间 / run_at is required for one-shot schedules")
        try:
            parsed = datetime.fromisoformat(run_at.replace("Z", "+00:00"))
        except ValueError:
            raise Invalid("运行时间格式无效 / invalid run_at timestamp") from None
        once_dt = (parsed if parsed.tzinfo else parsed.replace(tzinfo=z)).astimezone(dt_tz.utc)
        if once_dt <= now:
            raise Invalid("运行时间必须在当前时间之后 / run_at must be in the future")
    elif kind == "interval":
        if interval_minutes is None or not (MIN_INTERVAL <= int(interval_minutes) <= MAX_INTERVAL):
            raise Invalid(f"间隔应在 {MIN_INTERVAL} 到 {MAX_INTERVAL} 分钟之间 / interval_minutes out of range")
        clean_interval = int(interval_minutes)
    else:
        hhmm, _, _ = _parse_hhmm(time_of_day)
        if kind == "weekly":
            clean_days = sorted({int(d) for d in (weekdays or []) if isinstance(d, int) and 0 <= d <= 6})
            if not clean_days:
                raise Invalid("每周定时任务至少选择一天 / select at least one weekday")

    exec_id = _validate_and_grant_executor(db, conv, executor_token_id)
    if project_review:
        if exec_id != executor_token_id:
            raise Invalid("请选择具体智能体 / Exact agent ID required")
        # Creation holds the conversation row lock, including for concurrent requests.
        if db.scalar(select(WorkSchedule.id).where(
            WorkSchedule.conversation_id == conv.id,
            WorkSchedule.id.startswith(PROJECT_PREFIX + "_", autoescape=True),
        ).limit(1)):
            raise Invalid("此会话已有空间管家计划 / This conversation already has a steward schedule")
    nxt = (
        compute_next_run(
            kind=kind, after=now, tz_name=tz_name, time_of_day=hhmm,
            weekdays=clean_days, interval_minutes=clean_interval, once_at=once_dt,
        )
        if enabled
        else (once_dt if kind == "once" else None)
    )
    ctx = get_current_tenant()
    row = WorkSchedule(
        configured_by_user_id=ctx.actor_user_id if ctx and ctx.is_space else None,
        conversation_id=conversation_id,
        title=clean_title,
        instructions=clean_instr,
        objective=clean_obj,
        executor_token_id=exec_id,
        kind=kind,
        time_of_day=hhmm,
        weekdays=clean_days,
        interval_minutes=clean_interval,
        timezone=tz_name,
        enabled=bool(enabled),
        next_run_at=nxt,
        created_at=now,
        updated_at=now,
    )
    if project_review:
        row.id = new_id(PROJECT_PREFIX)
    db.add(row)
    db.flush()
    return schedule_dict(db, row)


def update_schedule(
    db: Session,
    schedule_id: str,
    settings: Settings,
    *,
    title: str | None = None,
    instructions: str | None = None,
    executor_token_id: str | None = None,
    has_executor: bool = False,
    kind: str | None = None,
    time_of_day: str | None = None,
    weekdays: list[int] | None = None,
    interval_minutes: int | None = None,
    timezone: str | None = None,
    run_at: str | None = None,
    enabled: bool | None = None,
) -> dict[str, Any]:
    s = db.scalar(select(WorkSchedule).where(WorkSchedule.id == schedule_id).with_for_update())
    if s is None:
        raise NotFound(f"schedule {schedule_id} not found")
    conv = conv_svc.get_conversation(db, s.conversation_id)
    now = clock.now()

    if title is not None:
        clean_title = " ".join(title.split())[: work_svc.MAX_TITLE]
        if not clean_title:
            raise Invalid("任务标题不能为空 / title must not be empty")
        s.title = clean_title
    if instructions is not None:
        s.instructions = _instructions(instructions, settings)
    elif enabled:
        _instructions(s.instructions, settings)
    if has_executor:
        s.executor_token_id = _validate_and_grant_executor(db, conv, executor_token_id)
        if s.id.startswith(PROJECT_PREFIX + "_") and (
            not s.executor_token_id or s.executor_token_id != executor_token_id
        ):
            raise Invalid("请选择具体智能体 / Exact agent ID required")

    timing_changed = any(x is not None for x in (kind, time_of_day, weekdays, interval_minutes, timezone, run_at))
    new_kind = kind or s.kind
    if new_kind not in KINDS:
        raise Invalid(f"不支持的定时类型 {new_kind!r} / unsupported schedule kind")
    tz_name, z = _clean_tz(timezone if timezone is not None else s.timezone)
    s.kind = new_kind
    s.timezone = tz_name

    once_dt = s.next_run_at
    if new_kind == "once":
        if run_at is not None:
            try:
                parsed = datetime.fromisoformat(run_at.replace("Z", "+00:00"))
            except ValueError:
                raise Invalid("运行时间格式无效 / invalid run_at timestamp") from None
            once_dt = (parsed if parsed.tzinfo else parsed.replace(tzinfo=z)).astimezone(dt_tz.utc)
        s.time_of_day = None
        s.weekdays = []
        s.interval_minutes = None
    elif new_kind == "interval":
        mins = interval_minutes if interval_minutes is not None else s.interval_minutes
        if mins is None or not (MIN_INTERVAL <= int(mins) <= MAX_INTERVAL):
            raise Invalid(f"间隔应在 {MIN_INTERVAL} 到 {MAX_INTERVAL} 分钟之间 / interval_minutes out of range")
        s.interval_minutes = int(mins)
        s.time_of_day = None
        s.weekdays = []
    else:
        hhmm, _, _ = _parse_hhmm(time_of_day if time_of_day is not None else s.time_of_day)
        s.time_of_day = hhmm
        s.interval_minutes = None
        if new_kind == "weekly":
            raw_days = weekdays if weekdays is not None else s.weekdays
            clean_days = sorted({int(d) for d in (raw_days or []) if isinstance(d, int) and 0 <= d <= 6})
            if not clean_days:
                raise Invalid("每周定时任务至少选择一天 / select at least one weekday")
            s.weekdays = clean_days
        else:
            s.weekdays = []

    was_enabled = s.enabled
    if enabled is not None:
        s.enabled = bool(enabled)

    if s.enabled and (not was_enabled or timing_changed or s.next_run_at is None or (new_kind == "once" and once_dt)):
        if new_kind == "once" and (once_dt is None or once_dt <= now):
            raise Invalid("单次定时任务的运行时间必须在当前时间之后 / run_at must be in the future")
        s.next_run_at = compute_next_run(
            kind=s.kind, after=now, tz_name=s.timezone, time_of_day=s.time_of_day,
            weekdays=list(s.weekdays or []), interval_minutes=s.interval_minutes, once_at=once_dt,
        )
        s.last_skip_reason = None
    elif not s.enabled and s.kind != "once":
        s.next_run_at = None

    ctx = get_current_tenant()
    if ctx and ctx.is_space and ctx.actor_user_id:
        s.configured_by_user_id = ctx.actor_user_id
    s.updated_at = now
    db.flush()
    return schedule_dict(db, s)


def delete_schedule(db: Session, schedule_id: str) -> dict[str, Any]:
    s = db.scalar(select(WorkSchedule).where(WorkSchedule.id == schedule_id).with_for_update())
    if s is None:
        raise NotFound(f"schedule {schedule_id} not found")
    conv_svc.get_conversation(db, s.conversation_id)
    db.delete(s)
    db.flush()
    return {"ok": True, "id": schedule_id}


def _advance(s: WorkSchedule, now: datetime) -> None:
    if s.kind == "once":
        s.enabled = False
        s.next_run_at = None
    else:
        s.next_run_at = compute_next_run(
            kind=s.kind, after=now, tz_name=s.timezone, time_of_day=s.time_of_day,
            weekdays=list(s.weekdays or []), interval_minutes=s.interval_minutes,
        )
    s.updated_at = now


def _start_work(db: Session, settings: Settings, s: WorkSchedule, conv: Conversation, now: datetime) -> dict[str, Any]:
    instructions = _instructions(s.instructions, settings)
    ctx = get_current_tenant()
    user_id = ctx.user_id if ctx is not None else (db.scalar(select(User.id).limit(1)) or 1)
    principal = Principal(kind="user", user_id=user_id)
    if ctx and ctx.is_space:
        # Manual triggers use the caller. Never attribute a legacy schedule to
        # an arbitrary owner, or act on behalf of a former project owner.
        uid = ctx.actor_user_id or s.configured_by_user_id
        if uid is not None:
            member = db.get(SpaceMember, (ctx.space_id, uid))
            user = db.get(User, uid)
            if (not member or member.role != "owner" or not user
                    or user.status != "active" or user.disabled_at):
                raise work_svc.ScheduledExecutorUnavailable("请由当前负责人重新保存计划 / Owner must save schedule again")
            principal = Principal(kind="user", user_id=uid, username=user.username,
                                  space_id=ctx.space_id, space_role=member.role)
    created = work_svc.create(
        settings, principal, session=db,
        conversation_id=conv.id, title=s.title, instructions=instructions, objective=s.objective,
        scheduled_executor_id=s.executor_token_id, require_scheduled_executor=s.id.startswith(PROJECT_PREFIX + "_"),
    )
    item = created["work_item"]
    s.last_run_at = s.updated_at = now
    s.last_work_item_id = item["work_item_id"]
    s.last_skip_reason = None
    s.run_count += 1
    return item


def _schedule_with_conversation():
    return select(Conversation, WorkSchedule).join(WorkSchedule, WorkSchedule.conversation_id == Conversation.id)


def trigger_now(settings: Settings, schedule_id: str) -> dict[str, Any]:
    """Immediately create one WorkItem from the schedule, preserving its recurring cadence."""
    from . import manual_actions

    with session_scope() as db:
        row = db.execute(_schedule_with_conversation().where(
            WorkSchedule.id == schedule_id, Conversation.deleted_at.is_(None),
        ).with_for_update()).one_or_none()
        if row is None:
            raise NotFound(f"schedule {schedule_id} not found")
        conv, s = row
        if conv.archived_at is not None:
            raise Invalid("会话已归档，无法运行定时任务 / conversation is archived")
        if s.id.startswith(PROJECT_PREFIX + "_"):
            prev = db.get(WorkItem, s.last_work_item_id) if s.last_work_item_id else None
            if not s.enabled or (prev and prev.status in work_svc.OPEN):
                raise Invalid("计划已暂停或上一轮尚未结束 / Schedule paused or previous task still open")
        now = clock.now()
        s.manual_run_until = manual_actions.reserve(s.manual_run_until)
        item = _start_work(db, settings, s, conv, now)
        if s.kind == "once":
            _advance(s, now)
        return {"schedule": schedule_dict(db, s), "work_item": item,
                "retry_after": manual_actions.remaining(s.manual_run_until)}


def run_due(settings: Settings, *, max_items: int = 20) -> dict[str, int]:
    """Create each work item and advance its schedule in one transaction."""
    stats = {"triggered": 0, "skipped": 0, "disabled": 0}
    failed: set[str] = set()
    for _ in range(max_items):
        now = clock.now()
        with session_scope() as db:
            due = _schedule_with_conversation().where(
                WorkSchedule.enabled.is_(True), WorkSchedule.next_run_at <= now,
            )
            if failed:
                due = due.where(WorkSchedule.id.not_in(failed))
            # A failing schedule keeps its due time. Give other overdue schedules a turn on later passes.
            row = db.execute(due.order_by(
                func.greatest(WorkSchedule.next_run_at, WorkSchedule.updated_at), WorkSchedule.id,
            ).with_for_update(skip_locked=True).limit(1)).one_or_none()
            if row is None:
                break
            conv, s = row
            if conv.deleted_at is not None:
                s.enabled = False
                s.next_run_at = None
                s.updated_at = now
                stats["disabled"] += 1
                continue
            try:
                _instructions(s.instructions, settings)
            except Invalid as exc:
                # Old schedules (or a lowered message limit) need an edit before they can run.
                s.enabled = False
                s.last_skip_reason = str(exc)
                s.updated_at = now
                stats["disabled"] += 1
                continue
            prev = db.get(WorkItem, s.last_work_item_id) if s.last_work_item_id else None
            if conv.archived_at is not None:
                s.last_skip_reason = "会话已归档，已跳过本次运行 / conversation is archived"
                stats["skipped"] += 1
            elif prev is not None and prev.status in work_svc.OPEN:
                s.last_skip_reason = "上一轮定时任务尚未完成，跳过本轮避免堆积 / previous scheduled task is still open"
                stats["skipped"] += 1
            else:
                try:
                    # Roll back the item, its message and notifications together on a transient error.
                    with db.begin_nested():
                        _start_work(db, settings, s, conv, now)
                except work_svc.ScheduledExecutorUnavailable as exc:
                    s.enabled = False
                    s.next_run_at = None
                    s.last_skip_reason = str(exc)
                    s.updated_at = now
                    stats["disabled"] += 1
                    continue
                except Exception as exc:  # one bad schedule must not block other due work
                    failed.add(s.id)
                    s.last_skip_reason = f"{type(exc).__name__}: {exc}"[:300]
                    s.updated_at = now
                    stats["skipped"] += 1
                    continue
                stats["triggered"] += 1
            _advance(s, now)
    return stats
