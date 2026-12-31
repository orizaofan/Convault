from .conftest import new_conversation, send
from .test_recorder import recorder, tool


def test_avatar_members_ignore_grants_and_deduplicate_speakers(client, anon):
    one = new_conversation(client, "One")["id"]
    two = new_conversation(client, "Two")["id"]
    agent = recorder(client, [one, two])
    for i in range(2):
        assert tool(anon, agent, "append_message", conversation_id=one, text="Notes",
                    idempotency_key=f"avatar-note-{i}")["saved"]
    send(client, one, "Thanks")
    send(client, two, "Just me")
    rows = {c["id"]: c for c in client.get("/api/conversations").json()["items"]}
    assert rows[one]["avatar_token_ids"] == [agent["id"]]
    assert "avatar_token_ids" not in rows[two]
    assert client.get(f"/api/conversations/{one}").json()["avatar_token_ids"] == [agent["id"]]
    headers = {"Authorization": "Bearer " + agent["token"]}
    assert all("avatar_token_ids" not in c for c in anon.get("/api/conversations", headers=headers).json()["items"])
