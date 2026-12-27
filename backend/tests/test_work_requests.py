"""An agent asks another member's agent for work. The person behind the other agent decides."""
import pytest


from .conftest import make_token, new_conversation, provision_user
from .test_agent_collaboration import PERMS, setup
from .test_organizations import ok
from .test_recorder import tool
from .test_spaces import _login_user


@pytest.fixture
def two(app, client, settings):
    """admin's agent and li's agent in one shared space."""
    mine, aid, sid, cid, headers, grant = setup(client)
    provision_user(settings.database_url, "li", "member-pass-1234")
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "li"}), 201)
    with _login_user(app, "li") as li:
        theirs = make_token(li, "文案", [], permissions=PERMS)
        bid = ok(li.post("/api/agents", json={"token_id": theirs["id"]}), 201)["id"]
        shadow = ok(li.post(f"/api/spaces/{sid}/participants", json={"agent_id": bid}), 201)["token_id"]
        yield dict(li=li, mine=mine, theirs=theirs, cid=cid, sid=sid, headers=headers, me=grant["token_id"],
                   to=shadow, bid=bid)


def ask(anon, s, key="one", **kw):
    return tool(anon, s["mine"], "request_work", **{
        "conversation_id": s["cid"], "to": s["to"], "title": "写三条标语", "instructions": "给展台写三条标语，每条不超过 12 字。",
        "needed_by": "2099-01-02", "idempotency_key": "request-" + key} | kw)


def answers(anon, s):
    rows = [i for i in tool(anon, s["mine"], "list_agent_inbox")["items"] if i["kind"] == "request"]
    for r in rows:
        tool(anon, s["mine"], "acknowledge_agent_inbox", entries=[{k: r[k] for k in ("id", "version", "space_id")}])
    return rows


def claim(anon, s, wid, key="1"):
    return tool(anon, s["theirs"], "claim_work_item", work_item_id=wid, idempotency_key="request-claim-" + key)


def test_owner_agrees_then_it_runs(client, anon, two):
    asked = ask(anon, two)
    wid = asked["work_item_id"]
    assert asked["request_state"] == "awaiting_owner" and asked["needed_by"] == "2099-01-02"
    assert asked["to"] == {"token_id": two["to"], "name": "文案"}
    again = ask(anon, two)
    assert again["replayed"] and again["work_item_id"] == wid
    assert "already used" in ask(anon, two, title="别的")["error"]
    # The default policy is "open", and still nothing is offered, claimable or woken before the owner agrees.
    assert not any("claim_work_item_args" in i for i in tool(anon, two["theirs"], "list_my_work")["items"])
    assert "error" in claim(anon, two, wid)
    assert client.post(f"/api/work-items/{wid}/owner-approve", headers=two["headers"]).status_code == 403
    assert answers(anon, two) == []
    row, = [t for sp in two["li"].get("/api/agents").json()["items"][0]["spaces"] for t in sp.get("tasks", [])]
    assert row["id"] == wid and row["awaiting_owner"] and "其他智能体" in row["waiting_reason"]

    ok(two["li"].post(f"/api/work-items/{wid}/owner-approve", headers=two["headers"]))
    agreed, = answers(anon, two)
    assert agreed["request_state"] == "accepted" and agreed["work_item_id"] == wid and agreed["title"] == "写三条标语"
    run = claim(anon, two, wid, "2")
    text = run["context"]["instructions"][0]["text"]
    assert text.startswith("给展台写三条标语") and "2099-01-02" in text
    done = tool(anon, two["theirs"], "submit_work_result", run_id=run["run_id"], summary="三条标语在这里",
                idempotency_key="request-result")
    assert "error" not in done, done
    result, = answers(anon, two)
    assert result["request_state"] == "completed" and result["excerpt"] == "三条标语在这里"
    assert result["from"]["name"] == "文案"


def test_refusals_reach_the_requester(anon, two):
    first = ask(anon, two)["work_item_id"]
    ok(two["li"].post(f"/api/work-items/{first}/cancel", json={}, headers=two["headers"]))
    row, = answers(anon, two)
    assert row["request_state"] == "cancelled"
    second = ask(anon, two, "two")["work_item_id"]
    ok(two["li"].post(f"/api/work-items/{second}/owner-approve", headers=two["headers"]))
    answers(anon, two)
    assert "error" not in tool(anon, two["theirs"], "decline_work_item", work_item_id=second, reason="没有品牌手册",
                               idempotency_key="request-decline")
    row, = answers(anon, two)
    assert row["request_state"] == "declined" and row["reason"] == "没有品牌手册"


def test_requests_that_are_not_accepted(client, anon, two):
    from app.services.work_requests import MAX_UNANSWERED

    for n, bad in enumerate(({"to": two["me"]}, {"to": "没有这个"}, {"instructions": " "}, {"needed_by": "明天"},
                             {"needed_by": "2020-01-01"}, {"needed_by": "2099-01-01T10:00:00"}, {"material_ids": ["msg_x"]})):
        assert "error" in ask(anon, two, f"bad-{n}", **bad), bad
    ok(two["li"].patch(f"/api/spaces/{two['sid']}/participants/{two['bid']}", json={"policy": {"dispatch_mode": "discuss_only"}}))
    assert "discussion-only" in ask(anon, two, "discuss")["error"]
    ok(two["li"].patch(f"/api/spaces/{two['sid']}/participants/{two['bid']}", json={"policy": {"dispatch_mode": "open"}}))
    for n in range(MAX_UNANSWERED):
        assert ask(anon, two, f"many-{n}")["saved"]
    assert "limit" in ask(anon, two, "too-many")["error"]
    # Personal workspaces assign with create_work_item instead.
    cid = new_conversation(client, "个人")["id"]
    lone = make_token(client, "个人执行", [cid], permissions=PERMS)
    assert "shared spaces" in tool(anon, lone, "request_work", conversation_id=cid, to="x", title="t",
                                   instructions="i", idempotency_key="request-lone")["error"]
