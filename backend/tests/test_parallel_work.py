import pytest

from .conftest import make_token, new_conversation
from .test_work import EXECUTOR, tool


@pytest.mark.parametrize("shared", [False, True])
def test_parallel_assignment(client, anon, shared):
    headers = {}
    if shared:
        sid = client.post("/api/spaces", json={"name": "Shared"}).json()["id"]
        headers = {"X-Convault-Space": str(sid)}
        cid = client.post("/api/conversations", headers=headers, json={"title": "Batch"}).json()["id"]
        tokens = [client.post("/api/tokens", headers=headers, json={"name": f"agent{i}"}).json() for i in range(5)]
    else:
        cid = new_conversation(client, "Batch")["id"]
        tokens = [make_token(client, f"agent{i}", [], permissions=EXECUTOR) for i in range(5)]
    ids = [t["id"] for t in tokens]
    path = f"/api/conversations/{cid}"
    body = dict(title="Task", instructions="Review", executor_token_ids=ids, client_message_id="parallel-123")

    def post(**changes):
        return client.post(path + "/parallel-work", headers=headers, json={**body, **changes})

    for bad in ([ids[0]] * 2, ids + ["zz"], ids[:4] + ["zz"]):
        assert 400 <= post(executor_token_ids=bad).status_code < 500
    if shared:
        foreign = make_token(client, "Personal", [], permissions=EXECUTOR)
        assert 400 <= post(executor_token_ids=[ids[0], foreign["id"]]).status_code < 500
    result = post()
    assert result.status_code == 201, result.text
    assert post(executor_token_ids=ids[::-1]).json()["replayed"]
    assert post(title="Changed").status_code == 409
    items = client.get(path + "/work-items", headers=headers).json()["items"]
    assert len(items) == 5
    for item in items:
        assert item["parallel_group_id"] == result.json()["work_item"]["work_item_id"]
        executor = tokens[ids.index(item["executor"]["token_id"])]
        run = tool(anon, executor, "claim_work_item", work_item_id=item["work_item_id"], idempotency_key="claim-parallel")
        assert run.get("run_id"), run
    assert all(w["status"] == "in_progress" for w in client.get(path + "/work-items", headers=headers).json()["items"])
