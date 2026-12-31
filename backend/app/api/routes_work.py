"""Work items for the web user (services/work.py holds the rules; agents use the MCP tools)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, SecretStr

from ..db import session_scope
from ..security.auth import Principal, require_user
from ..services import work as work_svc
from ..services.recorder import IdempotencyConflict
from .common import settings_of

router = APIRouter()


class IOSRegistration(BaseModel):
    model_config = {"extra": "forbid"}
    token: SecretStr
    binding: str
    environment: str
    topic: str


@router.put("/api/ios/device")
def register_ios(request: Request, body: IOSRegistration, p: Principal = Depends(require_user)):
    from ..messaging.apple_push import register
    with session_scope() as db:
        register(db, settings_of(request), p, body.token.get_secret_value(), body.binding, body.environment, body.topic)
    return {"registered": True}


@router.delete("/api/ios/device")
def unregister_ios(p: Principal = Depends(require_user)):
    from ..messaging.apple_push import unregister
    with session_scope() as db:
        unregister(db, p)
    return {"registered": False}


class LinkIn(BaseModel):
    source_work_item_id: str = Field(min_length=1, max_length=40)
    kind: str = Field(pattern="^(depends_on|review)$")
    source_result_id: str | None = Field(default=None, max_length=40)


@router.put("/api/work-items/{work_item_id}/links")
def link_work(work_item_id: str, body: LinkIn, p: Principal = Depends(require_user)):
    from ..services.work_links import change
    with session_scope() as db:
        return change(db, p, work_item_id, source_id=body.source_work_item_id, kind=body.kind, result_id=body.source_result_id)


@router.delete("/api/work-items/{work_item_id}/links/{link_id}")
def unlink_work(work_item_id: str, link_id: str, p: Principal = Depends(require_user)):
    from ..services.work_links import change
    with session_scope() as db:
        return change(db, p, work_item_id, remove_id=link_id)


class WorkIn(BaseModel):
    attachment_required: bool = Field(default=False, strict=True)
    grant_access: bool = True
    client_message_id: str | None = Field(default=None, min_length=1, max_length=100)
    title: str = Field(min_length=1, max_length=200)
    instructions: str = Field(min_length=1, max_length=100_000)
    objective: str | None = Field(default=None, max_length=2000)
    material_ids: list[str] = Field(default_factory=list, max_length=work_svc.MAX_MATERIALS)
    requirement_evidence: dict[str, str] | None = Field(default=None, max_length=work_svc.MAX_MATERIALS)
    attachment_ids: list[str] = Field(default_factory=list, max_length=50)
    executor_token_id: str | None = Field(default=None, max_length=40)
    grant_private: bool = False


class ParallelIn(BaseModel):
    attachment_required: bool = Field(default=False, strict=True)
    grant_token_ids: list[str] | None = Field(default=None, max_length=5)
    model_config = {"extra": "forbid"}
    client_message_id: str = Field(min_length=1, max_length=100, pattern=r"\S")
    title: str = Field(min_length=1, max_length=200)
    instructions: str = Field(min_length=1, max_length=100_000)
    material_ids: list[str] = Field(default_factory=list, max_length=work_svc.MAX_MATERIALS)
    requirement_evidence: dict[str, str] | None = Field(default=None, max_length=work_svc.MAX_MATERIALS)
    executor_token_ids: list[str] = Field(min_length=2, max_length=5)
    grant_private: bool = False


@router.post("/api/conversations/{conversation_id}/parallel-work", status_code=201)
def parallel_work(conversation_id: str, body: ParallelIn, request: Request, p: Principal = Depends(require_user)):
    try:
        return work_svc.create_parallel(settings_of(request), p, conversation_id=conversation_id, **body.model_dump())
    except IdempotencyConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class InputIn(BaseModel):
    attachment_required: bool | None = Field(default=None, strict=True)
    kind: str = Field(pattern="^(follow_up|decision|answer)$")
    text: str = Field(min_length=1, max_length=100_000)
    material_ids: list[str] = Field(default_factory=list, max_length=work_svc.MAX_MATERIALS)
    question_id: str | None = Field(default=None, max_length=40)  # answers: the question answered (checked)
    attachment_ids: list[str] = Field(default_factory=list, max_length=50)  # staged uploads, on the input itself
    client_message_id: str | None = Field(default=None, max_length=100)  # retry key
    requirement_evidence: dict[str, str] | None = Field(default=None, max_length=work_svc.MAX_MATERIALS)


class ContinueIn(BaseModel):
    attachment_required: bool | None = Field(default=None, strict=True)
    grant_access: bool = True
    client_message_id: str | None = Field(default=None, min_length=1, max_length=100)
    text: str | None = Field(default=None, max_length=100_000)
    material_ids: list[str] = Field(default_factory=list, max_length=work_svc.MAX_MATERIALS)
    attachment_ids: list[str] = Field(default_factory=list, max_length=50)
    executor_token_id: str | None = Field(default=None, max_length=40)
    grant_private: bool = False
    requirement_evidence: dict[str, str] | None = Field(default=None, max_length=work_svc.MAX_MATERIALS)


class CancelIn(BaseModel):
    reason: str | None = Field(default=None, max_length=300)


class HandoffRequestIn(BaseModel):
    grant_access: bool = True
    executor_token_id: str = Field(min_length=1, max_length=40)
    grace_seconds: int = Field(default=120, ge=60, le=600)
    grant_private: bool = False


@router.get("/api/work-items")
def recent_work(status: str | None = None, q: str | None = None, limit: int = 30,
                page: int | None = Query(None, ge=1), p: Principal = Depends(require_user)):
    with session_scope() as db:
        # Global task surfaces follow the active conversation list. Archived details stay readable.
        return work_svc.find(db, p, query=q, status=status, limit=limit, include_archived=False, page=page)


@router.get("/api/work-items/continue")
def continue_view(p: Principal = Depends(require_user),
                  needs_you: int = Query(1, ge=1), approvals: int = Query(1, ge=1),
                  reviews: int = Query(1, ge=1), additions: int = Query(1, ge=1), new_results: int = Query(1, ge=1),
                  in_motion: int = Query(1, ge=1), stuck: int = Query(1, ge=1)):
    """The 任务 view: grouped by what the user can do next (services/work.py continue_list)."""
    with session_scope() as db:
        return work_svc.continue_list(db, p, pages={
            "needs_you": needs_you, "approvals": approvals, "reviews": reviews, "additions": additions,
            "new_results": new_results, "in_motion": in_motion, "stuck": stuck,
        })


class SeenIn(BaseModel):
    result_message_id: str = Field(min_length=1, max_length=40)


@router.post("/api/work-items/{work_item_id}/seen")
async def result_seen(work_item_id: str, body: SeenIn, request: Request, p: Principal = Depends(require_user)):
    """Opened on some device; never approval."""
    return await run_in_threadpool(work_svc.mark_seen, settings_of(request), p, work_item_id, body.result_message_id)


@router.get("/api/conversations/{conversation_id}/work-items")
def conversation_work(conversation_id: str, p: Principal = Depends(require_user)):
    with session_scope() as db:
        return work_svc.find(db, p, conversation_id=conversation_id, limit=50)


@router.get("/api/conversations/{conversation_id}/executors")
def executors(conversation_id: str, p: Principal = Depends(require_user)):
    with session_scope() as db:
        return work_svc.list_executors(db, p, conversation_id)


@router.get("/api/conversations/{conversation_id}/topology")
def conversation_topology(conversation_id: str, p: Principal = Depends(require_user)):
    from ..services.topology import build_conversation_topology

    with session_scope() as db:
        return build_conversation_topology(db, p, conversation_id)


@router.post("/api/conversations/{conversation_id}/work-items", status_code=201)
async def create_work(conversation_id: str, body: WorkIn, request: Request, p: Principal = Depends(require_user)):
    try:
        return await run_in_threadpool(work_svc.create, settings_of(request), p, conversation_id=conversation_id,
                                       title=body.title, instructions=body.instructions, objective=body.objective,
                                       attachment_required=body.attachment_required,
                                       material_ids=body.material_ids, attachment_ids=body.attachment_ids,
                                       executor=body.executor_token_id, client_message_id=body.client_message_id,
                                       grant_private=body.grant_private, grant_access=body.grant_access, requirement_evidence=body.requirement_evidence)
    except IdempotencyConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/api/work-items/{work_item_id}")
async def get_work(work_item_id: str, request: Request, p: Principal = Depends(require_user)):
    return await run_in_threadpool(work_svc.get, settings_of(request), p, work_item_id)


@router.get("/api/work-items/{work_item_id}/traces")
def work_traces(work_item_id: str, limit: int = 100, latest: bool = False, p: Principal = Depends(require_user)):
    """Sanitized Tool Trace timeline (webhook wake-ups, MCP calls, agent-reported steps) for one task."""
    from ..services import traces as trace_svc

    with session_scope() as db:
        work_svc._readable_item(db, p, work_item_id)
        return trace_svc.list_traces(db, work_item_id=work_item_id, hide_noise=False, limit=limit, latest=latest)


@router.post("/api/work-items/{work_item_id}/inputs", status_code=201)
async def add_input(work_item_id: str, body: InputIn, request: Request, p: Principal = Depends(require_user)):
    return await run_in_threadpool(work_svc.add_input, settings_of(request), p, work_item_id=work_item_id,
                                   kind=body.kind, text=body.text, material_ids=body.material_ids,
                                   attachment_required=body.attachment_required,
                                   question_id=body.question_id, attachment_ids=body.attachment_ids,
                                   client_message_id=body.client_message_id,
                                   requirement_evidence=body.requirement_evidence)


@router.post("/api/work-items/{work_item_id}/continue")
async def continue_work(work_item_id: str, body: ContinueIn, request: Request, p: Principal = Depends(require_user)):
    try:
        return await run_in_threadpool(work_svc.continue_item, settings_of(request), p, work_item_id=work_item_id,
                                       text=body.text, material_ids=body.material_ids,
                                       attachment_ids=body.attachment_ids, executor=body.executor_token_id,
                                       attachment_required=body.attachment_required,
                                       client_message_id=body.client_message_id, grant_private=body.grant_private, grant_access=body.grant_access,
                                       requirement_evidence=body.requirement_evidence)
    except IdempotencyConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/api/work-items/{work_item_id}/handoff-request")
async def request_work_handoff(
    work_item_id: str, body: HandoffRequestIn, request: Request, p: Principal = Depends(require_user)
):
    return await run_in_threadpool(
        work_svc.request_handoff,
        settings_of(request),
        p,
        work_item_id=work_item_id,
        executor=body.executor_token_id,
        grace_seconds=body.grace_seconds,
        grant_private=body.grant_private, grant_access=body.grant_access,
    )


@router.post("/api/work-items/{work_item_id}/cancel")
async def cancel_work(work_item_id: str, body: CancelIn, request: Request, p: Principal = Depends(require_user)):
    return await run_in_threadpool(work_svc.cancel, settings_of(request), p, work_item_id=work_item_id, reason=body.reason)


@router.post("/api/work-items/{work_item_id}/owner-approve")
async def approve_owner_work(work_item_id: str, request: Request, p: Principal = Depends(require_user)):
    return await run_in_threadpool(work_svc.approve_owner_dispatch, settings_of(request), p, work_item_id=work_item_id)


class HeartbeatIn(BaseModel):
    lease_seconds: int | None = Field(default=None, ge=60, le=3600)


@router.post("/api/work-runs/{run_id}/heartbeat")
async def heartbeat_work_run(run_id: str, request: Request, body: HeartbeatIn | None = None):
    from ..security.auth import run_heartbeat_sender

    p, raw_lease = await run_in_threadpool(run_heartbeat_sender, run_id, request)
    return await run_in_threadpool(
        work_svc.progress,
        settings_of(request),
        p,
        run_id=run_id,
        lease_seconds=body.lease_seconds if body else None,
        lease_token=raw_lease,
        heartbeat_only=True,
    )
