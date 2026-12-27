"""Delivery is tied to the visible wake, not the last inbox edit or wall-clock order."""
import threading
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import text

from app.db import session_scope
from app.services import attention, mcp_events

from .conftest import make_token, new_conversation, send
from .test_agent_collaboration import PERMS
from .test_agent_messaging import note
from .test_mcp_connection import kinds, poll
from .test_recorder import tool


def pair(client, anon):
    cid = new_conversation(client, "协作回归")["id"]
    a, b = (make_token(client, name, [cid], permissions=PERMS) for name in ("甲", "乙"))
    note(anon, b, cid, "我来跟", "follow")
    return cid, a, b


def test_silent_reply_does_not_replace_wake(client, anon):
    cid, a, b = pair(client, anon)
    start = poll(anon, b)["cursor"]
    human = send(client, cid, "请跟进")
    original, = poll(anon, b, start)["events"]
    reply = note(anon, a, cid, "同伴备注", "comment")
    page = poll(anon, b, start)
    assert page["events"] == [original]
    wake = original["data"]
    assert wake["message_id"] == human["id"]
    row, = tool(anon, b, "list_agent_inbox")["items"]
    assert row["message_id"] == reply["message_id"] and row["version"] > wake["version"]
    tool(anon, b, "acknowledge_agent_inbox", entries=[{"id": wake["inbox_id"], "version": wake["version"]}])
    assert not poll(anon, b, start)["events"]
    assert tool(anon, b, "list_agent_inbox")["items"]  # The later note remains unread.
    send(client, cid, "再看一下")
    assert kinds(poll(anon, b, page["cursor"])) == ["conversation"]


def test_late_commit_survives_intervening_poll(client, anon, monkeypatch):
    cid, _, b = pair(client, anon)
    start = poll(anon, b)["cursor"]
    original = attention.notify
    inserted = threading.Event()
    release = threading.Event()

    def pending(db, tid, conv, kind, *args, **kwargs):
        value = original(db, tid, conv, kind, *args, **kwargs)
        if tid == b["id"] and kind == "conversation":
            inserted.set()
            assert release.wait(15)
        return value

    monkeypatch.setattr(attention, "notify", pending)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(send, client, cid, "新的进展")
        try:
            assert inserted.wait(10)
            # A later transaction commits first. The earlier write is still invisible.
            with session_scope() as db:
                db.execute(text("SELECT pg_current_xact_id()"))
            midway = poll(anon, b, start)
            assert kinds(midway) == []
        finally:
            release.set()
        human = future.result(timeout=10)
    after = poll(anon, b, midway["cursor"])
    assert kinds(after) == ["conversation"] and not after["truncated"]
    assert after["events"][0]["data"]["message_id"] == human["id"]
    assert not poll(anon, b, after["cursor"])["events"]


def test_page_window_excludes_newer_commits(client, anon):
    cid, a, b = pair(client, anon)
    start = poll(anon, b)["cursor"]
    for n in range(2):
        note(anon, a, cid, str(n), f"page-{n}", mention_token_ids=[b["id"]])
    first = poll(anon, b, start, maxEvents=1)
    assert first["hasMore"]
    send(client, cid, "翻页期间的新消息")
    second = poll(anon, b, first["cursor"], maxEvents=1)
    assert not second["hasMore"]
    assert kinds(first) + kinds(second) == ["mention", "mention"]
    assert first["events"][0]["eventId"] != second["events"][0]["eventId"]
    assert kinds(poll(anon, b, second["cursor"])) == ["conversation"]


def test_short_max_age_still_returns_recent_wakes(client, anon):
    cid, _, b = pair(client, anon)
    start = mcp_events._Cursor.decode(poll(anon, b)["cursor"])
    start.before.at -= 120_000_000
    human = send(client, cid, "最新消息")
    page = poll(anon, b, start.encode(), maxAgeMs=60_000)
    assert page["truncated"]
    assert [e["data"]["message_id"] for e in page["events"]] == [human["id"]]
    assert not poll(anon, b, page["cursor"], maxAgeMs=60_000)["truncated"]
