"""Fast checks for request boundaries. Transaction tests live in test_collaboration_planning."""
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.api.routes_collaboration import CoordinatedIn
from app.api.routes_work import ContinueIn, HandoffRequestIn, WorkIn
from app.security.auth import Principal
from app.security.permissions import PermissionDenied
from app.services import agent_cards, collaboration_planning as planning, conversations, work


@pytest.mark.parametrize("files, refs", [
    (["att_x", "att_x"], []),
    (["att_x"], ["att_x"]),
    (["att_x"], [f"msg_{i}" for i in range(work.MAX_MATERIALS)]),
])
def test_invalid_materials_rejected_before_writes(monkeypatch, files, refs):
    monkeypatch.setattr(planning, "session_scope", lambda: pytest.fail("unexpected transaction"))
    with pytest.raises(conversations.Invalid):
        planning.start(None, Principal(kind="user", user_id=1), conversation_id="conv_test",
                       client_message_id="attempt", title="", instructions="Review",
                       material_ids=refs, executor_token_ids=["a", "b"], attachment_ids=files)


def test_upload_receipt_first_and_original_order(monkeypatch):
    root = SimpleNamespace(id="wi_test")
    db = Mock()
    db.get.return_value = root
    receipt = SimpleNamespace(result_id=None)
    reserve = Mock(return_value=receipt)
    create = Mock(return_value={"work_item": {"work_item_id": root.id}})
    bind = Mock()
    monkeypatch.setattr(planning, "session_scope", lambda: nullcontext(db))
    monkeypatch.setattr(planning.rec, "reserve_web_write", reserve)
    monkeypatch.setattr(planning.rec, "_in_scope", lambda *_: True)
    monkeypatch.setattr(planning.collaboration, "_approver", lambda *_: SimpleNamespace(id=1, username="me"))
    monkeypatch.setattr(work, "_prepare_assignment_locks", Mock())
    monkeypatch.setattr(work, "_conversation", Mock())
    monkeypatch.setattr(work, "_item", Mock(return_value=root))
    monkeypatch.setattr(work, "_resolve_executor", lambda db, tid: SimpleNamespace(id=tid))
    monkeypatch.setattr(work, "_lock_executor", lambda db, tid, *a, **k: SimpleNamespace(id=tid, name=tid))
    monkeypatch.setattr(work, "_shared_participation_info", lambda *_: None)
    monkeypatch.setattr(work, "overview", lambda *_: {})
    monkeypatch.setattr(work, "create", create)
    monkeypatch.setattr(agent_cards, "attach", lambda db, candidates: candidates)
    monkeypatch.setattr(conversations, "post_message", bind)
    p = Principal(kind="user", user_id=1, username="me")
    settings = SimpleNamespace(max_message_chars=1000, max_attachments_per_message=20)
    body = CoordinatedIn(client_message_id="attempt", instructions="Review",
                         material_ids=["att_old"], attachment_ids=["att_z", "att_a"],
                         executor_token_ids=["t1", "t2"], grant_token_ids=[])

    def submit():
        return planning.start(settings, p, conversation_id="conv_test", **body.model_dump())

    assert not submit()["replayed"]
    assert submit()["replayed"]
    assert reserve.call_args_list[0] == reserve.call_args_list[1]
    payload = reserve.call_args.args[3]
    assert payload["material_ids"] == ["att_old"]
    assert payload["attachment_ids"] == ["att_z", "att_a"]
    bind.assert_called_once()
    assert bind.call_args.args[0] is db and bind.call_args.args[3] == payload["attachment_ids"]
    create.assert_called_once()
    assert create.call_args.kwargs["session"] is db
    assert create.call_args.kwargs["grant_access"] is False
    assert create.call_args.kwargs["material_ids"] == root.collaboration["material_ids"] == [
        "att_old", "att_z", "att_a"]


@pytest.mark.parametrize("model", [WorkIn, ContinueIn, HandoffRequestIn])
def test_explicit_no_grant_reaches_executor_gate(monkeypatch, model):
    fields = {"executor_token_id": "t1", "grant_access": False}
    if model is WorkIn:
        fields.update(title="Review", instructions="Review")
    request = model(**fields)
    monkeypatch.setattr(work, "get_current_tenant", lambda: None)
    monkeypatch.setattr(work, "token_permissions", lambda *_: {work.READ, work.EXECUTE_WORK})
    monkeypatch.setattr(work, "lock_token", lambda *a, **k: SimpleNamespace(id="t1"))
    monkeypatch.setattr(work, "token_reaches", lambda *_: False)
    with pytest.raises(PermissionDenied):
        work._lock_executor(Mock(), "t1", "conv_test", grant_access=request.grant_access)
