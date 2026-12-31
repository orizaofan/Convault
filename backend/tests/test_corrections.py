"""Personal correction checks go through the real HTTP write and MCP permission paths."""
from .conftest import make_token, new_conversation, send
from .test_recorder import tool
from .test_steward import configure
from .test_work import EXECUTOR


def reply(client, parent, text, **kwargs):
    r = client.post(f"/api/conversations/{parent['conversation_id']}/messages",
                    json={"reply_to_message_id": parent["id"], "text": text, **kwargs})
    assert r.status_code in (200, 201), r.text
    return r.json()


def setup_check(client):
    cid = new_conversation(client, "排班")["id"]
    ex = make_token(client, "管家", [], permissions=EXECUTOR)
    configure(client, ex, [cid])
    src = send(client, cid, "384 单，每人最多 48 单。")
    draft = reply(client, src, "测算：至少 8 人。")
    return cid, ex, src, draft


def reviews(anon, ex):
    return [pair for row in tool(anon, ex, "list_my_work").get("steward", [])
            for pair in row.get("correction_reviews", [])]


def check(anon, ex, key, **kw):
    return tool(anon, ex, "steward_review_correction", **key, **kw)


def messages(client, cid):
    return client.get(f"/api/conversations/{cid}/messages").json()["items"]


def test_review_scoped_quiet_idempotent(client, anon):
    cid, ex, src, draft = setup_check(client)
    summary = reply(client, draft, "现有 8 人刚好覆盖。", reference_message_ids=[src["id"]])
    notice = reply(client, src, "通知：周一照常服务。")
    send(client, cid, "另一个月 384 单。")
    for text in ("假如更正为 385 单呢？", "更正为 385 单可能吗？", "不要更正。"):
        assert not reply(client, src, text).get("correction_check")
    assert not reviews(anon, ex)
    text = "确认了，是 385 单，其他口径不变。"
    correction = reply(client, src, text, client_message_id="same-correction-key")
    assert correction.get("correction_check") == {"state": "pending", "more": False}, correction
    assert reply(client, src, text, client_message_id="same-correction-key")["id"] == correction["id"]
    key, = reviews(anon, ex)
    data = check(anon, ex, key)
    assert {r["seq"] for r in data["targets"]} == {draft["seq"], summary["seq"], notice["seq"]}, data
    assert data["original"]["text"] == src["text"]
    findings = [
        {"seq": draft["seq"], "status": "changed", "reason": "8 × 48 = 384", "draft": "至少需要 9 人。"},
        {"seq": summary["seq"], "status": "changed", "reason": "还差 1 单", "draft": "缺 1 单，处理方式待定。"},
        {"seq": notice["seq"], "status": "unchanged", "reason": "服务时间不变。"},
    ]
    for bad in [[], findings[:-1], findings * 2, [dict(findings[0], seq=src["seq"])], [dict(findings[0], draft="")]]:
        assert "error" in check(anon, ex, key, findings=bad)
    assert check(anon, ex, key, findings=findings)["saved"]
    assert check(anon, ex, key, findings=findings)["replayed"]
    assert not reviews(anon, ex)
    rows = messages(client, cid)
    assert len(rows) == correction["seq"]
    assert rows[1]["text"] == draft["text"]
    assert rows[-1]["correction_check"] == {"state": "done", "findings": findings, "more": False, "decision": ""}
    assert not client.get("/api/work-items?status=open").json()["items"]


def test_newer_correction_withdrawal_and_edit_invalidate(client, anon):
    cid, ex, src, draft = setup_check(client)
    m = reply(client, src, "更正：385 单")
    first, = reviews(anon, ex)
    updated = client.patch(f"/api/messages/{m['id']}", json={"text": "更正：386 单", "base_revision": 0})
    assert updated.status_code == 200
    second, = reviews(anon, ex)
    assert second != first and "error" in check(anon, ex, first)
    latest = reply(client, src, "更正：387 单")
    third, = reviews(anon, ex)
    assert "error" in check(anon, ex, second)
    assert [r["seq"] for r in check(anon, ex, third)["targets"]] == [draft["seq"]]
    assert check(anon, ex, third, findings=[{"seq": draft["seq"], "status": "uncertain",
                                           "reason": "尚未定排班。"}], decision="增派一人还是调整排班？")["saved"]
    assert messages(client, cid)[-1]["correction_check"]["decision"]
    reply(client, latest, "撤回更正")
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))
    assert "error" in check(anon, ex, third)
    reply(client, src, "更正：388 单")
    fourth, = reviews(anon, ex)
    assert client.patch(f"/api/messages/{draft['id']}", json={"text": "新版本", "base_revision": 0}).is_success
    assert "error" in check(anon, ex, fourth)
    reply(client, src, "更正：389 单")
    fifth, = reviews(anon, ex)
    assert client.delete(f"/api/messages/{src['id']}").is_success
    assert "error" in check(anon, ex, fifth)
    assert not reviews(anon, ex)


def test_authority_rechecked_and_no_false_prompts(client, anon):
    cid, ex, src, draft = setup_check(client)
    other = make_token(client, "另一个执行者", [cid], permissions=EXECUTOR)
    reply(client, src, "更正：385 单")
    key, = reviews(anon, ex)
    assert not reviews(anon, other) and "error" in check(anon, other, key)
    for kw in ({"paused": True}, {"actions": {"propose": False}}):
        configure(client, ex, [cid], **kw)
        assert not reviews(anon, ex) and "error" in check(anon, ex, key)
    configure(client, ex, [cid])
    assert check(anon, ex, key, dismiss=True)["saved"]
    assert not messages(client, cid)[-1].get("correction_check")
    configure(client, ex, [cid], paused=True)
    assert not reply(client, src, "更正：390 单").get("correction_check")
    configure(client, ex, [cid])
    assert not reviews(anon, ex)
    reply(client, src, "更正：391 单")
    key, = reviews(anon, ex)
    assert client.delete(f"/api/tokens/{ex['id']}").is_success
    assert "error" in check(anon, ex, key)


def test_time_and_linked_work_result(client, anon):
    cid = new_conversation(client, "发布")["id"]
    ex = make_token(client, "管家", [], permissions=EXECUTOR)
    configure(client, ex, [cid])
    src = send(client, cid, "周五 22 点割接。")
    r = client.post(f"/api/conversations/{cid}/work-items", json={
        "title": "纪要", "instructions": "整理时间", "material_ids": [src["id"]], "executor_token_id": ex["id"]})
    wid = r.json()["work_item"]["work_item_id"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="correction-claim")
    result = tool(anon, ex, "submit_work_result", run_id=run["run_id"], summary="周五 22 点割接。",
                  idempotency_key="correction-result")
    assert result.get("saved"), result
    reply(client, src, "更正：周五 22 点是割接开始时间，完成时间未定。")
    key, = reviews(anon, ex)
    target, = check(anon, ex, key)["targets"]
    assert "周五 22 点" in target["text"]
    assert check(anon, ex, key, findings=[{"seq": target["seq"], "status": "unchanged",
                                          "reason": "只记载割接时间，没有承诺完成时间。"}])["saved"]
    assert not messages(client, cid)[-1]["correction_check"]["decision"]
    # A replacement delivery retires advice about the previous version.
    assert client.post(f"/api/work-items/{wid}/continue", json={"text": "补充时间说明"}).is_success
    next_run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="correction-claim2")
    assert tool(anon, ex, "submit_work_result", run_id=next_run["run_id"], summary="周五 22 点开始割接。",
                inputs_through_seq=next_run["context"]["instructions"][-1]["seq"], idempotency_key="correction-result2")["saved"]
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))


def test_between_passes_excerpt_and_private_display(client, anon):
    from .test_steward import claim, finish
    cid, ex, src, draft = setup_check(client)
    aid = client.get("/api/steward").json()["assignment_id"]
    finish(anon, ex, claim(anon, ex, aid)["run_id"])
    assert not tool(anon, ex, "list_my_work")["steward"]
    assert not reply(client, src, "更正：391 单", reference_message_ids=[draft["id"]]).get("correction_check")
    reply(client, src, "更正：392 单")
    pending, = tool(anon, ex, "list_my_work")["steward"]
    assert not pending["due"]
    key, = pending["correction_reviews"]
    item = {"seq": draft["seq"], "status": "changed", "reason": "8 × 48 = 384", "draft": "至少需要 9 人。"}
    assert "error" in check(anon, ex, key, findings=[dict(item, original="编造的原文")])
    assert "error" in check(anon, ex, key, findings=[item], impact="https://example.com/dl/123456789")
    assert check(anon, ex, key, findings=[dict(item, original="至少 8 人")], impact="还差 8 单")["saved"]
    assert messages(client, cid)[-1]["correction_check"]["impact"] == "还差 8 单"
    assert "correction_check" not in tool(anon, ex, "get_messages", conversation_id=cid)["items"][-1]
    assert not tool(anon, ex, "list_my_work")["steward"]
    assert client.delete(f"/api/messages/{draft['id']}").is_success
    assert not messages(client, cid)[-1].get("correction_check")


def test_bounded_and_explicit_sources_only(client, anon):
    cid, ex, src, draft = setup_check(client)
    other = send(client, cid, "去年同日 384 单")
    assert not reply(client, other, "更正：385 单").get("correction_check")
    for i in range(8):
        reply(client, src, f"第 {i} 版")
    reply(client, src, "长文本" * 2000)
    assert reply(client, src, "更正：385 单")["correction_check"]["more"]
    key, = reviews(anon, ex)
    data = check(anon, ex, key)
    assert len(data["targets"]) == 8 and data["targets"][-1]["truncated"]
    assert draft["seq"] not in [r["seq"] for r in data["targets"]]
    assert check(anon, ex, key, findings=[{"seq": t["seq"], "status": "unchanged", "reason": "需核实"}
                                          for t in data["targets"]])["saved"]
    assert messages(client, cid)[-1]["correction_check"]["findings"][-1]["status"] == "uncertain"


def test_quoting_the_latest_correction_keeps_original_basis(client, anon):
    cid, ex, src, draft = setup_check(client)
    first = reply(client, src, "更正：385 单")
    key, = reviews(anon, ex)
    second = reply(client, first, "再更正一下，是 386 单。")
    replacement, = reviews(anon, ex)
    assert replacement["message_id"] == second["id"] and "error" in check(anon, ex, key)
    data = check(anon, ex, replacement)
    assert data["original"]["text"] == src["text"]
    assert data["previous"]["text"] == first["text"]
    assert [t["seq"] for t in data["targets"]] == [draft["seq"]]
    reply(client, src, "上次更正作废。")
    assert not reviews(anon, ex)
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))


def test_narrowed_scope_blocks_read_and_write(client, anon):
    cid, ex, src, draft = setup_check(client)
    other = new_conversation(client, "另外的会话")["id"]
    reply(client, src, "更正：385 单")
    key, = reviews(anon, ex)
    assert check(anon, ex, key)["targets"]
    assert client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": [other]}).is_success
    assert not reviews(anon, ex)
    assert "error" in check(anon, ex, key)
    assert "error" in check(anon, ex, key, findings=[
        {"seq": draft["seq"], "status": "unchanged", "reason": "不应写入"}])
    assert not reply(client, src, "更正：388 单").get("correction_check")
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))


def test_casual_corrections_and_followup_questions(client, anon):
    cid, ex, src, draft = setup_check(client)
    for text in ("384 单改成 385 单，其他不变。", "刚核实过，实际 385 单，按这个数算。",
                 "更正：是 385 单。能否帮我核对一下？", "之前的 384 单有误，实际 385 单，请给调整建议。",
                 "核对过了，最终是 385 单。", "更正：是 385 单，能帮忙看看影响吗？"):
        sent = reply(client, src, text)
        assert sent.get("correction_check"), text
        key, = reviews(anon, ex)
        assert [i["seq"] for i in check(anon, ex, key)["targets"]] == [draft["seq"]]
    for text in ("更正说明的写法可以参考“385 单”，这只是培训示例，真实订单数不变。",
                 "更正：385 单？还没确认。", "如果改成 385 单，帮忙核算。", "能否把这里更正为 385 单？",
                 "建议从 384 单改成 385 单。", "更正：是 385 单，能否确认数字属实？",
                 "核对过了，最终是 385 单吗？", "更正：暂定 385 单，请给建议。",
                 "更正：385 单。能否帮我核对一下？还未确认。", "假设是 385 单。请帮我算一下。"):
        assert not reply(client, src, text).get("correction_check"), text
        assert reviews(anon, ex) == [key]


def test_cited_deliverables_survive_change_and_conditional_wording(client, anon):
    cid, ex, src, draft = setup_check(client)
    notice = reply(client, src, "内部通知：例会由周五 15 点改为 16 点，会议室 B。")
    plan = reply(client, src, "备选预案：如果只有 30 人到场，改为 3 桌。")
    conditional = reply(client, src, "如果只有 30 人到场，改为 3 桌。")
    assert not reviews(anon, ex)
    first = reply(client, src, "更正：例会是周五 17 点。")
    reply(client, first, "撤回更正")
    reply(client, src, "更正：周五 18 点。")
    key, = reviews(anon, ex)
    targets = check(anon, ex, key)["targets"]
    assert {r["seq"] for r in targets} == {m["seq"] for m in (draft, notice, plan, conditional)}


def test_retired_reply_can_be_rewritten_as_a_draft(client, anon):
    cid, ex, src, draft = setup_check(client)
    old = reply(client, src, "确认了，是 385 单。")
    key, = reviews(anon, ex)
    reply(client, src, "确认了，是 386 单。")
    latest, = reviews(anon, ex)
    assert "error" in check(anon, ex, key, dismiss=True)
    assert not reply(client, old, "更正：387 单。").get("correction_check")
    assert reviews(anon, ex) == [latest]
    assert client.patch(f"/api/messages/{old['id']}", json={
        "base_revision": 0, "text": "通知：分批规则由一批改为两批。"}).is_success
    reply(client, src, "更正：388 单。")
    current, = reviews(anon, ex)
    assert {t["seq"] for t in check(anon, ex, current)["targets"]} == {old["seq"], draft["seq"]}


def test_check_only_cannot_become_an_approval_prompt(client, anon):
    cid, ex, src, draft = setup_check(client)
    for prompt in ("更正：是 385 单。能否帮我核对一下？", "更正：385 单。只需核算。",
                   "之前的 384 单有误，实际 385 单，请给调整建议。"):
        reply(client, src, prompt)
        key, = reviews(anon, ex)
        assert "decision 必须留空" in check(anon, ex, key)["instructions"]
        findings = [{"seq": draft["seq"], "status": "changed", "reason": "8 人最多处理 384 单。",
                     "draft": "至少需要 9 人。"}]
        assert check(anon, ex, key, findings=findings, impact="还差 1 单。", decision="是否增派一人？")["saved"]
        result = messages(client, cid)[-1]["correction_check"]
        assert not result["decision"] and result["impact"] == "还差 1 单。" and result["findings"] == findings


def test_editing_latest_nested_correction_keeps_source_without_reviving_old_checks(client, anon):
    cid, ex, src, draft = setup_check(client)
    first = reply(client, src, "更正：385 单")
    second = reply(client, first, "再更正：386 单")
    stale, = reviews(anon, ex)
    assert client.patch(f"/api/messages/{second['id']}", json={"text": "更正：387 单", "base_revision": 0}).is_success
    current, = reviews(anon, ex)
    assert "error" in check(anon, ex, stale)
    data = check(anon, ex, current)
    assert data["original"]["text"] == src["text"]
    assert data["previous"]["text"] == first["text"]
    assert data["correction"]["text"] == "更正：387 单"
    assert [t["seq"] for t in data["targets"]] == [draft["seq"]]
    reply(client, src, "更正：388 单")
    latest, = reviews(anon, ex)
    assert client.patch(f"/api/messages/{second['id']}", json={"text": "更正：389 单", "base_revision": 1}).is_success
    assert reviews(anon, ex) == [latest]


def test_deferred_or_discussion_only_never_creates_or_replaces_a_check(client, anon):
    cid, ex, src, draft = setup_check(client)
    reply(client, src, "更正：是 384 单。")
    current, = reviews(anon, ex)
    for text in ("更正：预计 385 单，还在等对方回复，先别改。", "更正：385 单，仅供讨论，未定。",
                 "更正为 385 单，暂时不要修改。", "更正：385 单，等确认后再更新。",
                 "更正：385 单，尚未敲定。", "更正：385 单，先别动，能帮我核对一下吗？",
                 "更正：385 单，只是讨论。", "更正：385 单，未定。", "更正：385 单，先别更正。",
                 "更正：385 单，等对方回复。", "更正：385 单，别改。"):
        assert not reply(client, src, text).get("correction_check"), text
        assert reviews(anon, ex) == [current]
    assert not any(m.get("correction_check") for m in messages(client, cid)[3:])
    reply(client, src, "更正：实际 386 单。")
    latest, = reviews(anon, ex)
    assert [t["seq"] for t in check(anon, ex, latest)["targets"]] == [draft["seq"]]


def test_checked_fact_and_impact_request_are_not_questions_about_truth(client, anon):
    cid, ex, src, draft = setup_check(client)
    for text in ("刚查了，周一其实是 385 单，其他不变。", "我刚查了一下，周一实际是 385 单。",
                 "更正：385 单。可以帮我看看哪些地方需要改吗？", "更正：385 单，能帮我看看哪里要调整吗？",
                 "更正：385 单。请帮我检查一下哪些内容需要修改。",
                 "更正：周五 22 点是开始时间，恢复时间未定。",
                 "更正：两场分别改为 25 人、30 人。", "更正：服务级别调整为一级。"):
        assert reply(client, src, text).get("correction_check"), text
        current, = reviews(anon, ex)
        data = check(anon, ex, current)
        if "帮我" in text:
            assert "decision 必须留空" in data["instructions"]
    for text in ("刚查了，周一其实是 385 单吗？", "刚查了，周一其实是 385 单？可以帮我看看哪里要改吗？",
                 "更正：385 单。可以帮我看看是不是这个数吗？", "刚查了，周一其实是 385 单，还没确认。",
                 "更正：是 385 单吗，帮我核对一下？", "刚查了，周一的排班。", "周一其实是 385 单吗？",
                 "培训示例：刚查了，周一其实是 385 单。", "更正：385 单？请给调整建议。"):
        assert not reply(client, src, text).get("correction_check"), text
        assert reviews(anon, ex) == [current]


def test_advice_is_requested_only_when_wanted_and_findings_follow_source_order(client, anon):
    cid, ex, src, draft = setup_check(client)
    note = reply(client, src, "通知：渠道不变。")
    reply(client, src, "之前的 384 单有误，实际 385 单，请给调整建议。")
    key, = reviews(anon, ex)
    data = check(anon, ex, key)
    assert "可执行的建议" in data["instructions"] and "decision 必须留空" in data["instructions"]
    assert [t["seq"] for t in data["targets"]] == [draft["seq"], note["seq"]]
    items = [{"seq": note["seq"], "status": "unchanged", "reason": "无关"},
             {"seq": draft["seq"], "status": "changed", "reason": "超上限", "draft": "测算：至少 9 人。"}]
    assert check(anon, ex, key, findings=items, impact="超限 1 单，建议补排 1 人。")["saved"]
    assert messages(client, cid)[-1]["correction_check"]["findings"] == items[::-1]
    reply(client, src, "更正：386 单。仅核对。")
    next_key, = reviews(anon, ex)
    assert "可执行的建议" not in check(anon, ex, next_key)["instructions"]


def test_confirmed_day_and_impact_followups_do_not_override_holds(client, anon):
    cid, ex, src, draft = setup_check(client)
    for text in ("更正：周一是 385 单，周二还没确认。", "更正：周一确认是 385 单，周二先别改。",
                 "更正：是 385 单。请问有哪些地方需要更新？", "更正：385 单，能帮我看下影响吗？",
                 "更正：已经确认是 385 单，能帮我看看还有哪里受影响吗？", "周一的订单刚核对完，确定是 385 单。"):
        assert reply(client, src, text).get("correction_check"), text
        key, = reviews(anon, ex)
        data = check(anon, ex, key)
        assert data["correction"]["text"] == text
        if "周二" in text:
            assert "另一日" in data["instructions"]
            assert ("标 unchanged" if "别改" in text else "标 uncertain") in data["instructions"]
            assert "decision 必须留空" in data["instructions"]
        if "？" in text:
            assert "decision 必须留空" in data["instructions"]
    for text in ("更正：385 单，数字还没定。", "更正：385 单，等客户拍板。", "更正：385 单，尚未核实。",
                 "更正：周一是 385 单，星期一还没确认。", "更正：周日是 385 单，周天未确认。",
                 "更正：周一是 385 单，周二到场再核实，先别改。", "更正：385 单，周二还没确认。",
                 "更正：周一是 385 单吗？周二还没确认。", "更正：385 单，能帮我看下数字对吗？"):
        assert not reply(client, src, text).get("correction_check"), text
        assert reviews(anon, ex) == [key]


def saved_check(client, anon):
    cid, ex, src, draft = setup_check(client)
    old = reply(client, src, "更正：385 单。")
    key, = reviews(anon, ex)
    assert check(anon, ex, key, findings=[{"seq": draft["seq"], "status": "changed",
                                          "reason": "超出 1 单", "draft": "至少 9 人。"}])["saved"]
    result = messages(client, cid)[-1]["correction_check"]
    return cid, ex, src, old, result


def test_dismiss_restores_last_verified_result_only(client, anon):
    cid, ex, src, old, result = saved_check(client, anon)
    reply(client, src, "更正：386 单。")
    stale, = reviews(anon, ex)
    latest = reply(client, src, "更正：387 单。")
    assert latest["correction_check"] == {"state": "pending", "more": False}
    # The previous advice is available only as a separate, sanitized snapshot.
    assert messages(client, cid)[2]["previous_correction"] == result
    assert not messages(client, cid)[2].get("correction_check")
    key, = reviews(anon, ex)
    assert "error" in check(anon, ex, stale, dismiss=True)
    assert "error" in check(anon, ex, key, dismiss=True, impact="不能带入文字")
    assert "error" in check(anon, ex, key, findings=[])
    assert not messages(client, cid)[2].get("correction_check")
    assert check(anon, ex, key, dismiss=True)["saved"]
    assert check(anon, ex, key, dismiss=True)["replayed"]
    assert [r["correction_check"] for r in messages(client, cid) if r.get("correction_check")] == [result]
    assert not any(r.get("previous_correction") for r in messages(client, cid))
    assert not reviews(anon, ex)
    reply(client, old, "再更正：388 单。")
    next_key, = reviews(anon, ex)
    assert check(anon, ex, next_key, findings=[{"seq": 2, "status": "unchanged", "reason": "已核对"}])["saved"]
    reply(client, src, "更正：389 单。")
    last, = reviews(anon, ex)
    assert check(anon, ex, last, dismiss=True)["saved"]
    assert [r["seq"] for r in messages(client, cid) if r.get("correction_check")] == [6]


def test_dismiss_never_restores_edited_or_withdrawn_result(client, anon):
    cid, ex, src, old, result = saved_check(client, anon)
    reply(client, src, "更正：386 单。")
    key, = reviews(anon, ex)
    assert client.patch(f"/api/messages/{old['id']}", json={"text": "旧内容", "base_revision": 0}).is_success
    assert check(anon, ex, key, dismiss=True)["saved"]
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))
    reply(client, src, "更正：387 单。")
    key, = reviews(anon, ex)
    assert check(anon, ex, key, findings=[{"seq": i, "status": "unchanged", "reason": "已核对"}
                                          for i in (2, 3)])["saved"]
    current = messages(client, cid)[-1]
    reply(client, src, "更正：388 单。")
    key, = reviews(anon, ex)
    reply(client, current, "撤回更正")
    assert check(anon, ex, key, dismiss=True)["saved"]
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))


def test_deleted_basis_prevents_restoring_an_obsolete_result(client, anon):
    cid, ex, src, old, result = saved_check(client, anon)
    reply(client, src, "更正：386 单。")
    key, = reviews(anon, ex)
    assert client.delete(f"/api/messages/{src['id']}").is_success
    assert "error" in check(anon, ex, key, dismiss=True)
    assert not reviews(anon, ex)
    assert not any(m.get("correction_check") or m.get("previous_correction") for m in messages(client, cid))


def test_editing_pending_reply_to_unconfirmed_preserves_verified_result(client, anon):
    cid, ex, src, old, result = saved_check(client, anon)
    later = reply(client, src, "更正：386 单。")
    key, = reviews(anon, ex)
    assert client.patch(f"/api/messages/{later['id']}", json={
        "text": "更正：386 单，数字还没定。", "base_revision": 0}).is_success
    assert "error" in check(anon, ex, key, dismiss=True)
    assert not reviews(anon, ex)
    assert messages(client, cid)[2].get("correction_check") == result


def test_restored_result_remains_editable_after_dismiss(client, anon):
    cid, ex, src, old, result = saved_check(client, anon)
    reply(client, src, "更正：不涉及业务的练习台词。")
    key, = reviews(anon, ex)
    assert check(anon, ex, key, dismiss=True)["saved"]
    assert client.patch(f"/api/messages/{old['id']}", json={
        "text": "更正：387 单。", "base_revision": 0}).is_success
    updated, = reviews(anon, ex)
    assert check(anon, ex, updated)["correction"]["text"] == "更正：387 单。"


def test_explicit_review_is_per_reply_language_independent_and_read_only(client, anon, monkeypatch):
    from app.services import legacy_corrections
    cid, ex, src, draft = setup_check(client)
    assert client.get(f"/api/conversations/{cid}").json()["can_check_correction"]
    other = new_conversation(client, "未授权")["id"]
    assert not client.get(f"/api/conversations/{other}").json().get("can_check_correction")

    def unexpected(*_):
        raise AssertionError("explicit requests must not infer intent from wording")

    monkeypatch.setattr(legacy_corrections, "is_correction", unexpected)
    monkeypatch.setattr(legacy_corrections, "review_context", unexpected)
    for text in ("更正：391 单，等客户答复后再处理。", "Correction: 391 is only an example."):
        assert not reply(client, src, text, check_correction=False).get("correction_check")
    assert not reviews(anon, ex)
    body = dict(check_correction=True, client_message_id="opt-in")
    update = reply(client, src, "We now have 385 orders.", **body)
    key, = reviews(anon, ex)
    assert reply(client, src, "We now have 385 orders.", **body)["id"] == update["id"]
    assert reviews(anon, ex) == [key]
    targets = check(anon, ex, key)["targets"]
    assert draft["seq"] in [r["seq"] for r in targets]
    findings = [{"seq": r["seq"], "status": "uncertain", "reason": "check capacity"} for r in targets]
    assert check(anon, ex, key, findings=findings, decision="Approve this?")["saved"]
    saved = messages(client, cid)[-1]["correction_check"]
    assert saved["state"] == "done" and not saved.get("decision")

    edited = client.patch(f"/api/messages/{update['id']}", json={
        "text": "更正：386 单。", "base_revision": 0, "check_correction": False})
    assert edited.is_success and not edited.json().get("correction_check")
    assert not reviews(anon, ex)


def test_opt_in_never_widens_scope_or_replaces_on_retry(client, anon):
    cid, ex, src, draft = setup_check(client)
    original = reply(client, src, "更正：389 单", client_message_id="ordinary", check_correction=False)
    assert reply(client, src, "更正：389 单", client_message_id="ordinary", check_correction=True)["id"] == original["id"]
    assert not reply(client, src, "New total", reference_message_ids=[draft["id"]],
                     check_correction=True).get("correction_check")
    assert not reviews(anon, ex)
    first = reply(client, src, "新的总量是 392。", check_correction=True)
    key, = reviews(anon, ex)
    reply(client, src, "更正：395 单，暂缓。", check_correction=False)
    assert reviews(anon, ex) == [key]
    reply(client, first, "撤回更正", check_correction=False)
    assert not reviews(anon, ex)
    configure(client, ex, [cid], paused=True)
    assert not client.get(f"/api/conversations/{cid}").json().get("can_check_correction")
    assert not reply(client, src, "New total", check_correction=True).get("correction_check")
