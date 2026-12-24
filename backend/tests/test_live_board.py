from contextlib import contextmanager

import pytest
from starlette.websockets import WebSocketDisconnect

from .conftest import new_conversation, provision_user, login


@contextmanager
def join(client, cid, *, uid=1, sid=None, after=0, origin="http://testserver"):
    url = f"/api/conversations/{cid}/board/live"
    if sid is not None:
        url += f"?space_id={sid}"
    with client.websocket_connect(url, headers={"origin": origin}) as ws:
        ws.send_json({"csrf": client.cookies["cv_csrf"], "user": uid, "after": after})
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        assert ws.receive_json()["type"] == "people"
        yield ws, ready


def draw(key, id="box", base=None, remove=False):
    value = dict(type="rectangle", id=id, x=2, y=4, width=98, height=27, angle=0)
    return {"id": key, "changes": [dict(id=id, base=base, value=None if remove else value)]}


def submit(ws, *ops):
    ws.send_json({"type": "commit", "ops": list(ops)})
    return ws.receive_json()


def test_commit_visibility_replay_and_conflicts(client):
    cid = new_conversation(client, "画板")["id"]
    with join(client, cid) as (a, ready):
        assert ready["changes"] == []
        with join(client, cid) as (b, _):
            assert len(a.receive_json()["people"]) == 2
            a.send_json(dict(type="preview", point=[4, 9], down=True))
            assert b.receive_json()["point"] == [4, 9]
            ack = submit(a, draw("op1"))
            assert ack["receipts"] == [dict(id="op1", seq=1)]
            assert b.receive_json()["changes"] == ack["changes"]
            assert submit(b, draw("delete", base="op1", remove=True))["receipts"][0]["seq"] == 2
            assert a.receive_json()["changes"][0]["value"] is None
            ack = submit(a, draw("stale", base="op1"), draw("other", "arrow"))
            assert ack["receipts"] == [dict(id="stale", seq=None), dict(id="other", seq=3)]
            assert b.receive_json()["changes"] == ack["changes"]
    with join(client, cid, after=1) as (ws, ready):
        assert [(c["id"], c["rev"]) for c in ready["changes"]] == [("box", "delete"), ("arrow", "other")]
        assert submit(ws, draw("op1")) == dict(type="ack", receipts=[dict(id="op1", seq=1)], changes=[])
        invalid = draw("no-files")
        invalid["changes"][0]["value"]["type"] = "image"
        assert submit(ws, invalid)["type"] == "invalid"
    with join(client, new_conversation(client, "另一白板")["id"]) as (_, ready):
        assert ready["changes"] == []


def test_cursor_followed_by_outline_in_one_burst(client):
    cid = new_conversation(client, "快速落笔")["id"]
    with join(client, cid) as (a, _), join(client, cid) as (b, _):
        assert len(a.receive_json()["people"]) == 2
        path = [[1, 2], [7, 8]]
        a.send_json(dict(type="preview", point=[1, 2], down=False, path=[]))
        a.send_json(dict(type="preview", point=[7, 8], down=True, path=path))
        assert submit(a, draw("stroke"))["type"] == "ack"
        assert b.receive_json()["path"] == []
        assert b.receive_json().get("path") == path
        assert b.receive_json()["type"] == "changes"


def test_board_access(client, anon, settings):
    sid = client.post("/api/spaces", json={"name": "设计"}).json()["id"]
    headers = {"X-Convault-Space": str(sid)}
    cid = client.post("/api/conversations", headers=headers, json={"title": "图"}).json()["id"]
    user = provision_user(settings.database_url, "reviewer", "member-pass-1234")
    member = login(anon, password="member-pass-1234", username="reviewer")
    for kwargs in [{}, {"sid": sid, "origin": "https://example.org"}, {"sid": sid, "uid": 99}]:
        with pytest.raises(WebSocketDisconnect):
            with join(client, cid, **kwargs):
                pytest.fail("unexpected access")
    members = f"/api/spaces/{sid}/members"
    client.post(members, json={"username": "reviewer", "role": "member"}).raise_for_status()
    with join(member, cid, uid=user["id"], sid=sid) as (ws, ready):
        assert ready["writable"]
        assert submit(ws, draw("a"))["type"] == "ack"
        client.patch(f"{members}/{user['id']}", json={"role": "viewer"}).raise_for_status()
        assert submit(ws, draw("b", "other"))["writable"] is False
        client.delete(f"{members}/{user['id']}").raise_for_status()
        with pytest.raises(WebSocketDisconnect) as err:
            ws.receive_json()
        assert err.value.code == 4403
    client.patch(f"/api/conversations/{cid}", headers=headers, json={"archived": True}).raise_for_status()
    with join(client, cid, sid=sid) as (_, ready):
        assert not ready["writable"]
        assert len(ready["changes"]) == 1
