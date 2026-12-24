"""The whiteboard view is a projection of the conversation, including older pages."""

from .conftest import login, new_conversation, provision_user, send


def test_shared_board_history(client, anon):
    cid = new_conversation(client, "流程评审")["id"]
    other = new_conversation(client, "另一会话")["id"]
    url = "https://excalidraw.com/#room=example,sample"
    card = f'[旧图]({url} "Excalidraw")'
    first = send(client, cid, card)
    send(client, cid, url)
    send(client, cid, f"[普通链接]({url})")
    send(client, other, card)
    snapshot = '[新版](https://excalidraw.com/#json=example,sample "Excalidraw")'
    last = send(client, cid, snapshot)
    path = f"/api/conversations/{cid}/boards"
    assert anon.get(path).status_code == 401
    assert client.get(path, params={"limit": 1}).json() == {
        "items": [{"seq": last["seq"], "text": snapshot}], "has_more": True,
    }
    older = {"items": [{"seq": first["seq"], "text": card}], "has_more": False}
    assert client.get(path, params={"before_seq": last["seq"]}).json() == older
    client.delete(f"/api/messages/{last['id']}").raise_for_status()
    assert client.get(path).json() == older


def test_space_members_open_the_same_board(client, anon, settings):
    user = provision_user(settings.database_url, "boardreader", "member-pass-1234")
    member = login(anon, password="member-pass-1234", username="boardreader")
    sid = client.post("/api/spaces", json={"name": "设计组"}).json()["id"]
    space = {"X-Convault-Space": str(sid)}
    cid = client.post("/api/conversations", headers=space, json={"title": "共享图"}).json()["id"]
    conv = f"/api/conversations/{cid}"
    card = '[共享图](https://excalidraw.com/#room=example,sample "Excalidraw")'
    client.post(conv + "/messages", headers=space, json={"text": card}).raise_for_status()
    path = conv + "/boards"
    assert client.get(path).status_code == 404
    members = f"/api/spaces/{sid}/members"
    client.post(members, json={"username": "boardreader", "role": "member"}).raise_for_status()
    assert member.get(path, headers=space).json()["items"] == [{"seq": 1, "text": card}]
    client.delete(f"{members}/{user['id']}").raise_for_status()
    assert member.get(path, headers=space).status_code == 401
