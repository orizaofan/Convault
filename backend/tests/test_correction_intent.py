"""Message protocol and decision boundaries that can run without a database."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from pydantic import ValidationError

from app.api.routes_core import MessageEdit, MessageIn
from app.security.auth import Principal
from app.services import corrections, legacy_corrections


@pytest.mark.parametrize("model", [MessageIn, MessageEdit])
def test_legacy_only_when_field_is_absent(model):
    fields = {"text": "更正：386 单"}
    if model is MessageEdit:
        fields["base_revision"] = 0
    assert model(**fields).correction_request is None
    for flag in (True, False):
        assert model(**fields, check_correction=flag).correction_request is flag
    for bad in (None, "false", 1, 0, "true"):
        with pytest.raises(ValidationError):
            model(**fields, check_correction=bad)


def test_user_choice_precedes_legacy_words_and_stays_scoped(monkeypatch):
    infer = Mock(side_effect=AssertionError("explicit choice went through the legacy classifier"))
    monkeypatch.setattr(legacy_corrections, "is_correction", infer)
    db = Mock()
    db.get.return_value = None
    row = SimpleNamespace(source_kind="web", forward=None, work_item_id=None, conversation_id="c",
                          reply_to_message_id="source", reference_message_ids=[], text="更正：386 单")
    corrections.consider(db, row, requested=False)
    assert not db.mock_calls
    row.text = "Now 386."
    for changes in ({"source_kind": "agent"}, {"reply_to_message_id": None}, {"work_item_id": "task"},
                    {"reference_message_ids": ["other"]}, {"text": "x" * 501}, {"forward": {"id": "x"}}):
        corrections.consider(db, SimpleNamespace(**(vars(row) | changes)), requested=True)
    assert not db.mock_calls
    corrections.consider(db, row, requested=True)
    db.get.assert_called_once_with(corrections.Message, "source")
    infer.assert_not_called()


def test_personal_metadata_is_user_only():
    assert Principal("user", user_id=1).is_personal_user
    assert not Principal("user", user_id=1, space_id=2).is_personal_user
    assert not Principal("token", owner_user_id=1).is_personal_user
