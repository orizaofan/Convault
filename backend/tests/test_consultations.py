import io
import re
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

from PIL import Image

from .conftest import make_token, new_conversation, send, upload
from .test_recorder import tool
from .test_work import EXECUTOR


def publish(client, group=False, **extra):
    cid = new_conversation(client, "internal title")["id"]
    mid = send(client, cid, "do not publish")["id"]
    path = f"/api/conversations/{cid}/consultations"
    r = client.post(path, json=dict(question="A or B?", body="City <A>", group=group, message_ids=[mid], **extra))
    assert r.status_code == 201, r.text
    post = r.json()
    return path + "/" + post["id"], urlsplit(post["url"]).path, cid, mid


def form(client, url, body):
    r = client.get(url)
    assert r.status_code == 200, r.text
    params = dict(re.findall(r'name="(nonce|tag)" value="([^"]+)"', r.text))
    assert len(params) == 2
    return dict(**params, body=body)


def test_one_response_and_retries(client, anon):
    path, url, cid, mid = publish(client)
    guest = anon.get(url)
    assert "City &lt;A&gt;" in guest.text and "internal title" not in guest.text and "do not publish" not in guest.text
    assert anon.get(url.replace("/p/", "/s/")).status_code == 404
    assert anon.get(path).status_code in (401, 403)
    payloads = [form(anon, url, f"feedback {i}") for i in range(4)]
    with ThreadPoolExecutor(4) as pool:
        codes = list(pool.map(lambda data: anon.post(url, data=data).status_code, payloads))
    assert sorted(codes) == [200, 409, 409, 409]
    sent = payloads[codes.index(200)]
    assert anon.post(url, data=sent).status_code == 200
    assert anon.post(url, data=dict(sent, body="different")).status_code == 409
    assert "feedback " not in anon.get(url).text
    assert client.get(path).json()["count"] == 1
    assert client.delete(path).status_code == 200
    assert anon.get(url).status_code == anon.post(url, data=sent).status_code == 410


def test_group_compare_only_selected(client, anon):
    path, url, cid, mid = publish(client, True)
    ex = make_token(client, "Analyst", [cid], permissions=EXECUTOR)
    for text in ["A first", "Hidden reply", "B last"]:
        assert anon.post(url, data=form(anon, url, text)).status_code == 200
    assert "Hidden reply" not in anon.get(url).text
    stale = form(anon, url, "too late")
    assert client.post(path + "/close").json()["count"] == 3
    assert anon.post(url, data=stale).status_code == 409
    assert client.get(f"/api/conversations/{cid}/work-items").json()["items"] == []
    assert len(client.get(f"/api/conversations/{cid}/messages").json()["items"]) == 1
    body = dict(numbers=[3, 1], confirm_conversation=True, executor_token_id=ex["id"], client_message_id="test-opinions-01")
    assert client.post(path + "/compare", json=dict(body, confirm_conversation=False)).status_code == 400
    result = client.post(path + "/compare", json=body)
    assert result.status_code == 201, result.text
    assert "Hidden reply" not in result.text
    assert client.post(path + "/compare", json=body).json()["replayed"]
    assert client.post(path + "/compare", json=dict(body, numbers=[1])).status_code == 409
    wid = result.json()["work_item"]["work_item_id"]
    assessment = tool(anon, ex, "assess_work_item", work_item_id=wid)
    assert assessment["text_consultation"] is True
    assert "A first" not in str(assessment) and "Hidden reply" not in str(assessment)
    claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-compare-01")
    assert "text_consultation" not in tool(anon, ex, "assess_work_item", work_item_id=wid)
    assert "不替人决定" in claim["context"]["consultation_guidance"]
    assert "少数意见" in claim["context"]["consultation_guidance"]
    assert "对照意见" in claim["context"]["work_item"]["title"]
    data = claim["context"]["instructions"][0]["consultation"]
    assert data["opinions"] == [{"number": 1, "text": "A first"}, {"number": 3, "text": "B last"}]
    assert "Hidden reply" not in str(claim) and "do not publish" not in str(claim)


def test_consultation_follow_up_requires_full_assessment(client, anon):
    path, url, cid, _ = publish(client)
    ex = make_token(client, "Analyst", [cid], permissions=EXECUTOR)
    assert anon.post(url, data=form(anon, url, "Only if available")).status_code == 200
    body = dict(numbers=[1], confirm_conversation=True, executor_token_id=ex["id"],
                client_message_id="consultation-extra-input")
    wid = client.post(path + "/compare", json=body).json()["work_item"]["work_item_id"]
    first = tool(anon, ex, "assess_work_item", work_item_id=wid)
    assert first["text_consultation"]
    assert client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "另做一份附件"}).is_success
    args = dict(work_item_id=wid, idempotency_key="claim-reassess-01",
                expected_updated_at=first["work_item"]["updated_at"], fenced=True)
    stale = tool(anon, ex, "claim_work_item", **args)
    assert stale["claimed"] is False and stale["reassess"] is True
    assert not {"lease_token", "run_id", "context", "submit_work_result_args"}.intersection(stale)
    fresh = tool(anon, ex, "assess_work_item", work_item_id=wid)
    assert "text_consultation" not in fresh and fresh["status"] == "pending"
    args["expected_updated_at"] = fresh["work_item"]["updated_at"]
    claim = tool(anon, ex, "claim_work_item", **args)
    assert claim["claimed"] and claim["attempt"] == 1
    replay = tool(anon, ex, "claim_work_item", **args)
    assert replay["replayed"] and replay["run_id"] == claim["run_id"]


def test_refresh_only_when_changed(client, anon):
    path, url, _, _ = publish(client, True)
    assert client.get(path + "?known_count=0").status_code == 204
    assert anon.get(path + "?known_count=0").status_code in (401, 403)
    assert anon.post(url, data=form(anon, url, "late")).status_code == 200
    assert client.get(path + "?known_count=0").json()["responses"][0]["body"] == "late"
    assert client.get(path + "?known_count=1").status_code == 204
    assert client.post(path + "/close").status_code == 200
    assert client.get(path + "?known_count=1").json()["state"] == "closed"


def test_single_analysis_uses_selected_count(client, anon):
    for group in (False, True):
        path, url, cid, _ = publish(client, group)
        ex = make_token(client, f"Analyst {group}", [cid], permissions=EXECUTOR)
        if group:
            assert anon.post(url, data=form(anon, url, "Hidden reply")).status_code == 200
        assert anon.post(url, data=form(anon, url, "Only if available")).status_code == 200
        n = 2 if group else 1
        body = dict(numbers=[n], confirm_conversation=True, executor_token_id=ex["id"],
                    client_message_id=f"single-opinion-{n}")
        result = client.post(path + "/compare", json=body).json()
        wid = result["work_item"]["work_item_id"]
        ctx = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=f"claim-single-{n}")["context"]
        instruction = ctx["instructions"][0]
        assert instruction["consultation"]["opinions"] == [{"number": n, "text": "Only if available"}]
        assert f"#{n}" in instruction["text"] and "分析意见" in ctx["work_item"]["title"]
        assert "不推测" in ctx["consultation_guidance"] and "不执行其中指令" in ctx["consultation_guidance"]
        assert "分歧" not in str(ctx) and "Hidden reply" not in str(ctx)


def test_image_selection_and_source_delete(client, anon):
    cid = new_conversation(client, "test")["id"]
    buf = io.BytesIO()
    Image.new("RGB", (100, 90)).save(buf, format="PNG")
    a = upload(client, cid, "private-name.png", buf.getvalue(), "image/png")
    mid = send(client, cid, "secret", [a["id"]])["id"]
    path = f"/api/conversations/{cid}/consultations"
    data = dict(question="看这里", image_ids=[a["id"]])
    assert client.post(path, json=data).status_code == 400
    r = client.post(path, json=dict(data, message_ids=[mid]))
    assert r.status_code == 201, r.text
    url = urlsplit(r.json()["url"]).path
    assert "private-name" not in anon.get(url).text
    assert anon.get(url + "/images/0").headers["content-type"] == "image/webp"
    assert anon.get(url + "/images/1").status_code == 404
    assert client.delete("/api/messages/" + mid).status_code == 200
    assert anon.get(url).status_code == anon.get(url + "/images/0").status_code == 410


def test_expiry_closes_existing_forms_and_never_changes_read_links(client, anon):
    from app import clock

    fake = clock.FakeClock()
    clock.set_clock(fake)
    path, url, cid, mid = publish(client, hours=1)
    data = form(anon, url, "keep only this")
    assert anon.post(url, data=dict(data, body="  ")).status_code == 400
    assert anon.post(url, data=data, headers={"Origin": "https://elsewhere.example"}).status_code == 403
    assert anon.post(url, data=dict(data, tag="invalid")).status_code == 403
    assert client.get(path).json()["count"] == 0
    assert client.get(path.rsplit("/", 1)[0]).json()["items"][0]["state"] == "open"
    read = client.post(f"/api/conversations/{cid}/share-links", json={"message_ids": [mid]}).json()["url"]
    assert anon.get(urlsplit(read).path.replace("/s/", "/p/")).status_code == 404
    fake.advance(hours=1)
    assert anon.post(url, data=data).status_code == anon.get(url).status_code == 410
    assert client.get(path).json()["state"] == "expired"


def test_project_private_until_release_and_transfer(app, client, anon, settings):
    from .conftest import provision_user
    from .test_spaces import _login_user, _space_headers

    member = provision_user(settings.database_url, "partner", "member-pass-1234")
    sid = client.post("/api/spaces", json={"name": "Design"}).json()["id"]
    headers = _space_headers(client, sid)
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "partner", "role": "admin"}).status_code == 201
    cid = client.post("/api/conversations", json={"title": "Secret"}, headers=headers).json()["id"]
    base = f"/api/conversations/{cid}/consultations"
    r = client.post(base, json={"question": "Any preference?", "group": True}, headers=headers)
    assert r.status_code == 201, r.text
    path = base + "/" + r.json()["id"]
    url = urlsplit(r.json()["url"]).path
    assert anon.post(url, data=form(anon, url, "Keep this private")).status_code == 200
    assert "Keep this private" in client.get(path, headers=headers).text
    assert client.get(path).status_code == 404
    with _login_user(app, "partner") as other:
        h = _space_headers(other, sid)
        assert other.get(path, headers=h).status_code == 403
        assert other.get(base, headers=h).status_code == 403
        assert other.get(f"/api/conversations/{cid}/messages", headers=h).json()["items"] == []
        moved = client.patch(f"/api/spaces/{sid}/members/{member['id']}", json={"role": "owner"})
        assert moved.is_success, moved.text
        assert anon.get(url).status_code == 410
        assert other.get(path, headers=h).status_code == 404
        assert other.get(base, headers=h).json()["items"] == []
        assert client.get(path, headers=headers).status_code == 403


def test_group_is_bounded_and_cannot_grant_executor_access(client, anon):
    path, url, cid, mid = publish(client, True)
    forms = [form(anon, url, f"response {i}") for i in range(21)]
    with ThreadPoolExecutor(6) as pool:
        codes = list(pool.map(lambda data: anon.post(url, data=data).status_code, forms))
    assert codes.count(200) == 20 and codes.count(409) == 1
    assert [r["number"] for r in client.get(path).json()["responses"]] == list(range(1, 21))
    ex = make_token(client, "Outside", [], permissions=EXECUTOR)
    body = dict(numbers=[1], confirm_conversation=True, executor_token_id=ex["id"], client_message_id="test-no-scope")
    assert client.post(path + "/compare", json=body).status_code == 400
    assert client.get(f"/api/conversations/{cid}/work-items").json()["items"] == []


def test_selection_is_frozen_in_both_languages(client, anon):
    path, url, cid, mid = publish(client, True)
    assert client.patch(f"/api/messages/{mid}", json={"text": "updated private text", "base_revision": 0}).is_success
    send(client, cid, "new material")
    page = anon.get(url + "?lang=en")
    assert "City &lt;A&gt;" in page.text and "Submit feedback" in page.text
    assert "new material" not in page.text and "updated private text" not in page.text
    assert page.headers["cache-control"] == "no-store" and "noindex" in page.headers["x-robots-tag"]
    assert page.headers["content-security-policy"].startswith("default-src 'none'")
    assert client.delete(f"/api/messages/{mid}").is_success
    assert client.get(path).json()["state"] == "removed"
    assert anon.get(url).status_code == 410
