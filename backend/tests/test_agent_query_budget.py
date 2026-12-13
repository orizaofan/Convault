from contextlib import contextmanager
from types import SimpleNamespace

from sqlalchemy import event

from app.db import TenantCtx, get_engine
from app.services.agent_access import bindings
from .conftest import make_token, new_conversation
from .test_external_members import _account
from .test_organizations import ok


@contextmanager
def select_budget(limit):
    """Include request authentication. Allow fixed overhead, catch per-agent reads."""
    engine = get_engine()
    queries = 0

    def count(conn, cursor, statement, parameters, context, executemany):
        nonlocal queries
        if statement.lstrip().upper().startswith("SELECT"):
            queries += 1

    event.listen(engine, "before_cursor_execute", count)
    try:
        yield
    finally:
        event.remove(engine, "before_cursor_execute", count)
    assert 0 < queries <= limit


def test_private_room_query_budget_for_six_agents(app, client, settings):
    guest = _account(app, settings, "guest_budget")
    group = ok(client.post("/api/spaces", json={"name": "Helpers", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    cid = new_conversation(client, "Source")["id"]
    aids = []
    for i in range(6):
        bot = make_token(client, f"Helper {i}", [cid], permissions=["read", "execute_work"])
        aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]
        ok(client.post(base + "/participants", json={"agent_id": aid}), 201)
        aids.append(aid)
    with select_budget(16):
        invite = ok(client.post(base + "/invites", json={"role": "external", "offer_my_agents": True}), 201)
    sid = ok(guest.post(f"/api/space-invites/{invite['secret']}/accept"))["space"]["id"]
    room = f"/api/spaces/{sid}"
    with select_budget(16):
        offered = ok(guest.get(room + "/external-agents"))["items"]
    assert {o["agent_id"] for o in offered} == set(aids)
    with select_budget(20):
        ok(guest.post(room + "/external-agents/" + offered[-1]["agent_id"]), 201)
    for o in offered[:-1]:
        ok(guest.post(room + "/external-agents/" + o["agent_id"]), 201)
    with select_budget(16):
        rows = ok(guest.get(room + "/participants"))["items"]
    assert {r["agent_id"] for r in rows} == set(aids)
    assert not any(r["has_webhook"] for r in rows)
    principal = SimpleNamespace(kind="token", token_id=bot["id"])
    ctx = TenantCtx(1, "u_1")
    assert {b["space_id"] for b in bindings(principal, ctx)} == {group, sid}
    assert [b["space_id"] for b in bindings(principal, ctx, space_id=sid)] == [sid]
    ok(client.delete(f"/api/tokens/{bot['id']}"))
    assert not bindings(principal, ctx, space_id=sid)
    after = ok(guest.get(room + "/participants"))
    assert {r["agent_id"] for r in after["items"]} == set(aids[:-1])
    assert [r["agent_id"] for r in after["unavailable"]] == [aids[-1]]
