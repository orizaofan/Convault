"""Unified search (web /api/search and MCP search_content): matching, filters, pagination, authorization."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi.testclient import TestClient

from app import clock as clock_mod

from .conftest import make_token, new_conversation, send, upload
from .test_recorder import RECORDER, tool
from .test_scopes import bearer
from .test_security import LIST, mcp_post


def seed(client: TestClient) -> dict:
    """Synthetic fixtures: Chinese, mixed text, punctuation, HTML-like text, duplicate filenames, archive."""
    a = new_conversation(client, "采购合同 Convault发布计划")
    client.patch(f"/api/conversations/{a['id']}", json={"description": "术语：CV = Convault\n负责人：王五（合同审核）"})
    m = {
        "minutes": send(client, a["id"], "会议纪要：下周三发布 v1.2"),
        "html": send(client, a["id"], "<script>alert('合同')</script> & <b>粗体</b>"),
        "pct": send(client, a["id"], "进度 100% 完成_率 路径 a\\b"),
        "mixed": send(client, a["id"], "Convault发布 OK，英文 Quarterly REPORT draft"),
    }
    f1 = upload(client, a["id"], "合同.pdf", b"%PDF-1.4 one")
    m["file1"] = send(client, a["id"], "第一版", [f1["id"]])
    f2 = upload(client, a["id"], "合同.pdf", b"%PDF-1.4 two")
    m["file2"] = send(client, a["id"], "第二版", [f2["id"]])
    b = new_conversation(client, "旧项目")
    send(client, b["id"], "归档里的合同条款")
    client.patch(f"/api/conversations/{b['id']}", json={"archived": True})
    c = new_conversation(client, "保密 secret 项目")
    m["secret"] = send(client, c["id"], "保密合同 secret clause")
    return {"a": a, "b": b, "c": c, "m": m, "f1": f1, "f2": f2}


def s(c: TestClient, q: str, headers: dict | None = None, **params) -> dict:
    r = c.get("/api/search", params={"q": q, **params}, headers=headers or {})
    assert r.status_code == 200, r.text
    return r.json()


def kinds(r: dict) -> list[tuple[str, str]]:
    return [(i["type"], i.get("attachment_id") or i.get("message_id") or i["conversation_id"]) for i in r["items"]]


def test_chinese_mixed_and_case_insensitive_matching(client):
    d = seed(client)
    a, m = d["a"]["id"], d["m"]
    one = s(client, "合", types="message")  # a single Chinese character is a substring query too
    assert {i["message_id"] for i in one["items"]} == {m["html"]["id"], m["secret"]["id"]}  # the archived one is skipped
    two = s(client, "合同")
    got = kinds(two)
    assert ("conversation", a) in got and ("description", a) in got and ("message", m["html"]["id"]) in got
    assert {i["attachment_id"] for i in two["items"] if i["type"] == "attachment"} == {d["f1"]["id"], d["f2"]["id"]}
    assert d["b"]["id"] not in {i["conversation_id"] for i in two["items"]}  # archived: excluded by default
    for q in ("convault发布", "CONVAULT发布", "Convault发布"):  # mixed Chinese/English, any case
        assert {i["message_id"] for i in s(client, q, types="message")["items"]} == {m["mixed"]["id"]}, q
    assert [i["message_id"] for i in s(client, "report DRAFT", types="message")["items"]] == [m["mixed"]["id"]]
    assert s(client, "发布 v1.2", types="message")["items"][0]["message_id"] == m["minutes"]["id"]  # AND of terms
    assert s(client, "发布 v9", types="message")["items"] == []
    assert [i["message_id"] for i in s(client, '"Quarterly REPORT"', types="message")["items"]] == [m["mixed"]["id"]]
    assert s(client, '"REPORT Quarterly"', types="message")["items"] == []  # a quoted phrase keeps its order
    assert s(client, "王五", types="description")["items"][0]["excerpt"].startswith("术语：CV = Convault 负责人：王五")


def test_wildcards_and_backslash_are_literal(client):
    d = seed(client)
    pct = d["m"]["pct"]["id"]
    for q in ("%", "100%", "_", "完成_率", "\\", "a\\b"):
        assert [i["message_id"] for i in s(client, q, types="message")["items"]] == [pct], q
    assert s(client, "%%", types="message")["items"] == []
    assert s(client, "完成%率", types="message")["items"] == []


def test_html_like_text_is_returned_as_plain_text_with_safe_parts(client):
    d = seed(client)
    r = s(client, "合同", types="message")
    item = next(i for i in r["items"] if i["message_id"] == d["m"]["html"]["id"])
    assert item["excerpt"] == "<script>alert('合同')</script> & <b>粗体</b>"  # stored text, not rendered or escaped
    assert item["excerpt_parts"] == [["<script>alert('", False], ["合同", True], ["')</script> & <b>粗体</b>", False]]
    assert item["web_url"] == f"http://testserver/#/c/{d['a']['id']}/m/{d['m']['html']['seq']}"


def test_duplicate_filenames_stay_distinguishable(client):
    d = seed(client)
    r = s(client, "合同.pdf", types="attachment")
    assert [(i["attachment_id"], i["message_id"], i["message_seq"]) for i in r["items"]] == [
        (d["f2"]["id"], d["m"]["file2"]["id"], d["m"]["file2"]["seq"]),
        (d["f1"]["id"], d["m"]["file1"]["id"], d["m"]["file1"]["seq"]),
    ]
    assert all(i["filename"] == "合同.pdf" and i["web_url"].endswith(f"/a/{i['attachment_id']}") for i in r["items"])


def test_filters_types_conversation_archive_and_dates(client):
    fake = clock_mod.FakeClock(datetime(2026, 3, 1, 12, tzinfo=UTC))
    clock_mod.set_clock(fake)
    c = new_conversation(client, "日期测试")
    early = send(client, c["id"], "日期 早")
    fake.advance(days=10)  # 2026-03-11
    late = send(client, c["id"], "日期 晚")
    ids = lambda r: [i["message_id"] for i in r["items"]]  # noqa: E731
    assert ids(s(client, "日期", types="message")) == [late["id"], early["id"]]  # newest first
    assert ids(s(client, "日期", types="message", date_from="2026-03-05")) == [late["id"]]
    assert ids(s(client, "日期", types="message", date_to="2026-03-01")) == [early["id"]]  # whole day, inclusive
    assert ids(s(client, "日期", types="message", date_to="2026-02-28")) == []
    assert ids(s(client, "日期", types="message", date_from="2026-03-11T12:00:00Z", date_to="2026-03-11T12:00:01Z")) == [late["id"]]
    assert ids(s(client, "日期", types="message", date_from="2026-03-11T20:00:00+08:00")) == [late["id"]]
    assert client.get("/api/search", params={"q": "日期", "date_from": "3/1/2026"}).status_code == 400
    assert client.get("/api/search", params={"q": "日期", "types": "files"}).status_code == 400
    assert client.get("/api/search", params={"q": "  "}).status_code == 400
    assert client.get("/api/search", params={"q": "x" * 201}).status_code == 422
    assert client.get("/api/search", params={"q": "x", "limit": 51}).status_code == 422
    clock_mod.set_clock(clock_mod.Clock())
    d = seed(client)
    arch = {i["conversation_id"] for i in s(client, "合同", include_archived="true")["items"]}
    assert d["b"]["id"] in arch
    inside = s(client, "合同", conversation_id=d["b"]["id"])  # within one conversation: archived is included
    assert {i["conversation_id"] for i in inside["items"]} == {d["b"]["id"]}
    only = s(client, "合同", conversation_id=d["a"]["id"], types="conversation,description")
    assert {i["type"] for i in only["items"]} == {"conversation", "description"}
    assert client.get("/api/search", params={"q": "合同", "conversation_id": "conv_missing"}).status_code == 404


def test_pagination_is_stable_and_bound_to_the_query(client):
    c = new_conversation(client, "分页")
    sent = [send(client, c["id"], f"分页消息 {i:03d}")["id"] for i in range(57)]
    seen, cursor, pages = [], None, 0
    while True:
        r = s(client, "分页消息", types="message", limit=10, **({"cursor": cursor} if cursor else {}))
        seen += [i["message_id"] for i in r["items"]]
        pages += 1
        if not r["has_more"]:
            assert r["next_cursor"] is None
            break
        cursor = r["next_cursor"]
    assert pages == 6 and seen == list(reversed(sent))
    first = s(client, "分页消息", types="message", limit=10)
    assert client.get("/api/search", params={"q": "分页", "types": "message", "cursor": first["next_cursor"]}).status_code == 400
    assert client.get("/api/search", params={"q": "分页消息", "cursor": "garbage"}).status_code == 400


def test_scope_deletion_revocation_and_expiry(client, anon):
    d = seed(client)
    a, cid = d["a"]["id"], d["c"]["id"]
    tok = make_token(client, "searcher", [a])
    h = bearer(tok)
    r = s(anon, "合同", h, include_archived="true", limit=2)
    assert {i["conversation_id"] for i in r["items"]} == {a} and r["has_more"]
    assert s(anon, "secret", h, include_archived="true")["items"] == []  # out of scope: no results, no hint
    missing = anon.get("/api/search", params={"q": "secret", "conversation_id": cid}, headers=h)
    nonexist = anon.get("/api/search", params={"q": "secret", "conversation_id": "conv_nope"}, headers=h)
    assert missing.status_code == nonexist.status_code == 404
    assert missing.json()["detail"].replace(cid, "X") == nonexist.json()["detail"].replace("conv_nope", "X")
    # Scope removal applies to the next request, including one continuing an earlier cursor.
    client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": [d["b"]["id"]]})
    after = s(anon, "合同", h, include_archived="true", limit=2, cursor=r["next_cursor"])
    assert {i["conversation_id"] for i in after["items"]} <= {d["b"]["id"]}
    assert a not in str(after)
    # Deleted material disappears from results.
    client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": [a]})
    assert client.delete(f"/api/attachments/{d['f1']['id']}").status_code == 200
    assert {i["attachment_id"] for i in s(client, "合同.pdf", types="attachment")["items"]} == {d["f2"]["id"]}
    assert client.delete(f"/api/conversations/{a}").status_code == 200
    assert all(i["conversation_id"] != a for i in s(client, "合同", include_archived="true")["items"])
    assert s(anon, "合同", h)["items"] == []
    # Revocation and expiry: refused before searching.
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    fake.advance(days=31)
    assert anon.get("/api/search", params={"q": "合同"}, headers=h).status_code == 401
    clock_mod.set_clock(clock_mod.Clock())
    client.delete(f"/api/tokens/{tok['id']}")
    assert anon.get("/api/search", params={"q": "合同"}, headers=h).status_code == 401
    assert anon.get("/api/search", params={"q": "合同"}).status_code == 401


def test_mcp_search_matches_web_and_needs_read(client, anon):
    d = seed(client)
    a = d["a"]["id"]
    tok = make_token(client, "mcp searcher", [a, d["b"]["id"]], permissions=["read"])  # no export needed
    web = s(client, "合同", conversation_id=a)
    mcp = tool(anon, tok, "search_content", query="合同", conversation_id=a)
    assert [(i["type"], i["web_url"]) for i in mcp["items"]] == [(i["type"], i["web_url"]) for i in web["items"]]
    assert "excerpt_parts" not in mcp["items"][0] and mcp["count"] == len(mcp["items"]) and "notice" in mcp
    all_web = s(client, "合同", include_archived="true")
    all_mcp = tool(anon, tok, "search_content", query="合同", include_archived=True, limit=50)
    assert {i["conversation_id"] for i in all_mcp["items"]} == {a, d["b"]["id"]}  # never conversation c
    assert [i["web_url"] for i in all_mcp["items"]] == [i["web_url"] for i in all_web["items"] if i["conversation_id"] != d["c"]["id"]]
    page = tool(anon, tok, "search_content", query="合同", types=["attachment"], limit=1)
    nxt = tool(anon, tok, "search_content", query="合同", types=["attachment"], limit=1, cursor=page["next_cursor"])
    assert page["items"][0]["attachment_id"] != nxt["items"][0]["attachment_id"] and not nxt["has_more"]
    assert "not found" in tool(anon, tok, "search_content", query="secret", conversation_id=d["c"]["id"])["error"]
    assert "unknown result type" in tool(anon, tok, "search_content", query="x", types=["file"])["error"]
    # A write-only Recorder token gains no reading through search.
    writer = make_token(client, "writer only", [a], permissions=["create_conversations", "append_messages"])
    assert "'read' permission" in tool(anon, writer, "search_content", query="合同")["error"]
    assert anon.get("/api/search", params={"q": "合同"}, headers=bearer(writer)).status_code == 403
    # Full Recorder: sees only its own conversations.
    rec = make_token(client, "recorder", [], permissions=RECORDER)
    assert tool(anon, rec, "search_content", query="合同", include_archived=True)["items"] == []


def test_search_tool_is_listed_read_only(client, anon):
    tok = make_token(client, "lister", [new_conversation(client, "x")["id"]])
    tools = {t["name"]: t for t in mcp_post(anon, LIST, tok["token"]).json()["result"]["tools"]}
    t = tools["search_content"]
    assert t["annotations"]["readOnlyHint"] is True
    assert {"query", "conversation_id", "types", "date_from", "date_to", "include_archived", "cursor", "limit"} <= set(t["inputSchema"]["properties"])


def test_width_and_script_folding(client):
    """2026-11-11: stored text and queries are folded character by character (width, Traditional ->
    Simplified), so mixtures match each other; the stored characters are highlighted."""
    c = new_conversation(client, "折叠检查")
    m1 = send(client, c["id"], "前面一些文字。這是資料庫的說明，型號ＡＢＣ123。")["id"]  # mixed width in one word
    m2 = send(client, c["id"], "简体：资料库发布在 ａｂｃ１２３ 之后")["id"]
    m3 = send(client, c["id"], "混写：資料库 与 ABC１２３")["id"]  # mixed script and width within words
    for q in ("资料库", "資料庫", "資料库", "资料庫"):
        got = {i.get("message_id") for i in s(client, q, types="message")["items"]}
        assert {m1, m2, m3} <= got, (q, got)
    for q in ("abc123", "ABC123", "ＡＢＣ１２３", "ＡＢＣ123", "abc１２３", "ａBc12３"):
        got = {i.get("message_id") for i in s(client, q, types="message")["items"]}
        assert {m1, m2, m3} <= got, (q, got)
    hits = {i["message_id"]: i for i in s(client, "abc123", types="message")["items"]}
    marked = lambda h: "".join(t for t, on in h["excerpt_parts"] if on)  # noqa: E731
    assert marked(hits[m1]) == "ＡＢＣ123" and marked(hits[m2]) == "ａｂｃ１２３" and marked(hits[m3]) == "ABC１２３"
    hit = next(i for i in s(client, "资料库", types="message")["items"] if i.get("message_id") == m1)
    assert marked(hit) == "資料庫" and hit["excerpt"].startswith("前面一些文字"), hit  # original text, original chars
    assert not [i for i in s(client, "资料卡", types="message")["items"] if i.get("message_id") in (m1, m2, m3)]
    assert not [i for i in s(client, "abc124", types="message")["items"] if i.get("message_id") in (m1, m2, m3)]
    # Messages keep their original text.
    assert "型號ＡＢＣ123" in client.get(f"/api/conversations/{c['id']}/messages").json()["items"][0]["text"]


def test_python_and_sql_fold_agree(client):
    from sqlalchemy import text

    from app.db import session_scope
    from app.services.fold_table import FROM, TO
    from app.services.search import fold

    assert len(FROM) == len(TO) == len(set(FROM)) and fold(FROM) == TO
    sample = FROM + "普通文字 plain ASCII 123 !?" + "".join(chr(c) for c in range(0x4E00, 0x4E00 + 3000, 7))
    with session_scope() as db:
        assert db.execute(text("SELECT cv_fold(:s)"), {"s": sample}).scalar() == fold(sample)
        assert db.execute(text("SELECT char_length(cv_fold(:s)) = char_length(:s)"), {"s": sample}).scalar()


def test_conversation_filter_folds_too(client):
    c = new_conversation(client, "專案資料ＡＢＣ123")
    for q in ("专案资料", "專案", "abc", "ABC１２３", "专案資料ａｂｃ"):
        ids = [x["id"] for x in client.get("/api/conversations", params={"q": q}).json()["items"]]
        assert c["id"] in ids, q


def test_frontend_fold_table_matches(client):
    """frontend/src/fold.ts (palette filtering) is generated from the same table as cv_fold."""
    import json
    import re
    from pathlib import Path

    import pytest

    from app.services.fold_table import FROM, TO

    ts = Path(__file__).resolve().parents[2] / "frontend" / "src" / "fold.ts"
    if not ts.is_file():
        pytest.skip("frontend sources not present")
    body = ts.read_text(encoding="utf-8")
    assert json.loads(re.search(r"^const FROM = (.*);$", body, re.M).group(1)) == FROM
    assert json.loads(re.search(r"^const TO = (.*);$", body, re.M).group(1)) == TO


def test_task_filter_folds(client, anon):
    from .conftest import make_token

    c = new_conversation(client, "任務資料")
    ex = make_token(client, "执行端", [], permissions=["read", "append_messages", "upload_attachments", "execute_work"])
    r = client.post(f"/api/conversations/{c['id']}/work-items", json={"title": "整理ＡＢＣ123報告", "instructions": "x",
                                                                    "executor_token_id": ex["id"]})
    wid = r.json()["work_item"]["work_item_id"]
    for q in ("abc１２３", "报告", "任务资料"):
        items = client.get("/api/work-items", params={"q": q}).json()["items"]
        assert wid in [w["work_item_id"] for w in items], q
