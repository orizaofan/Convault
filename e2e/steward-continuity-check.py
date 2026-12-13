"""Steward continuity over the real HTTP/MCP interface (protocol test; scripted executors, no model).

  BASE_URL=... ADMIN_PASSWORD=... backend/.venv/bin/python e2e/steward-continuity-check.py

Executor A runs a pass (index, rename, propose, memory, checkpoint). The user rejects the proposal and
corrects a note. Executor B replaces A and starts a fresh MCP session with no local history: it must
learn its role, scope, prior decisions and unfinished work from Convault, and must not repeat completed
operations, re-propose the rejected suggestion or overwrite the correction. Then permissions are narrowed
mid-pass and a cited source is deleted. Disposable data; the Steward is left paused and emptied.
"""

from __future__ import annotations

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
UA = {"User-Agent": "convault-steward-check/1.0"}
EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"]
step = 0


def ok(msg: str) -> None:
    global step
    step += 1
    print(f"✓ {step}. {msg}", flush=True)


cj = http.cookiejar.CookieJar()
web = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def req(method: str, path: str, body=None, raw: bytes | None = None, ctype: str | None = None):  # noqa: ANN001
    h = {"Origin": BASE, **UA}
    c = next((x.value for x in cj if x.name in ("__Host-cv_csrf", "cv_csrf")), None)
    if c:
        h["X-CSRF-Token"] = c
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    if data is not None:
        h["Content-Type"] = ctype or "application/json"
    return json.loads(web.open(urllib.request.Request(BASE + path, data=data, method=method, headers=h)).read() or b"null")


class Session:
    def __init__(self, token: str):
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

    async def call(self, name: str, args: dict, *, error: bool = False):
        res = await self.mcp.call_tool(name, args)
        if error:
            assert res.is_error, (name, res.structured_content)
            return res.content[0].text
        if res.is_error:
            raise RuntimeError(f"{name}: {res.content[0].text}")
        return res.structured_content


def key() -> str:
    return str(uuid.uuid4())


def main() -> int:
    req("POST", "/api/auth/login", {"username": "admin", "password": os.environ["ADMIN_PASSWORD"]})
    tag = uuid.uuid4().hex[:6]
    convs, toks = [], []
    before_cfg = req("GET", "/api/steward")
    notes_before = {n["note_id"] for n in req("GET", "/api/steward/memory")["notes"]}
    try:
        def conv(title: str) -> dict:
            c = req("POST", "/api/conversations", {"title": f"{title} {tag}"})
            convs.append(c["id"])
            return c

        def token(name: str) -> dict:
            t = req("POST", "/api/tokens", {"name": f"{name} {tag} (temporary)", "conversation_ids": [],
                                            "permissions": EXECUTOR, "expires_in_days": 1})
            toks.append(t)
            return t

        c1, c2, c3 = conv("aa 未命名"), conv("报价 v1"), conv("报价（续）")
        f = req("POST", f"/api/conversations/{c1['id']}/uploads?filename=notes.txt", raw=f"会议纪要 {tag}\n".encode(),
                ctype="text/plain")
        m1 = req("POST", f"/api/conversations/{c1['id']}/messages", {"text": "项目资料：会议纪要", "attachment_ids": [f["id"]]})
        m2 = req("POST", f"/api/conversations/{c2['id']}/messages", {"text": "报价单第一版"})
        req("POST", f"/api/conversations/{c3['id']}/messages", {"text": "报价单的补充"})
        exA, exB = token("Executor A"), token("Executor B")
        acts = {"index": True, "rename": True, "describe": False, "cool": False, "propose": True}
        cfg = req("PUT", "/api/steward", {"executor_token_id": exA["id"], "conversation_ids": [c1["id"], c2["id"], c3["id"]],
                                          "interval_minutes": 1440, "actions": acts, "preferences": "标题用中文。", "paused": False})
        aid = cfg["assignment_id"]
        order0 = [c["id"] for c in req("GET", "/api/conversations?limit=100")["items"]]
        ok("synthetic conversations; the Steward is assigned to Executor A with index, rename and propose")

        async def run():
            async with Session(exA["token"]) as a:
                due = (await a.call("list_my_work", {}))["steward"]
                assert due and due[0]["due"], due
                b = await a.call("claim_steward_run", {"assignment_id": aid, "idempotency_key": key()})
                run = b["run_id"]
                assert {x["conversation_id"] for x in b["role"]["scope"]} == {c1["id"], c2["id"], c3["id"]}
                assert {n["note_id"] for n in b["memory"]} <= notes_before  # nothing of ours yet
                assert [x["attachment_id"] for x in b["index"]["candidates"]] == [f["id"]]
                idx = await a.call("steward_request_indexing", {"run_id": run, "conversation_id": c1["id"]})
                assert idx["queued"] == 1
                await a.call("steward_update_conversation", {"run_id": run, "conversation_id": c1["id"],
                                                             "title": f"项目会议纪要 {tag}", "expected_title": c1["title"],
                                                             "reason": "原标题没有说明内容"})
                pr = await a.call("steward_propose", {"run_id": run, "kind": "merge", "conversation_ids": [c2["id"], c3["id"]],
                                                      "summary": "这两个会话看起来是同一份报价。", "refs": [m2["id"]]})
                n1 = await a.call("steward_write_memory", {"run_id": run, "kind": "convention", "basis": "observation",
                                                           "text": "会议纪要类会话用『项目会议纪要』命名。", "source_refs": [m1["id"]]})
                n2 = await a.call("steward_write_memory", {"run_id": run, "kind": "question", "basis": "inference",
                                                           "text": "报价 v1 与（续）可能是同一任务，等用户决定。", "source_refs": [m2["id"]]})
                await a.call("finish_steward_run", {"run_id": run, "idempotency_key": key(),
                                                    "summary": "为 1 个新文件建立了索引，改了 1 个标题；发现 2 个会话可能属于同一报价。",
                                                    "checkpoint": {"completed": ["索引 notes.txt", "重命名 aa 未命名"],
                                                                   "unfinished": ["等用户决定报价是否合并"],
                                                                   "next_focus": ["报价会话的新消息"]},
                                                    "attention": "报价 v1 和（续）是否合并？"})
                return pr, n1, n2

        pr, n1, n2 = anyio.run(run)
        order1 = [c["id"] for c in req("GET", "/api/conversations?limit=100")["items"]]
        assert order1 == order0, "maintenance must not reorder the conversation list"
        st = req("GET", "/api/steward")
        assert st["attention"] and st["open_proposals"] == 1 and "索引" in st["last_run"]["summary"]
        ok("Executor A indexed, renamed, proposed and wrote memory; the sidebar order did not change; one decision is waiting")

        # The user decides and corrects; Executor B replaces A.
        req("POST", f"/api/steward/proposals/{pr['proposal_id']}/decision", {"accept": False})
        req("PUT", f"/api/steward/memory/{n1['note_id']}", {"text": "会议纪要类会话用『日期 + 项目会议纪要』命名（用户更正）。",
                                                            "kind": "convention", "basis": "user", "expected_revision": 1})
        req("POST", f"/api/conversations/{c2['id']}/messages", {"text": "客户回复了报价"})
        req("PUT", "/api/steward", {"executor_token_id": exB["id"], "conversation_ids": [c1["id"], c2["id"], c3["id"]],
                                    "interval_minutes": 1440, "actions": acts, "preferences": "标题用中文。", "paused": False})
        req("POST", "/api/steward/run-now")

        async def run_b():
            async with Session(exA["token"]) as a:
                err = await a.call("claim_steward_run", {"assignment_id": aid, "idempotency_key": key()}, error=True)
                assert "not the Steward's executor" in err
            async with Session(exB["token"]) as b_:
                b = await b_.call("claim_steward_run", {"assignment_id": aid, "idempotency_key": key()})
                run = b["run_id"]
                assert b["role"]["user_preferences"] == "标题用中文。"
                prev = b["checkpoint"]["previous_run"]
                assert prev["checkpoint"]["unfinished"] == ["等用户决定报价是否合并"] and prev["attention"]
                notes = {n["note_id"]: n for n in b["memory"]}
                assert notes[n1["note_id"]]["basis"] == "user" and "用户更正" in notes[n1["note_id"]]["text"]
                mine = [p["status"] for p in b["proposals"] if set(p["conversation_ids"]) & {c1["id"], c2["id"], c3["id"]}]
                assert mine == ["rejected"], mine
                changed = {c["conversation_id"]: c["new_messages"] for c in b["changes_since_checkpoint"]["conversations"]}
                assert changed == {c2["id"]: 1}, changed
                assert b["index"]["candidates"] == []
                ok("Executor B, fresh session: knows its role, preferences, the unfinished decision, the corrected note, "
                   "the rejected proposal and that only one new message arrived")
                err = await b_.call("steward_propose", {"run_id": run, "kind": "merge", "conversation_ids": [c3["id"], c2["id"]],
                                                        "summary": "再提一次", "refs": [m2["id"]]}, error=True)
                assert "already rejected" in err
                err = await b_.call("steward_write_memory", {"run_id": run, "note_id": n1["note_id"], "expected_revision": 1,
                                                             "kind": "convention", "basis": "observation",
                                                             "text": "旧说法"}, error=True)
                assert "changed since you read it" in err
                assert (await b_.call("steward_request_indexing", {"run_id": run, "conversation_id": c1["id"]}))["queued"] == 0
                await b_.call("steward_write_memory", {"run_id": run, "note_id": n2["note_id"], "expected_revision": 1,
                                                       "kind": "decision", "basis": "user",
                                                       "text": "用户不合并报价 v1 和（续）：分开保留。", "source_refs": [m2["id"]]})
                ok("B did not re-propose the rejected merge, could not overwrite the correction with a stale note, did not "
                   "re-index, and recorded the user's decision")
                # Permissions narrowed mid-pass: B loses execute_work; its next operation is refused.
                req("PUT", f"/api/tokens/{exB['id']}/permissions", {"permissions": ["read", "append_messages", "upload_attachments"],
                                                                   "base_permissions": EXECUTOR})
                err = await b_.call("finish_steward_run", {"run_id": run, "summary": "x", "checkpoint": {},
                                                           "idempotency_key": key()}, error=True)
                assert "execute_work" in err
                ok("removing execute_work mid-pass stopped B at its next call")

        anyio.run(run_b)

        req("DELETE", f"/api/messages/{m2['id']}")
        notes = {n["note_id"]: n for n in req("GET", "/api/steward/memory")["notes"]}
        assert "已被删除" in notes[n2["note_id"]]["text"] and req("GET", f"/api/steward/memory/{n2['note_id']}/revisions")["revisions"] == []
        hist = req("GET", "/api/steward/runs")["runs"]
        assert [r["status"] for r in hist][:2] == ["active", "completed"] and hist[1]["operations"]
        ok("deleting the cited message erased the note's content and history; the maintenance history keeps both passes")
        print(f"ALL {step} CHECKS PASSED")
        return 0
    finally:
        req("PUT", "/api/steward", {"executor_token_id": (before_cfg.get("executor") or {}).get("token_id"),
                                    "conversation_ids": [c["id"] for c in before_cfg.get("conversations", [])],
                                    "interval_minutes": before_cfg.get("interval_minutes", 1440),
                                    "actions": before_cfg.get("actions") or {}, "preferences": before_cfg.get("preferences", ""),
                                    "paused": True})
        for t in toks:
            try:
                req("DELETE", f"/api/tokens/{t['id']}")
            except urllib.error.HTTPError:
                pass
        for c in convs:
            req("DELETE", f"/api/conversations/{c}")
        print("cleanup: test conversations deleted, tokens revoked, Steward paused with its previous configuration")


if __name__ == "__main__":
    sys.exit(main())
