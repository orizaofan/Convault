"""tools/list shows a token only the tools its permissions allow (2026-11-11); calls are refused regardless."""

from __future__ import annotations

from app.mcp_server import CORE_TOOLS, STEWARD_TOOLS, TOOL_PERMISSIONS

from .conftest import make_token, new_conversation
from .test_recorder import RECORDER, tool
from .test_security import LIST, mcp_post
from .test_mcp_workspace import live  # noqa: F401  (fixture)
from .test_work import EXECUTOR, INTAKE


def listed(c, tok) -> set[str]:
    r = mcp_post(c, LIST, tok["token"])
    assert r.status_code == 200, r.text
    return {t["name"] for t in r.json()["result"]["tools"]}


def test_each_token_sees_what_it_may_use(client, anon):
    cid = new_conversation(client, "工具列表")["id"]
    reader = make_token(client, "只读", [cid])
    legacy = make_token(client, "旧版")
    recorder = make_token(client, "记录员", [], permissions=RECORDER)
    intake = make_token(client, "接收端", [], permissions=INTAKE)
    executor = make_token(client, "执行端", [], permissions=EXECUTOR)
    everything = listed(anon, make_token(client, "全部", [], permissions=[*INTAKE, "execute_work", "organize"]))
    assert set(TOOL_PERMISSIONS) - STEWARD_TOOLS - {"request_work"} <= everything  # every name in the map is a real tool
    attention = {"list_conversation_agents", "list_agent_inbox", "acknowledge_agent_inbox", "follow_conversation"}
    assert all(TOOL_PERMISSIONS[name] == {"read"} for name in attention)
    read_tools = (everything - set(TOOL_PERMISSIONS)) | attention
    assert "propose_agent_profile" not in everything
    assert {"list_conversations", "search_content", "get_messages", "get_attachment"} <= read_tools
    for t in (reader, legacy):
        assert listed(anon, t) == read_tools  # no write tool for a read-only token
    rec = listed(anon, recorder)
    assert {"create_conversation", "append_message", "begin_attachment_upload", "start_file_transfer"} <= rec
    assert not rec & {"create_work_item", "claim_work_item", "organize_conversations", "claim_steward_run"}
    assert "create_work_item" in listed(anon, intake) and "claim_work_item" not in listed(anon, intake)
    ex = listed(anon, executor)
    assert {"claim_work_item", "submit_work_result", "append_message"} <= ex
    assert not ex & STEWARD_TOOLS  # until it is made the Steward's executor
    assert "create_conversation" not in ex and "create_work_item" not in ex
    # Hidden is not the only guard: a call is still refused.
    assert "permission" in tool(anon, reader, "append_message", conversation_id=cid, text="x", idempotency_key="tl-key-0001")["error"]


def test_permission_change_shows_on_the_next_list(client, anon):
    cid = new_conversation(client, "改权限")["id"]
    t = make_token(client, "会改的令牌", [cid])
    assert "append_message" not in listed(anon, t)
    r = client.put(f"/api/tokens/{t['id']}/permissions", json={"permissions": ["read", "export", "append_messages"],
                                                              "base_permissions": ["read", "export"]})
    assert r.status_code == 200, r.text
    assert "append_message" in listed(anon, t)


def test_open_session_follows_permission_changes(live):
    """One MCP session (the official SDK client): tools/list follows permissions added and removed while
    it stays open, and a direct call is refused by the server whatever the client last listed."""
    from .test_mcp_workspace import mcp_call

    web = live["web"]
    cid = new_conversation(web, "会话里改权限")["id"]
    tok = make_token(web, "会话中的令牌", [cid])

    def put(perms, base):
        r = web.put(f"/api/tokens/{tok['id']}/permissions", json={"permissions": perms, "base_permissions": base})
        assert r.status_code == 200, r.text

    async def steps(client):
        names = lambda res: {t.name for t in res.tools}  # noqa: E731
        first = names(await client.list_tools())
        put(["read", "export", "append_messages"], ["read", "export"])
        added = names(await client.list_tools())
        ok = await client.call_tool("append_message", {"conversation_id": cid, "text": "加了权限之后", "idempotency_key": "tl-sess-0001"})
        put(["read", "export"], ["read", "export", "append_messages"])
        removed = names(await client.list_tools())
        # A client that cached the earlier list still cannot use the tool: the server checks every call.
        refused = await client.call_tool("append_message", {"conversation_id": cid, "text": "去掉权限之后", "idempotency_key": "tl-sess-0002"})
        return first, added, ok, removed, refused

    first, added, ok, removed, refused = mcp_call(live["url"], tok["token"], steps)
    assert "append_message" not in first and "append_message" in added and "append_message" not in removed
    assert not ok.is_error
    assert refused.is_error and "permission" in " ".join(getattr(c, "text", "") for c in refused.content)
    texts = [m["text"] for m in web.get(f"/api/conversations/{cid}/messages").json()["items"]]
    assert texts == ["加了权限之后"]
