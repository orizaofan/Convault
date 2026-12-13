"""Web API for scheduled / recurring work items (web user only)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..db import DB
from ..security.auth import Principal, require_user, require_space_owner
from ..services import schedules as sched_svc
from .common import settings_of

router = APIRouter()


class ProjectStewardIn(BaseModel):
    conversation_id: str = Field(min_length=1, max_length=40)
    executor_token_id: str = Field(min_length=1, max_length=40)
    cadence: str = Field(pattern="^(daily|weekly)$")
    instructions: str = Field(min_length=1, max_length=1000)
    timezone: str = Field(default="UTC", max_length=64)


@router.get("/api/project-steward")
def project_steward(p: Principal = Depends(require_space_owner), db: Session = DB):
    if p.space_id is None:
        raise HTTPException(403, "请进入项目空间 / Project space required")
    return sched_svc.project_steward(db)


@router.post("/api/project-steward", status_code=201)
def create_project_steward(body: ProjectStewardIn, request: Request,
                           p: Principal = Depends(require_space_owner), db: Session = DB):
    if p.space_id is None:
        raise HTTPException(403, "请进入项目空间 / Project space required")
    return sched_svc.create_schedule(
        db, settings_of(request), conversation_id=body.conversation_id,
        executor_token_id=body.executor_token_id, title="空间管家 · 项目整理",
        objective=sched_svc.PROJECT_TASK, instructions=body.instructions,
        kind=body.cadence, weekdays=[0] if body.cadence == "weekly" else [],
        time_of_day="09:00", timezone=body.timezone, project_review=True,
    )


class ScheduleIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    instructions: str = Field(min_length=1, max_length=100_000)
    objective: str | None = Field(default=None, max_length=2000)
    executor_token_id: str | None = Field(default=None, max_length=40)
    kind: str = Field(pattern="^(daily|weekly|interval|once)$")
    time_of_day: str | None = Field(default=None, max_length=5)
    weekdays: list[int] = Field(default_factory=list, max_length=7)
    interval_minutes: int | None = None
    timezone: str = Field(default="UTC", max_length=64)
    run_at: str | None = Field(default=None, max_length=64)
    enabled: bool = True


class SchedulePatch(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    instructions: str | None = Field(default=None, max_length=100_000)
    executor_token_id: str | None = Field(default=None, max_length=40)
    kind: str | None = Field(default=None, pattern="^(daily|weekly|interval|once)$")
    time_of_day: str | None = Field(default=None, max_length=5)
    weekdays: list[int] | None = Field(default=None, max_length=7)
    interval_minutes: int | None = None
    timezone: str | None = Field(default=None, max_length=64)
    run_at: str | None = Field(default=None, max_length=64)
    enabled: bool | None = None


@router.get("/api/conversations/{conversation_id}/schedules")
def list_conversation_schedules(conversation_id: str, _: Principal = Depends(require_user), db: Session = DB):
    return sched_svc.list_schedules(db, conversation_id)


@router.post("/api/conversations/{conversation_id}/schedules", status_code=201)
def create_conversation_schedule(conversation_id: str, body: ScheduleIn, request: Request, _: Principal = Depends(require_space_owner),
                                 db: Session = DB):
    return sched_svc.create_schedule(
        db, settings_of(request),
        conversation_id=conversation_id,
        title=body.title,
        instructions=body.instructions,
        objective=body.objective,
        executor_token_id=body.executor_token_id,
        kind=body.kind,
        time_of_day=body.time_of_day,
        weekdays=body.weekdays,
        interval_minutes=body.interval_minutes,
        timezone=body.timezone,
        run_at=body.run_at,
        enabled=body.enabled,
    )


@router.patch("/api/schedules/{schedule_id}")
def patch_schedule(schedule_id: str, body: SchedulePatch, request: Request, _: Principal = Depends(require_space_owner), db: Session = DB):
    fields_set = body.model_fields_set
    return sched_svc.update_schedule(
        db,
        schedule_id, settings_of(request),
        title=body.title,
        instructions=body.instructions,
        executor_token_id=body.executor_token_id,
        has_executor="executor_token_id" in fields_set,
        kind=body.kind,
        time_of_day=body.time_of_day,
        weekdays=body.weekdays,
        interval_minutes=body.interval_minutes,
        timezone=body.timezone,
        run_at=body.run_at,
        enabled=body.enabled,
    )


@router.delete("/api/schedules/{schedule_id}")
def remove_schedule(schedule_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    return sched_svc.delete_schedule(db, schedule_id)


@router.post("/api/schedules/{schedule_id}/run")
async def run_schedule_now(schedule_id: str, request: Request, _: Principal = Depends(require_space_owner)):
    return await run_in_threadpool(sched_svc.trigger_now, settings_of(request), schedule_id)
