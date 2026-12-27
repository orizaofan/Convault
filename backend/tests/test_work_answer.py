"""Answering an executor's question from the conversation (2026-11-14): the answer names the question it
answers and is checked under the work item's lock, so it never lands on a question that was answered or
replaced meanwhile; a retry with the same client key returns the same answer; two answers at once save
one; files uploaded in the answer flow are attached to the answer message itself."""

from __future__ import annotations

import threading

from fastapi.testclient import TestClient

from .conftest import upload
from .test_recorder import tool
from .test_work import setup
from .test_work_continue import task

KEY = iter(f"ans-key-{i:05d}" for i in range(100000))


def ask(anon, ex, wid, text):
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))["run_id"]
    q = tool(anon, ex, "request_user_input", run_id=run, question=text, idempotency_key=next(KEY))
    assert q["status"] == "waiting_for_user", q
    return client_question(anon, ex, wid)


def client_question(anon, ex, wid):
    return tool(anon, ex, "get_work_item", work_item_id=wid)["open_question"]


def answers(client, cid, wid):
    return [m for m in client.get(f"/api/conversations/{cid}/messages").json()["items"]
            if m["work"] and m["work"]["work_item_id"] == wid and m["work"]["kind"] == "answer"]


def answer(client, wid, qid, text, **extra):
    return client.post(f"/api/work-items/{wid}/inputs", json={"kind": "answer", "text": text, "question_id": qid, **extra})


def test_answer_is_bound_to_the_open_question(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, "摘要", ex)
    q1 = ask(anon, ex, wid, "用中文还是英文？")
    ov = client.get(f"/api/work-items/{wid}").json()
    assert ov["open_question"]["message_id"] == q1["message_id"]

    # A key, a bound answer: saved once; the retry returns the same message, also after the question closed.
    r = answer(client, wid, q1["message_id"], "中文", client_message_id="cm-answer-0001")
    assert r.status_code == 201, r.text
    first = r.json()
    again = answer(client, wid, q1["message_id"], "中文", client_message_id="cm-answer-0001")
    assert again.status_code == 201 and again.json()["replayed"] and again.json()["message_id"] == first["message_id"]
    saved = answers(client, cid, wid)
    assert len(saved) == 1 and saved[0]["work"].get("answers_question_id") == q1["message_id"]
    assert client.get(f"/api/work-items/{wid}").json()["work_item"]["status"] == "pending"

    # The same question again with a new key: already answered, nothing saved.
    r = answer(client, wid, q1["message_id"], "英文", client_message_id="cm-answer-0002")
    assert r.status_code == 409 and r.json()["code"] == "question_answered", r.text
    assert len(answers(client, cid, wid)) == 1

    # A newer question replaces it: an answer to the old one is refused and names the current one.
    q2 = ask(anon, ex, wid, "需要附图表吗？")
    r = answer(client, wid, q1["message_id"], "要", client_message_id="cm-answer-0003")
    assert r.status_code == 409 and r.json()["code"] == "question_superseded", r.text
    assert r.json()["current_question"]["message_id"] == q2["message_id"]
    # A key reused for different content in another task, or a non-question id: refused, nothing saved.
    assert answer(client, wid, cid, "x").status_code in (400, 422)
    assert len(answers(client, cid, wid)) == 1
    # The executor receives exactly the one bound answer.
    r = answer(client, wid, q2["message_id"], "要，一张柱状图", client_message_id="cm-answer-0004")
    assert r.status_code == 201, r.text
    claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))
    got = [i for i in claim["context"]["instructions"] if i["kind"] == "answer"]
    assert [i["text"] for i in got] == ["中文", "要，一张柱状图"], got


def test_concurrent_answers_save_one(client, anon, app):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, "并发", ex)
    q = ask(anon, ex, wid, "选哪个？")
    cookies = dict(client.cookies)
    headers = {"X-CSRF-Token": client.headers.get("X-CSRF-Token", "")}
    results: list[int] = []

    def go(i: int):
        with TestClient(app, base_url=str(client.base_url)) as c:
            c.cookies.update(cookies)
            c.headers.update(headers)
            results.append(answer(c, wid, q["message_id"], f"答案 {i}", client_message_id=f"cm-race-{i:04d}").status_code)

    threads = [threading.Thread(target=go, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == [201, 409, 409, 409], results
    assert len(answers(client, cid, wid)) == 1


def test_files_uploaded_with_the_answer(client, anon):
    _, ex, cid, note, _ = setup(client, anon)
    wid = task(client, cid, "附件", ex)
    q = ask(anon, ex, wid, "有最新的报价单吗？")
    att = upload(client, cid, "报价单.csv", "item,price\nA,12\n".encode(), "text/csv")
    r = answer(client, wid, q["message_id"], "附上报价单", attachment_ids=[att["id"]],
               material_ids=[note["message_id"]], client_message_id="cm-files-0001")
    assert r.status_code == 201, r.text
    [m] = answers(client, cid, wid)
    assert [a["original_name"] for a in m["attachments"]] == ["报价单.csv"]
    claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))
    mats = tool(anon, ex, "get_work_item", work_item_id=wid)["materials"]
    assert note["message_id"] in {x.get("id") or x.get("message_id") for x in mats}, mats
    assert any(a["original_name"] == "报价单.csv" for i in claim["context"]["instructions"] if i["kind"] == "answer"
               for a in i.get("files", [])) or att["id"] in str(tool(anon, ex, "get_work_item", work_item_id=wid)), claim


def test_question_offers_ready_answers(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, "选项", ex)
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))["run_id"]

    def request(options, key=None):
        return tool(anon, ex, "request_user_input", run_id=run, question="用中文还是英文？",
                    options=options, idempotency_key=key or next(KEY))

    # Anything that cannot be shown as clear, distinct answers is refused and the attempt goes on.
    for bad in ([], [{"label": "中文"}], [{"label": str(i)} for i in range(5)],
                [{"label": "中文"}, {"label": " 中文 "}], [{"label": "中文"}, {"label": " "}],
                [{"label": "中文"}, {"label": "x" * 81}], [{"label": "中文"}, {"label": "英文", "detail": "x" * 201}],
                [{"label": "中文"}, {"label": "英文", "url": "https://example.com"}],
                [{"label": "中文", "recommended": "yes"}, {"label": "英文"}],
                [{"label": "中文", "recommended": True}, {"label": "英文", "recommended": True}]):
        refused = request(bad)
        assert "Nothing was saved" in refused.get("error", ""), (bad, refused)
    assert client.get(f"/api/work-items/{wid}").json()["work_item"]["status"] == "in_progress"

    options = [{"label": "中文", "detail": "  读者都在国内 ", "recommended": True}, {"label": "英文", "recommended": False}]
    stored = [{"label": "中文", "detail": "读者都在国内", "recommended": True}, {"label": "英文"}]
    key = next(KEY)
    asked = request(options, key)
    assert request(options, key)["replayed"]
    q = client.get(f"/api/work-items/{wid}").json()["open_question"]
    assert q["message_id"] == asked["message_id"] and q["options"] == stored
    message = next(m for m in client.get(f"/api/conversations/{cid}/messages").json()["items"] if m["id"] == q["message_id"])
    assert message["work"]["options"] == stored and message["text"] == "用中文还是英文？"

    r = answer(client, wid, q["message_id"], "中文", client_message_id="cm-option-0001")
    assert r.status_code == 201, r.text
    # Whoever continues sees which answers were on offer, not only the one chosen.
    resume = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))["context"]["resume"]
    decision = resume["decisions"][-1]
    assert decision["text"] == "中文" and decision["answers"]["options"] == stored


def test_question_without_options_is_unchanged(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, "无选项", ex)
    assert "options" not in ask(anon, ex, wid, "截止日期是哪天？")
