"""Editing a token's permissions while its MCP session stays open (protocol test, scripted client).

  BASE_URL=... ADMIN_PASSWORD=... backend/.venv/bin/python e2e/token-permissions-check.py

A disposable Recorder token stores a note with a file, cannot manage tasks, is granted manage_work by
the web admin, and, in the SAME MCP session, creates a work item from the stored material; removing the
permission denies the next task call. Conversation limits and the assignment bound hold throughout.
Creates a temporary conversation and tokens; revokes and deletes them at the end.
"""

from __future__ import annotations

import hashlib
import http.cookiejar
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

import anyio
import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

BASE = os.environ["BASE_URL"].rstrip("/")
UA = {"User-Agent": "convault-token-permissions-check/1.0"}
RECORDER = ["read", "export", "create_conversations", "append_messages", "upload_attachments"]
step = 0


def ok(msg: str) -> None:
    global step
    step += 1
    print(f"✓ {step}. {msg}", flush=True)


cj = http.cookiejar.CookieJar()
web = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def req(method: str, path: str, body=None):  # noqa: ANN001
    h = {"Origin": BASE, **UA}
    c = next((x.value for x in cj if x.name in ("__Host-cv_csrf", "cv_csrf")), None)
    if c:
        h["X-CSRF-Token"] = c
    data = json.dumps(body).encode() if body is not None else None
    if data:
        h["Content-Type"] = "application/json"
    return json.loads(web.open(urllib.request.Request(BASE + path, data=data, method=method, headers=h)).read() or b"null")


def http(method: str, url: str, headers: dict[str, str], body: bytes | None = None) -> tuple[int, bytes]:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method=method, headers=headers), timeout=60) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def main() -> int:
    req("POST", "/api/auth/login", {"username": "admin", "password": os.environ["ADMIN_PASSWORD"]})
    tag = uuid.uuid4().hex[:6]
    toks, convs = [], []
    try:
        rec = req("POST", "/api/tokens", {"name": f"perm-check recorder {tag} (temporary)", "conversation_ids": [],
                                          "permissions": RECORDER, "expires_in_days": 1})
        toks.append(rec)
        ex = req("POST", "/api/tokens", {"name": f"perm-check executor {tag} (temporary)", "conversation_ids": [],
                                         "permissions": ["read", "append_messages", "upload_attachments", "execute_work"],
                                         "expires_in_days": 1})
        toks.append(ex)
        outside = req("POST", "/api/conversations", {"title": f"perm-check outside {tag}"})
        convs.append(outside["id"])
        bearer = {"Authorization": f"Bearer {rec['token']}"}

        def tok_row() -> dict:
            return next(t for t in req("GET", "/api/tokens")["items"] if t["id"] == rec["id"])

        def set_perms(perms: list[str]) -> dict:
            return req("PUT", f"/api/tokens/{rec['id']}/permissions",
                       {"permissions": perms, "base_permissions": tok_row()["permissions"]})

        async def run():
            async with httpx2.AsyncClient(headers={**bearer, **UA}, timeout=120) as hc:
                async with Client(streamable_http_client(BASE + "/mcp", http_client=hc)) as mcp:
                    async def call(name, args, *, error=False):  # noqa: ANN001, ANN202
                        res = await mcp.call_tool(name, args)
                        if error:
                            assert res.is_error, (name, res.structured_content)
                            return res.content[0].text
                        if res.is_error:
                            raise RuntimeError(f"{name}: {res.content[0].text}")
                        return res.structured_content

                    c = (await call("create_conversation", {"title": f"perm-check {tag}", "idempotency_key": str(uuid.uuid4())}))["conversation_id"]
                    convs.append(c)
                    data = b"saved once: " + os.urandom(16).hex().encode()
                    b = await call("begin_attachment_upload", {"conversation_id": c, "filename": "material.txt",
                                                               "size_bytes": len(data), "idempotency_key": str(uuid.uuid4())})
                    st, _ = http("PUT", b["upload"]["chunk_url"].format(offset=0), {**bearer, **b["upload"]["headers"]}, data)
                    assert st == 200
                    await call("complete_attachment_upload", {"upload_id": b["upload_id"]})
                    note = await call("append_message", {"conversation_id": c, "text": "material note",
                                                         "attachment_upload_ids": [b["upload_id"]], "idempotency_key": str(uuid.uuid4())})
                    args = {"conversation_id": c, "title": "resume handoff", "instructions": "work on the saved material",
                            "material_ids": [note["message_id"]], "executor": ex["id"]}
                    err = await call("create_work_item", {**args, "idempotency_key": str(uuid.uuid4())}, error=True)
                    assert "manage_work" in err
                    ok("the token recorded a note with a file, and was refused task management (manage_work missing)")

                    before = {k: tok_row()[k] for k in ("id", "prefix", "expires_at", "conversations", "created_at")}
                    r = set_perms([*RECORDER, "manage_work"])
                    assert r["added"] == ["manage_work"] and {k: r[k] for k in before} == before
                    ok("the web admin added manage_work: same id, prefix, expiry and conversation access")

                    w = await call("create_work_item", {**args, "idempotency_key": str(uuid.uuid4())})
                    att = next(m for m in w["materials"] if m["type"] == "attachment")
                    assert att["sha256"] == hashlib.sha256(data).hexdigest()
                    wid = w["work_item"]["work_item_id"]
                    ok("in the SAME open MCP session the token created the work item from the stored note and file "
                       "(no re-upload, SHA-256 identical)")

                    err = await call("create_work_item", {**args, "conversation_id": outside["id"], "material_ids": [],
                                                          "idempotency_key": str(uuid.uuid4())}, error=True)
                    assert "not found" in err
                    err = await call("get_conversation", {"conversation_id": outside["id"]}, error=True)
                    assert "not found" in err
                    ok("conversations outside its scope stay invisible after the change")

                    set_perms(["read", "manage_work"])
                    lim = await call("list_executors", {"conversation_id": c})
                    assert not next(e for e in lim["executors"] if e["token_id"] == ex["id"])["assignable_by_you"]
                    err = await call("continue_work_item", {"work_item_id": wid, "executor": ex["id"],
                                                            "idempotency_key": str(uuid.uuid4())}, error=True)
                    assert "cannot give it access" in err
                    ok("narrowed to read + manage_work, it may not hand the conversation to a writing executor")

                    set_perms(RECORDER)
                    err = await call("add_work_input", {"work_item_id": wid, "kind": "decision", "text": "x",
                                                        "idempotency_key": str(uuid.uuid4())}, error=True)
                    assert "manage_work" in err
                    ok("after manage_work was removed, the next task call in the same session was denied")

                    got = await call("get_attachment", {"attachment_id": att["attachment_id"]})
                    st, body = http("GET", got["download"]["url"], got["download"]["headers"])
                    assert st == 200 and hashlib.sha256(body).hexdigest() == att["sha256"]
                    assert (await call("append_message", {"conversation_id": c, "text": "still recording",
                                                          "idempotency_key": str(uuid.uuid4())}))["saved"]
                    ok("the stored file is still downloadable and recording still works, under the original scope")

        anyio.run(run)
        print(f"ALL {step} CHECKS PASSED")
        return 0
    finally:
        for t in toks:
            try:
                req("DELETE", f"/api/tokens/{t['id']}")
            except urllib.error.HTTPError:
                pass
        for c in convs:
            req("DELETE", f"/api/conversations/{c}")
        print("cleanup: temporary tokens revoked, test conversations deleted")


if __name__ == "__main__":
    sys.exit(main())
