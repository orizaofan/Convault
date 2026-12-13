import base64
import hashlib
import json
import os
import time

import pytest
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from app.messaging.base import ConnectionContext
from app.messaging.feishu import FeishuAdapter


def envelope(data, age=0, key=b"key"):
    iv = os.urandom(16)
    enc = Cipher(algorithms.AES(hashlib.sha256(key).digest()), modes.CBC(iv)).encryptor()
    pad = padding.PKCS7(128).padder()
    encrypted = enc.update(pad.update(json.dumps(data).encode()) + pad.finalize()) + enc.finalize()
    body = json.dumps({"encrypt": base64.b64encode(iv + encrypted).decode()}).encode()
    ts = str(int(time.time()) - age)
    sig = hashlib.sha256(ts.encode() + b"nonce" + key + body).hexdigest()
    return {"x-lark-request-timestamp": ts, "x-lark-request-nonce": "nonce", "x-lark-signature": sig}, body


def test_feishu_isolated_group():
    fs = FeishuAdapter()
    ctx = ConnectionContext("id", "feishu", "app", dict(tenant_key="tenant", bot_open_id="bot", chat_id="group"),
                            dict(encrypt_key="key", verification_token="vt"))
    m = dict(chat_type="group", chat_id="group", message_type="text", message_id="m1",
             content=json.dumps({"text": "Hi"}), mentions=[{"id":{"open_id":"bot"}}], root_id="thread")
    h = dict(app_id="app", tenant_key="tenant", token="vt", event_type="im.message.receive_v1", event_id="e1")
    event = {"schema":"2.0", "header":h, "event":{"message":m,
             "sender":dict(sender_type="user",sender_id={"open_id":"user"},tenant_key="tenant")}}
    headers, raw = envelope(event)
    item, = fs.parse_webhook(ctx, headers, raw)
    assert item.text == "Hi" and item.sender.external_id == "user"
    assert item.provider_metadata == {"root_id":"thread"}
    assert fs.parse_webhook(ctx, *envelope(event))[0].dedupe_key() == item.dedupe_key()
    assert not fs.verify_webhook(ctx, headers, raw+b" ")
    assert not fs.verify_webhook(ctx, *envelope(event, 360))
    m["chat_id"] = "other"
    assert fs.parse_webhook(ctx, *envelope(event)) == []
    m.update(chat_id="group", mentions=[])
    assert fs.parse_webhook(ctx, *envelope(event)) == []
    h["tenant_key"] = "wrong"
    with pytest.raises(ValueError):
        fs.parse_webhook(ctx, *envelope(event))
    challenge = dict(type="url_verification",token="vt",challenge="ok")
    assert fs.challenge_response(ctx,"POST",{},*envelope(challenge))[0] == 200


def test_signed_event_to_convault(client, anon, monkeypatch):
    """Exercise the actual HTTP and database path with a synthetic, isolated binding."""
    from app.db import control_session
    from app.models import ImConnection
    monkeypatch.setattr(FeishuAdapter, "implementation_status", "working")
    monkeypatch.setenv("TEST_FS_KEY", "key")
    monkeypatch.setenv("TEST_FS_TOKEN", "vt")
    connection = client.post("/api/im/connections", json={
        "provider":"feishu", "external_account_id":"app", "display_name":"Pilot",
        "auto_create_conversations":False, "allowed_chat_ids":["group"],
        "secret_env":{"encrypt_key":"TEST_FS_KEY", "verification_token":"TEST_FS_TOKEN"},
    })
    assert connection.status_code == 201, connection.text
    iid = connection.json()["id"]
    with control_session() as db:
        c = db.get(ImConnection, iid)
        c.config = dict(c.config, tenant_key="tenant", chat_id="group", bot_open_id="bot")
    cid = client.post("/api/conversations", json={"title":"Pilot", "private":True}).json()["id"]
    binding = client.post(f"/api/im/connections/{iid}/bindings",
                          json={"external_chat_id":"group", "conversation_id":cid})
    assert binding.is_success, binding.text
    m = dict(chat_type="group", chat_id="group", message_type="text", message_id="om_1",
             content=json.dumps({"text":"@_user_1 飞书测试"}), mentions=[{"id":{"open_id":"bot"}}])
    data = {"schema":"2.0", "header":dict(app_id="app", tenant_key="tenant", token="vt",
            event_type="im.message.receive_v1", event_id="e1"), "event":{"message":m,
            "sender":dict(sender_type="user",sender_id={"open_id":"user"},tenant_key="tenant")}}
    def deliver():
        headers, body = envelope(data)
        return anon.post(f"/api/im/webhooks/{iid}", content=body, headers=headers)
    assert deliver().json()["results"][0]["status"] == "created"
    assert deliver().json()["results"][0]["status"] == "duplicate"
    m.update(chat_id="other",message_id="om_2")
    assert deliver().json()["results"] == []
    msg, = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    assert msg["text"] == "@_user_1 飞书测试"
    assert msg["source"]["provider"] == "feishu" and msg["source"]["external_message_id"] == "om_1"
    assert client.get(f"/api/conversations/{cid}/work-items").json()["items"] == []


def test_private_forward(client, anon):
    key, vt = "test-key"*4, "test-vt"*4
    r = client.post("/api/im/feishu", json=dict(app_id="cli_app", encrypt_key=key, verification_token=vt))
    assert r.status_code == 201 and key not in r.text and vt not in r.text
    iid = r.json()["id"]
    pair = f"/api/im/feishu/{iid}/pair"
    code = client.post(pair).json()["code"]
    def post(data):
        headers, raw = envelope(data,key=key.encode())
        r = anon.post("/api/im/webhooks/"+iid,headers=headers,content=raw)
        assert r.status_code == 200, r.text
        return r.json()
    assert post(dict(token=vt, type="url_verification",challenge="OK")) == {"challenge":"OK"}
    def unsigned(payload):
        return anon.post("/api/im/webhooks/"+iid,content=envelope(payload,key=key.encode())[1])
    assert unsigned(dict(token=vt,type="url_verification",challenge="OK")).json() == {"challenge":"OK"}
    assert anon.post("/api/im/webhooks/"+iid, json=dict(token=vt, type="url_verification", challenge="PLAIN")).json() == {"challenge":"PLAIN"}
    assert anon.post("/api/im/webhooks/"+iid, json=dict(token=vt, type="message")).status_code == 400
    assert unsigned(dict(token="bad",type="url_verification",challenge="OK")).status_code == 400
    assert unsigned(dict(token=vt,type="message")).status_code == 400
    def send(i, text, who="me", chat="p2p"):
        post({"schema":"2.0","header":dict(token=vt,app_id="cli_app",tenant_key="tenant",event_type="im.message.receive_v1"),
              "event":{"message":dict(chat_type=chat,chat_id="oc_test",message_type="text",message_id=str(i),
                                      content=json.dumps({"text":text}),create_time=str(i)),
                       "sender":dict(sender_type="user",sender_id={"open_id":who},tenant_key="tenant")}})
    send(1,code,chat="group")
    send(2,code)
    assert client.put(f'/api/im/feishu/{iid}/notifications', json={'enabled':True, 'app_secret':'pilot-app-secret-1234'}).status_code == 200
    send(3,"forward")
    send(3,"forward")
    from app.db import control_session
    from app.models import Job
    with control_session() as db:
        notices = list(db.query(Job).filter(Job.kind == 'feishu_private_notice'))
        assert len(notices) == 1 and notices[0].payload['kind'] == 'receipt'
    send(4,"unrelated",who="other")
    send(5,"/unbind")
    send(6,code)
    send(7,"after")
    inbox, = client.get("/api/conversations").json()["items"]
    assert inbox["private"]
    assert inbox["last_message"]["speaker"] == "admin"
    path = "/api/conversations/"+inbox["id"]
    msg, = client.get(path+"/messages").json()["items"]
    assert msg["text"]=="forward" and msg["source"]["provider"]=="feishu"
    assert msg["source"]["sender"]["display_name"] == "admin"
    assert not client.get(path+"/work-items").json()["items"]
    # Unbind preserved `notification_secret_present` so re-pairing does not lose App Secret
    conn_info = next(x for x in client.get("/api/im/connections").json()["items"] if x["id"] == iid)
    assert conn_info["feishu_private"] is True
    assert conn_info["notification_secret_present"] is True

    # Re-pair, delete the inbox conversation in web UI, and send a Feishu rich-text `post` message -> self-heals!
    code2 = client.post(pair).json()["code"]
    send(10, code2)
    old_cid = client.get("/api/im/connections").json()["items"][0]["private_inbox"]
    assert client.delete(f"/api/conversations/{old_cid}").status_code in (200, 204)
    post({
        "schema": "2.0",
        "header": dict(token=vt, app_id="cli_app", tenant_key="tenant", event_type="im.message.receive_v1"),
        "event": {
            "message": dict(
                chat_type="p2p",
                chat_id="oc_test",
                message_type="post",
                message_id="11",
                content=json.dumps({
                    "zh_cn": {
                        "title": "周报纪要",
                        "content": [[{"tag": "text", "text": "第一段 "}, {"tag": "a", "text": "详情", "href": "https://example.com"}]],
                    }
                }),
                create_time="11",
            ),
            "sender": dict(sender_type="user", sender_id={"open_id": "me"}, tenant_key="tenant"),
        },
    })
    new_cid = next(x for x in client.get("/api/im/connections").json()["items"] if x["id"] == iid)["private_inbox"]
    assert new_cid and new_cid != old_cid
    recreated_msg, = client.get(f"/api/conversations/{new_cid}/messages").json()["items"]
    assert recreated_msg["text"] == "周报纪要\n第一段 详情 (https://example.com)"
    assert recreated_msg["source"]["sender"]["display_name"] == "admin"
