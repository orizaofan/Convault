"""Service boundaries for direct MCP clients, independent of any resident executor."""
import hashlib

import pytest

from app import clock
from .test_agent_collaboration import setup, task
from .test_collaboration_flow import setup as group, deliver
from .test_collaboration_planning import plan_body
from .test_recorder import tool


def claim(anon, token, wid, key="guard-claim"):
    receipt = tool(anon, token, "claim_work_item", work_item_id=wid, fenced=True, idempotency_key=key)
    assert receipt.get("claimed"), receipt.get("error")
    return {k: receipt[k] for k in ("run_id", "lease_token")}, receipt["context"]


def test_recorder_routing_identity_and_reply(client, anon):
    token, aid, sid, cid, headers, grant = setup(client)
    personal = token["conversations"][0]["id"]
    me = tool(anon, token, "whoami")
    assert me["identity_id"] == aid and me["workspace"] == "personal" and token["token"] not in str(me)
    project = tool(anon, token, "whoami", space_id=sid)
    assert project["identity_id"] == aid and project["token_id"] == grant["token_id"]
    assert project["connection_id"] == me["connection_id"] == token["id"]
    anon.headers["X-Convault-Identity"] = token["id"]
    assert tool(anon, token, "whoami", space_id=sid)["identity_id"] == aid
    anon.headers["X-Convault-Identity"] = grant["token_id"]
    assert "IDENTITY_MISMATCH" in tool(anon, token, "whoami", space_id=sid)["error"]
    anon.headers["X-Convault-Identity"] = "other-agent"
    note = dict(conversation_id=cid, text="Wrong target", idempotency_key="wrong-space")
    assert "IDENTITY_MISMATCH" in tool(anon, token, "append_message", **note)["error"]
    anon.headers["X-Convault-Identity"] = aid
    wid = task(client, personal, token["id"])
    lease, ctx = claim(anon, token, wid)
    assert "TASK_SCOPE" in tool(anon, token, "append_message", **note)["error"]
    assert "TASK_SCOPE" in tool(anon, token, "store_text_file", filename="wrong.md", **note)["error"]
    assert not client.get(f"/api/conversations/{cid}/messages", headers=headers).json()["items"]
    first = ctx["instructions"][0]
    args = dict(**lease, expected_input_seq=first["seq"], text="收到", idempotency_key="correct-reply")
    assert "error" in tool(anon, token, "reply_work_item", **args, conversation_id=cid)
    assert "error" in tool(anon, token, "reply_work_item", **{**args, "lease_token": "wrong"})
    reply = tool(anon, token, "reply_work_item", **args)
    assert reply["conversation_id"] == personal and reply["reply_to_message_id"] == first["message_id"]
    assert tool(anon, token, "reply_work_item", **args)["replayed"]
    client.post(f"/api/work-items/{wid}/inputs", json={"text": "改用第二份", "kind": "decision"}).raise_for_status()
    assert "INPUT_CHANGED" in tool(anon, token, "reply_work_item", **{**args, "idempotency_key": "stale-reply"})["error"]
    assert tool(anon, token, "release_work_item", **lease, idempotency_key="guard-release")["released"]
    assert tool(anon, token, "append_message", **note)["saved"]
    shared = task(client, cid, grant["token_id"], headers)
    lease, ctx = claim(anon, token, shared, "claim-shared")
    assert "TASK_SCOPE" in tool(anon, token, "append_message", conversation_id=personal,
                                text="wrong", idempotency_key="wrong-personal")["error"]
    uploaded = tool(anon, token, "store_text_file", **lease, filename="shared.txt", text="ok",
                    idempotency_key="shared-output")
    assert uploaded["conversation_id"] == cid


@pytest.mark.parametrize("shared", [False, True])
def test_delivery_contract_and_receipt(client, anon, shared):
    cid, ts, h, _ = group(client, shared=shared)
    actor = ts[0]
    path = f"/api/conversations/{cid}/work-items"
    body = dict(title="表格", instructions="交回修改后的表格", attachment_required=True,
                executor_token_id=actor["id"], client_message_id="require-files")
    wid = client.post(path, headers=h, json=body).json()["work_item"]["work_item_id"]
    assert client.post(path, headers=h, json={**body, "attachment_required": False}).status_code == 409
    def change(kind, text):
        return client.post(f"/api/work-items/{wid}/inputs", headers=h,
                           json=dict(kind=kind, text=text)).json()["seq"]
    first = change("decision", "只处理第二份")
    lease, ctx = claim(anon, actor, wid)
    assert ctx["focus"]["pending_inputs"] == 1 and ctx["focus"]["attachment_required"]
    assert ctx["instructions"][-1]["delivered_to_run"] and not ctx["instructions"][-1]["incorporated"]
    args = dict(**lease, summary="第二份已补齐", idempotency_key="result-guard")
    def submit(**extra):
        return tool(anon, actor, "submit_work_result", **args, **extra)
    assert "PENDING_INPUTS" in submit()["error"]
    assert "ATTACHMENT_REQUIRED" in submit(inputs_through_seq=first)["error"]
    assert "error" in tool(anon, actor, "begin_attachment_upload", **lease, conversation_id=cid,
                           filename="oops.txt", size_bytes=4, idempotency_key="bad-params")
    raw = "col\n42\n"
    output = tool(anon, actor, "store_text_file", **lease, filename="table.csv", text=raw,
                  idempotency_key="good-upload")
    files = [output["upload_id"]]
    assert "error" in tool(anon, actor, "store_text_file", run_id=lease["run_id"], lease_token="wrong",
                           filename="table.csv", text=raw, idempotency_key="good-upload")
    last = change("follow_up", "检查所有空白")
    assert "PENDING_INPUTS" in submit(inputs_through_seq=first, upload_ids=files)["error"]
    assert "last input shown" in submit(inputs_through_seq=last, upload_ids=files)["error"]
    assert tool(anon, actor, "get_attachment_upload", upload_id=files[0])["status"] == "ready"
    progress = tool(anon, actor, "report_work_progress", **lease)
    assert [i["seq"] for i in progress["new_inputs"]] == [first, last]
    assert "PENDING_INPUTS" in submit(upload_ids=files)["error"]
    saved = submit(inputs_through_seq=last, upload_ids=files)
    assert saved["saved"] and not saved["not_incorporated"]
    assert saved["files"][0]["sha256"] == hashlib.sha256(raw.encode()).hexdigest()
    assert submit(inputs_through_seq=last, upload_ids=files)["replayed"]
    other = task(client, cid, actor["id"], h)
    lease, _ = claim(anon, actor, other, "second-claim")
    wrong = tool(anon, actor, "submit_work_result", **lease, summary="wrong", upload_ids=files,
                 idempotency_key="second-output")
    assert "TASK_SCOPE" in wrong["error"]
    assert tool(anon, actor, "submit_work_result", **lease, summary="文字结果", idempotency_key="second-output")["saved"]


@pytest.mark.parametrize("when", ["before_claim", "before_delivery", "before_confirmation", "after_confirmation"])
def test_branch_inputs_invalidate_synthesis(client, anon, when):
    cid, ts, h, body = group(client, shared=True)
    ov = client.post(f"/api/conversations/{cid}/collaborations", json=body, headers=h).json()
    final = ov["work_item"]["work_item_id"]
    first, second = [b["work_item_id"] for b in ov["collaboration"]["branches"]]
    deliver(anon, ts[0], first, "branch-one")
    deliver(anon, ts[1], second, "branch-two")
    path = f"/api/work-items/{final}"
    def view():
        return client.get(path + "/collaboration", headers=h).json()
    if when != "before_claim":
        lease, _ = claim(anon, ts[2], final)
        def finish():
            return tool(anon, ts[2], "submit_work_result", **lease, summary="合计",
                        idempotency_key="final-guard")
        if when != "before_delivery":
            mid = finish()["result_message_id"]
            original = view()
            def confirm():
                return client.post(path+"/confirmation", headers=h, json={
                    "result_message_id": mid, "evidence_token": original["evidence"]})
            if when == "after_confirmation":
                assert confirm().json()["state"] == "confirmed"
    client.post(f"/api/work-items/{first}/inputs", headers=h,
                json=dict(kind="decision", text="排除重复项")).raise_for_status()
    assert view()["branches"][0]["outstanding_inputs"] == 1
    if when == "before_claim":
        assert "dependencies" in tool(anon, ts[2], "claim_work_item", work_item_id=final,
                                      idempotency_key="too-early")["error"]
    elif when == "before_delivery":
        assert "DEPENDENCY_CHANGED" in finish()["error"]
        assert view()["summary"]["status"] == "in_progress"
    else:
        current = view()
        assert not current["can_confirm"] and current["state"] == "needs_refresh"
        assert current["evidence"] != original["evidence"]
        assert confirm().status_code == 400
        if when == "after_confirmation":
            assert len(current["confirmations"]) == 1
            hits = client.get("/api/search", headers=h, params=dict(q="合计", adopted_only=True)).json()["items"]
            assert hits[0]["conclusion"]["state"] == "changed"


def test_coordinated_output_is_required_only_at_synthesis(client, anon):
    cid, ts, h, _ = group(client)
    root = client.post(f"/api/conversations/{cid}/coordinated-work", json=dict(
        client_message_id="contract", instructions="汇总交文件", attachment_required=True,
        executor_token_ids=[t["id"] for t in ts[:2]])).json()
    lease, _ = claim(anon, ts[0], root["work_item"]["work_item_id"])
    plan = tool(anon, ts[0], "submit_collaboration_plan", **plan_body(ts, lease), lease_token=lease["lease_token"])
    assert plan["work_item"]["attachment_required"]
    for i, branch in enumerate(plan["collaboration"]["branches"]):
        assert not branch["attachment_required"]
        deliver(anon, ts[i], branch["work_item_id"], f"branch-{i}")
    lease, _ = claim(anon, ts[0], plan["work_item"]["work_item_id"], "summary-claim")
    assert "ATTACHMENT_REQUIRED" in tool(anon, ts[0], "submit_work_result", **lease, summary="缺文件",
                                        idempotency_key="summary-res")["error"]


def test_expiry_requires_renewal_before_delivery(client, anon):
    token, _, _, _, _, _ = setup(client)
    wid = task(client, token["conversations"][0]["id"], token["id"])
    fake = clock.FakeClock()
    clock.set_clock(fake)
    lease, _ = claim(anon, token, wid)
    fake.advance(seconds=601)
    def deliver_once():
        return tool(anon, token, "submit_work_result", **lease, summary="完成", idempotency_key="late-result")
    assert "LEASE_EXPIRED" in deliver_once()["error"]
    assert tool(anon, token, "report_work_progress", **lease)["ok"]
    assert deliver_once()["saved"]
    fake.advance(seconds=601)
    assert deliver_once()["replayed"]


def test_same_space_conversations_and_concurrent_attempts(client, anon):
    cid, tokens, h, _ = group(client, shared=True)
    actor = tokens[0]
    other = client.post("/api/conversations", headers=h, json={"title": "Other"}).json()["id"]
    assert tool(anon, actor, "report_executor_status",
                status={"convault_executor_status": 1, "max_concurrent": 2})["saved"]
    first, one = claim(anon, actor, task(client, cid, actor["id"], h))
    note = dict(conversation_id=other, text="Wrong thread", idempotency_key="other-conversation")
    assert "TASK_SCOPE" in tool(anon, actor, "append_message", **note)["error"]
    assert "TASK_SCOPE" in tool(anon, actor, "store_text_file", filename="wrong.csv", **note)["error"]
    second, two = claim(anon, actor, task(client, cid, actor["id"], h), "concurrent-claim")
    reply = dict(**second, text="Received", idempotency_key="cross-reply")
    assert "INPUT_CHANGED" in tool(anon, actor, "reply_work_item", **reply,
                                   expected_input_seq=one["instructions"][0]["seq"])["error"]
    assert tool(anon, actor, "reply_work_item", **reply,
                expected_input_seq=two["instructions"][0]["seq"])["reply_to_message_id"] == two["instructions"][0]["message_id"]
    file = dict(text="output", filename="table.csv", idempotency_key="concurrent-file")
    assert "TASK_SCOPE" in tool(anon, actor, "store_text_file", conversation_id=cid, **file)["error"]
    uid = tool(anon, actor, "store_text_file", **first, **file)["upload_id"]
    args = dict(summary="done", upload_ids=[uid], idempotency_key="concurrent-result")
    assert "TASK_SCOPE" in tool(anon, actor, "submit_work_result", **second, **args)["error"]
    assert tool(anon, actor, "submit_work_result", **first, **args)["saved"]


def test_parallel_output_contract_can_change_per_item(client, anon):
    cid, tokens, h, _ = group(client, shared=True)
    path = f"/api/conversations/{cid}"
    client.post(path+"/parallel-work", headers=h, json=dict(title="两份表格", instructions="各自计算",
                client_message_id="parallel-guard", attachment_required=True,
                executor_token_ids=[t["id"] for t in tokens[:2]])).raise_for_status()
    items = client.get(path+"/work-items", headers=h).json()["items"]
    assert len(items) == 2 and all(i["attachment_required"] for i in items)
    item = next(i for i in items if i["executor"]["token_id"] == tokens[0]["id"])
    wid = item["work_item_id"]
    lease, _ = claim(anon, tokens[0], wid)
    def submit(key, **extra):
        return tool(anon, tokens[0], "submit_work_result", **lease, idempotency_key=key, summary="已核对", **extra)
    assert "ATTACHMENT_REQUIRED" in submit("parallel-one")["error"]
    client.post(f"/api/work-items/{wid}/inputs", headers=h, json=dict(
        kind="decision", text="本分支只需口头说明", attachment_required=False)).raise_for_status()
    progress = tool(anon, tokens[0], "report_work_progress", **lease)
    assert progress["attachment_required"] is False
    assert submit("parallel-one", inputs_through_seq=progress["new_inputs"][0]["seq"])["saved"]
    client.post(f"/api/work-items/{wid}/continue", headers=h, json=dict(
        text="请补文件", attachment_required=True)).raise_for_status()
    lease, ctx = claim(anon, tokens[0], wid, "parallel-reclaim")
    assert ctx["work_item"]["attachment_required"]
    assert "ATTACHMENT_REQUIRED" in submit("parallel-two", inputs_through_seq=ctx["instructions"][-1]["seq"])["error"]


def test_same_machine_swapped_keys_fail_before_writes(client, anon):
    cid, (a, b, _), headers, _ = group(client, shared=True)
    for expected, other in ((a, b), (b, a)):
        anon.headers["X-Convault-Identity"] = expected["id"]
        assert tool(anon, expected, "whoami")["connection_id"] == expected["id"]
        assert "IDENTITY_MISMATCH" in tool(anon, other, "whoami")["error"]
        assert "IDENTITY_MISMATCH" in tool(anon, other, "append_message", conversation_id=cid,
                                          text="wrong connection", idempotency_key="guard-mismatch")["error"]
    assert not client.get(f"/api/conversations/{cid}/messages", headers=headers).json()["items"]
