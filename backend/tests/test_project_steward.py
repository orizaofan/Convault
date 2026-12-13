"""Project reviews are scheduled work, never personal steward grants."""
from datetime import timedelta

from sqlalchemy import func, select

from app import clock
from app.db import session_scope, space_context
from app.models import ApiToken, WorkItem, WorkSchedule
from app.services import schedules
from .conftest import new_conversation, provision_user
from .test_organizations import ok
from .test_recorder import tool
from .test_spaces import _login_user

URL = "/api/project-steward"


def project(client):
    sid = ok(client.post("/api/spaces", json={"name": "Project"}), 201)["id"]
    h = {"X-Convault-Space": str(sid)}
    bot = ok(client.post("/api/tokens", headers=h, json={"name": "Reviewer"}), 201)
    cid = ok(client.post("/api/conversations", headers=h, json={"title": "Reports"}), 201)["id"]
    body = {"executor_token_id": bot["id"], "conversation_id": cid, "instructions": "Review activity",
            "cadence": "weekly", "timezone": "Asia/Singapore"}
    return sid, h, bot, body


def test_owner_only_and_scoped(client, app, settings):
    personal = new_conversation(client, "Personal")
    sid, h, bot, body = project(client)
    assert client.get(URL).status_code == 403
    assert client.post(URL, json=body).status_code == 403
    provision_user(settings.database_url, "alice", "member-pass-1234")
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "alice", "role": "admin"}), 201)
    with _login_user(app, "alice") as other:
        assert other.get(URL, headers=h).status_code == 403
        assert other.post(URL, headers=h, json=body).status_code == 403
    _, h2, bot2, _ = project(client)
    for foreign in (bot2["id"], bot["name"], "Rev"):
        assert client.post(URL, headers=h, json={**body, "executor_token_id": foreign}).status_code in (400, 422)
    assert client.post(URL, headers=h, json={**body, "conversation_id": personal["id"]}).status_code == 404
    s = ok(client.post(URL, headers=h, json=body), 201)
    assert s["weekdays"] == [0] and s["time_of_day"] == "09:00" and s["timezone"] == body["timezone"]
    assert client.post(URL, headers=h, json=body).status_code in (400, 422)
    assert not ok(client.get(URL, headers=h2))["items"]
    assert ok(client.get(URL, headers=h))["destinations"] == [{"id": body["conversation_id"], "title": "Reports"}]
    assert ok(client.get(URL, headers=h))["items"][0]["conversation_title"] == "Reports"
    path = f"/api/schedules/{s['id']}"
    assert client.patch(path, headers=h, json={"executor_token_id": None}).status_code in (400, 422)
    ok(client.patch(path, headers=h, json={"enabled": False}))
    assert client.post(path + "/run", headers=h).status_code in (400, 422)
    ok(client.delete(path, headers=h))
    assert not ok(client.get(URL, headers=h))["items"]


def test_review_due_claim_submit_and_revocation(client, settings, anon):
    sid, h, bot, body = project(client)
    s = ok(client.post(URL, headers=h, json={**body, "cadence": "daily"}), 201)

    def tick(revoke=False):
        with space_context(sid):
            with session_scope() as db:
                db.get(WorkSchedule, s["id"]).next_run_at = clock.now() - timedelta(seconds=1)
                if revoke:
                    db.get(ApiToken, bot["id"]).revoked_at = clock.now()
            return schedules.run_due(settings)

    assert tick()["triggered"] == 1
    uid = client.get("/api/auth/me").json()["user_id"]
    with space_context(sid), session_scope() as db:
        schedule = db.get(WorkSchedule, s["id"])
        assert schedule.configured_by_user_id == uid
        assert db.get(WorkItem, schedule.last_work_item_id).created_by["user_id"] == uid
    assert tick()["skipped"] == 1
    assert client.post(f"/api/schedules/{s['id']}/run", headers=h).status_code in (400, 422)
    wid = ok(client.get(URL, headers=h))["items"][0]["last_work_item_id"]
    claimed = tool(anon, bot, "claim_work_item", work_item_id=wid, idempotency_key="review-claim")
    assert claimed["claimed"]
    assert "error" not in tool(anon, bot, "submit_work_result", run_id=claimed["run_id"],
                               summary="Please review", idempotency_key="review-result")
    assert "error" in tool(anon, bot, "claim_steward_run", idempotency_key="review-denied")
    assert tick(revoke=True)["disabled"] == 1
    with space_context(sid), session_scope() as db:
        assert db.scalar(select(func.count()).select_from(WorkItem)) == 1
        assert not db.get(WorkSchedule, s["id"]).enabled


def test_invalid_personal_policy_never_enables_cooling(client):
    for actions in ({"cool": "false"}, {"cool_days": "three"}, {"cool_days": 6}, {"cool_days": 3651}):
        assert client.put("/api/steward", json={"actions": actions, "paused": True}).status_code in (400, 422)
    assert not ok(client.get("/api/steward"))["actions"].get("cool")



def test_holder_can_stop_existing_reviews(client, app, settings):
    from .test_owner_approval_concurrency import shared_policy

    _, aid, sid, cid, h, grant, other = shared_policy(client, app, settings, "open")
    other.close()
    body = {"executor_token_id": grant["token_id"], "conversation_id": cid, "instructions": "Review",
            "cadence": "daily"}
    s = ok(client.post(URL, headers=h, json=body), 201)
    ok(client.patch(f"/api/spaces/{sid}/participants/{aid}", json={"policy": {"dispatch_mode": "discuss_only"}}))
    assert all(t["token_id"] != grant["token_id"] for t in ok(client.get(URL, headers=h))["agents"])
    with space_context(sid):
        with session_scope() as db:
            db.get(WorkSchedule, s["id"]).next_run_at = clock.now() - timedelta(seconds=1)
        assert schedules.run_due(settings)["disabled"] == 1
        with session_scope() as db:
            assert db.scalar(select(func.count()).select_from(WorkItem)) == 0


def test_concurrent_review_creation_only_schedules_once(client):
    from concurrent.futures import ThreadPoolExecutor

    _, h, _, body = project(client)
    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = [pool.submit(client.post, URL, headers=h, json=body) for _ in range(2)]
        codes = sorted(c.result(timeout=15).status_code for c in calls)
    assert codes[0] == 201 and codes[1] in (400, 422)
    assert len(ok(client.get(URL, headers=h))["items"]) == 1


def test_self_scheduled_reviews_do_not_wait_for_self(client, app, settings):
    from .test_owner_approval_concurrency import shared_policy

    _, _, sid, cid, h, grant, other = shared_policy(client, app, settings, "confirm_others")
    other.close()
    body = {"executor_token_id": grant["token_id"], "conversation_id": cid,
            "instructions": "Review project", "cadence": "daily"}
    schedule = ok(client.post(URL, headers=h, json=body), 201)
    with space_context(sid):
        with session_scope() as db:
            db.get(WorkSchedule, schedule["id"]).next_run_at = clock.now() - timedelta(seconds=1)
        assert schedules.run_due(settings)["triggered"] == 1
        with session_scope() as db:
            item = db.scalar(select(WorkItem).where(WorkItem.conversation_id == cid))
            assert item.executor_token_id == grant["token_id"]
            assert not item.owner_approval and not item.waiting
