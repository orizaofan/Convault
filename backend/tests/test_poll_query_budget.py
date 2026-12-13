from app import clock
from app.db import space_session
from app.models import ApiToken, ExecutorStatus
from app.services import agent_access
from .test_agent_collaboration import claim, setup, task
from .test_agent_query_budget import select_budget
from .test_capacity import status
from .test_organizations import ok
from .test_recorder import tool


def test_two_workspace_poll(client, anon, monkeypatch):
    token, aid, sid, cid, headers, grant = setup(client)
    other = ok(client.post("/api/spaces", json={"name": "Second"}), 201)["id"]
    path = f"/api/spaces/{other}/participants"
    second = ok(client.post(path, json={"agent_id": aid}), 201)
    with select_budget(45):
        report = tool(anon, token, "report_executor_status", status=status(["text"]))
    assert report["saved"]
    with select_budget(95):
        empty = tool(anon, token, "list_my_work")
    assert empty["count"] == 0
    assert {w["space_id"] for w in empty["project_workspaces"]} == {sid, other}
    wid = task(client, cid, grant["token_id"], headers)
    with select_budget(190):
        poll = tool(anon, token, "list_my_work")
    assert poll["count"] == 1 and poll["items"][0]["space_id"] == sid
    run = claim(anon, token, wid)
    assert run["claimed"]
    with select_budget(42):
        beat = anon.post(f"/api/work-runs/{run['run_id']}/heartbeat", json={}, headers={
            **headers, "Authorization": "Bearer " + run["lease_token"]})
    assert ok(beat)["ok"]
    # A live run in one workspace must still prevent picking up work in another.
    h2 = {"X-Convault-Space": str(other)}
    c2 = ok(client.post("/api/conversations", headers=h2, json={"title": "Other"}), 201)["id"]
    blocked = task(client, c2, second["token_id"], h2)
    # Force separate batches without needing many workspaces.
    batches = agent_access._batches
    monkeypatch.setattr(agent_access, "_batches", lambda rows: batches(rows, size=1))
    again = tool(anon, token, "list_my_work")
    assert next(w for w in again["project_workspaces"] if w["space_id"] == other)["capacity"]
    assert not claim(anon, token, blocked, key="blocked").get("claimed")
    ok(client.delete(path + "/" + aid))
    remaining = tool(anon, token, "list_my_work")
    assert [w["space_id"] for w in remaining["project_workspaces"]] == [sid]
    ok(client.delete(f"/api/spaces/{sid}/participants/{aid}"))
    refused = anon.post(f"/api/work-runs/{run['run_id']}/heartbeat", json={}, headers={
        **headers, "Authorization": "Bearer " + run["lease_token"]})
    assert refused.status_code in (401, 403, 404)


def test_routed_poll_throttles_only_last_used(client, anon):
    token, _, sid, _, _, grant = setup(client)
    timer = clock.FakeClock()
    clock.set_clock(timer)

    def report(caps):
        response = tool(anon, token, "report_executor_status", space_id=sid, status=status(caps))
        assert response["saved"]
        with space_session(sid) as db:
            row = db.get(ExecutorStatus, grant["token_id"])
            assert row.capabilities == caps and row.reported_at == timer.now()
            return db.get(ApiToken, grant["token_id"]).last_used_at

    first = report(["text"])
    assert first == timer.now()
    timer.advance(seconds=10)
    assert report(["python"]) == first
    timer.advance(seconds=51)
    assert report(["pdf"]) == timer.now()
