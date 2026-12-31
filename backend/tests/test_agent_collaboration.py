"""Owner-led participation, live authority, attention and explicit task relationships."""
import base64

from fastapi.testclient import TestClient
from sqlalchemy import select

from app.db import session_scope, space_context
from app.models import ApiToken, Job
from app.services import webhooks
from .conftest import login, make_token, new_conversation, provision_user
from .test_organizations import ok
from .test_recorder import tool, upload_file
from .test_security import mcp_post
from .test_webhooks import _start_receiver, _verify_standard_webhook

PERMS = ["read", "append_messages", "execute_work"]


def setup(client):
    personal = new_conversation(client, "Personal")
    token = make_token(client, "Owner bot", [personal["id"]], permissions=PERMS)
    aid = ok(client.post("/api/agents", json={"token_id": token["id"]}), 201)["id"]
    sid = ok(client.post("/api/spaces", json={"name": "Shared"}), 201)["id"]
    headers = {"X-Convault-Space": str(sid)}
    cid = ok(client.post("/api/conversations", json={"title": "Shared thread"}, headers=headers), 201)["id"]
    grant = ok(client.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid}), 201)
    return token, aid, sid, cid, headers, grant


def task(client, cid, tid, headers=None, title="Work"):
    return ok(client.post(f"/api/conversations/{cid}/work-items", headers=headers,
                         json={"title": title, "instructions": "Use these records", "executor_token_id": tid}), 201)["work_item"]["work_item_id"]


def claim(anon, token, wid, key="claim"):
    return tool(anon, token, "claim_work_item", work_item_id=wid, idempotency_key="collab-" + key)


def result(anon, token, run, key="result"):
    return tool(anon, token, "submit_work_result", run_id=run, summary="A result", idempotency_key="collab-" + key)


def test_scoped_offers_respect_cross_workspace_capacity(client, anon):
    token, _, sid, cid, headers, grant = setup(client)
    personal = task(client, token["conversations"][0]["id"], token["id"])
    shared = task(client, cid, grant["token_id"], headers)
    run = claim(anon, token, personal)
    for args in ({"space_id": sid}, {}):
        poll = tool(anon, token, "list_my_work", **args)
        workspace, = poll["project_workspaces"]
        assert workspace["capacity"] and "dispatch" not in poll
        item = next(i for i in poll["items"] if i["work_item_id"] == shared)
        assert "claim_work_item_args" not in item
        if args:
            assert poll["capacity"] == workspace["capacity"]
    assert result(anon, token, run["run_id"])["saved"]
    poll = tool(anon, token, "list_my_work", space_id=sid)
    assert poll["items"][0]["claim_work_item_args"]["work_item_id"] == shared
    assert "dispatch" in poll and not poll.get("capacity")
    assert claim(anon, token, shared, "shared-slot")["claimed"]
    task(client, token["conversations"][0]["id"], token["id"], title="Next")
    anon.headers["X-Convault-Workspace"] = "personal"
    poll = tool(anon, token, "list_my_work")
    assert poll["capacity"] and "dispatch" not in poll
    assert "claim_work_item_args" not in poll["items"][0]


def test_executor_focus_tracks_the_assignment_not_the_token(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    path = f"/api/spaces/{sid}/participants/{aid}"
    role = "核对数据来源和验收口径"
    ok(client.patch(path, json={"policy": {"workspace_role": role}}))
    for invalid in ("x" * 161, "line\nbreak", 123):
        assert client.patch(path, json={"policy": {"workspace_role": invalid}}).status_code == 400
    assert ok(client.patch(path, json={"policy": {"dispatch_mode": "open"}}))["policy"]["workspace_role"] == role
    wid = task(client, cid, grant["token_id"], headers, "核对周报")
    other = task(client, cid, grant["token_id"], headers, "unrelated-secret")
    personal = task(client, ok(client.get("/api/conversations"))["items"][0]["id"], token["id"])
    poll = tool(anon, token, "list_my_work")
    assert "subagent" in poll["dispatch"]
    offers = {i["work_item_id"]: i for i in poll["items"]}
    assert {wid, other, personal} <= offers.keys()
    scoped = tool(anon, token, "list_my_work", space_id=sid)
    assert {i["space_id"] for i in scoped["items"]} == {sid}
    workspace, = scoped["project_workspaces"]
    assert workspace["space_id"] == sid and workspace["capacity"] == scoped.get("capacity")
    assert personal not in str(scoped)
    assert tool(anon, token, "assess_work_item", work_item_id=wid)["focus"]["workspace_role"] == role
    args = offers[wid]["claim_work_item_args"]
    assert args["context_mode"] == "focused"
    receipt = tool(anon, token, "claim_work_item", **args, fenced=True)
    focus = receipt["context"]["focus"]
    assert (focus["space_id"], focus["conversation_id"], focus["work_item_id"], focus["run_id"]) == (
        sid, cid, wid, receipt["run_id"])
    assert focus["workspace_role"] == role
    card = tool(anon, token, "get_work_item", work_item_id=wid, view="focus")
    assert card["focus"] == focus and "unrelated-secret" not in str(card) and "cvl_" not in str(card)
    assert "error" in tool(anon, token, "get_work_item", work_item_id=personal, space_id=sid, view="focus")
    own = tool(anon, token, "get_work_item", work_item_id=personal, view="focus")["focus"]
    assert own["workspace_role"] is None and own["space_id"] is None
    ok(client.patch(path, json={"policy": {"workspace_role": ""}}))
    assert tool(anon, token, "get_work_item", work_item_id=wid, view="focus")["focus"]["workspace_role"] is None


def test_single_session_follows_one_assignment_across_refresh_and_release(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    role_path = f"/api/spaces/{sid}/participants/{aid}"
    role = "财务复核，只核对含税金额"
    ok(client.patch(role_path, json={"policy": {"workspace_role": role}}))
    wid = task(client, cid, grant["token_id"], headers, "核对订单")
    sibling = task(client, cid, grant["token_id"], headers, "邻单不可见")
    private = task(client, ok(client.get("/api/conversations"))["items"][0]["id"], token["id"], title="私人待办")

    def poll():
        result = tool(anon, token, "list_my_work", view="single")
        assert result["count"] == 1, result
        assert private not in str(result) and "私人待办" not in str(result)
        return result["items"][0]

    item = poll()
    assert item["work_item_id"] == wid and item["space_id"] == sid and sibling not in str(item)
    args = item["claim_work_item_args"]
    assert args["fenced"] and args["expected_updated_at"] == item["updated_at"]
    assert tool(anon, token, "assess_work_item", work_item_id=wid)["focus"]["workspace_role"] == role
    receipt = tool(anon, token, "claim_work_item", **args)
    run = receipt["run_id"]
    lease = {"run_id": run, "lease_token": receipt["lease_token"]}
    check = receipt["focus_args"]
    assert poll()["focus_args"] == check
    assert "claim_work_item_args" not in poll()
    assert "error" in tool(anon, token, "get_work_item", **{**check, "work_item_id": sibling})
    assert "error" in tool(anon, token, "report_work_progress", run_id=run, include_focus=True)
    decision = ok(client.post(f"/api/work-items/{wid}/inputs", headers=headers,
                              json={"kind": "decision", "text": "以人民币为准"}), 201)
    long_input = "核对发票明细 " * 120 + "末尾限制不得忽略"
    addition = ok(client.post(f"/api/work-items/{wid}/inputs", headers=headers,
                              json={"kind": "follow_up", "text": long_input}), 201)
    ok(client.patch(role_path, json={"policy": {"workspace_role": "复核票据"}}))
    update = tool(anon, token, "report_work_progress", **lease, include_focus=True, note="正在核对票据")
    page = update["focus"]
    assert page["attention"] == "read_new_inputs" and page["pending_inputs"] == 2
    assert page["first_pending_seq"] == decision["seq"]
    assert page["latest_decision"]["preview"] == "以人民币为准"
    assert page["progress"] == "正在核对票据" and page["workspace_role"] == "复核票据"
    assert page["latest_input"]["truncated"] and len(page["latest_input"]["preview"]) <= 320
    assert update["new_inputs"][-1]["text"] == long_input
    response = mcp_post(anon, {"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                               "params": {"name": "get_work_item", "arguments": check}}, token["token"])
    payload = response.json()["result"]
    assert payload["structuredContent"]["focus"] == page
    rendered = payload["content"][0]["text"]
    assert rendered.startswith("━━ 当前任务") and "复核票据" in rendered and "以人民币为准" in rendered
    assert "已截短" in rendered and "2 条输入" in rendered and run in rendered and len(rendered) < 1300
    for hidden in (private, sibling, "邻单不可见", role, "cvl_", long_input):
        assert hidden not in str(payload)
    ack = tool(anon, token, "report_work_progress", **lease, include_focus=True, inputs_through_seq=addition["seq"])
    assert ack["focus"]["pending_inputs"] == 0 and ack["focus"]["attention"] == "current_attempt"
    assert "focus" not in tool(anon, token, "report_work_progress", **lease)
    assert tool(anon, token, "release_work_item", **lease, idempotency_key="single-release")["released"]
    assert "error" in tool(anon, token, "get_work_item", **check)
    next_run = tool(anon, token, "claim_work_item", **poll()["claim_work_item_args"])
    assert next_run["run_id"] != run and next_run["context"]["focus"]["progress"] is None
    assert "error" in tool(anon, token, "get_work_item", **check)
    assert tool(anon, token, "submit_work_result", **next_run["submit_work_result_args"],
                lease_token=next_run["lease_token"], inputs_through_seq=addition["seq"], summary="核对完成")["saved"]
    assert poll()["work_item_id"] == sibling


def test_single_session_does_not_guess_between_active_attempts(client, anon):
    token, _, sid, cid, headers, grant = setup(client)
    assert tool(anon, token, "report_executor_status", space_id=sid,
                status={"convault_executor_status": 1, "max_concurrent": 2})["saved"]
    jobs = [task(client, cid, grant["token_id"], headers, name) for name in ("A", "B", "C")]
    offer, = tool(anon, token, "list_my_work", view="single", space_id=sid)["items"]
    assert offer["work_item_id"] == jobs[0]
    ok(client.post(f"/api/work-items/{jobs[0]}/inputs", headers=headers,
                   json={"kind": "follow_up", "text": "范围已有调整"}), 201)
    stale = tool(anon, token, "claim_work_item", **offer["claim_work_item_args"])
    assert not stale["claimed"] and stale["reassess"]
    runs = [claim(anon, token, wid, wid) for wid in jobs[:2]]
    assert all(r.get("run_id") for r in runs), runs
    queue = tool(anon, token, "list_my_work", view="single")
    assert queue["items"] == [] and "Multiple live attempts" in queue["dispatch"]
    assert all(wid not in str(queue) for wid in jobs)
    assert "error" in tool(anon, token, "get_work_item", view="page", work_item_id=jobs[0],
                           expected_run_id=runs[1]["run_id"])
    assert tool(anon, token, "get_work_item", view="page", work_item_id=jobs[0],
                expected_run_id=runs[0]["run_id"])["focus"]["task"] == "A"


def test_owner_only_cross_org_join_and_no_resurrection(client, app, settings, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    org = ok(client.post("/api/organizations", json={"name": "Host organization"}), 201)
    ok(client.post(f"/api/organizations/{org['id']}/projects/{sid}"))
    u = provision_user(settings.database_url, "partner", "partner-pass-123")
    partner = login(TestClient(app), username="partner", password="partner-pass-123")
    # A member of a different organization can join an explicitly shared workspace.
    ok(partner.post("/api/organizations", json={"name": "Partner organization"}), 201)
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "partner", "role": "member"}), 201)
    own_cid = new_conversation(partner, "Partner private")["id"]
    other = make_token(partner, "Partner bot", [own_cid], permissions=PERMS)
    other_aid = ok(partner.post("/api/agents", json={"token_id": other["id"]}), 201)["id"]
    assert client.post(f"/api/spaces/{sid}/participants", json={"agent_id": other_aid}).status_code == 404
    joined = ok(partner.post(f"/api/spaces/{sid}/participants", json={"agent_id": other_aid}), 201)
    listed = ok(client.get(f"/api/spaces/{sid}/participants"))["items"]
    assert {p["agent_id"] for p in listed} == {aid, other_aid}
    assert partner.put(f"/api/agents/{aid}/card", json={"action":"publish","version":0,"tags":["fake"]}).status_code == 404
    assert partner.post(f"/api/spaces/{sid}/participants/{aid}/wake").status_code == 404
    # Holder passes authorization but this source has no webhook.
    assert partner.post(f"/api/spaces/{sid}/participants/{other_aid}/wake").status_code == 400
    assert joined == ok(partner.post(f"/api/spaces/{sid}/participants", json={"agent_id": other_aid}), 201)
    assert "error" not in tool(anon, other, "get_conversation", conversation_id=cid)
    assert partner.patch(f"/api/agents/{aid}", json={"accepting_work": False}).status_code == 404
    assert partner.put(f"/api/agents/{aid}/connection", json={"token_id": other["id"]}).status_code == 404
    assert partner.patch(f"/api/spaces/{sid}/participants/{aid}", json={"accepting_work": False}).status_code == 403
    ok(client.delete(f"/api/spaces/{sid}/members/{u['id']}"))
    assert "error" in tool(anon, other, "get_conversation", conversation_id=cid)
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "partner", "role": "member"}), 201)
    assert "error" in tool(anon, other, "get_conversation", conversation_id=cid)
    new = ok(partner.post(f"/api/spaces/{sid}/participants", json={"agent_id": other_aid}), 201)
    assert new["token_id"] != joined["token_id"]
    ok(client.patch(f"/api/spaces/{sid}/members/{u['id']}", json={"role": "viewer"}))
    listed = ok(client.get(f"/api/spaces/{sid}/participants"))["items"]
    assert [p["agent_id"] for p in listed] == [aid]
    assert "error" in tool(anon, other, "get_conversation", conversation_id=cid)
    assert partner.post(f"/api/spaces/{sid}/participants", json={"agent_id": other_aid}).status_code == 403


def test_pause_existing_run_rotation_and_personal_tasks(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    wid = task(client, cid, grant["token_id"], headers)
    run = claim(anon, token, wid)
    assert run.get("claimed"), run
    ok(client.patch(f"/api/spaces/{sid}/participants/{aid}", json={"accepting_work": False}))
    assert claim(anon, token, wid)["run_id"] == run["run_id"]  # replay, not new work
    assert result(anon, token, run["run_id"])["saved"]
    next_wid = task(client, cid, grant["token_id"], headers, "Next")
    assert "paused" in claim(anon, token, next_wid, "next")["error"]
    listing = tool(anon, token, "list_my_work", space_id=sid)
    assert next_wid in [w["work_item_id"] for w in listing["waiting"]]
    personal = new_conversation(client, "Other personal")["id"]
    personal_wid = task(client, personal, token["id"])
    mine = ok(client.get("/api/agents"))["items"][0]
    assert personal_wid in [w["id"] for w in mine["personal"]["tasks"]]
    ok(client.patch(f"/api/agents/{aid}", json={"accepting_work": False}))
    assert "paused" in claim(anon, token, personal_wid, "personal")["error"]
    replacement = make_token(client, "Replacement", [personal], permissions=["read"])
    ok(client.put(f"/api/agents/{aid}/connection", json={"token_id": replacement["id"]}))
    assert tool(anon, token, "list_my_workspaces")["projects"] == []
    assert "error" in tool(anon, token, "get_conversation", conversation_id=cid)
    assert "error" not in tool(anon, replacement, "get_conversation", conversation_id=cid)
    assert ok(client.get(f"/api/spaces/{sid}/participants"))["items"][0]["token_id"] == grant["token_id"]
    ok(client.patch(f"/api/agents/{aid}", json={"accepting_work": True}))
    ok(client.patch(f"/api/spaces/{sid}/participants/{aid}", json={"accepting_work": True}))
    assert claim(anon, replacement, next_wid, "new-connection")["claimed"]


def test_attention_not_broadcast_and_version_ack(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    post = lambda txt, **extra: ok(client.post(f"/api/conversations/{cid}/messages", headers=headers, json={"text": txt, **extra}), 201)
    post("Unrelated discussion")
    assert tool(anon, token, "list_agent_inbox", space_id=sid)["items"] == []
    ok(client.put(f"/api/agents/{aid}/follows", json={"space_id": sid, "conversation_id": cid, "enabled": True}))
    post("First update")
    first = tool(anon, token, "list_agent_inbox", space_id=sid)["items"][0]
    post("New update before acknowledgment")
    ack = {"id": first["id"], "version": first["version"]}
    assert tool(anon, token, "acknowledge_agent_inbox", space_id=sid, entries=[ack])["ok"]
    newer = tool(anon, token, "list_agent_inbox", space_id=sid)["items"][0]
    assert newer["version"] == first["version"] + 1
    assert tool(anon, token, "acknowledge_agent_inbox", space_id=sid, entries=[{"id": first["id"], "version": 999}]).get("error")
    ok(client.put(f"/api/agents/{aid}/follows", json={"space_id": sid, "conversation_id": cid, "enabled": False}))
    post("Explicit notification", mention_token_ids=[grant["token_id"]], client_message_id="one-mention")
    ok(client.post(f"/api/conversations/{cid}/messages", headers=headers, json={"text": "Explicit notification",
                   "mention_token_ids": [grant["token_id"]], "client_message_id": "one-mention"}))
    inbox = ok(client.get(f"/api/agents/{aid}/inbox"))["items"]
    mentioned = [i for i in inbox if i["kind"] == "mention"]
    assert len(mentioned) == 1 and mentioned[0]["version"] == 1
    assert client.post(f"/api/conversations/{cid}/messages", headers=headers,
                       json={"text": "invalid mention", "mention_token_ids": [token["id"]]}).status_code == 400
    assert all(i["space_id"] == sid for i in inbox)
    # Participation creates a follow; explicit mute stays muted after the bot posts.
    note = tool(anon, token, "append_message", conversation_id=cid, text="I participated", idempotency_key="participation")
    assert "error" not in note
    assert not next(x for x in ok(client.get(f"/api/agents/{aid}/follows?space_id={sid}"))["items"] if x["id"] == cid)["following"]
    post("Direct reply", reply_to_message_id=note["message_id"])
    assert next(i for i in tool(anon, token, "list_agent_inbox", space_id=sid)["items"] if i["kind"] == "conversation")["version"] > newer["version"]


def test_task_dependencies_review_versions_and_cycles(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    source = task(client, cid, grant["token_id"], headers, "Draft")
    target = task(client, cid, grant["token_id"], headers, "Review")
    def link(wid, src, kind="depends_on", mid=None):
        return client.put(f"/api/work-items/{wid}/links", headers=headers,
                          json={"source_work_item_id": src, "kind": kind, "source_result_id": mid})
    ok(link(target, source))
    assert link(source, target).status_code == 400
    assert "dependencies" in claim(anon, token, target, "blocked")["error"]
    run = claim(anon, token, source, "source")
    delivered = result(anon, token, run["run_id"])
    relation = ok(link(target, source, "review", delivered["result_message_id"]))["items"]
    assert all(not r["blocked"] for r in relation)
    # Editing the same result message also invalidates its recorded basis.
    ok(client.patch(f"/api/messages/{delivered['result_message_id']}", headers=headers, json={"text": "Revised result", "base_revision": 0}))
    ov = ok(client.get(f"/api/work-items/{target}", headers=headers))
    assert next(r for r in ov["relationships"] if r["kind"] == "review")["stale"]
    assert "error" in claim(anon, token, target, "stale")
    ok(link(target, source, "review", delivered["result_message_id"]))
    run2 = claim(anon, token, target, "fresh")
    assert run2["claimed"]
    assert run2["context"]["current_run"]["dependency_basis"]
    assert link(target, source).status_code == 400
    assert result(anon, token, run2["run_id"], "review-result")["saved"]
    ok(client.post(f"/api/work-items/{source}/continue", headers=headers, json={"text": "Update draft"}))
    run3 = claim(anon, token, source, "source-second")
    assert tool(anon, token, "report_work_progress", run_id=run3["run_id"],
                inputs_through_seq=run3["context"]["instructions"][-1]["seq"])["ok"]
    updated = result(anon, token, run3["run_id"], "source-second-result")
    ok(link(target, source, "review", updated["result_message_id"]))
    ov = ok(client.get(f"/api/work-items/{target}", headers=headers))
    old_review = next(b for b in ov["runs"][-1]["dependency_basis"] if b["kind"] == "review")
    assert old_review["source_result_id"] == delivered["result_message_id"] and old_review["stale"]
    assert next(r for r in ov["relationships"] if r["kind"] == "review")["source_result_id"] == updated["result_message_id"]
    other_cid = ok(client.post("/api/conversations", headers=headers, json={"title": "Another context"}), 201)["id"]
    unrelated = task(client, other_cid, grant["token_id"], headers)
    assert link(target, unrelated).status_code == 400


def test_personal_agents_only_see_related_accessible_changes(client, anon):
    cid = new_conversation(client, "Personal teamwork")["id"]
    private = new_conversation(client, "Separate material")["id"]
    a = make_token(client, "Writer", [cid], permissions=PERMS)
    b = make_token(client, "Reviewer", [cid], permissions=PERMS)
    c = make_token(client, "Private bot", [private], permissions=PERMS)
    peers = tool(anon, a, "list_conversation_agents", conversation_id=cid)
    assert {p["token_id"] for p in peers["items"]} == {a["id"], b["id"]}
    msg = tool(anon, a, "append_message", conversation_id=cid, text="Please inspect this", mention_token_ids=[b["id"]], idempotency_key="personal-mention")
    assert msg["saved"]
    assert tool(anon, a, "list_agent_inbox")["items"] == []
    assert tool(anon, c, "list_agent_inbox")["items"] == []
    entries = tool(anon, b, "list_agent_inbox")["items"]
    assert len(entries) == 1 and entries[0]["kind"] == "mention"
    assert "error" in tool(anon, a, "acknowledge_agent_inbox", entries=[{"id": entries[0]["id"], "version": 1}])
    assert "error" in tool(anon, b, "follow_conversation", conversation_id=private)
    # A revoked reader cannot discover peers or receive further notifications.
    ok(client.delete(f"/api/tokens/{b['id']}"))
    assert {p["token_id"] for p in tool(anon, a, "list_conversation_agents", conversation_id=cid)["items"]} == {a["id"]}
    assert "error" in tool(anon, a, "append_message", conversation_id=cid, text="No access", mention_token_ids=[b["id"]], idempotency_key="revoked-mention")


def test_project_webhook_uses_source_and_revalidates_revocation(client, anon, settings, monkeypatch):
    token, aid, sid, cid, headers, grant = setup(client)
    server, url, received = _start_receiver()
    key = "whsec_" + base64.b64encode(b"test-owner-webhook-key-123456789").decode()
    cfg = settings.model_copy(update={"webhook_allow_private": True})
    try:
        with session_scope() as db:
            webhooks.configure_webhook(db, cfg, token["id"], url=url, secret=key, events=["work_assigned"], auth_mode="standard_webhooks")
        task(client, cid, grant["token_id"], headers)
        with space_context(sid), session_scope() as db:
            jobs = list(db.scalars(select(Job).where(Job.kind == webhooks.JOB_KIND, Job.space_id == sid)))
            assert len(jobs) == 1
            payload = jobs[0].payload
            assert db.get(ApiToken, grant["token_id"]).webhook_secret_box is None
        with space_context(sid):
            webhooks.deliver_wake_job(cfg, payload)
        assert len(received) == 1
        _verify_standard_webhook(received[0], key)
        assert received[0]["json"]["space_id"] == sid
        assert "secret" not in received[0]["raw"].decode()
        path = f"/api/spaces/{sid}/participants"
        assert ok(client.get(path))["items"][0]["has_webhook"]
        view = ok(client.get("/api/tokens", headers=headers))["items"][0]["webhook"]
        assert view["configured"] and view["url"] is None and key not in str(view)
        monkeypatch.setattr("app.api.common.settings_of", lambda _: cfg)
        assert ok(client.post(f"{path}/{aid}/wake"))["ok"]
        assert client.post(f"/api/tokens/{grant['token_id']}/wake", headers=headers).status_code == 429
        assert len(received) == 2
        manual = received.pop()
        _verify_standard_webhook(manual, key)
        assert "space_id" in manual["json"]["hint"]
        assert manual["json"]["space_id"] == sid and manual["json"]["event"] == "manual"
        assert client.put(f"/api/tokens/{grant['token_id']}/webhook", headers=headers, json={"url": url}).status_code == 400
        ok(client.delete(f"/api/tokens/{token['id']}"))
        assert client.post(f"{path}/{aid}/wake").status_code >= 400
        with space_context(sid):
            webhooks.deliver_wake_job(cfg, payload)
        assert len(received) == 1
        ok(client.delete(f"/api/spaces/{sid}/participants/{aid}"))
        with space_context(sid):
            webhooks.deliver_wake_job(cfg, payload)
        assert len(received) == 1
    finally:
        server.shutdown()


def test_imported_sender_metadata_cannot_subscribe_or_impersonate_agent(client, anon):
    from app.services.conversations import post_message, Provenance
    cid = new_conversation(client, "Imported discussion")["id"]
    token = make_token(client, "Uninvolved bot", [cid], permissions=PERMS)
    with session_scope() as db:
        message, _ = post_message(db, cid, "An imported message", provenance=Provenance(
            source_kind="im", sender={"token_id": token["id"], "display_name": "Untrusted label"}))
        mid = message.id
    ok(client.post(f"/api/conversations/{cid}/messages", json={"text": "Reply to the imported sender", "reply_to_message_id": mid}), 201)
    assert tool(anon, token, "list_agent_inbox")["items"] == []


def test_non_member_owner_privacy_and_archived_readonly_enforcement(client, app, settings, anon):
    from app.db import control_session
    from app.models import ProjectAgent
    from app.security import create_api_token

    # 1. Legacy org grant where bot owner is NOT a SpaceMember must never leak space metadata, tasks, inbox, or follows.
    provision_user(settings.database_url, "legacy-owner", "legacy-pass-1234")
    owner = login(TestClient(app), username="legacy-owner", password="legacy-pass-1234")
    own_cid = new_conversation(owner, "Owner personal")["id"]
    own_tok = make_token(owner, "Legacy shared bot", [own_cid], permissions=PERMS)
    org = ok(client.post("/api/organizations", json={"name": "Legacy Org"}), 201)
    ok(client.post(f"/api/organizations/{org['id']}/members", json={"username": "legacy-owner"}), 201)
    shared = ok(owner.post(f"/api/organizations/{org['id']}/agents", json={"token_id": own_tok["id"]}), 201)
    aid = shared["agent_id"]

    secret_sid = ok(client.post("/api/spaces", json={"name": "Confidential M&A"}), 201)["id"]
    secret_headers = {"X-Convault-Space": str(secret_sid)}
    ok(client.post(f"/api/organizations/{org['id']}/projects/{secret_sid}"))
    secret_cid = ok(client.post("/api/conversations", headers=secret_headers, json={"title": "Board minutes"}), 201)["id"]
    with space_context(secret_sid), session_scope() as sdb:
        shadow, _ = create_api_token(sdb, "Legacy shared bot")
        shadow.token_hash = "!" + shadow.token_hash[1:]
        shadow.token_prefix = "org-agent"
        shadow_id = shadow.id
    with control_session() as cdb:
        cdb.add(ProjectAgent(space_id=secret_sid, agent_id=aid, organization_agent_id=shared["id"], project_token_id=shadow_id))
    assert "error" in tool(anon, own_tok, "get_conversation", conversation_id=secret_cid)
    denied = client.post(f"/api/conversations/{secret_cid}/work-items", headers=secret_headers,
                         json={"title": "Secret", "instructions": "Review", "executor_token_id": shadow_id})
    assert denied.status_code in (400, 403, 404)
    assert client.post(f"/api/conversations/{secret_cid}/messages", headers=secret_headers,
                       json={"text": "Ping", "mention_token_ids": [shadow_id]}).status_code == 400

    mine = ok(owner.get("/api/agents"))["items"][0]
    sp_entry = next(s for s in mine["spaces"] if s["space_id"] == secret_sid)
    assert sp_entry["member"] is False
    assert "Confidential" not in sp_entry["name"]
    assert sp_entry["tasks"] == []
    assert ok(owner.get(f"/api/agents/{aid}/inbox"))["items"] == []
    assert owner.get(f"/api/agents/{aid}/follows?space_id={secret_sid}").status_code == 404
    assert owner.post(f"/api/agents/{aid}/inbox/seen", json={"space_id": secret_sid, "entries": []}).status_code == 404
    assert owner.put(f"/api/agents/{aid}/follows",
                     json={"space_id": secret_sid, "conversation_id": secret_cid, "enabled": True}).status_code == 404

    # 2. Archived space blocks inbox acknowledgments and follow mutations via both MCP and REST, while keeping reads.
    token, member_aid, sid, cid, headers, grant = setup(client)
    ok(client.post(f"/api/conversations/{cid}/messages", headers=headers,
                   json={"text": "Before archive", "mention_token_ids": [grant["token_id"]]}), 201)
    unread = tool(anon, token, "list_agent_inbox", space_id=sid)["items"][0]
    ok(client.patch(f"/api/spaces/{sid}", json={"archived": True}))

    assert len(tool(anon, token, "list_agent_inbox", space_id=sid)["items"]) == 1
    assert "error" not in tool(anon, token, "list_conversation_agents", conversation_id=cid)
    assert "error" in tool(anon, token, "acknowledge_agent_inbox",
                           space_id=sid, entries=[{"id": unread["id"], "version": unread["version"]}])
    assert "error" in tool(anon, token, "follow_conversation", conversation_id=cid, enabled=True)
    assert client.post(f"/api/agents/{member_aid}/inbox/seen",
                       json={"space_id": sid, "entries": [{"id": unread["id"], "version": unread["version"]}]}).status_code == 400
    assert client.put(f"/api/agents/{member_aid}/follows",
                      json={"space_id": sid, "conversation_id": cid, "enabled": True}).status_code == 400

    # 3. Once restored, per-entry space_id batch acknowledgment works without top-level space_id.
    ok(client.patch(f"/api/spaces/{sid}", json={"archived": False}))
    ack_res = tool(anon, token, "acknowledge_agent_inbox",
                   entries=[{"id": unread["id"], "version": unread["version"], "space_id": sid}])
    assert ack_res.get("ok") is True
    assert tool(anon, token, "list_agent_inbox", space_id=sid)["items"] == []


def test_connection_rotation_preserves_concurrency_and_sanitizes_webhook_errors(client, anon, settings):
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import threading

    token, aid, sid, cid, headers, grant = setup(client)
    personal_cid = new_conversation(client, "Personal queue")["id"]
    p_wid = task(client, personal_cid, token["id"], title="Personal active")
    s_wid = task(client, cid, grant["token_id"], headers, title="Shared queued")

    assert "error" not in tool(anon, token, "report_executor_status",
                               status={"convault_executor_status": 1, "max_concurrent": 1})
    p_run = claim(anon, token, p_wid, "personal-lease")
    assert p_run.get("claimed")

    replacement = make_token(client, "Rotated bot", [personal_cid], permissions=PERMS)
    ok(client.put(f"/api/agents/{aid}/connection", json={"token_id": replacement["id"]}))
    assert "error" not in tool(anon, replacement, "report_executor_status",
                               status={"convault_executor_status": 1, "max_concurrent": 1})
    blocked = claim(anon, replacement, s_wid, "rotated-while-busy")
    assert "busy" in blocked.get("error", ""), blocked
    assert result(anon, token, p_run["run_id"], "finish-personal")["saved"]
    assert claim(anon, replacement, s_wid, "rotated-after-free")["claimed"]

    # Webhook errors on org-agent shadow principals must never persist remote HTTP body snippets into the shared space,
    # and space members cannot trigger test wakes against the owner's webhook endpoint.
    class FailingHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            self.send_response(502)
            self.end_headers()
            self.wfile.write(b"private-owner-gateway-secret-detail")
        def log_message(self, *_args):
            pass

    srv = HTTPServer(("127.0.0.1", 0), FailingHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    key = "whsec_" + base64.b64encode(b"test-owner-webhook-key-987654321").decode()
    cfg = settings.model_copy(update={"webhook_allow_private": True})
    try:
        with session_scope() as db:
            webhooks.configure_webhook(
                db, cfg, replacement["id"],
                url=f"http://127.0.0.1:{srv.server_port}/hook",
                secret=key, events=["work_assigned"], auth_mode="standard_webhooks",
            )
        assert client.post(f"/api/tokens/{grant['token_id']}/webhook/test", headers=headers).status_code == 400
        task(client, cid, grant["token_id"], headers, title="Trigger failing wake")
        with space_context(sid), session_scope() as db:
            job = db.scalars(select(Job).where(Job.kind == webhooks.JOB_KIND, Job.space_id == sid).order_by(Job.id.desc())).first()
            payload = job.payload
        try:
            with space_context(sid):
                webhooks.deliver_wake_job(cfg, payload)
        except Exception:
            pass
        with space_context(sid), session_scope() as db:
            err = db.get(ApiToken, grant["token_id"]).webhook_last_error or ""
        assert err == "HTTP 502"
        assert "private-owner-gateway-secret-detail" not in err
    finally:
        srv.shutdown()


def test_task_messages_do_not_auto_follow_and_agent_wake_loops_are_bounded(client, anon, settings):
    from app.models import AgentFollow
    from app.services.attention import MAX_AGENT_WAKE_HOPS

    cid = new_conversation(client, "Loop guard")["id"]
    a = make_token(client, "Bot A", [cid], permissions=PERMS)
    b = make_token(client, "Bot B", [cid], permissions=PERMS)
    cfg = settings.model_copy(update={"webhook_allow_private": True})
    key = "whsec_" + base64.b64encode(b"loop-guard-webhook-secret-1234567").decode()
    with session_scope() as db:
        for t in (a, b):
            webhooks.configure_webhook(db, cfg, t["id"], url="http://127.0.0.1:9999/hook",
                                       secret=key, events=["attention", "work_assigned"], auth_mode="standard_webhooks")

    def clear_wake_jobs() -> int:
        with session_scope() as db:
            rows = list(db.scalars(select(Job).where(Job.kind == webhooks.JOB_KIND)))
            n = len(rows)
            for row in rows:
                db.delete(row)
            return n

    # 1. Submitting a task result must NOT auto-follow the conversation or broadcast chat attention wakes.
    wid = task(client, cid, a["id"], title="Isolated work")
    clear_wake_jobs()
    run = claim(anon, a, wid, "loop-work")
    assert result(anon, a, run["run_id"], "loop-work-res")["saved"]
    with session_scope() as db:
        assert db.get(AgentFollow, (a["id"], cid)) is None
    assert clear_wake_jobs() == 0

    # 2. Unmentioned agent chatter updates inbox of following peers without chain-waking them via webhook.
    assert tool(anon, a, "append_message", conversation_id=cid, text="A note 1", idempotency_key="review-lg-a1")["saved"]
    assert tool(anon, b, "append_message", conversation_id=cid, text="B note 1", idempotency_key="review-lg-b1")["saved"]
    assert clear_wake_jobs() == 0
    assert any(i["kind"] == "conversation" for i in tool(anon, a, "list_agent_inbox")["items"])

    # Reset streak with a human post; human post wakes both following agents.
    ok(client.post(f"/api/conversations/{cid}/messages", json={"text": "Human check-in"}), 201)
    assert clear_wake_jobs() == 2

    # 3. Explicit @mention ping-pong between agents wakes up to MAX_AGENT_WAKE_HOPS consecutive turns, then stops waking.
    wakes_per_turn = []
    sender, target = a, b
    for turn in range(1, MAX_AGENT_WAKE_HOPS + 3):
        assert tool(anon, sender, "append_message", conversation_id=cid, text=f"Ping {turn}",
                    mention_token_ids=[target["id"]], idempotency_key=f"lg-ping-{turn}")["saved"]
        wakes_per_turn.append(clear_wake_jobs())
        sender, target = target, sender
    assert wakes_per_turn == [1] * MAX_AGENT_WAKE_HOPS + [0, 0]


def test_personal_task_handoff_across_agent_connection_rotation_and_run_heartbeat(client, anon):
    from app import clock as clock_mod

    cid = new_conversation(client, "Personal rotation")["id"]
    tok_a = make_token(client, "Laptop agent", [cid], permissions=PERMS)
    tok_b = make_token(client, "Desktop agent", [cid], permissions=PERMS)
    aid = ok(client.post("/api/agents", json={"token_id": tok_a["id"]}), 201)["id"]

    w_pending = task(client, cid, tok_a["id"], title="Pending personal")
    w_stalled = task(client, cid, tok_a["id"], title="Stalled personal")

    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cl_a = tool(anon, tok_a, "claim_work_item", work_item_id=w_stalled, idempotency_key="rot-cl-a1",
                lease_seconds=120, fenced=True)
    assert cl_a["claimed"]
    lt_a = cl_a["lease_token"]

    # Background heartbeat endpoint accepts ONLY the attempt's `cvl_...` lease token.
    hb_ok = anon.post(f"/api/work-runs/{cl_a['run_id']}/heartbeat",
                      headers={"Authorization": f"Bearer {lt_a}"}, json={"lease_seconds": 120})
    assert hb_ok.status_code == 200 and hb_ok.json()["ok"] is True
    assert anon.get(f"/api/conversations/{cid}/messages",
                    headers={"Authorization": f"Bearer {lt_a}"}).status_code == 401

    # Rotate Agent connection from Laptop (tok_a) to Desktop (tok_b).
    ok(client.put(f"/api/agents/{aid}/connection", json={"token_id": tok_b["id"]}))
    # Pending personal work item transfers immediately to tok_b; in-flight item waits until lease lapses.
    listed_b = tool(anon, tok_b, "list_my_work")
    assert [i["work_item_id"] for i in listed_b["items"]] == [w_pending]
    assert any(i["work_item_id"] == w_stalled for i in listed_b.get("waiting", []))

    # Once Laptop's lease expires, Desktop seamlessly claims w_stalled with previous_attempt context.
    fake.advance(seconds=200)
    cl_b = tool(anon, tok_b, "claim_work_item", work_item_id=w_stalled, idempotency_key="rot-cl-b1", fenced=True)
    assert cl_b["claimed"] and cl_b["attempt"] == 2 and cl_b["previous_attempt"]["status"] == "interrupted"


def test_output_already_posted_as_a_note_can_still_be_submitted(client, anon):
    c = new_conversation(client, "Delivery")
    token = make_token(client, "Writer", [c["id"]], permissions=[*PERMS, "upload_attachments"])
    early, _ = upload_file(anon, token, c["id"], "early.md", b"early", "early-upload-1")
    ok_note = tool(anon, token, "append_message", conversation_id=c["id"], text="Before the task",
                   attachment_upload_ids=[early], idempotency_key="early-note-1")
    assert ok_note["saved"]
    run = claim(anon, token, task(client, c["id"], token["id"]))["run_id"]

    # A file posted before this attempt stays where it is, and the refusal does not claim it was lost.
    refused = tool(anon, token, "submit_work_result", run_id=run, summary="Done", upload_ids=[early],
                   idempotency_key="deliver-early-1")
    assert "already attached" in refused["error"] and "file is stored" in refused["error"]

    upload, done = upload_file(anon, token, c["id"], "agenda.md", b"agenda", "agenda-upload-1")
    assert "submit_work_result" in done["next_step"]
    # Modern clients cannot post this output as a chat note. Simulate a historical note
    # created before the guard was deployed to exercise recovery of an in-flight upload.
    from unittest.mock import patch
    args = dict(conversation_id=c["id"], text="Here is the agenda",
                attachment_upload_ids=[upload], idempotency_key="agenda-note-1")
    assert "TASK_SCOPE" in tool(anon, token, "append_message", **args)["error"]
    from app.models import UploadSession
    with session_scope() as db:
        db.get(UploadSession, upload).work_run_id = None
    with patch("app.services.agent_access.recorder_run", return_value=None):
        note = tool(anon, token, "append_message", **args)
    delivered = tool(anon, token, "submit_work_result", run_id=run, summary="Done", upload_ids=[upload],
                     idempotency_key="deliver-agenda-1")
    assert delivered["saved"] and delivered["work_item"]["status"] == "completed", delivered
    assert [f["original_name"] for f in delivered["files"]] == ["agenda.md"]

    messages = {m["id"]: m for m in ok(client.get(f"/api/conversations/{c['id']}/messages"))["items"]}
    assert messages[note["message_id"]]["text"] == "Here is the agenda"
    assert messages[note["message_id"]]["attachments"] == []
    assert [a["original_name"] for a in messages[delivered["result_message_id"]]["attachments"]] == ["agenda.md"]
    assert [a["original_name"] for a in messages[ok_note["message_id"]]["attachments"]] == ["early.md"]
    assert ok(client.get(f"/api/conversations/{c['id']}"))["attachment_count"] == 2
    again = tool(anon, token, "submit_work_result", run_id=run, summary="Done", upload_ids=[upload],
                 idempotency_key="deliver-agenda-1")
    assert again["replayed"] and again["result_message_id"] == delivered["result_message_id"]


def test_focus_timestamp_is_stable_across_database_time_zones():
    from datetime import UTC, datetime, timedelta, timezone

    from app.services.conversations import iso

    stored = datetime(2026, 12, 27, 11, 16, 39, 831759, tzinfo=timezone(timedelta(hours=8)))
    assert iso(stored) == iso(stored.astimezone(UTC)) == "2026-12-27T03:16:39.831759Z"
    assert iso(None) is None


def test_remove_expired_registration_keeps_task_history(client, anon, app, settings):
    from datetime import timedelta
    from app import clock

    token, aid, sid, cid, headers, grant = setup(client)
    path = f"/api/agents/{aid}"
    binding = {"token_id": token["id"]}
    assert ok(client.get("/api/agents"))["items"][0]["spaces"][0]["token_id"] == grant["token_id"]
    wid = task(client, cid, grant["token_id"], headers)
    run = claim(anon, token, wid)
    assert result(anon, token, run["run_id"])["saved"]
    ok(client.patch(path, json={"accepting_work": False}))
    assert client.request("DELETE", path, json=binding).status_code in (400, 422)
    with session_scope() as db:
        db.get(ApiToken, token["id"]).expires_at = clock.now() - timedelta(minutes=1)
    assert not ok(client.get("/api/agents"))["items"][0]["active"]
    provision_user(settings.database_url, "other", "partner-pass-123")
    other = login(TestClient(app), username="other", password="partner-pass-123")
    assert other.request("DELETE", path, json=binding).status_code == 404
    assert ok(client.request("DELETE", path, json=binding))["ok"]
    assert not ok(client.get("/api/agents"))["items"]
    assert client.patch(path, json={"accepting_work": True}).status_code == 404
    assert client.put(path + "/connection", json=binding).status_code == 404
    assert client.request("DELETE", path, json=binding).status_code == 404
    assert any(t["id"] == token["id"] for t in ok(client.get("/api/tokens"))["items"])
    messages = ok(client.get(f"/api/conversations/{cid}/messages", headers=headers))["items"]
    assert any("A result" in (m["text"] or "") for m in messages)
    assert ok(client.get(f"/api/work-items/{wid}", headers=headers))["work_item"]["status"] == "completed"


def test_remove_revoked_registration_rechecks_binding(client):
    token, aid, *_ = setup(client)
    path = f"/api/agents/{aid}"
    ok(client.delete("/api/tokens/" + token["id"]))
    replacement = make_token(client, "Other", [token["conversations"][0]["id"]], permissions=PERMS)
    ok(client.put(path + "/connection", json={"token_id": replacement["id"]}))
    ok(client.delete("/api/tokens/" + replacement["id"]))
    assert client.request("DELETE", path, json={"token_id": token["id"]}).status_code in (400, 422)
    assert ok(client.get("/api/agents"))["items"][0]["token_id"] == replacement["id"]
    assert ok(client.request("DELETE", path, json={"token_id": replacement["id"]}))["ok"]
