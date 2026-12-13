"""Agent file transfer the way a bot writes it: MCP for the tool calls, Python's stdlib urllib for the bytes,
sending only what the MCP descriptors say (upload.headers / download.headers). Verified by SHA-256.

  BASE_URL=... ADMIN_PASSWORD=... backend/.venv/bin/python agent-transfer-check.py

Creates a temporary Recorder token (one conversation) and a disposable conversation through the web API and
removes both at the end; also checks that anonymous requests and a token scoped to another (disposable)
conversation are denied by Convault. Through the public (Cloudflare) hostname it also shows the control case: the same
request with urllib's default User-Agent gets 403 "error code: 1010" from the edge.
"""

from __future__ import annotations

import hashlib
import http.cookiejar
import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
import zipfile

import anyio
import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

BASE = os.environ["BASE_URL"].rstrip("/")
UA = {"User-Agent": "convault-agent-transfer-check/1.0"}  # web API setup only; transfers use the descriptors
DATA = "智能体文件传输检查 · transfer check\n".encode() * 3 + os.urandom(16).hex().encode()[:32]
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


def http(method: str, url: str, headers: dict[str, str], body: bytes | None = None) -> tuple[int, str, bytes]:
    """Plain urllib, no redirects followed silently: (status, content type, body)."""
    r = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return resp.status, resp.headers.get("Content-Type", ""), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", ""), e.read()


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def main() -> int:
    req("POST", "/api/auth/login", {"username": "admin", "password": os.environ["ADMIN_PASSWORD"]})
    original = sha(DATA)
    conv_id = other_id = tok = tok2 = None
    try:
        made = req("POST", "/api/conversations", {"title": f"文件传输检查 {time.strftime('%H:%M:%S')} (temporary)"})
        conv_id = made["id"]
        perms = ["read", "export", "create_conversations", "append_messages", "upload_attachments"]
        tok = req("POST", "/api/tokens", {"name": f"transfer-check {uuid.uuid4().hex[:6]} (temporary)",
                                          "conversation_ids": [conv_id], "permissions": perms, "expires_in_days": 1})
        bearer = {"Authorization": f"Bearer {tok['token']}"}
        other_id = req("POST", "/api/conversations", {"title": "文件传输检查 · 范围外 (temporary)"})["id"]
        tok2 = req("POST", "/api/tokens", {"name": f"transfer-check-other {uuid.uuid4().hex[:6]} (temporary)",
                                           "conversation_ids": [other_id], "permissions": ["read", "export"],
                                           "expires_in_days": 1})
        bearer2 = {"Authorization": f"Bearer {tok2['token']}"}
        ok(f"disposable conversation, a Recorder token limited to it, and {len(DATA)} original bytes "
           f"(sha256 {original[:16]}…)")

        async def run():
            async with httpx2.AsyncClient(headers={**bearer, **UA}, timeout=120) as hc:
                async with Client(streamable_http_client(BASE + "/mcp", http_client=hc)) as mcp:
                    async def call(name, args):  # noqa: ANN001, ANN202
                        res = await mcp.call_tool(name, args)
                        if res.is_error:
                            raise RuntimeError(f"{name}: {res.content[0].text}")
                        return res.structured_content

                    b = await call("begin_attachment_upload", {
                        "conversation_id": conv_id, "filename": "传输检查.txt", "size_bytes": len(DATA),
                        "sha256": original, "idempotency_key": str(uuid.uuid4())})
                    up = b["upload"]
                    url = up["chunk_url"].format(offset=up["next_offset"])
                    assert up["web_url"].endswith(f"/#/c/{conv_id}") and "1010" in up["if_403"]
                    if BASE.startswith("https://"):
                        st, ct, body = http("PUT", url, {**bearer, "Content-Type": "application/octet-stream"}, DATA)
                        assert st == 403 and ct.startswith("text/plain") and b"1010" in body, (st, ct, body[:80])
                        assert (await call("get_attachment_upload", {"upload_id": b["upload_id"]}))["received_bytes"] == 0
                        ok("control: urllib's default User-Agent gets 403 text/plain 'error code: 1010' at the edge; "
                           "0 bytes reached Convault")
                    st, ct, body = http("PUT", url, {**bearer, **up["headers"]} | {"X-Chunk-SHA256": sha(DATA)}, DATA)
                    assert st == 200 and json.loads(body)["received_bytes"] == len(DATA), (st, ct, body[:200])
                    ok(f"PUT the original bytes with upload.headers (User-Agent {up['headers']['User-Agent']}): 200")
                    done = await call("complete_attachment_upload", {"upload_id": b["upload_id"]})
                    assert done["file_stored"] and done["sha256"] == original and done["sha256_matches_declared"], done
                    ok("complete_attachment_upload: file_stored, SHA-256 matches the declared one")
                    note = await call("append_message", {
                        "conversation_id": conv_id, "text": "传输检查附件", "author_label": "检查脚本",
                        "attachment_upload_ids": [b["upload_id"]], "idempotency_key": str(uuid.uuid4())})
                    assert note["saved"]
                    att_id = note["attachments"][0]["attachment_id"]
                    ok("append_message attached it")
                    att = await call("get_attachment", {"attachment_id": att_id})
                    d = att["download"]
                    for how, u, h in (("capability url", d["url"], d["headers"]),
                                      ("authenticated_url", d["authenticated_url"], {**bearer, **d["headers"]})):
                        st, _, got = http("GET", u, h)
                        assert st == 200 and sha(got) == original, (how, st, got[:120])
                    ok(f"get_attachment; downloaded via the capability url and via authenticated_url: SHA-256 identical")
                    exp = await call("prepare_conversation_export", {"conversation_id": conv_id, "wait_seconds": 30})
                    for _ in range(30):
                        s = await call("get_export_status", {"export_id": exp["export_id"]})
                        if s["status"] == "ready":
                            break
                        await anyio.sleep(2)
                    d = s["download"]
                    for how, u, h in (("capability url", d["url"], d["headers"]),
                                      ("authenticated_url", d["authenticated_url"], {**bearer, **d["headers"]})):
                        st, _, z = http("GET", u, h)
                        assert st == 200 and len(z) == d["size_bytes"] and sha(z) == d["sha256"], (how, st, len(z))
                    with zipfile.ZipFile(io.BytesIO(z)) as zf:
                        names = [n for n in zf.namelist() if n.endswith("传输检查.txt")]
                        assert len(names) == 1 and sha(zf.read(names[0])) == original, zf.namelist()
                    ok(f"export ready; downloaded {len(z)} bytes via both URLs, archive SHA-256 as announced")
                    ok("the attachment inside the export matches the original SHA-256")

                    def denied(method, u, h, body=None):  # noqa: ANN001, ANN202
                        st, ct, b = http(method, u, {**up["headers"], **h}, body)
                        assert st in (401, 403, 404) and ct.startswith("application/json"), (method, u[-40:], st, ct)
                        return st
                    codes = [denied("GET", att["download"]["authenticated_url"], {}),
                             denied("GET", d["authenticated_url"], {}),
                             denied("PUT", url, {"Content-Type": "application/octet-stream"}, DATA),
                             denied("GET", f"{BASE}/dl/cvd_{uuid.uuid4().hex}", {}),
                             denied("POST", f"{BASE}/mcp", {"Content-Type": "application/json"}, b"{}")]
                    ok(f"anonymous: attachment, export, chunk PUT, forged link and /mcp denied by Convault {codes}")
                    for name, args in (("get_conversation", {"conversation_id": other_id}),
                                       ("prepare_conversation_export", {"conversation_id": other_id}),
                                       ("begin_attachment_upload", {"conversation_id": other_id, "filename": "x.txt",
                                                                    "size_bytes": 3, "idempotency_key": str(uuid.uuid4())})):
                        res = await mcp.call_tool(name, args)
                        assert res.is_error or "error" in (res.structured_content or {}), (name, res)
                    codes = [denied("GET", f"{BASE}/api/conversations/{other_id}/messages", bearer),
                             denied("GET", att["download"]["authenticated_url"], bearer2),
                             denied("GET", d["authenticated_url"], bearer2)]
                    ok(f"out of scope: this token cannot read, export or upload into another conversation; a token for "
                       f"that conversation cannot download this attachment or export {codes}")

        anyio.run(run)
        print(f"ALL {step} CHECKS PASSED")
        return 0
    finally:
        for t in (tok, tok2):
            if t:
                req("DELETE", f"/api/tokens/{t['id']}")
        for c in (conv_id, other_id):
            if c:
                req("DELETE", f"/api/conversations/{c}")
        print("cleanup: temporary tokens revoked, test conversations deleted")


if __name__ == "__main__":
    sys.exit(main())
