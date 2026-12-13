"""Upload capabilities and multi-file transfers: the sender of the bytes never holds the MCP token.

The restricted-client case: an MCP client (the token stays in its connector) gets transfer
instructions; a separate HTTP sender with only the file bytes and the returned capability sends them.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess
import sys
from pathlib import Path

from app import clock as clock_mod
from app.db import session_scope
from app.models import Attachment, Message

from .conftest import make_token, new_conversation
from .test_mcp_workspace import live  # noqa: F401  (fixture)
from .test_recorder import RECORDER, tool

KIB = 1024
HELPER = Path(__file__).resolve().parents[2] / "agent" / "convault_workspace.py"


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def cap_headers(auth: str, **extra) -> dict:
    return {"Authorization": auth, "Content-Type": "application/octet-stream", "User-Agent": "convault-agent/1", **extra}


def put_chunk(c, auth: str, uid: str, offset: int, data: bytes, **extra):
    return c.put(f"/api/upload-sessions/{uid}/chunks/{offset}", content=data, headers=cap_headers(auth, **extra))


def send_all(c, auth: str, uid: str, data: bytes, chunk: int, start: int = 0) -> int:
    off = start
    while off < len(data):
        r = put_chunk(c, auth, uid, off, data[off:off + chunk])
        assert r.status_code == 200, r.text
        off = r.json()["received_bytes"]
    return off


def writer(client, convs, name="bot"):
    return make_token(client, name, [c["id"] for c in convs], permissions=RECORDER)


def begin(anon, tok, conv, name, data, key):
    b = tool(anon, tok, "begin_attachment_upload", conversation_id=conv["id"], filename=name, size_bytes=len(data),
             sha256=sha(data), idempotency_key=key)
    assert "error" not in b, b
    return b, b["upload"]["headers"]["Authorization"]


# ------------------------------------------------------------ single upload


def test_sender_without_token_uploads_multi_chunk_and_resumes(client, anon, settings):
    settings.upload_max_chunk_bytes = 64 * KIB
    conv = new_conversation(client, "转存")
    tok = writer(client, [conv])
    data = os.urandom(200 * KIB + 123)  # four chunks
    b, auth = begin(anon, tok, conv, "长视频.mp4", data, "cap-key-0001")
    assert b["stage"] == "session_created" and b["upload"]["capability"]["value"] not in json.dumps(
        {k: v for k, v in b["upload"].items() if k not in ("headers", "capability")})
    assert tok["token"] not in json.dumps(b)
    # The sender has only the capability: no token, no cookie.
    assert put_chunk(anon, auth, b["upload_id"], 0, b"x" * (64 * KIB + 1)).status_code == 400  # over the chunk limit
    r = put_chunk(anon, auth, b["upload_id"], 0, data[:64 * KIB])
    assert r.status_code == 200 and r.json()["received_bytes"] == 64 * KIB
    # Interrupted: the client lost track; the server's confirmed offset is the truth.
    r = put_chunk(anon, auth, b["upload_id"], 0, data[:64 * KIB])
    assert r.status_code == 409 and r.json()["received_bytes"] == 64 * KIB
    got = anon.get(f"/api/upload-sessions/{b['upload_id']}", headers=cap_headers(auth)).json()
    assert got["received_bytes"] == 64 * KIB and got["stage"] == "session_created" and "capability" not in got["upload"]
    assert send_all(anon, auth, b["upload_id"], data, 64 * KIB, start=got["received_bytes"]) == len(data)
    st = anon.get(f"/api/upload-sessions/{b['upload_id']}", headers=cap_headers(auth)).json()
    assert st["stage"] == "bytes_received" and not st["file_stored"]
    # Bytes received is not stored, and stored is not attached.
    done = tool(anon, tok, "complete_attachment_upload", upload_id=b["upload_id"])
    assert done["stage"] == "verified" and done["file_stored"] and not done["attached"] and "NOT yet" in done["next_step"]
    again = tool(anon, tok, "complete_attachment_upload", upload_id=b["upload_id"])  # lost response: repeat
    assert again["attachment_id"] == done["attachment_id"]
    m = tool(anon, tok, "append_message", conversation_id=conv["id"], text="原件", attachment_upload_ids=[b["upload_id"]],
             idempotency_key="cap-msg-0001")
    m2 = tool(anon, tok, "append_message", conversation_id=conv["id"], text="原件", attachment_upload_ids=[b["upload_id"]],
              idempotency_key="cap-msg-0001")
    assert m["message_id"] == m2["message_id"] and m["attachments"][0]["sha256"] == sha(data)
    assert tool(anon, tok, "get_attachment_upload", upload_id=b["upload_id"])["stage"] == "attached"
    # The capability stopped working once the file was verified.
    assert anon.get(f"/api/upload-sessions/{b['upload_id']}", headers=cap_headers(auth)).status_code == 401
    # Downloaded through the supported flow, the bytes match.
    a = tool(anon, tok, "get_attachment", attachment_id=m["attachments"][0]["attachment_id"])
    path = a["download"]["url"].split("testserver", 1)[1]
    assert sha(anon.get(path).content) == sha(data)
    with session_scope() as db:
        assert db.query(Attachment).filter_by(conversation_id=conv["id"]).count() == 1


def test_capability_expiry_renewal_and_refusals(client, anon, settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    conv, other = new_conversation(client, "甲"), new_conversation(client, "乙")
    tok = writer(client, [conv, other])
    data = os.urandom(10 * KIB)
    b, auth = begin(anon, tok, conv, "a.bin", data, "cap-key-0002")
    uid = b["upload_id"]
    assert put_chunk(anon, auth, uid, 0, data[:4 * KIB]).status_code == 200
    # Expired: refused with an explanation; the confirmed bytes stay.
    fake.advance(seconds=settings.upload_capability_ttl_seconds + 1)
    r = put_chunk(anon, auth, uid, 4 * KIB, data[4 * KIB:])
    assert r.status_code == 401 and "renew_upload_capability" in r.json()["detail"]
    new = tool(anon, tok, "renew_upload_capability", upload_id=uid)
    auth2 = new["upload"]["headers"]["Authorization"]
    assert auth2 != auth and new["received_bytes"] == 4 * KIB
    # A renewal replaces the previous capability even before it expires.
    newer = tool(anon, tok, "renew_upload_capability", upload_id=uid)["upload"]["headers"]["Authorization"]
    assert put_chunk(anon, auth2, uid, 4 * KIB, data[4 * KIB:]).status_code == 401
    auth2 = newer
    # Not valid for another upload, conversation or anything else.
    b2, auth_b2 = begin(anon, tok, other, "b.bin", b"other", "cap-key-0003")
    assert put_chunk(anon, auth2, b2["upload_id"], 0, b"other").status_code == 401
    assert anon.get(f"/api/upload-sessions/{b2['upload_id']}", headers=cap_headers(auth2)).status_code == 401
    for m, path in (("POST", f"/api/upload-sessions/{uid}/complete"), ("DELETE", f"/api/upload-sessions/{uid}"),
                    ("PUT", f"/api/agent-uploads/{uid}"), ("GET", f"/api/conversations/{conv['id']}"),
                    ("GET", "/api/conversations"), ("GET", f"/dl/{auth2.split()[1]}")):
        assert anon.request(m, path, headers=cap_headers(auth2)).status_code == 401, (m, path)
    mcp = anon.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                    headers={"Authorization": auth2, "Accept": "application/json, text/event-stream"})
    assert mcp.status_code == 401
    assert put_chunk(anon, "Bearer cvu_" + "A" * 43, uid, 4 * KIB, data[4 * KIB:]).status_code == 401  # invalid
    # Size and checksum checks still apply.
    assert put_chunk(anon, auth2, uid, 4 * KIB, data[4 * KIB:] + b"!").status_code == 400  # beyond declared size
    assert put_chunk(anon, auth2, uid, 4 * KIB, data[4 * KIB:], **{"X-Chunk-SHA256": "0" * 64}).status_code == 400
    assert send_all(anon, auth2, uid, data, 8 * KIB, start=4 * KIB) == len(data)
    assert tool(anon, tok, "complete_attachment_upload", upload_id=uid)["sha256"] == sha(data)
    # A wrong declared checksum is refused at verification, and the bytes are discarded.
    b3, auth3 = begin(anon, tok, conv, "c.bin", b"abc", "cap-key-0004")
    tool(anon, tok, "cancel_attachment_upload", upload_id=b3["upload_id"])
    assert put_chunk(anon, auth3, b3["upload_id"], 0, b"abc").status_code == 401  # cancelled
    bad = tool(anon, tok, "begin_attachment_upload", conversation_id=conv["id"], filename="d.bin", size_bytes=3,
               sha256=sha(b"xyz"), idempotency_key="cap-key-0005")
    assert put_chunk(anon, bad["upload"]["headers"]["Authorization"], bad["upload_id"], 0, b"abc").status_code == 200
    assert "verification failed" in tool(anon, tok, "complete_attachment_upload", upload_id=bad["upload_id"])["error"]
    # A lost begin response: the replay issues a fresh capability and the old one stops.
    rb, rauth = begin(anon, tok, conv, "e.bin", b"eee", "cap-key-0006")
    rb2, rauth2 = begin(anon, tok, conv, "e.bin", b"eee", "cap-key-0006")
    assert rb2["upload_id"] == rb["upload_id"] and rauth2 != rauth
    assert put_chunk(anon, rauth, rb["upload_id"], 0, b"eee").status_code == 401
    # Scope removed, permission removed, token revoked: each stops the capability at the next request.
    sc, sauth = begin(anon, tok, other, "f.bin", b"ffff", "cap-key-0007")
    assert client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": [conv["id"]]}).status_code == 200
    assert put_chunk(anon, sauth, sc["upload_id"], 0, b"ffff").status_code in (401, 404)
    pc, pauth = begin(anon, tok, conv, "g.bin", b"gg", "cap-key-0008")
    assert client.put(f"/api/tokens/{tok['id']}/permissions",
                      json={"permissions": ["read", "append_messages"], "base_permissions": RECORDER}).status_code == 200
    assert put_chunk(anon, pauth, pc["upload_id"], 0, b"gg").status_code == 403
    assert client.put(f"/api/tokens/{tok['id']}/permissions",
                      json={"permissions": RECORDER, "base_permissions": ["read", "append_messages"]}).status_code == 200
    pc2, pauth2 = begin(anon, tok, conv, "h.bin", b"hh", "cap-key-0009")
    assert client.delete(f"/api/tokens/{tok['id']}").status_code in (200, 204)
    assert put_chunk(anon, pauth2, pc2["upload_id"], 0, b"hh").status_code == 401


def test_bearer_clients_unchanged_and_capability_never_in_messages(client, anon):
    conv = new_conversation(client, "旧客户端")
    tok = writer(client, [conv])
    b, auth = begin(anon, tok, conv, "x.txt", b"hello", "cap-key-0010")
    r = anon.put(f"/api/upload-sessions/{b['upload_id']}/chunks/0", content=b"hello",
                 headers={"Authorization": f"Bearer {tok['token']}", "Content-Type": "application/octet-stream"})
    assert r.status_code == 200
    assert tool(anon, tok, "complete_attachment_upload", upload_id=b["upload_id"])["file_stored"]
    leak = tool(anon, tok, "append_message", conversation_id=conv["id"], text=f"上传用 {auth}",
                idempotency_key="cap-msg-0002")
    assert "secret" in leak["error"]


# ------------------------------------------------------------- transfers


def items_for(files: dict[str, bytes], **extra) -> list[dict]:
    return [{"path": p, "size_bytes": len(d), "sha256": sha(d), **extra.get(p, {})} for p, d in files.items()]


def send_plan(anon, out: dict, files: dict[str, bytes], only: set[str] | None = None, chunk: int = 4 * KIB) -> None:
    for e in out["send"]:
        if only is None or e["path"] in only:
            send_all(anon, e["authorization"], e["upload_id"], files[e["path"]], chunk, start=e["received_bytes"])


def test_transfer_batch_resume_by_another_agent_and_honest_counts(client, anon, settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    settings.recorder_max_open_uploads = 3
    conv = new_conversation(client, "学学claude｜归档")
    same = b"print('same bytes')\n"
    files = {
        "/workspace/a/README.md": b"# a\n" * 100,
        "/workspace/b/README.md": b"# b\n" * 100,          # same filename, different path
        "/workspace/a/src/sprites.py": same,
        "/workspace/b/src/sprites.py": same,              # identical bytes, different path
        "/workspace/a/out/film.mp4": os.urandom(30 * KIB),
        "/workspace/a/gone.srt": b"1\n00:00:00,000 --> 00:00:01,000\nhi\n",
        "/workspace/a/test.mp3": b"ID3",
        "/workspace/a/unsure.wav": b"RIFF",
    }
    extra = {"/workspace/a/test.mp3": {"selected": False, "exclusion_reason": "临时试音"},
             "/workspace/a/unsure.wav": {"selected": None}}
    a = writer(client, [conv], "agent A")
    noreason = tool(anon, a, "start_file_transfer", conversation_id=conv["id"], label="归档",
                    items=[{"path": "x", "size_bytes": 1, "sha256": sha(b"x"), "selected": False}])
    assert "exclusion_reason" in noreason["error"]
    out = tool(anon, a, "start_file_transfer", conversation_id=conv["id"], label="归档", items=items_for(files, **extra))
    assert out["counts"]["selected"] == 6 and out["counts"]["excluded"] == 1 and out["counts"]["undecided"] == 1
    assert out["status"].startswith("Text saved. Files: 0 of 6 stored. Transfer incomplete.")
    assert len(out["send"]) == 3 and out["helper_plan"]["items"][0]["authorization"].startswith("Bearer cvu_")
    assert {i["path"] for i in out["items"] if i["state"] == "excluded"} == {"/workspace/a/test.mp3"}
    # A repeated start (lost response) does not duplicate anything.
    again = tool(anon, a, "start_file_transfer", conversation_id=conv["id"], label="归档", items=items_for(files, **extra))
    assert again["transfer_id"] == out["transfer_id"] and len(again["items"]) == 8
    assert {e["upload_id"] for e in again["send"]} == {e["upload_id"] for e in out["send"]}
    # A changed file under an already declared path is refused.
    changed = dict(files, **{"/workspace/a/README.md": b"changed"})
    assert "different size or SHA-256" in tool(anon, a, "start_file_transfer", conversation_id=conv["id"],
                                              label="归档", items=items_for(changed))["error"]
    # Agent A sends two of the three, part of the third, then is gone (its chat environment is lost).
    first = [e["path"] for e in again["send"]]
    send_plan(anon, again, files, only=set(first[:2]))
    part = again["send"][2]
    put_chunk(anon, part["authorization"], part["upload_id"], 0, files[part["path"]][:10])
    # Agent B (another token with access) finds the transfer from the conversation alone.
    b = writer(client, [conv], "agent B")
    found = tool(anon, b, "get_file_transfer", conversation_id=conv["id"])["transfers"][0]
    assert found["transfer_id"] == out["transfer_id"] and "items" not in found
    st = tool(anon, b, "continue_file_transfer", transfer_id=out["transfer_id"])
    assert "Files: 0 of 6" in st["status"]  # A's uploads are fresh: still A's, nothing is taken over yet
    assert {e["path"] for e in st["send"]}.isdisjoint(first)
    # B cannot read one source: reported, not stored; it sends the rest of its share.
    send_plan(anon, st, files, only={e["path"] for e in st["send"]} - {"/workspace/a/gone.srt"})
    st = tool(anon, b, "continue_file_transfer", transfer_id=out["transfer_id"],
              problems=[{"path": "/workspace/a/gone.srt", "status": "missing_source", "detail": "not found"}])
    assert st["counts"]["stored"] == 2 and st["counts"]["missing_source"] == 1
    # Ten idle minutes later B takes over A's uploads: verified ones are attached, the partial one
    # resumes from its confirmed offset with a new capability; A's capability no longer works.
    fake.advance(seconds=601)
    st = tool(anon, b, "continue_file_transfer", transfer_id=out["transfer_id"])
    assert st["counts"]["stored"] == 4, st["counts"]
    resumed = {e["upload_id"]: e for e in st["send"]}[part["upload_id"]]
    assert resumed["received_bytes"] == 10 and resumed["authorization"] != part["authorization"]
    assert put_chunk(anon, part["authorization"], part["upload_id"], 10, files[part["path"]][10:20]).status_code == 401
    send_plan(anon, st, files)
    st = tool(anon, b, "continue_file_transfer", transfer_id=out["transfer_id"])
    assert st["counts"]["stored"] == 5 and st["counts"]["missing_source"] == 1 and not st["complete"], st["counts"]
    assert "Files: 5 of 6 stored. Transfer incomplete." in st["status"]
    a = b
    # The original reappears: retried, sent, and the transfer completes.
    st = tool(anon, a, "continue_file_transfer", transfer_id=out["transfer_id"], retry_paths=["/workspace/a/gone.srt"])
    send_plan(anon, st, files)
    st = tool(anon, a, "continue_file_transfer", transfer_id=out["transfer_id"])
    assert st["complete"] and st["status"].startswith("Text saved. Files: 6 of 6 stored. Transfer complete.")
    assert "1 excluded" in st["status"] and "1 undecided" in st["status"]
    repeat = tool(anon, a, "continue_file_transfer", transfer_id=out["transfer_id"])  # lost response: nothing new
    assert repeat["send"] == [] and repeat["counts"] == st["counts"]
    # Every selected item is its own attachment with its own path, in this conversation; no duplicates.
    stored = {i["path"]: i for i in st["items"] if i["state"] == "attached"}
    assert len({i["attachment_id"] for i in stored.values()}) == 6
    with session_scope() as db:
        atts = db.query(Attachment).filter_by(conversation_id=conv["id"], status="bound").all()
        assert len(atts) == 6 and sorted(x.original_name for x in atts).count("README.md") == 2
        assert {x.sha256 for x in atts if x.original_name == "sprites.py"} == {sha(same)}
        texts = "\n".join(m.text for m in db.query(Message).filter_by(conversation_id=conv["id"]))
        assert "/workspace/b/src/sprites.py" in texts and "/workspace/a/src/sprites.py" in texts
        for p, i in stored.items():
            a_ = db.get(Attachment, i["attachment_id"])
            assert a_.sha256 == sha(files[p]) and a_.message_id == i["message_id"]
    # The web shows the same honest numbers.
    web = client.get(f"/api/conversations/{conv['id']}/transfers").json()["transfers"][0]
    assert web["counts"]["stored"] == 6 and web["complete"] and "items" not in web


def test_transfer_permissions_and_expired_session(client, anon, settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    conv, other = new_conversation(client, "甲"), new_conversation(client, "乙")
    tok = writer(client, [conv])
    files = {"one.bin": os.urandom(5 * KIB)}
    assert "not found" in tool(anon, tok, "start_file_transfer", conversation_id=other["id"], label="x",
                               items=items_for(files))["error"]
    ro = make_token(client, "ro", [conv["id"]], permissions=["read", "append_messages"])
    assert "upload_attachments" in tool(anon, ro, "start_file_transfer", conversation_id=conv["id"], label="x",
                                        items=items_for(files))["error"]
    out = tool(anon, tok, "start_file_transfer", conversation_id=conv["id"], label="x", items=items_for(files))
    e = out["send"][0]
    put_chunk(anon, e["authorization"], e["upload_id"], 0, files["one.bin"][:KIB])
    # Capability expired: continue issues a fresh one, progress kept.
    fake.advance(seconds=settings.upload_capability_ttl_seconds + 5)
    assert put_chunk(anon, e["authorization"], e["upload_id"], KIB, files["one.bin"][KIB:]).status_code == 401
    st = tool(anon, tok, "continue_file_transfer", transfer_id=out["transfer_id"])
    assert st["send"][0]["received_bytes"] == KIB and st["send"][0]["upload_id"] == e["upload_id"]
    # The whole session expired (a day later): the file is simply sent again in a new session.
    fake.advance(seconds=settings.upload_session_ttl_seconds + 5)
    st = tool(anon, tok, "continue_file_transfer", transfer_id=out["transfer_id"])
    assert st["send"][0]["upload_id"] != e["upload_id"] and st["send"][0]["received_bytes"] == 0
    send_plan(anon, st, files)
    assert tool(anon, tok, "continue_file_transfer", transfer_id=out["transfer_id"])["complete"]
    # Another conversation's token cannot see or continue it.
    stranger = writer(client, [other], "stranger")
    assert "not found" in tool(anon, stranger, "continue_file_transfer", transfer_id=out["transfer_id"])["error"]
    assert "not found" in tool(anon, stranger, "get_file_transfer", transfer_id=out["transfer_id"])["error"]


def test_helper_sends_without_token_and_logs_hold_no_secrets(live, tmp_path, caplog):  # noqa: F811
    web, url = live["web"], live["url"]
    live["settings"].upload_chunk_bytes = 16 * KIB
    caplog.set_level(logging.DEBUG)
    conv = new_conversation(web, "助手")
    tok = writer(web, [conv])
    root = tmp_path / "ws"
    (root / "a").mkdir(parents=True)
    (root / "b").mkdir()
    (root / "a" / "clip.mp4").write_bytes(os.urandom(70 * KIB))
    (root / "b" / "clip.mp4").write_bytes(b"short")
    env = {"PATH": os.environ.get("PATH", ""), "HOME": str(tmp_path)}  # no CONVAULT_TOKEN in the sender
    run = lambda *a: subprocess.run([sys.executable, "-I", str(HELPER), *a], capture_output=True, text=True,  # noqa: E731
                                    env=env, timeout=120)
    man = run("manifest", "--root", str(root), "a/clip.mp4", "b/clip.mp4", "a/missing.txt")
    assert man.returncode == 1 and "missing.txt" in man.stderr  # unreadable sources are reported, not guessed
    man = run("manifest", "--root", str(root), "a/clip.mp4", "b/clip.mp4")
    items = json.loads(man.stdout)
    items.append({"path": "a/missing.txt", "size_bytes": 3, "sha256": sha(b"abc")})

    from .test_mcp_workspace import mcp_call

    def call(name, **args):
        async def steps(c):
            r = await c.call_tool(name, args)
            assert not r.is_error, r.content
            return r.structured_content
        return mcp_call(url, tok["token"], steps)

    out = call("start_file_transfer", conversation_id=conv["id"], label="助手转存", items=items)
    plan = tmp_path / "plan.json"
    plan.write_text(json.dumps(out["helper_plan"]))
    plan.chmod(0o600)
    sent = run("send", "--plan", str(plan), "--root", str(root), "--state", str(tmp_path / "progress.json"))
    assert sent.returncode == 6, sent.stderr  # one source missing
    res = json.loads(sent.stdout)
    assert {r["path"]: r["outcome"] for r in res["results"]} == {
        "a/clip.mp4": "bytes_confirmed", "b/clip.mp4": "bytes_confirmed", "a/missing.txt": "missing_source"}
    st = call("continue_file_transfer", transfer_id=out["transfer_id"], problems=res["problems_for_continue"])
    assert st["counts"]["stored"] == 2 and st["counts"]["missing_source"] == 1 and not st["complete"]
    assert "Files: 2 of 3 stored. Transfer incomplete." in st["status"]
    # Secrets: none in the helper's output, its progress file, or the server's logs.
    blob = sent.stdout + sent.stderr + man.stdout + (tmp_path / "progress.json").read_text() + caplog.text
    assert "cvu_" not in blob and tok["token"] not in blob
