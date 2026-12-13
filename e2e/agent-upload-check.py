"""Recorder (agent) upload of a large file through MCP + chunked HTTP, verified by SHA-256.

Uses the official MCP Python SDK (run with backend/.venv/bin/python). Creates a temporary Recorder
token and a conversation through the web API, and revokes / deletes them at the end.

  BASE_URL=... ADMIN_PASSWORD=... [BIG_MB=175] [INTERRUPT=1] python agent-upload-check.py
INTERRUPT=1 (plain-HTTP isolated deployments only) drops a chunk mid-transfer and replays an already
acknowledged chunk, then resumes from get_attachment_upload's received_bytes.
"""

from __future__ import annotations

import hashlib
import http.cookiejar
import json
import os
import socket
import sys
import tempfile
import time
import urllib.request
import uuid
from urllib.parse import urlsplit

import anyio
import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

BASE = os.environ["BASE_URL"].rstrip("/")
MB = int(os.environ.get("BIG_MB", "175"))
INTERRUPT = os.environ.get("INTERRUPT") == "1"
CHUNK = 8 * 1024 * 1024
UA = {"User-Agent": "convault-agent-upload-check/1.0"}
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


def drop_mid_chunk(url: str, token: str, part: bytes) -> None:
    u = urlsplit(url)
    s = socket.create_connection((u.hostname, u.port or 80))
    head = (f"PUT {u.path} HTTP/1.1\r\nHost: {u.netloc}\r\nAuthorization: Bearer {token}\r\n"
            f"Content-Type: application/octet-stream\r\nContent-Length: {len(part)}\r\n\r\n")
    s.sendall(head.encode() + part[: len(part) // 3])
    s.close()


def main() -> int:
    req("POST", "/api/auth/login", {"username": "admin", "password": os.environ["ADMIN_PASSWORD"]})
    perms = ["read", "export", "create_conversations", "append_messages", "upload_attachments"]
    tok = req("POST", "/api/tokens", {"name": f"upload-check {uuid.uuid4().hex[:6]} (temporary)", "conversation_ids": [],
                                      "permissions": perms, "expires_in_days": 1})
    conv_id = None
    fd, path = tempfile.mkstemp(prefix="convault-agent-", suffix=".bin")
    try:
        h = hashlib.sha256()
        with os.fdopen(fd, "wb") as f:
            for _ in range(MB):
                b = os.urandom(1024 * 1024)
                h.update(b)
                f.write(b)
        size, sha = os.path.getsize(path), h.hexdigest()
        ok(f"temporary Recorder token and a disposable {MB} MB file (sha256 {sha[:16]}…)")

        async def run():
            nonlocal conv_id
            auth = {"Authorization": f"Bearer {tok['token']}", **UA}
            async with httpx2.AsyncClient(headers=auth, timeout=600) as hc:
                async with Client(streamable_http_client(BASE + "/mcp", http_client=hc)) as mcp:
                    async def call(name, args):  # noqa: ANN001, ANN202
                        res = await mcp.call_tool(name, args)
                        if res.is_error:
                            raise RuntimeError(f"{name}: {res.content[0].text}")
                        return res.structured_content

                    made = await call("create_conversation", {"title": f"智能体大文件上传 {time.strftime('%H:%M:%S')}",
                                                              "idempotency_key": str(uuid.uuid4())})
                    conv_id = made["conversation_id"]
                    b = await call("begin_attachment_upload", {
                        "conversation_id": conv_id, "filename": f"智能体-{MB}MB.bin", "size_bytes": size,
                        "sha256": sha, "idempotency_key": str(uuid.uuid4())})
                    up = b["upload"]
                    assert up["max_chunk_bytes"] < 100 * 1024 * 1024
                    requests, t0 = 0, time.time()
                    with open(path, "rb") as f:
                        offset = 0
                        while offset < size:
                            f.seek(offset)
                            part = f.read(CHUNK)
                            url = up["chunk_url"].format(offset=offset)
                            if INTERRUPT and requests == 5:
                                drop_mid_chunk(url, tok["token"], part)  # connection lost mid-chunk
                                requests += 1
                                for _ in range(100):
                                    p = await call("get_attachment_upload", {"upload_id": b["upload_id"]})
                                    if p["received_bytes"] == offset:
                                        break
                                    await anyio.sleep(0.1)
                                assert p["received_bytes"] == offset, p
                                ok(f"chunk at {offset} dropped mid-transfer; get_attachment_upload still reports received_bytes={offset}")
                                continue
                            if INTERRUPT and requests == 8:  # replay an acknowledged chunk (lost response)
                                f.seek(offset - CHUNK)
                                r = await hc.put(up["chunk_url"].format(offset=offset - CHUNK), content=f.read(CHUNK))
                                assert r.status_code == 409 and r.json()["received_bytes"] == offset, r.text
                                requests += 1
                                ok(f"replayed chunk answered 409 with received_bytes={offset}; continuing there")
                                continue
                            r = await hc.put(url, content=part, headers={"X-Chunk-SHA256": hashlib.sha256(part).hexdigest()})
                            requests += 1
                            if r.status_code != 200:
                                raise RuntimeError(f"chunk {offset}: HTTP {r.status_code} {r.text[:200]}")
                            offset = r.json()["received_bytes"]
                    ok(f"{requests} chunk requests of ≤ {CHUNK >> 20} MB in {time.time() - t0:.0f} s")
                    done = await call("complete_attachment_upload", {"upload_id": b["upload_id"]})
                    assert done["status"] == "ready" and done["sha256"] == sha and done["sha256_matches_declared"], done
                    note = await call("append_message", {"conversation_id": conv_id, "text": "智能体上传的大文件原件",
                                                         "attachment_upload_ids": [b["upload_id"]], "author_label": "检查脚本",
                                                         "idempotency_key": str(uuid.uuid4())})
                    att = note["attachments"][0]
                    assert att["sha256"] == sha and att["size_bytes"] == size
                    ok("complete_attachment_upload verified the whole file; append_message attached it")
                    got = hashlib.sha256()
                    n = 0
                    async with hc.stream("GET", f"{BASE}/api/attachments/{att['attachment_id']}/content") as r:
                        assert r.status_code == 200
                        async for data in r.aiter_bytes():
                            got.update(data)
                            n += len(data)
                    assert n == size and got.hexdigest() == sha, (n, got.hexdigest())
                    ok(f"downloaded {n >> 20} MB with the token: SHA-256 identical ({sha[:16]}…)")

        anyio.run(run)
        print(f"ALL {step} CHECKS PASSED")
        return 0
    finally:
        os.unlink(path)
        req("DELETE", f"/api/tokens/{tok['id']}")
        if conv_id:
            req("DELETE", f"/api/conversations/{conv_id}")
        print("cleanup: temporary token revoked, test conversation deleted, local file removed")


if __name__ == "__main__":
    sys.exit(main())
