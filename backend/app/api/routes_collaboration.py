from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from ..db import session_scope
from ..security.auth import Principal, require_user
from ..services import collaboration, work
from ..services.recorder import IdempotencyConflict
from .common import settings_of

router = APIRouter()


class BranchIn(BaseModel):
    executor_token_id: str = Field(min_length=1, max_length=40)
    title: str = Field(min_length=1, max_length=200)
    instructions: str = Field(min_length=1, max_length=49000)


class CollaborationIn(BaseModel):
    attachment_required: bool = Field(default=False, strict=True)
    client_message_id: str = Field(min_length=1, max_length=100, pattern=r'\S')
    title: str = Field(min_length=1, max_length=200)
    instructions: str = Field(min_length=1, max_length=49000)
    material_ids: list[str] = Field(default_factory=list, max_length=work.MAX_MATERIALS)
    requirement_evidence: dict[str, str] | None = Field(default=None, max_length=work.MAX_MATERIALS)
    branches: list[BranchIn] = Field(min_length=2, max_length=5)
    summary_executor_token_id: str = Field(min_length=1, max_length=40)
    summary_instructions: str = Field(min_length=1, max_length=49000)
    reviewer_user_id: int | None = Field(default=None, gt=0)
    grant_token_ids: list[str] | None = Field(default=None, max_length=6)
    grant_private: bool = False


@router.post('/api/conversations/{conversation_id}/collaborations', status_code=201)
def create(conversation_id: str, body: CollaborationIn, request: Request, p: Principal = Depends(require_user)):
    try:
        return collaboration.create(settings_of(request), p, conversation_id=conversation_id, **body.model_dump())
    except IdempotencyConflict as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get('/api/work-items/{wid}/collaboration')
def detail(wid: str, p: Principal = Depends(require_user)):
    with session_scope() as db:
        return collaboration.describe(db, work._readable_item(db, p, wid), p)


class ConfirmIn(BaseModel):
    result_message_id: str = Field(min_length=1, max_length=40)
    evidence_token: str = Field(min_length=64, max_length=64)


@router.post('/api/work-items/{wid}/confirmation')
def confirm(wid: str, body: ConfirmIn, request: Request, p: Principal = Depends(require_user)):
    return collaboration.confirm(settings_of(request), p, wid, **body.model_dump())


class OmitIn(BaseModel):
    branch_ids: list[str] = Field(min_length=1, max_length=4)
    reason: str = Field(min_length=1, max_length=1000)


@router.post('/api/work-items/{wid}/collaboration/omit')
def omit(wid: str, body: OmitIn, request: Request, p: Principal = Depends(require_user)):
    return collaboration.omit(settings_of(request), p, wid, **body.model_dump())


class ReviewerIn(BaseModel):
    reviewer_user_id: int = Field(gt=0)


@router.post('/api/work-items/{wid}/collaboration/reviewer')
def reviewer(wid: str, body: ReviewerIn, request: Request, p: Principal = Depends(require_user)):
    return collaboration.change_reviewer(settings_of(request), p, wid, body.reviewer_user_id)


class CoordinatedIn(BaseModel):
    attachment_required: bool = Field(default=False, strict=True)
    attachment_ids: list[str] = Field(default_factory=list, max_length=work.MAX_MATERIALS)
    allow_rework: bool | None = Field(default=None, strict=True)
    client_message_id: str = Field(min_length=1, max_length=100, pattern=r'\S')
    title: str = Field(default='', max_length=200)
    instructions: str = Field(min_length=1, max_length=9000)
    material_ids: list[str] = Field(default_factory=list, max_length=work.MAX_MATERIALS)
    requirement_evidence: dict[str, str] | None = Field(default=None, max_length=work.MAX_MATERIALS)
    executor_token_ids: list[str] = Field(min_length=2, max_length=5)
    coordinator_token_id: str | None = None
    grant_token_ids: list[str] | None = Field(default=None, max_length=5)
    reviewer_user_id: int | None = Field(default=None, gt=0)
    grant_private: bool = False


@router.post('/api/conversations/{conversation_id}/coordinated-work', status_code=201)
def coordinated(conversation_id: str, body: CoordinatedIn, request: Request, p: Principal = Depends(require_user)):
    from ..services.collaboration_planning import start
    try:
        return start(settings_of(request), p, conversation_id=conversation_id, **body.model_dump())
    except IdempotencyConflict as exc:
        raise HTTPException(409, str(exc)) from exc


class RevisionIn(ConfirmIn):
    client_message_id: str = Field(min_length=1, max_length=100, pattern=r'\S')
    branch_id: str | None = Field(default=None, min_length=1, max_length=40)
    reason: str = Field(min_length=1, max_length=1000)


@router.post('/api/work-items/{wid}/collaboration/revision')
def revise(wid: str, body: RevisionIn, request: Request, p: Principal = Depends(require_user)):
    try:
        return collaboration.request_revision(settings_of(request), p, wid, **body.model_dump())
    except IdempotencyConflict as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get('/api/messages/{mid}/conclusion')
def conclusion(mid: str, p: Principal = Depends(require_user)):
    from ..services import conclusions
    with session_scope() as db:
        return conclusions.details(db, p, mid)
