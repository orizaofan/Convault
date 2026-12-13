"""Work-item acceptance journey over the real HTTP/MCP interface (protocol test, simulated clients).

  BASE_URL=... ADMIN_PASSWORD=... [SKIP_LEASE_WAIT=1] backend/.venv/bin/python e2e/work-journey-check.py

Every "client" is a separate MCP session with its own token: an intake bot, an executor, a second
session of that executor, a different executor, an outsider, and a fresh intake session that plays
"another device". They are scripted here; no model is involved (see docs/work-items.md for the
model-backed run). Creates temporary tokens and one conversation; revokes and deletes them at the end.
"""

from __future__ import annotations

import hashlib
import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

import anyio
import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

BASE = os.environ["BASE_URL"].rstrip("/")
UA = {"User-Agent": "convault-work-journey-check/1.0"}
INTAKE = ["read", "export", "create_conversations", "append_messages", "upload_attachments", "manage_work"]
EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"]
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


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


class Session:
    """One MCP client session (its own HTTP connection pool and MCP session) with one token."""

    def __init__(self, token: str):
        self.token = token
        self.bearer = {"Authorization": f"Bearer {token}"}

    async def __aenter__(self):
        self.hc = httpx2.AsyncClient(headers={**self.bearer, **UA}, timeout=120)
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
            assert res.is_error, (name, res.structured_content)
            return res.content[0].text
        if res.is_error:
            raise RuntimeError(f"{name}: {res.content[0].text}")
        return res.structured_content

    async def upload(self, conv_id: str, name: str, data: bytes) -> str:
        b = await self.call("begin_attachment_upload", {"conversation_id": conv_id, "filename": name, "size_bytes": len(data),
                                                        "sha256": sha(data), "idempotency_key": str(uuid.uuid4())})
        up = b["upload"]
        st, body = http("PUT", up["chunk_url"].format(offset=0), {**self.bearer, **up["headers"]}, data)
        assert st == 200, (st, body[:200])
        done = await self.call("complete_attachment_upload", {"upload_id": b["upload_id"]})
        assert done["file_stored"] and done["sha256"] == sha(data)
        return b["upload_id"]

    async def download(self, attachment_id: str) -> bytes:
        d = (await self.call("get_attachment", {"attachment_id": attachment_id}))["download"]
        st, body = http("GET", d["url"], d["headers"])
        assert st == 200, st
        return body


def key() -> str:
    return str(uuid.uuid4())


def main() -> int:
    req("POST", "/api/auth/login", {"username": "admin", "password": os.environ["ADMIN_PASSWORD"]})
    tag = uuid.uuid4().hex[:6]
    toks: list[dict] = []
    conv_id = None

    def token(name: str, perms: list[str], convs: list[str]) -> dict:
        t = req("POST", "/api/tokens", {"name": f"{name} {tag} (temporary)", "conversation_ids": convs,
                                        "permissions": perms, "expires_in_days": 1})
        toks.append(t)
        return t

    try:
        intake = token("Grok intake (simulated)", INTAKE, [])
        ex = token("Codex executor (simulated)", EXECUTOR, [])
        other = token("AGY executor (simulated)", EXECUTOR, [])
        source = (b"Synthetic Q3 figures\nrevenue,120\ncost,80\nmargin,40\n" + os.urandom(8).hex().encode())

        async def run():
            nonlocal conv_id
            async with Session(intake["token"]) as grok:
                c = await grok.call("create_conversation", {"title": f"三季度报告 {tag}", "idempotency_key": key()})
                conv_id = c["conversation_id"]
                uid = await grok.upload(conv_id, "q3-figures.csv", source)
                note = await grok.call("append_message", {
                    "conversation_id": conv_id, "text": "三季度数据，财务转来", "attachment_upload_ids": [uid],
                    "author_label": "Grok", "idempotency_key": key(),
                    "original_source": {"author": "财务部（合成）", "origin": "邮件转发"}})
                att_id = note["attachments"][0]["attachment_id"]
                ok("intake stored the file and the note once (one message, original source recorded as reported)")
                w = await grok.call("create_work_item", {
                    "conversation_id": conv_id, "title": f"三季度摘要 {tag}", "executor": ex["name"],
                    "instructions": "根据附件写一页摘要，列出收入、成本和利润率。", "material_ids": [note["message_id"]],
                    "idempotency_key": key()})
                wid = w["work_item"]["work_item_id"]
                assert w["work_item"]["executor"]["token_id"] == ex["id"]
                ok(f"intake created work item {wid} referencing the stored note and assigned the executor")

            conv_before = req("GET", f"/api/conversations/{conv_id}")["updated_at"]
            async with Session(ex["token"]) as codex, Session(ex["token"]) as codex2, Session(other["token"]) as agy:
                other_work = await agy.call("list_my_work", {})
                assert other_work["count"] == 0 and other_work["items"] == []
                assert other_work["steward"] == [] and other_work["requests"] == []
                mine = await codex.call("list_my_work", {})
                assert [i["work_item_id"] for i in mine["items"]] == [wid]
                cl = await codex.call("claim_work_item", {"work_item_id": wid, "idempotency_key": key(),
                                                          "session_hint": "simulated-session-1"})
                run1 = cl["run_id"]
                files = [m for m in cl["context"]["materials"] if m["type"] == "attachment"]
                got = await codex.download(files[0]["attachment_id"])
                assert sha(got) == sha(source) == files[0]["sha256"]
                ok("executor polled, claimed attempt 1 and downloaded the referenced file (SHA-256 identical)")
                err = await codex2.call("claim_work_item", {"work_item_id": wid, "idempotency_key": key()}, expect_error=True)
                assert "already in progress" in err
                err = await agy.call("claim_work_item", {"work_item_id": wid, "idempotency_key": key()}, expect_error=True)
                assert "not found" in err
                ok("a second session of the executor and a different executor could not start another attempt")

                fu = req("POST", f"/api/work-items/{wid}/inputs", {"kind": "follow_up", "text": "利润率请保留一位小数。"})
                ov = req("GET", f"/api/work-items/{wid}")
                assert ov["not_yet_incorporated_seqs"] == [fu["seq"]]
                pr = await codex.call("report_work_progress", {"run_id": run1, "note": "读取 CSV"})
                assert [n["seq"] for n in pr["new_inputs"]] == [fu["seq"]]
                ok(f"user added a requirement during execution: shown as not yet incorporated (seq {fu['seq']}), "
                   "and the executor's heartbeat returned it")
                await codex.call("report_work_progress", {"run_id": run1, "note": "已按一位小数计算",
                                                          "inputs_through_seq": fu["seq"]})
                assert req("GET", f"/api/work-items/{wid}")["not_yet_incorporated_seqs"] == []
                rows = dict(line.split(",") for line in got.decode().splitlines()[1:4])
                artifact = (f"# 三季度摘要\n\n收入 {rows['revenue']}，成本 {rows['cost']}，"
                            f"利润率 {int(rows['margin']) / int(rows['revenue']) * 100:.1f}%\n\n"
                            f"来源文件 SHA-256: {sha(got)}\n").encode()
                up = await codex.upload(conv_id, "q3-summary.md", artifact)
                args = {"run_id": run1, "summary": "摘要完成，利润率 33.3%（见附件）。", "upload_ids": [up],
                        "next_step": "请确认后归档", "idempotency_key": key()}
                res = await codex.call("submit_work_result", args)
                assert res["files"][0]["role"] == "generated" and res["not_incorporated"] == []
                again = await codex.call("submit_work_result", args)
                assert again["result_message_id"] == res["result_message_id"] and again["replayed"]
                err = await codex2.call("submit_work_result", {**args, "idempotency_key": key()}, expect_error=True)
                assert "no longer current" in err
                ok("executor acknowledged the requirement and submitted a generated artifact; a retried submission "
                   "replayed, a different one was refused")
                assert (await codex.call("list_my_work", {}))["count"] == 0
                assert req("GET", f"/api/conversations/{conv_id}")["updated_at"] != conv_before  # the result is a message

            uploads_before = len(req("GET", f"/api/conversations/{conv_id}/files?limit=100")["items"])
            async with Session(intake["token"]) as fresh:
                found = await fresh.call("find_work_items", {"query": f"三季度 {tag}"})
                assert [i["work_item_id"] for i in found["items"]] == [wid]
                ov = await fresh.call("get_work_item", {"work_item_id": wid})
                assert [i["kind"] for i in ov["instructions"]] == ["instruction", "follow_up"]
                assert all(i["incorporated"] for i in ov["instructions"])
                assert [m["sha256"] for m in ov["materials"] if m["type"] == "attachment"] == [sha(source)]
                rf = ov["latest_result"]["files"][0]
                assert sha(await fresh.download(rf["attachment_id"])) == sha(artifact) == rf["sha256"]
                assert sha(await fresh.download(att_id)) == sha(source)
                assert ov["work_item"]["next_step"] == "请确认后归档" and ov["work_item"]["status"] == "completed"
                ok("a fresh intake session found the item and got the instructions, follow-up, original file, "
                   "result file and next step (all SHA-256 verified)")
                await fresh.call("continue_work_item", {"work_item_id": wid, "text": "再加一段英文摘要。", "idempotency_key": key()})
            assert len(req("GET", f"/api/conversations/{conv_id}/files?limit=100")["items"]) == uploads_before
            ok("nothing was uploaded again; the follow-up reopened the item")

            async with Session(ex["token"]) as codex:
                cl = await codex.call("claim_work_item", {"work_item_id": wid, "idempotency_key": key()})
                assert cl["attempt"] == 2 and len(cl["context"]["results"]) == 1
                assert cl["context"]["runs"][0]["session_hint"] == "simulated-session-1"
                en = b"# Q3 summary\n\nRevenue 120, cost 80, margin 33.3%.\n"
                up = await codex.upload(conv_id, "q3-summary-en.md", en)
                await codex.call("submit_work_result", {"run_id": cl["run_id"], "summary": "English summary added.",
                                                        "upload_ids": [up], "idempotency_key": key()})
                ov = await codex.call("get_work_item", {"work_item_id": wid})
                assert len(ov["results"]) == 2 and ov["results"][0]["files"][0]["sha256"] == sha(artifact)
                ok("follow-up attempt 2 added an output; attempt 1's output is still there")

                # Interruption: an attempt whose lease ran out is reported, not replayed.
                w2 = req("POST", f"/api/conversations/{conv_id}/work-items",
                         {"title": f"中断测试 {tag}", "instructions": "测试中断", "executor_token_id": ex["id"]})
                wid2 = w2["work_item"]["work_item_id"]
                r1 = (await codex.call("claim_work_item", {"work_item_id": wid2, "idempotency_key": key(), "lease_seconds": 60}))["run_id"]
                await codex.call("report_work_progress", {"run_id": r1, "note": "已发出外部请求（合成）", "lease_seconds": 60})
                if os.environ.get("SKIP_LEASE_WAIT") != "1":
                    time.sleep(62)
                    cl2 = await codex.call("claim_work_item", {"work_item_id": wid2, "idempotency_key": key()})
                    assert cl2["previous_attempt"]["status"] == "interrupted" and "unknown" in cl2["previous_attempt"]["warning"]
                    err = await codex.call("submit_work_result", {"run_id": r1, "summary": "旧", "idempotency_key": key()},
                                           expect_error=True)
                    assert "no longer current" in err
                    ok("after the lease lapsed, a new claim reported the interrupted attempt (effects unknown) and the "
                       "stale attempt could not write")
                req("POST", f"/api/work-items/{wid2}/cancel", {})

            outsider = token("outsider", ["read", "export"], [req("POST", "/api/conversations", {"title": f"别处 {tag}"})["id"]])
            async with Session(outsider["token"]) as o, Session(other["token"]) as agy:
                for s in (o, agy):
                    assert "not found" in await s.call("get_work_item", {"work_item_id": wid}, expect_error=True)
                    assert "not found" in await s.call("get_attachment", {"attachment_id": att_id}, expect_error=True)
                assert "permission" in await o.call("cancel_work_item", {"work_item_id": wid}, expect_error=True)
            st, _ = http("GET", f"{BASE}/api/work-items/{wid}", UA)
            assert st == 401
            ok("an outsider, an unassigned executor and anonymous requests could not read, claim or change it")

            req("DELETE", f"/api/messages/{note['message_id']}")
            async with Session(intake["token"]) as s:
                mats = (await s.call("get_work_item", {"work_item_id": wid}))["materials"]
                assert mats[0]["available"] is False
                assert "not found" in await s.call("get_attachment", {"attachment_id": att_id}, expect_error=True)
            ok("after the user deleted the referenced note, the work item shows it as deleted and the file is gone")
            req("DELETE", f"/api/tokens/{ex['id']}")
            st, _ = http("POST", f"{BASE}/mcp", {**UA, "Authorization": f"Bearer {ex['token']}",
                                                 "Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
                         b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
            assert st == 401
            ok("the revoked executor token is refused (HTTP 401)")

        anyio.run(run)
        print(f"ALL {step} CHECKS PASSED")
        return 0
    finally:
        for t in toks:
            try:
                req("DELETE", f"/api/tokens/{t['id']}")
            except urllib.error.HTTPError:
                pass  # already revoked above
        if conv_id:
            req("DELETE", f"/api/conversations/{conv_id}")
        for c in req("GET", f"/api/conversations?q={tag}")["items"]:
            req("DELETE", f"/api/conversations/{c['id']}")
        print("cleanup: temporary tokens revoked, test conversations deleted")


if __name__ == "__main__":
    sys.exit(main())
