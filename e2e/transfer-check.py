"""Restricted-client file transfer over the real HTTP/MCP interface (protocol test, scripted clients).

  BASE_URL=... ADMIN_PASSWORD=... backend/.venv/bin/python e2e/transfer-check.py

The MCP client holds a temporary scoped token. The sender is a separate process started with an
empty environment: it has the synthetic file bytes, the helper downloaded from the server and the
transfer plan, but not the token. No model is involved. Creates one temporary token and one
conversation and removes both at the end. Prints no token, capability or download URL.
"""

from __future__ import annotations

import hashlib
import http.cookiejar
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import anyio
import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

BASE = os.environ["BASE_URL"].rstrip("/")
UA = {"User-Agent": "convault-transfer-check/1.0"}
RECORDER = ["read", "export", "create_conversations", "append_messages", "upload_attachments"]
MIB = 1024 * 1024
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


def http(method: str, url: str, headers: dict[str, str], body: bytes | None = None) -> tuple[int, dict]:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method=method, headers={**UA, **headers}),
                                    timeout=120) as r:
            raw, code = r.read(), r.status
    except urllib.error.HTTPError as e:
        raw, code = e.read(), e.code
    try:
        return code, json.loads(raw or b"{}")
    except ValueError:
        return code, {"not_json": raw[:80].decode("utf-8", "replace")}


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def chunk_put(auth: str, uid: str, offset: int, data: bytes, **extra) -> tuple[int, dict]:
    return http("PUT", f"{BASE}/api/upload-sessions/{uid}/chunks/{offset}",
                {"Authorization": auth, "Content-Type": "application/octet-stream", **extra}, data)


class Session:
    def __init__(self, token: str):
        self.token = token

    async def __aenter__(self):
        self.hc = httpx2.AsyncClient(headers={"Authorization": f"Bearer {self.token}", **UA}, timeout=180)
        await self.hc.__aenter__()
        self.cm = Client(streamable_http_client(BASE + "/mcp", http_client=self.hc))
        self.mcp = await self.cm.__aenter__()
        return self

    async def __aexit__(self, *exc):
        await self.cm.__aexit__(*exc)
        await self.hc.__aexit__(*exc)

    async def call(self, name: str, args: dict, *, expect_error: bool = False):
        res = await self.mcp.call_tool(name, args)
        if expect_error:
            assert res.is_error, (name, "expected an error")
            return res.content[0].text
        if res.is_error:
            raise RuntimeError(f"{name}: {res.content[0].text}")
        return res.structured_content


def main() -> int:
    req("POST", "/api/auth/login", {"username": "admin", "password": os.environ["ADMIN_PASSWORD"]})
    tag = uuid.uuid4().hex[:6]
    conv = req("POST", "/api/conversations", {"title": f"转存验证 {tag}（临时）"})
    tok = req("POST", "/api/tokens", {"name": f"transfer-check {tag} (temporary)", "conversation_ids": [conv["id"]],
                                      "permissions": RECORDER, "expires_in_days": 1})
    work = Path(tempfile.mkdtemp(prefix="cv-transfer-"))
    try:
        # ---------------------------------------------------- the sender's workspace
        src = work / "sender-workspace"
        same = b"def same():\n    return 42\n"
        files = {
            "project/output/film.bin": os.urandom(20 * MIB + 17),   # three chunks
            "project/a/README.md": b"# a\n" + os.urandom(64).hex().encode(),
            "project/b/README.md": b"# b\n" + os.urandom(64).hex().encode(),  # same filename, other path
            "project/a/src/same.py": same,
            "project/b/src/same.py": same,                       # identical bytes, other path
        }
        for p, d in files.items():
            (src / p).parent.mkdir(parents=True, exist_ok=True)
            (src / p).write_bytes(d)
        sender_dir = work / "sender-tools"
        sender_dir.mkdir()
        with urllib.request.urlopen(urllib.request.Request(BASE + "/agent/convault_workspace.py", headers=UA)) as r:
            (sender_dir / "convault_workspace.py").write_bytes(r.read())
        env = {"PATH": "/usr/bin:/bin", "HOME": str(sender_dir)}  # no CONVAULT_TOKEN, nothing inherited

        def sender(*args: str) -> subprocess.CompletedProcess:
            return subprocess.run([sys.executable, "-I", str(sender_dir / "convault_workspace.py"), *args],
                                  capture_output=True, text=True, env=env, cwd=sender_dir, timeout=900)

        man = sender("manifest", "--root", str(src), *files)
        assert man.returncode == 0, man.stderr
        items = json.loads(man.stdout) + [{"path": "project/lost/notes.txt", "size_bytes": 5, "sha256": sha(b"lost!")}]
        ok("sender (no token in its environment) computed sizes and SHA-256 with the helper downloaded from the server")

        async def run():
            async with Session(tok["token"]) as mcp:
                out = await mcp.call("start_file_transfer", {"conversation_id": conv["id"], "label": f"验证 {tag}",
                                                             "items": items})
                assert out["status"].startswith("Text saved. Files: 0 of 6 stored. Transfer incomplete."), out["status"]
                assert tok["token"] not in json.dumps(out)
                assert all(e["authorization"].startswith("Bearer cvu_") for e in out["send"])
                ok(f"MCP client received transfer instructions: {len(out['send'])} uploads, each with its own "
                   "short-lived capability; the MCP token is not in them")

                # Interrupted: the first 8 MiB of the film arrive, then the sender is gone.
                film = next(e for e in out["send"] if e["path"].endswith("film.bin"))
                st, body = chunk_put(film["authorization"], film["upload_id"], 0, files[film["path"]][:8 * MIB])
                assert st == 200 and body["received_bytes"] == 8 * MIB, (st, body)
                # A fresh plan replaces every capability; progress stays.
                again = await mcp.call("continue_file_transfer", {"transfer_id": out["transfer_id"]})
                f2 = next(e for e in again["send"] if e["upload_id"] == film["upload_id"])
                assert f2["received_bytes"] == 8 * MIB and f2["authorization"] != film["authorization"]
                st, body = chunk_put(film["authorization"], film["upload_id"], 8 * MIB, b"x")
                assert st == 401 and "renew_upload_capability" in body.get("detail", ""), (st, body)
                ok("interrupted after 8 MiB; the renewed plan keeps the confirmed 8 MiB and the old capability "
                   "is refused by Convault (401 JSON, not the edge)")

                # Refusals with a live capability.
                cap = f2["authorization"]
                other = next(e for e in again["send"] if e["upload_id"] != film["upload_id"])
                checks = {
                    "invalid capability": chunk_put("Bearer cvu_" + "A" * 43, film["upload_id"], 8 * MIB, b"x")[0] == 401,
                    "another upload": chunk_put(cap, other["upload_id"], 0, b"x")[0] == 401,
                    "complete": http("POST", f"{BASE}/api/upload-sessions/{film['upload_id']}/complete",
                                     {"Authorization": cap, "Content-Type": "application/json"}, b"{}")[0] == 401,
                    "read a conversation": http("GET", f"{BASE}/api/conversations/{conv['id']}", {"Authorization": cap})[0] == 401,
                    "MCP": http("POST", f"{BASE}/mcp", {"Authorization": cap, "Content-Type": "application/json",
                                                       "Accept": "application/json, text/event-stream"},
                                json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode())[0] == 401,
                    "beyond declared size": chunk_put(other["authorization"], other["upload_id"], 0, b"y" * (other["size_bytes"] + 1))[0] == 400,
                    "chunk checksum": chunk_put(cap, film["upload_id"], 8 * MIB, files[film["path"]][8 * MIB:9 * MIB],
                                                **{"X-Chunk-SHA256": "0" * 64})[0] == 400,
                }
                assert all(checks.values()), checks
                b = await mcp.call("begin_attachment_upload", {"conversation_id": conv["id"], "filename": "x.txt",
                                                               "size_bytes": 3, "idempotency_key": key()})
                await mcp.call("cancel_attachment_upload", {"upload_id": b["upload_id"]})
                assert chunk_put(b["upload"]["headers"]["Authorization"], b["upload_id"], 0, b"abc")[0] == 401
                ok("refused: invalid, cancelled, other upload, completing, reading, MCP, oversize, bad chunk checksum")

                # The sender resumes everything with the helper.
                plan = work / "plan.json"
                fd = os.open(plan, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                os.write(fd, json.dumps(again["helper_plan"]).encode())
                os.close(fd)
                sent = sender("send", "--plan", str(plan), "--root", str(src), "--state", str(work / "progress.json"))
                plan.unlink()
                res = json.loads(sent.stdout)
                outcomes = {r["path"]: r["outcome"] for r in res["results"]}
                assert outcomes.pop("project/lost/notes.txt") == "missing_source", outcomes
                assert set(outcomes.values()) == {"bytes_confirmed"}, outcomes
                assert "cvu_" not in sent.stdout + sent.stderr + (work / "progress.json").read_text()
                ok("helper sent the rest one file at a time (film resumed at the server's 8 MiB offset), reported the "
                   "missing source, and printed no secret")

                st = await mcp.call("continue_file_transfer", {"transfer_id": out["transfer_id"],
                                                               "problems": res["problems_for_continue"]})
                assert st["status"].startswith("Text saved. Files: 5 of 6 stored. Transfer incomplete."), st["status"]
                n_msgs = len(req("GET", f"/api/conversations/{conv['id']}/messages?limit=100")["items"])
                rep = await mcp.call("continue_file_transfer", {"transfer_id": out["transfer_id"]})
                assert rep["counts"] == st["counts"] and rep["send"] == []
                assert len(req("GET", f"/api/conversations/{conv['id']}/messages?limit=100")["items"]) == n_msgs
                webview = req("GET", f"/api/conversations/{conv['id']}/transfers")["transfers"][0]
                assert webview["counts"]["stored"] == 5 and webview["counts"]["missing_source"] == 1
                ok(f"status: \"{st['status']}\"; repeating the call adds no message or file; the web shows the same")

                # Existing bearer-token client, unchanged.
                data = b"bearer client " + os.urandom(8).hex().encode()
                b = await mcp.call("begin_attachment_upload", {"conversation_id": conv["id"], "filename": "bearer.txt",
                                                               "size_bytes": len(data), "sha256": sha(data),
                                                               "idempotency_key": key()})
                assert chunk_put(f"Bearer {tok['token']}", b["upload_id"], 0, data)[0] == 200
                assert (await mcp.call("complete_attachment_upload", {"upload_id": b["upload_id"]}))["file_stored"]
                await mcp.call("append_message", {"conversation_id": conv["id"], "text": "旧客户端",
                                                  "attachment_upload_ids": [b["upload_id"]], "idempotency_key": key()})
                ok("an existing client that sends the bearer token itself still uploads")

                # Another client downloads every stored item and compares it with the source.
                fresh = work / "fresh-download"
                fresh.mkdir()
                stored = [i for i in st["items"] if i["state"] == "attached"]
                for i in stored:
                    d = (await mcp.call("get_attachment", {"attachment_id": i["attachment_id"]}))["download"]
                    with urllib.request.urlopen(urllib.request.Request(d["url"], headers={**UA, **d["headers"]})) as r:
                        (fresh / i["item_id"]).write_bytes(r.read())
                    got = sha((fresh / i["item_id"]).read_bytes())
                    assert got == i["sha256"] == sha(files[i["path"]]), i["path"]
                names = sorted(Path(i["path"]).name for i in stored)
                assert names.count("README.md") == 2 and names.count("same.py") == 2
                ok(f"downloaded all {len(stored)} stored files into a fresh directory: every SHA-256 matches its "
                   "source; same names and identical bytes at different paths stayed separate files")

                # Revoking the token stops its capabilities at once.
                b = await mcp.call("begin_attachment_upload", {"conversation_id": conv["id"], "filename": "late.txt",
                                                               "size_bytes": 4, "idempotency_key": key()})
                late = b["upload"]["headers"]["Authorization"]
            req("DELETE", f"/api/tokens/{tok['id']}")
            assert chunk_put(late, b["upload_id"], 0, b"late")[0] == 401
            ok("after the token was revoked its capability was refused")

        anyio.run(run)
        print(f"ALL {step} CHECKS PASSED")
        return 0
    finally:
        try:
            req("DELETE", f"/api/conversations/{conv['id']}")
        except Exception:  # noqa: BLE001
            pass
        try:
            req("DELETE", f"/api/tokens/{tok['id']}")
        except Exception:  # noqa: BLE001
            pass
        import shutil

        shutil.rmtree(work, ignore_errors=True)
        print("cleanup: deleted the test conversation and revoked the temporary token")


def key() -> str:
    return str(uuid.uuid4())


if __name__ == "__main__":
    sys.exit(main())
