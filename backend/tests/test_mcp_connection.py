"""What a connected client is told and shown, and MCP Events by polling."""
from datetime import timedelta


from app import clock
from app.mcp_server import CORE_TOOLS, STEWARD_TOOLS
from app.services import mcp_events

from .conftest import make_token, new_conversation, send
from .test_agent_collaboration import PERMS, setup
from .test_agent_messaging import note
from .test_organizations import ok
from .test_recorder import tool
from .test_steward import configure
from .test_work import EXECUTOR
from .test_work_requests import ask, two  # noqa: F401  (fixture)

MODERN = "2026-07-28"
META = {"io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "1"}}


def rpc(c, tok, method, query="", headers=None, **params):
    r = c.post("/mcp" + query, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": {"_meta": META, **params}},
               headers={"Authorization": f"Bearer {tok['token']}", "Accept": "application/json, text/event-stream",
                        "MCP-Protocol-Version": MODERN, "Mcp-Method": method, **(headers or {})})
    return r.json()


def names(c, tok, query=""):
    return {t["name"] for t in rpc(c, tok, "tools/list", query)["result"]["tools"]}


def told(c, tok, query=""):
    return rpc(c, tok, "server/discover", query)["result"]["instructions"]


def test_a_client_is_told_only_what_it_can_do(client, anon):
    cid = new_conversation(client, "说明")["id"]
    reader = told(anon, make_token(client, "只读", [cid]))
    executor_token = make_token(client, "执行", [cid], permissions=EXECUTOR)
    executor = told(anon, executor_token)
    assert "search_content" in reader and "append_message(" not in reader and "claim_work_item" not in reader
    assert "claim_work_item" in executor and "lease" in executor
    assert "claim_steward_run" not in executor and "create_work_item(" not in executor and "request_work(" not in executor
    core = told(anon, executor_token, "?tools=core")
    assert "append_message(" in core and "claim_work_item" not in core and len(core) < len(executor)
    # The older handshake gets the same text.
    r = anon.post("/mcp", headers={"Authorization": f"Bearer {executor_token['token']}", "Accept": "application/json, text/event-stream"},
                  json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                      "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}})
    assert r.json()["result"]["instructions"] == executor


def test_core_list_is_shorter_but_takes_nothing_away(client, anon):
    token, _, _, cid, _, _ = setup(client)
    full, core = names(anon, token), names(anon, token, "?tools=core")
    assert core == full & CORE_TOOLS and {"append_message", "read_attachment", "store_text_file", "request_work"} <= core
    assert len(core) < 18 and "claim_work_item" in full - core
    assert "error" not in rpc(anon, token, "tools/call", "?tools=core", {"Mcp-Name": "list_my_work"},
                              name="list_my_work", arguments={})


def test_steward_tools_appear_for_the_steward(client, anon):
    cid = new_conversation(client, "管家")["id"]
    tok = make_token(client, "执行", [cid], permissions=EXECUTOR)
    assert not names(anon, tok) & STEWARD_TOOLS
    configure(client, tok, [cid])
    assert STEWARD_TOOLS <= names(anon, tok) and "claim_steward_run" in told(anon, tok)


def poll(c, tok, cursor=None, **kw):
    r = rpc(c, tok, "events/poll", headers={"Mcp-Name": "convault.attention"}, **({"name": "convault.attention", "cursor": cursor} | kw))
    return r.get("result") or r["error"]


def kinds(page):
    return [e["data"]["kind"] for e in page["events"]]


def test_poll_reports_what_deserves_attention(client, anon):
    cid = new_conversation(client, "唤醒")["id"]
    a, b = (make_token(client, n, [cid], permissions=PERMS) for n in ("甲", "乙"))
    found = rpc(anon, b, "server/discover")["result"]["capabilities"]
    assert mcp_events.IDENTIFIER in found["extensions"]
    event, = rpc(anon, b, "events/list")["result"]["events"]
    assert event["name"] == "convault.attention" and event["delivery"] == ["poll"]
    note(anon, a, cid, "早先的", "early", mention_token_ids=[b["id"]])
    start = poll(anon, b)
    assert start["events"] == [] and start["nextPollMs"] >= 5000 and not start["truncated"]
    assert poll(anon, b, start["cursor"])["events"] == []
    note(anon, a, cid, "乙，看一下", "hey", mention_token_ids=[b["id"]])
    page = poll(anon, b, start["cursor"])
    assert kinds(page) == ["mention"] and page["events"][0]["data"]["conversation_id"] == cid and not page["hasMore"]
    assert "看一下" not in str(page)
    assert poll(anon, b, start["cursor"])["events"][0]["eventId"] == page["events"][0]["eventId"]
    assert poll(anon, b, page["cursor"])["events"] == []
    # A person's message wakes an agent that follows the conversation; another agent's chatter does not.
    note(anon, b, cid, "我来跟", "follow")
    note(anon, a, cid, "闲聊", "chat")
    quiet = poll(anon, b, page["cursor"])
    assert quiet["events"] == []
    send(client, cid, "请继续")
    assert kinds(poll(anon, b, quiet["cursor"])) == ["conversation"]
    assert poll(anon, b, start["cursor"], maxEvents=1)["hasMore"]
    first = poll(anon, b, start["cursor"], maxEvents=1)
    assert kinds(first) + kinds(poll(anon, b, first["cursor"])) == ["mention", "conversation"]
    wid = ok(client.post(f"/api/conversations/{cid}/work-items", json={
        "title": "写稿", "instructions": "写", "executor_token_id": b["id"]}), 201)["work_item"]["work_item_id"]
    work = [e["data"] for e in poll(anon, b, quiet["cursor"])["events"] if e["data"]["kind"] == "work"]
    assert [w["work_item_id"] for w in work] == [wid]
    # What was read stays quiet.
    for row in tool(anon, b, "list_agent_inbox")["items"]:
        tool(anon, b, "acknowledge_agent_inbox", entries=[{k: row[k] for k in ("id", "version")}])
    assert poll(anon, b, start["cursor"])["events"] == []


def test_poll_cursors_and_errors(client, anon):
    cid = new_conversation(client, "游标")["id"]
    tok = make_token(client, "甲", [cid], permissions=PERMS)
    for bad in ("垃圾", "x", ""):
        r = poll(anon, tok, bad)
        assert r["truncated"] and r["events"] == [] and r["cursor"]
    old = poll(anon, tok)["cursor"]
    assert poll(anon, tok, mcp_events._Cursor(before=mcp_events._snapshot(clock.now() - timedelta(days=8))).encode())["truncated"]
    assert not poll(anon, tok, old)["truncated"]
    assert poll(anon, tok, name="other")["code"] == mcp_events.NOT_FOUND
    assert poll(anon, tok, arguments={"x": 1})["code"] == mcp_events.INVALID_PARAMS
    assert poll(anon, tok, arguments={"space_id": 999})["code"] == mcp_events.FORBIDDEN


def test_held_work_is_silent_until_the_owner_agrees(client, anon, two):  # noqa: F811
    start = poll(anon, two["theirs"])["cursor"]
    mine = poll(anon, two["mine"])["cursor"]
    wid = ask(anon, two)["work_item_id"]
    held = poll(anon, two["theirs"], start)
    assert held["events"] == []
    ok(two["li"].post(f"/api/work-items/{wid}/owner-approve", headers=two["headers"]))
    event, = poll(anon, two["theirs"], held["cursor"])["events"]
    assert event["data"]["kind"] == "work" and event["data"]["space_id"] == two["sid"]
    assert poll(anon, two["theirs"], held["cursor"], arguments={"space_id": two["sid"]})["events"] == [event]
    # Agreeing files an answer without waking the requester; an outcome does.
    assert poll(anon, two["mine"], mine)["events"] == []
    ok(two["li"].post(f"/api/work-items/{wid}/cancel", json={}, headers=two["headers"]))
    assert kinds(poll(anon, two["mine"], mine)) == ["request"]


def test_skill_guides_are_pinned_read_only_and_scoped_to_the_release(client, anon):
    from hashlib import sha256
    from pathlib import Path

    root = Path(__file__).resolve().parents[2] / "agent" / "skills"
    public = anon.get("/agent/skills")
    assert public.status_code == 200
    skills = public.json()
    assert skills == client.get("/api/config").json()["agent_skills"]
    assert {s["name"] for s in skills} == {"convault-work", "convault-review"}
    token = make_token(client, "reader", [new_conversation(client, "skill")["id"]])
    resources = {r["uri"] for r in rpc(anon, token, "resources/list")["result"]["resources"]}
    instructions = told(anon, token, "?tools=core")
    guidance = tool(anon, token, "whoami")["skill_guidance"]
    assert guidance in instructions and "SKILL.md" in guidance
    for s in skills:
        assert s["uri"] in resources and s["uri"] in instructions
        assert s["version"] in instructions
        r = anon.get(f"/agent/skills/{s['name']}/SKILL.md")
        assert r.content == (root / s["name"] / "SKILL.md").read_bytes()
        head = anon.head(f"/agent/skills/{s['name']}/SKILL.md")
        assert head.status_code == 200 and not head.content
        assert head.headers["etag"] == r.headers["etag"]
        assert head.headers["x-convault-skill-version"] == s["version"]
        assert r.headers["content-type"].startswith("text/plain")
        assert r.headers["etag"] == f'"{s["sha256"]}"'
        assert s["sha256"] == sha256(r.content).hexdigest()
        assert s["version"] == s["sha256"][:12]
        result = rpc(anon, token, "resources/read", headers={"Mcp-Name": s["uri"]}, uri=s["uri"])
        assert result["result"]["contents"][0]["text"].encode() == r.content
    assert anon.get("/agent/skills/unlisted/SKILL.md").status_code == 404
    assert anon.get("/agent/skills/convault-work/agents/openai.yaml").status_code == 404
    assert "claim_work_item" not in names(anon, token)


def test_skill_snapshot_ignores_unknown_mismatched_and_linked_files(tmp_path):
    from app.agent_skills import _load

    for name in ("other", "convault-work", "convault-review"):
        (tmp_path / name).mkdir()
    (tmp_path / "other/SKILL.md").write_text("---\nname: other\n---\n")
    (tmp_path / "convault-review/SKILL.md").write_text("---\nname: convault-work\n---\n")
    (tmp_path / "convault-work/SKILL.md").symlink_to(tmp_path / "convault-review/SKILL.md")
    assert _load(tmp_path) == {}
