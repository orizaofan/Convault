"""Personal selection, exact sharing and a second pass with a previous result."""
from .conftest import make_token, new_conversation, send, upload
from .test_forwards import messages
from .test_recorder import tool
from .test_spaces import _space_headers
from .test_work import EXECUTOR


def prepare(client, target, picks, key="collect-first", **kw):
    preview = client.post("/api/collections/preview", json={"items": picks})
    assert preview.status_code == 200, preview.text
    viewers = client.get(f"/api/conversations/{target}/visibility").json()["agents"]
    return dict(items=picks, target_conversation_id=target, snapshot=preview.json()["snapshot"],
                viewer_ids=[v["token_id"] for v in viewers], client_id=key, **kw)


def test_collection_two_passes(client, anon):
    old, other, dest = [new_conversation(client, title)["id"] for title in ("private name", "B", "整理")]
    agent = make_token(client, "editor", [dest], permissions=EXECUTOR)
    a, b = [upload(client, old, name, data)["id"] for name, data in [("a.txt", b"first"), ("b.txt", b"second")]]
    doc = send(client, old, "private caption", [a, b])
    note = send(client, other, "exclude two records")
    picks = [{"message_id": note["id"]}, {"message_id": doc["id"], "attachment_id": b}]
    args = prepare(client, dest, picks, executor_token_id=agent["id"], instructions="Draft")
    def submit(payload):
        r = client.post("/api/collections", json=payload)
        assert r.status_code == 200, r.text
        return r.json()

    first = submit(args)
    assert submit(args) == {**first, "replayed": True}
    assert client.post("/api/collections", json=args | {"instructions": "changed"}).status_code == 409
    card, instruction = messages(client, dest)
    assert [e["source_conversation_id"] for e in card["forward"]["entries"]] == [other, old]
    assert instruction["work"]["material_ids"] == [card["id"]]
    assert [f["original_name"] for f in card["attachments"]] == ["b.txt"]
    result = tool(anon, agent, "get_messages", conversation_id=dest)["items"][0]
    for private in (old, other, b, "private name", "a.txt", "private caption", doc["id"]):
        assert private not in str(result)
    wid = instruction["work"]["work_item_id"]
    claim = tool(anon, agent, "claim_work_item", work_item_id=wid, idempotency_key="claim-first")
    file, = [x for x in claim["context"]["materials"] if x["type"] == "attachment"]
    assert file["inline_text"] == "second" and file["attachment_id"] == card["attachments"][0]["id"]
    assert "inline_text" not in str(tool(anon, agent, "get_work_item", work_item_id=wid)["materials"])
    assert "error" in tool(anon, agent, "get_attachment", attachment_id=b, include_text=True)
    res = tool(anon, agent, "submit_work_result", run_id=claim["run_id"], summary="draft one",
               read_attachment_ids=[file["attachment_id"]], idempotency_key="finish-first")
    more = send(client, other, "correction")
    follow = prepare(client, dest, [{"message_id": res["result_message_id"]}, {"message_id": more["id"]}],
                     key="collect-second", previous=True, executor_token_id=agent["id"], instructions="Update")
    submit(follow)
    updated = messages(client, dest)
    assert updated[-2]["forward"]["previous"]
    assert [e["text"] for e in updated[-2]["forward"]["entries"]] == ["draft one", "correction"]
    assert updated[-1]["work"]["work_item_id"] != wid
    assert updated[-3]["id"] == res["result_message_id"]
    second = tool(anon, agent, "claim_work_item", work_item_id=updated[-1]["work"]["work_item_id"],
                  idempotency_key="claim-second")
    change = "changed only " * 14 + "3316 (+152)"
    args = dict(run_id=second["run_id"], summary="full updated draft", changes=change,
                idempotency_key="second-draft")
    assert tool(anon, agent, "submit_work_result", **args)["saved"]
    assert tool(anon, agent, "submit_work_result", **args)["replayed"]
    assert "error" in tool(anon, agent, "submit_work_result", **(args | {"changes": "different"}))
    latest = messages(client, dest)[-1]
    assert latest["text"] == "full updated draft" and latest["work"]["changes"] == change
    from .test_work_continue import find
    assert find(client, latest["work"]["work_item_id"])[1]["excerpt"]["text"].startswith("changed only")
    assert client.patch(f"/api/messages/{latest['id']}", json={"text": "manual correction", "base_revision": 0}).is_success
    assert "changes" not in messages(client, dest)[-1]["work"]
    assert find(client, latest["work"]["work_item_id"])[1]["excerpt"]["text"] == "manual correction"
    assert client.delete(f"/api/conversations/{old}").is_success
    card = messages(client, dest)[0]
    assert card["forward"]["entries"][1]["erased"] and not card["attachments"]
    assert "exclude two records" in card["text"] and "b.txt" not in card["text"]


def test_selection_checks_changes_and_scope(client):
    source, dest = [new_conversation(client, title)["id"] for title in ("A", "B")]
    note = send(client, source, "draft")
    picks = [{"message_id": note["id"]}]
    args = prepare(client, dest, picks)
    sid = client.post("/api/spaces", json={"name": "Team"}).json()["id"]
    for suffix in ("/preview", ""):
        assert client.post("/api/collections" + suffix, json=args, headers=_space_headers(client, sid)).status_code == 403
    assert client.patch("/api/messages/" + note["id"], json={"text": "edited", "base_revision": 0}).is_success
    assert client.post("/api/collections", json=args).status_code == 409
    args = prepare(client, dest, picks)
    make_token(client, "new-reader", [dest], permissions=["read"])
    assert client.post("/api/collections", json=args).status_code == 409
    outsider = make_token(client, "no-access", [source], permissions=EXECUTOR)
    args = prepare(client, dest, picks)
    assert client.post("/api/collections", json=args | dict(executor_token_id=outsider["id"], instructions="go")).status_code == 403
    assert messages(client, dest) == []
    assert client.post("/api/collections", json=args | dict(previous=True)).status_code == 400
    assert client.post("/api/collections", json=args).is_success
    assert len(messages(client, dest)) == 1
    assert client.delete("/api/messages/" + note["id"]).is_success
    assert client.post("/api/collections/preview", json={"items": picks}).json()["items"] == [None]
    assert client.post("/api/collections", json=args | {"client_id": "new-collect"}).status_code == 409


def test_steward_default_instructions_scope_and_preferences(client, anon):
    from .test_steward import configure

    home, other = [new_conversation(client, x)["id"] for x in ("Home", "Other")]
    ex = make_token(client, "Personal", [home, other], permissions=EXECUTOR)
    private = "我的写作偏好：用短段落"
    configure(client, ex, [home], paused=True, preferences=private)
    picks = [{"message_id": send(client, other, "Note")["id"]}]

    def profile():
        return client.post("/api/collections/preview", json={"items": picks}).json()["steward"]

    a = profile()
    assert a["id"] == ex["id"] and a["scope"] == [home]
    args = prepare(client, other, picks, executor_token_id=ex["id"], steward_revision=a["revision"])
    assert client.post("/api/collections", json=args).status_code == 409
    configure(client, ex, [home], paused=True, preferences=private)
    args["target_conversation_id"] = home
    assert client.post("/api/collections", json=args).status_code == 409
    args["steward_revision"] = profile()["revision"]
    assert client.post("/api/collections", json=args).is_success
    card, task = messages(client, home)
    assert "标明依据" in task["text"] and private not in str([card, task])
    wid = task["work"]["work_item_id"]
    result = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-personal")
    assert result["context"]["steward_guidance"]["preferences"] == private
    assert private not in str(tool(anon, ex, "get_work_item", work_item_id=wid))
    assert client.get("/api/steward").json()["paused"]


def test_local_file_reference_and_cross_conversation_copy(client):
    src, dest = [new_conversation(client, x)["id"] for x in ("A", "B")]
    local = upload(client, dest, "draft.txt", b"draft")
    remote = upload(client, src, "new.txt", b"new")
    draft = send(client, dest, "previous", [local["id"]])
    new = send(client, src, "new", [remote["id"]])
    picks = [{"message_id": draft["id"]}, {"message_id": new["id"], "attachment_id": remote["id"]}]
    assert client.post("/api/collections/preview", json={"items": picks + [{"message_id": new["id"]}]}).status_code == 400
    args = prepare(client, dest, picks, previous=True)
    assert client.post("/api/collections", json=args).is_success
    card = messages(client, dest)[1]
    assert [a["original_name"] for a in card["attachments"]] == ["new.txt"]
    assert card["forward"]["entries"][0]["attachments"][0]["attachment_id"] == local["id"]
    assert client.delete("/api/attachments/" + remote["id"]).is_success
    redacted = messages(client, dest)[1]
    assert redacted["forward"]["entries"][1]["erased"]
    assert "new.txt" not in redacted["text"] and not redacted["attachments"]
    assert client.delete("/api/messages/" + card["id"]).is_success
    assert messages(client, dest)[0]["attachments"][0]["id"] == local["id"]


def test_collection_incomplete_files_override_preview(client, anon):
    home = new_conversation(client, "drafts")["id"]
    ex = make_token(client, "editor", [home], permissions=EXECUTOR)
    draft = send(client, home, "old")
    ids = [upload(client, home, name, data)["id"] for name, data in
           [("one.txt", b"checked"), ("two.txt", b"x" * 24577), ("three.txt", b"\xff\x00")]]
    note = send(client, home, "skip this", ids)
    picks = [{"message_id": draft["id"]}] + [{"message_id": note["id"], "attachment_id": i} for i in ids]
    args = prepare(client, home, picks, previous=True, executor_token_id=ex["id"])
    assert client.post("/api/collections", json=args).is_success
    wid = messages(client, home)[-1]["work"]["work_item_id"]
    claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-local")
    assert [x["inline_text"] for x in claim["context"]["materials"] if "inline_text" in x] == ["checked"]
    for i in ids:
        res = tool(anon, ex, "get_attachment", attachment_id=i, include_text=True)
        assert "download" in res
        assert ("inline_text" in res) == (i == ids[0])
    assert "inline_text" not in tool(anon, ex, "get_attachment", attachment_id=ids[0])
    result = tool(anon, ex, "submit_work_result", run_id=claim["run_id"], summary="old number",
                  changes="all settled", read_attachment_ids=[ids[0], ids[0], "unrelated"],
                  idempotency_key="finish-local")
    assert result["saved"]
    posted = messages(client, home)[-1]
    assert "changes" not in posted["work"]
    assert posted["text"].startswith(posted["work"]["collection_warning"])
    assert "2 个附件" in posted["text"] and posted["text"].endswith("old number")
    assert "two.txt" in posted["text"] and "three.txt" in posted["text"] and "one.txt" not in posted["text"]


def test_collection_claim_budgets_hash_and_legacy_submission(client, anon, app, monkeypatch):
    home = new_conversation(client, "notes")["id"]
    ex = make_token(client, "editor", [home], permissions=EXECUTOR)
    ids = [upload(client, home, f"item-{i}.txt", bytes([65 + i]) * 8192)["id"] for i in range(4)]
    msg = send(client, home, "", ids)
    args = prepare(client, home, [{"message_id": msg["id"]}], executor_token_id=ex["id"])
    assert client.post("/api/collections", json=args).is_success
    wid = messages(client, home)[-1]["work"]["work_item_id"]
    params = dict(work_item_id=wid, idempotency_key="bounded-read")
    claim = tool(anon, ex, "claim_work_item", **params)
    assert sum(len(x.get("inline_text", "")) for x in claim["context"]["materials"]) == 24576
    # Same size, different hash. Do not use corrupt text or a cached body on replay.
    monkeypatch.setattr(app.state.store, "read_head", lambda *_: b"x" * 8192)
    retry = tool(anon, ex, "claim_work_item", **params)
    assert retry["replayed"] and all("inline_text" not in m for m in retry["context"]["materials"])
    result = tool(anon, ex, "submit_work_result", run_id=claim["run_id"], summary="legacy text",
                  idempotency_key="legacy-result")
    assert result["saved"]
    warning = messages(client, home)[-1]["work"]["collection_warning"]
    assert "4 个附件" in warning and "item-0.txt" in warning and "item-1.txt" in warning
    assert "item-2.txt" not in warning and "item-3.txt" not in warning


def test_steward_retries_missing_receipt_before_publication(client, anon):
    from .test_steward import configure

    home, other = [new_conversation(client, x)["id"] for x in ("Drafts", "Source")]
    ex = make_token(client, "Steward", [home], permissions=EXECUTOR)
    configure(client, ex, [home], paused=True)
    draft = send(client, home, "已确认 1787 元，押金提议未同意。")
    files = [upload(client, other, name, data)["id"] for name, data in
             [("recheck.txt", "独立试算 1848 元".encode()), ("private.txt", b"private")]]
    source = send(client, other, "private", files)
    picks = [{"message_id": draft["id"]}, {"message_id": source["id"], "attachment_id": files[0]}]
    profile = client.post("/api/collections/preview", json={"items": picks}).json()["steward"]
    args = prepare(client, home, picks, previous=True, executor_token_id=ex["id"], steward_revision=profile["revision"])
    assert client.post("/api/collections", json=args).is_success
    _, card, task = messages(client, home)
    wid = task["work"]["work_item_id"]
    claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-steward")
    guidance = claim["context"]["collection_guidance"]
    assert "未同意不等于已拒绝" in guidance and "试算值" in guidance
    assert "成稿本身" in guidance and "人员和时间" in guidance
    aid = card["attachments"][0]["id"]
    assert aid not in files
    text = tool(anon, ex, "get_attachment", attachment_id=aid, include_text=True)["inline_text"]
    submit = dict(run_id=claim["run_id"], idempotency_key="steward-finish", details=aid,
                  summary=f"已确认金额仍为 1787 元。{text}。押金提议未同意。")
    # The agent can correct either omission without publishing a false draft or asking the user.
    assert "read_attachment_ids" in tool(anon, ex, "submit_work_result", **submit)["error"]
    submit["read_attachment_ids"] = [aid]
    assert "changes" in tool(anon, ex, "submit_work_result", **submit)["error"]
    assert messages(client, home)[-1]["id"] == task["id"]
    submit["changes"] = "确认值不变，另有试算 1848 元。"
    assert tool(anon, ex, "submit_work_result", **submit)["saved"]
    assert tool(anon, ex, "submit_work_result", **submit)["replayed"]
    rows = messages(client, home)
    assert len(rows) == 4
    assert rows[-1]["text"] == submit["summary"]
    assert rows[-1]["work"]["changes"] == submit["changes"]

    # Explicit non-confirmation must still allow delivery and name just the selected copy.
    assert client.post("/api/collections", json=args | {"client_id": "second-unconfirmed"}).is_success
    wid = messages(client, home)[-1]["work"]["work_item_id"]
    claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-no-read")
    assert tool(anon, ex, "submit_work_result", run_id=claim["run_id"], summary="暂不能核对",
                read_attachment_ids=[], idempotency_key="submit-no-read")["saved"]
    result = messages(client, home)[-1]
    warning = result["work"]["collection_warning"]
    assert "recheck.txt" in warning and "private.txt" not in warning and "以下" not in warning
    assert result["text"].startswith(warning) and "changes" not in result["work"]
