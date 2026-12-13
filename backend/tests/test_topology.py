"""Tests for GET /api/conversations/{id}/topology (callable machines, active runs, parallel groups & DAG links)."""

from __future__ import annotations

from .conftest import make_token, new_conversation
from .test_recorder import tool

EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"]


def test_conversation_topology_parallel_machines_and_dependencies(client, anon):
    conv = new_conversation(client, "季度架构与预算研判")
    cid = conv["id"]

    ex1 = make_token(client, "cloud-runner", [cid], permissions=EXECUTOR)
    ex2 = make_token(client, "mac-studio", [cid], permissions=EXECUTOR)
    ex3 = make_token(client, "idle-worker", [cid], permissions=EXECUTOR)
    _ungranted = make_token(client, "other-machine", [], permissions=EXECUTOR)
    _observer = make_token(client, "协作观察员", [cid], permissions=["read", "export"])

    # Report live runtime status so ex1, ex2, ex3 appear as polling/ready with capabilities
    for tok, host, caps, slots in (
        (ex1, "runner-01", ["python", "network"], 2),
        (ex2, "studio-01", ["gpu", "browser"], 2),
        (ex3, "mini-01", ["pdf"], 1),
    ):
        rep = tool(
            anon,
            tok,
            "report_executor_status",
            status={
                "convault_executor_status": 1,
                "host_id": host.encode().hex().ljust(16, "0")[:16],
                "host_label": host,
                "capabilities": caps,
                "max_concurrent": slots,
                "measurements": {},
            },
        )
        assert rep["saved"] is True

    # Dispatch a parallel task across ex1 and ex2 simultaneously
    par = client.post(
        f"/api/conversations/{cid}/parallel-work",
        json={
            "client_message_id": "par-req-001",
            "title": "财务与渠道交叉拆解",
            "instructions": "请分别从财报现金流与批价渠道库存两个维度分析。",
            "executor_token_ids": [ex1["id"], ex2["id"]],
        },
    )
    assert par.status_code == 201, par.text

    items = client.get(f"/api/conversations/{cid}/work-items").json()["items"]
    assert len(items) == 2
    by_exec = {w["executor"]["token_id"]: w["work_item_id"] for w in items}

    # Both ex1 and ex2 claim their parallel branch -> 2 machines simultaneously executing the task!
    c1 = tool(anon, ex1, "claim_work_item", work_item_id=by_exec[ex1["id"]], idempotency_key="claim-runner-01")
    c2 = tool(anon, ex2, "claim_work_item", work_item_id=by_exec[ex2["id"]], idempotency_key="claim-mac-01")
    assert c1["claimed"] is True and c2["claimed"] is True

    # Create a downstream synthesis task assigned to ex3 that depends on branch 1
    down = client.post(
        f"/api/conversations/{cid}/work-items",
        json={
            "client_message_id": "down-req-001",
            "title": "汇总投资备忘录",
            "instructions": "待两路并行分析完成后汇总。",
            "executor_token_id": ex3["id"],
        },
    )
    assert down.status_code == 201, down.text
    down_id = down.json()["work_item"]["work_item_id"]

    lnk = client.put(
        f"/api/work-items/{down_id}/links",
        json={"source_work_item_id": by_exec[ex1["id"]], "kind": "depends_on"},
    )
    assert lnk.status_code == 200, lnk.text

    # Fetch live topology
    topo_r = client.get(f"/api/conversations/{cid}/topology")
    assert topo_r.status_code == 200, topo_r.text
    topo = topo_r.json()

    counts = topo["counts"]
    assert counts["callable_machines"] == 3
    assert counts["executing_machines"] == 2
    assert counts["ready_machines"] == 1
    assert counts["observer_agents"] == 1
    assert counts["ungranted_executors"] == 1
    assert counts["open_groups"] == 2
    assert counts["parallel_active_groups"] == 1

    machines_by_name = {m["name"]: m for m in topo["machines"]}
    assert machines_by_name["cloud-runner"]["state"] == "executing"
    assert machines_by_name["mac-studio"]["state"] == "executing"
    assert machines_by_name["idle-worker"]["state"] == "ready"
    assert machines_by_name["协作观察员"]["state"] == "observer"

    groups_by_title = {g["title"]: g for g in topo["task_groups"]}
    par_group = groups_by_title["财务与渠道交叉拆解"]
    assert par_group["is_parallel"] is True
    assert par_group["executing_machine_count"] == 2
    assert par_group["total_branch_count"] == 2

    down_group = groups_by_title["汇总投资备忘录"]
    assert down_group["is_parallel"] is False
    assert len(down_group["links"]) == 1
    assert down_group["links"][0]["source_group_id"] == par_group["group_id"]
    assert down_group["links"][0]["blocked"] is True


def test_recent_mcp_use_without_polling_is_not_ready(client, anon, monkeypatch):
    cid = new_conversation(client, "Machine presence")["id"]
    token = make_token(client, "connected-only", [cid], permissions=EXECUTOR)
    tool(anon, token, "list_conversations")
    path = f"/api/conversations/{cid}"
    response = client.post(path + "/work-items", json={
        "title": "Review", "instructions": "Check the report", "executor_token_id": token["id"],
        "client_message_id": "topology-presence-001",
    })
    assert response.status_code == 201, response.text
    graph = client.get(path + "/topology").json()
    machine = next(m for m in graph["machines"] if m["token_id"] == token["id"])
    assert machine["presence"] == "connected"
    assert graph["task_groups"][0]["branches"][0]["phase"]["code"] == "waiting_executor"
    assert machine["state"] == "standby"
    assert graph["counts"]["ready_machines"] == 0

    # A healthy wake channel can take work without polling. Failed delivery cannot.
    from app.db import session_scope
    from app.models import ApiToken
    from app.services import webhooks

    monkeypatch.setattr(webhooks, "has_connection", lambda db, tok: tok is not None)
    graph = client.get(path + "/topology").json()
    assert graph["counts"]["ready_machines"] == 1
    assert graph["task_groups"][0]["branches"][0]["phase"]["code"] == "waiting_claim"
    with session_scope() as db:
        db.get(ApiToken, token["id"]).webhook_last_error = "delivery failed"
    graph = client.get(path + "/topology").json()
    assert graph["counts"]["ready_machines"] == 0
    assert graph["task_groups"][0]["branches"][0]["phase"]["code"] == "waiting_executor"
