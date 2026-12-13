"""REST endpoints for multi-message Requirement Briefs & collaborator confirmation (services/requirements.py)."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field

from ..db import session_scope
from ..security.auth import Principal, require_user
from ..services import conversations as conv_svc
from ..services import requirements as req_svc
from .common import settings_of

router = APIRouter()


class ReviewerItemIn(BaseModel):
    kind: Literal["user", "token"] = "user"
    user_id: int | None = None
    token_id: str | None = Field(default=None, max_length=40)


class ManualDraftIn(BaseModel):
    title: str = Field(default="", max_length=req_svc.MAX_TITLE_CHARS)
    objective: str = Field(min_length=1, max_length=req_svc.MAX_OBJECTIVE_CHARS)
    requirements: list[str] = Field(min_length=1, max_length=req_svc.MAX_LIST_ITEMS)
    exclusions: list[str] = Field(default_factory=list, max_length=req_svc.MAX_LIST_ITEMS)
    deliverables: list[str] = Field(default_factory=list, max_length=req_svc.MAX_LIST_ITEMS)
    open_questions: list[str] = Field(default_factory=list, max_length=req_svc.MAX_LIST_ITEMS)
    publish: bool = True


class CreateBriefIn(BaseModel):
    client_message_id: str = Field(min_length=1, max_length=100)
    source_message_ids: list[str] = Field(min_length=1, max_length=req_svc.MAX_SOURCE_MESSAGES)
    summarizer_token_id: str | None = Field(default=None, max_length=40)
    hint: str | None = Field(default=None, max_length=req_svc.MAX_HINT_CHARS)
    reviewers: list[ReviewerItemIn] = Field(default_factory=list, max_length=req_svc.MAX_REVIEWERS)
    auto_pin: bool = True
    auto_publish: bool = False
    grant_private: bool = False
    draft: ManualDraftIn | None = None


class UpdateBriefIn(BaseModel):
    title: str | None = Field(default=None, max_length=req_svc.MAX_TITLE_CHARS)
    objective: str | None = Field(default=None, max_length=req_svc.MAX_OBJECTIVE_CHARS)
    requirements: list[str] | None = Field(default=None, max_length=req_svc.MAX_LIST_ITEMS)
    exclusions: list[str] | None = Field(default=None, max_length=req_svc.MAX_LIST_ITEMS)
    deliverables: list[str] | None = Field(default=None, max_length=req_svc.MAX_LIST_ITEMS)
    open_questions: list[str] | None = Field(default=None, max_length=req_svc.MAX_LIST_ITEMS)
    reviewers: list[ReviewerItemIn] | None = Field(default=None, max_length=req_svc.MAX_REVIEWERS)
    auto_pin: bool | None = None
    publish: bool = True
    bump_version: bool = False
    resummarize: bool = False
    summarizer_token_id: str | None = Field(default=None, max_length=40)
    hint: str | None = Field(default=None, max_length=req_svc.MAX_HINT_CHARS)
    grant_private: bool = False


class RespondBriefIn(BaseModel):
    decision: Literal["confirmed", "changes_requested"]
    expected_evidence: str = Field(min_length=16, max_length=128)
    note: str | None = Field(default=None, max_length=req_svc.MAX_NOTE_CHARS)


@router.get("/api/conversations/{conversation_id}/requirement-briefs/candidates")
def brief_candidates(conversation_id: str, p: Principal = Depends(require_user)):
    with session_scope() as db:
        return req_svc.candidates(db, p, conversation_id)


@router.post("/api/conversations/{conversation_id}/requirement-briefs", status_code=201)
def create_brief(
    conversation_id: str,
    body: CreateBriefIn,
    request: Request,
    response: Response,
    p: Principal = Depends(require_user),
) -> dict[str, Any]:
    with session_scope() as db:
        m, created = req_svc.create_brief(
            db,
            settings_of(request),
            p,
            conversation_id=conversation_id,
            client_message_id=body.client_message_id,
            source_message_ids=body.source_message_ids,
            summarizer_token_id=body.summarizer_token_id,
            hint=body.hint,
            reviewers=[r.model_dump() for r in body.reviewers],
            auto_pin=body.auto_pin,
            auto_publish=body.auto_publish,
            grant_private=body.grant_private,
            draft=body.draft.model_dump() if body.draft else None,
        )
        if not created:
            response.status_code = 200
        return conv_svc.message_dict(m)


@router.put("/api/messages/{message_id}/requirement-brief")
def update_brief(
    message_id: str,
    body: UpdateBriefIn,
    request: Request,
    p: Principal = Depends(require_user),
) -> dict[str, Any]:
    with session_scope() as db:
        m = req_svc.update_brief(
            db,
            settings_of(request),
            p,
            message_id=message_id,
            title=body.title,
            objective=body.objective,
            requirements=body.requirements,
            exclusions=body.exclusions,
            deliverables=body.deliverables,
            open_questions=body.open_questions,
            reviewers=[r.model_dump() for r in body.reviewers] if body.reviewers is not None else None,
            auto_pin=body.auto_pin,
            publish=body.publish,
            bump_version=body.bump_version,
            resummarize=body.resummarize,
            summarizer_token_id=body.summarizer_token_id,
            hint=body.hint,
            grant_private=body.grant_private,
        )
        return conv_svc.message_dict(m)


@router.post("/api/messages/{message_id}/requirement-brief/respond")
def respond_brief(
    message_id: str,
    body: RespondBriefIn,
    p: Principal = Depends(require_user),
) -> dict[str, Any]:
    with session_scope() as db:
        m = req_svc.respond(
            db,
            p,
            message_id=message_id,
            decision=body.decision,
            expected_evidence=body.expected_evidence,
            note=body.note,
        )
        return conv_svc.message_dict(m)
