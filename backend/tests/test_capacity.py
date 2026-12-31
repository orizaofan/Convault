"""Executor capacity: a lightweight executor is not offered (and cannot claim) heavy work, declines keep a
task waiting with its reason without being offered again, and concurrent claims respect per-executor
and per-host limits (Steward passes included). Status values are what the helper measured."""

from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor

import pytest

from .conftest import make_token, new_conversation
from .test_recorder import tool
from .test_steward import configure
from .test_work import EXECUTOR, INTAKE

KEY = iter(f"cap-key-{i:05d}" for i in range(100000))
MB = 1024 * 1024
HOST = "ab" * 16


def status(caps, *, usable_mb=600, host=HOST, max_concurrent=1, host_slots=1):
    return {"convault_executor_status": 1, "host_id": host, "host_label": "tiny-vps", "runtime": "test",
            "capabilities": caps, "max_concurrent": max_concurrent, "host_max_concurrent": host_slots,
            "measurements": {"cpu_count": 1, "memory_limit_bytes": 1024 * MB, "usable_memory_bytes": usable_mb * MB,
                             "disk_free_bytes": 5000 * MB, "cgroup": "v2", "unavailable": ["cpu_quota_cores"]},
            "workload": {"running_jobs": 0, "slots": host_slots}}


def task(anon, intake, cid, title, executor, **kw):
    w = tool(anon, intake, "create_work_item", conversation_id=cid, title=title, instructions=f"{title}：请处理。",
             executor=executor, idempotency_key=next(KEY), **kw)
    assert w.get("saved"), w
    return w["work_item"]["work_item_id"]


def claim(anon, ex, wid):
    return tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))


def test_lightweight_executor_is_not_offered_heavy_work(client, anon):
    intake = make_token(client, "Grok", [], permissions=INTAKE)
    cid = tool(anon, intake, "create_conversation", title="动画", idempotency_key=next(KEY))["conversation_id"]
    tiny = make_token(client, "1 核小机", [], permissions=EXECUTOR)
    assert "convault_executor_status" in tool(anon, tiny, "report_executor_status", status={"cpu": 1})["error"]
    assert "permission" in tool(anon, intake, "report_executor_status", status=status(["text"]))["error"]
    rep = tool(anon, tiny, "report_executor_status", status=status(["text", "python"]))
    assert rep["saved"] and rep["status"]["fresh"] and "not verified" in rep["status"]["reported_by"]
    heavy = task(anon, intake, cid, "渲染视频", "1 核小机", requires={"capabilities": ["video"], "memory_mb": 2048})
    light = task(anon, intake, cid, "写说明", "1 核小机")
    work = tool(anon, tiny, "list_my_work")
    assert [i["work_item_id"] for i in work["items"]] == [light]
    assert [i["work_item_id"] for i in work["waiting"]] == [heavy] and "video processing" in work["waiting"][0]["not_offered"]
    assert "claim_work_item_args" not in work["waiting"][0]
    refused = claim(anon, tiny, heavy)
    assert "needs video processing" in refused["error"] and "2048 MB of memory, 600 MB usable" in refused["error"]
    ov = tool(anon, intake, "get_work_item", work_item_id=heavy)
    assert ov["work_item"]["status"] == "pending"  # not falsely "in progress"
    assert ov["work_item"]["waiting"]["sentence"] == "Waiting for an executor with video processing capability."
    assert ov["work_item"]["executor"]["name"] == "1 核小机"  # nothing was redirected


def test_decline_after_inspection_keeps_waiting_until_something_changes(client, anon):
    intake = make_token(client, "Grok", [], permissions=INTAKE)
    cid = tool(anon, intake, "create_conversation", title="OCR", idempotency_key=next(KEY))["conversation_id"]
    ex = make_token(client, "小机", [], permissions=EXECUTOR)
    tool(anon, ex, "report_executor_status", status=status(["text"]))
    wid = task(anon, intake, cid, "识别扫描件", "小机")
    a = tool(anon, ex, "assess_work_item", work_item_id=wid)
    assert a["fits"] and a["capacity_problem"] is None and a["instructions"][0]["kind"] == "instruction"
    key = next(KEY)
    d = tool(anon, ex, "decline_work_item", work_item_id=wid, reason="需要 tesseract，这台机器没有。",
             needs={"capabilities": ["ocr"]}, idempotency_key=key)
    assert d["saved"] and d["work_item"]["waiting"]["missing"] == ["ocr"]
    assert tool(anon, ex, "decline_work_item", work_item_id=wid, reason="需要 tesseract，这台机器没有。",
                needs={"capabilities": ["ocr"]}, idempotency_key=key)["replayed"]
    work = tool(anon, ex, "list_my_work")
    assert work["items"] == [] and "declined" in work["waiting"][0]["not_offered"]
    ov = tool(anon, intake, "get_work_item", work_item_id=wid)["work_item"]
    assert ov["status"] == "pending" and ov["waiting"]["sentence"] == "Waiting for an executor with OCR capability."
    assert ov["requirements"]["capabilities"] == ["ocr"] and ov["requirements"]["set_by"]["kind"] == "executor_estimate"
    # Re-reporting the same capabilities does not bring it back; gaining OCR does.
    tool(anon, ex, "report_executor_status", status=status(["text"]))
    assert tool(anon, ex, "list_my_work")["items"] == []
    tool(anon, ex, "report_executor_status", status=status(["text", "ocr"]))
    assert [i["work_item_id"] for i in tool(anon, ex, "list_my_work")["items"]] == [wid]
    assert claim(anon, ex, wid)["claimed"]
    assert tool(anon, intake, "get_work_item", work_item_id=wid)["work_item"]["waiting"] is None


def test_decline_uses_instants_across_database_timezones(client, anon):
    from sqlalchemy import text
    from app.db import session_scope
    from app.models import WorkItem
    from app.services.capacity import declined_by

    intake = make_token(client, "Coordinator", [], permissions=INTAKE)
    ex = make_token(client, "Writer", [], permissions=EXECUTOR)
    cid = tool(anon, intake, "create_conversation", title="Schedule", idempotency_key=next(KEY))["conversation_id"]
    tool(anon, ex, "report_executor_status", status=status(["text"]))
    wid = task(anon, intake, cid, "Draft", "Writer")
    assert tool(anon, ex, "decline_work_item", work_item_id=wid, reason="Waiting for the final list",
                idempotency_key=next(KEY))["saved"]
    tool(anon, ex, "report_executor_status", status=status(["text"]))

    def check_waiting(expected):
        for zone in ("Asia/Singapore", "UTC", "America/Los_Angeles"):
            with session_scope() as db:
                db.execute(text("SELECT set_config('TimeZone', :zone, true)"), {"zone": zone})
                item = db.get(WorkItem, wid)
                assert declined_by(db, item, item.executor_token_id) is expected, zone

    check_waiting(True)
    assert not tool(anon, ex, "list_my_work")["items"]
    tool(anon, intake, "add_work_input", work_item_id=wid, kind="follow_up",
         text="Final list attached", idempotency_key=next(KEY))
    check_waiting(False)
    assert [i["work_item_id"] for i in tool(anon, ex, "list_my_work")["items"]] == [wid]


def test_one_active_task_per_executor_and_steward_counts(client, anon):
    intake = make_token(client, "Grok", [], permissions=INTAKE)
    cid = tool(anon, intake, "create_conversation", title="两件事", idempotency_key=next(KEY))["conversation_id"]
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)  # never reported: default limit 1
    w1, w2 = task(anon, intake, cid, "一", "执行端"), task(anon, intake, cid, "二", "执行端")
    with ThreadPoolExecutor(2) as pool:
        res = list(pool.map(lambda w: claim(anon, ex, w), [w1, w2]))
    ok = [r for r in res if r.get("claimed")]
    assert len(ok) == 1 and any("limit is 1" in r.get("error", "") for r in res), res
    poll = tool(anon, ex, "list_my_work")
    assert "Do not claim more now" in poll["capacity"]
    assert not any("claim_work_item_args" in item for item in poll["items"])
    # A Steward pass for the same executor waits for the slot too.
    aid = configure(client, ex, [cid])["assignment_id"]
    st = tool(anon, ex, "claim_steward_run", assignment_id=aid, idempotency_key=next(KEY))
    assert "limit is 1" in st["error"] and "stays due" in st["error"]
    tool(anon, ex, "submit_work_result", run_id=ok[0]["run_id"], summary="完成。", idempotency_key=next(KEY))
    assert tool(anon, ex, "claim_steward_run", assignment_id=aid, idempotency_key=next(KEY))["claimed"]


def test_executors_sharing_a_host_share_its_slots(client, anon):
    intake = make_token(client, "Grok", [], permissions=INTAKE)
    cid = tool(anon, intake, "create_conversation", title="同一台机器", idempotency_key=next(KEY))["conversation_id"]
    a = make_token(client, "Codex", [], permissions=EXECUTOR)
    b = make_token(client, "Claude", [], permissions=EXECUTOR)
    for ex in (a, b):  # each may run 2, the host only 1
        tool(anon, ex, "report_executor_status", status=status(["text"], max_concurrent=2, host_slots=1))
    wa, wb = task(anon, intake, cid, "甲", "Codex"), task(anon, intake, cid, "乙", "Claude")
    with ThreadPoolExecutor(2) as pool:
        res = list(pool.map(lambda x: claim(anon, x[0], x[1]), [(a, wa), (b, wb)]))
    ok = [r for r in res if r.get("claimed")]
    assert len(ok) == 1 and any("host tiny-vps" in r.get("error", "") for r in res), res
    loser = b if res[0].get("claimed") else a
    other = wb if loser is b else wa
    winner = a if loser is b else b
    tool(anon, winner, "submit_work_result", run_id=ok[0]["run_id"], summary="完成。", idempotency_key=next(KEY))
    assert claim(anon, loser, other)["claimed"]
    # A different host is not affected.
    c = make_token(client, "AGY", [], permissions=EXECUTOR)
    tool(anon, c, "report_executor_status", status=status(["text"], host="cd" * 16))
    assert claim(anon, c, task(anon, intake, cid, "丙", "AGY"))["claimed"]


def test_revoked_host_report_does_not_limit_a_replacement(client, anon):
    intake = make_token(client, "Intake", [], permissions=INTAKE)
    cid = tool(anon, intake, "create_conversation", title="换机", idempotency_key=next(KEY))["conversation_id"]
    old = make_token(client, "Old", [], permissions=EXECUTOR)
    new = make_token(client, "New", [], permissions=EXECUTOR)
    for ex, slots in [(old, 1), (new, 2)]:
        tool(anon, ex, "report_executor_status", status=status(["text"], max_concurrent=2, host_slots=slots))
    assert client.delete(f"/api/tokens/{old['id']}").is_success
    for title in ("甲", "乙"):
        assert claim(anon, new, task(anon, intake, cid, title, "New"))["claimed"]


def test_helper_measures_and_enforces(client, anon, tmp_path, monkeypatch):
    """The helper's status output is accepted as is; its run command applies the limits it reports."""
    import json
    import subprocess
    from pathlib import Path

    helper = Path(__file__).resolve().parents[2] / "agent" / "convault_workspace.py"
    st = subprocess.run([sys.executable, "-I", str(helper), "status", "--capabilities", "text,python",
                         "--work-dir", str(tmp_path), "--slot-dir", str(tmp_path / "slots")],
                        capture_output=True, text=True, timeout=60)
    status = json.loads(st.stdout)
    m = status["measurements"]
    assert status["convault_executor_status"] == 1 and len(status["host_id"]) == 32
    assert "usable_memory_bytes" in m or "usable_memory_bytes" in m["unavailable"]
    ex = make_token(client, "本机", [], permissions=EXECUTOR)
    assert tool(anon, ex, "report_executor_status", status=status)["status"]["capabilities"] == ["text", "python"]
    monkeypatch.setenv("CONVAULT_TOKEN_REVIEW", "test-only")
    isolated = subprocess.run([sys.executable, "-I", str(helper), "run", "--slot-dir", str(tmp_path / "slots"),
                               "--", sys.executable, "-c", "import os; assert 'CONVAULT_TOKEN_REVIEW' not in os.environ"],
                              capture_output=True, timeout=60)
    assert isolated.returncode == 0
    run = subprocess.run([sys.executable, "-I", str(helper), "run", "--slot-dir", str(tmp_path / "slots"),
                          "--mem-mb", "150", "--timeout", "20", "--", sys.executable, "-c",
                          "x = bytearray(400 * 1024 * 1024)"], capture_output=True, text=True, timeout=60)
    rep = json.loads(run.stderr[run.stderr.index('{\n "convault_run_report"'):])
    if sys.platform == "darwin":
        assert run.returncode == 137 and rep["outcome"] == "memory_limit"
        assert rep["peak_rss_mb"] > 150
        assert "macOS RSS monitor" in rep["enforced"]["memory"]
        assert any("hard address-space" in line for line in rep["not_enforced"])
    else:
        assert run.returncode == 1 and "MemoryError" in run.stderr
        assert rep["enforced"]["memory"].startswith("address space <= 150 MB") and rep["not_enforced"]
    # A held slot makes a second job on the same host wait or give up (exit 75).
    holder = subprocess.Popen([sys.executable, "-I", str(helper), "run", "--slot-dir", str(tmp_path / "slots"), "--",
                               sys.executable, "-c", "import time; time.sleep(8)"], stderr=subprocess.DEVNULL)
    try:
        import time

        time.sleep(1.5)
        busy = subprocess.run([sys.executable, "-I", str(helper), "run", "--slot-dir", str(tmp_path / "slots"), "--",
                               sys.executable, "-c", "print('should not run')"], capture_output=True, text=True, timeout=30)
        assert busy.returncode == 75 and "should not run" not in busy.stdout and '"no_slot"' in busy.stderr
    finally:
        holder.kill()
        holder.wait()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS memory monitor")
def test_mac_helper_monitors_descendants_and_releases_slot(tmp_path):
    import json
    import subprocess
    from pathlib import Path

    helper = Path(__file__).resolve().parents[2] / "agent" / "convault_workspace.py"

    def run(script):
        return subprocess.run([sys.executable, "-I", str(helper), "run", "--slot-dir", str(tmp_path / "slots"),
                               "--mem-mb", "96", "--timeout", "5", "--", sys.executable, "-c", script],
                              capture_output=True, text=True, timeout=10)

    child = "import time; x = bytearray(160 << 20); time.sleep(8)"
    over = run(f"import subprocess, sys; subprocess.run([sys.executable, '-c', {child!r}])")
    assert over.returncode == 137 and json.loads(over.stderr)["outcome"] == "memory_limit"
    small = run("print('ok')")
    assert small.returncode == 0 and small.stdout.strip() == "ok"
    assert json.loads(small.stderr)["outcome"] == "finished"


def test_preflight_skips_live_steward_lease_but_keeps_manual_summaries(monkeypatch):
    import convault_workspace as helper

    class Client:
        def __init__(self, *args, **kwargs):
            pass

        def initialize(self):
            pass

        def call(self, *args):
            return {"steward": [item]}

    monkeypatch.setattr(helper, "MCPClient", Client)
    item = {"due": True, "active_run": {"lease_expired": False}}
    assert not helper.check_has_work("test", "fake")["actionable"]
    item["active_run"]["lease_expired"] = True
    assert helper.check_has_work("test", "fake")["actionable"]
    item.update(due=False, active_run=None, summary_requests=[{}])
    assert helper.check_has_work("test", "fake")["actionable"]
