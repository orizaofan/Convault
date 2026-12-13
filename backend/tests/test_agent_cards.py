from .test_agent_collaboration import setup, tool, ok


def test_owner_review(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    path = f"/api/agents/{aid}/card"
    peers = f"/api/spaces/{sid}/participants"
    def edit(action, version, **kwargs):
        return client.put(path, json=dict(action=action, version=version, **kwargs))

    def propose():
        return tool(anon, token, "propose_agent_profile", description="private draft", tags=["SQL"])

    from .test_tool_list import listed
    assert "propose_agent_profile" not in listed(anon, token)
    assert "error" in propose()
    ok(edit("request", 0))
    assert "propose_agent_profile" in listed(anon, token)
    assert propose()["published"] is False
    assert "error" in propose()
    assert "private draft" not in client.get(peers).text
    assert "private draft" in client.get("/api/agents").text
    assert edit("publish", 1, description="stale").status_code == 400
    assert edit("publish", 2, tags=["X"*21]).status_code == 400
    ok(edit("publish", 2, description="Data", tags=[" SQL ", "SQL"]))
    expected = {"description": "Data", "tags": ["SQL"]}
    assert ok(client.get(peers))["items"][0]["profile"] == expected
    assert ok(client.get(f"/api/conversations/{cid}/executors", headers=headers))["executors"][0]["profile"] == expected
    assert tool(anon, token, "list_conversation_agents", conversation_id=cid)["items"][0]["profile"] == expected
    ok(edit("withdraw", 3))
    assert not ok(client.get(peers))["items"][0]["profile"]
