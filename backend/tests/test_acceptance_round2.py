"""Acceptance boundaries for direct message responses and retries."""
import pytest
from .conftest import new_conversation


@pytest.mark.parametrize("operation", ["create", "continue"])
def test_work_retry_returns_its_own_message_after_later_input(client, operation):
    cid = new_conversation(client, "Retry message identity")["id"]
    create_path = f"/api/conversations/{cid}/work-items"
    body = {"title": "Retry", "instructions": "Original instruction", "client_message_id": "acceptance-create-message"}
    first = client.post(create_path, json=body)
    assert first.status_code == 201, first.text
    wid = first.json()["work_item"]["work_item_id"]
    path = create_path
    if operation == "continue":
        path = f"/api/work-items/{wid}/continue"
        body = {"text": "Original continuation", "client_message_id": "acceptance-continue-message"}
        first = client.post(path, json=body)
        assert first.status_code == 200, first.text
    original = first.json()["message"]
    later = client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "Later unrelated input"})
    assert later.status_code == 201, later.text
    replay = client.post(path, json=body)
    assert replay.status_code in (200, 201), replay.text
    assert replay.json()["replayed"] is True
    assert replay.json()["message"]["id"] == original["id"]
    assert replay.json()["message"]["text"] == original["text"]
