"""Steward configuration, history, proposals and memory for the web user (services/steward.py)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from ..db import session_scope
from ..security.auth import Principal, require_space_owner, require_user
from ..services import organize as org
from ..services import steward as stw
from ..services import work as work_svc

router = APIRouter()


class ConfigIn(BaseModel):
    executor_token_id: str | None = Field(default=None, max_length=40)
    conversation_ids: list[str] = Field(default_factory=list, max_length=500)
    all_but_private: bool = False
    interval_minutes: int = 1440
    actions: dict[str, Any] = Field(default_factory=dict)
    preferences: str = Field(default="", max_length=4000)
    paused: bool = True
    grant_private: bool = False


class NoteIn(BaseModel):
    text: str = Field(min_length=1, max_length=stw.MAX_NOTE_CHARS)
    kind: str
    basis: str
    expected_revision: int
    archived: bool = False


class DecisionIn(BaseModel):
    accept: bool


@router.get("/api/steward")
def get_steward(_: Principal = Depends(require_user)):
    with session_scope() as db:
        st = stw.status(db)
        st["executor_candidates"] = [{"token_id": t.id, "name": t.name} for t in work_svc.executor_candidates(db)]
        st["action_labels"] = stw.ACTIONS
        return st


@router.get("/api/steward/badge")
def steward_badge(_: Principal = Depends(require_user)):
    """Small, cheap: is a decision needed? (sidebar)"""
    with session_scope() as db:
        st = stw.status(db)
        # Only open decisions surface in the sidebar; a pass's attention note is shown on the 管家 page.
        # `pending`: a pass is due and nobody holds it with a live lease (only for an enabled Steward).
        run = st["active_run"]
        return {"attention": st["open_proposals"] > 0, "open_proposals": st["open_proposals"],
                "pending": bool(st["due"] and (run is None or run["lease_expired"])),
                "running": bool(run and not run["lease_expired"])}


@router.put("/api/steward")
def put_steward(body: ConfigIn, _: Principal = Depends(require_space_owner)):
    with session_scope() as db:
        return stw.configure(db, executor_token_id=body.executor_token_id, conversation_ids=body.conversation_ids,
                             interval_minutes=body.interval_minutes, actions=body.actions,
                             preferences=body.preferences, paused=body.paused,
                             all_but_private=body.all_but_private, grant_private=body.grant_private)


@router.post("/api/steward/run-now")
def steward_run_now(_: Principal = Depends(require_space_owner)):
    with session_scope() as db:
        return stw.run_now(db)


@router.get("/api/steward/runs")
def steward_runs(limit: int = 20, _: Principal = Depends(require_user)):
    with session_scope() as db:
        return stw.history(db, max(1, min(limit, 100)))


@router.get("/api/steward/requests")
def steward_requests(limit: int = 20, _: Principal = Depends(require_user)):
    """Direct organizing requests (done at once or waiting for the Steward), newest first."""
    with session_scope() as db:
        return {"requests": org.recent(db, max(1, min(limit, 100)))}


@router.post("/api/steward/operations/{operation_id}/undo")
def undo_operation(operation_id: str, _: Principal = Depends(require_space_owner)):
    with session_scope() as db:
        return stw.undo(db, operation_id)


@router.get("/api/steward/proposals")
def steward_proposals(all: bool = False, _: Principal = Depends(require_user)):
    with session_scope() as db:
        return stw.proposals(db, include_decided=all)


@router.post("/api/steward/proposals/{proposal_id}/decision")
def decide(proposal_id: str, body: DecisionIn, _: Principal = Depends(require_space_owner)):
    with session_scope() as db:
        return stw.decide(db, proposal_id, body.accept)


@router.get("/api/steward/memory")
def steward_memory(archived: bool = False, _: Principal = Depends(require_user)):
    with session_scope() as db:
        return stw.memory(db, include_archived=archived)


@router.put("/api/steward/memory/{note_id}")
def edit_note(note_id: str, body: NoteIn, _: Principal = Depends(require_space_owner)):
    with session_scope() as db:
        return stw.user_edit_note(db, note_id, text=body.text, kind=body.kind, basis=body.basis,
                                  expected_revision=body.expected_revision, archived=body.archived)


@router.get("/api/steward/memory/{note_id}/revisions")
def note_revisions(note_id: str, _: Principal = Depends(require_user)):
    with session_scope() as db:
        return stw.note_history(db, note_id)
