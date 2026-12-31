"""Declared revisions of a deliverable, and safe previews for SVG / GIF / raster images."""

from __future__ import annotations

import hashlib
import io

from PIL import Image

from sqlalchemy import delete

from app.db import session_scope
from app.models import Attachment

from .conftest import make_token, new_conversation, send, upload
from .test_recorder import tool, upload_file
from .test_work import EXECUTOR, setup

SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect width="120" height="80" fill="#{c}"/></svg>'


def svg(color: str) -> bytes:
    return SVG.format(c=color).encode()


def run_and_upload(anon, ex, cid, wid, key, files):  # noqa: ANN001
    cl = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=f"claim-{key}-000")
    if cl["context"]["not_yet_incorporated_seqs"]:
        assert tool(anon, ex, "report_work_progress", run_id=cl["run_id"],
                    inputs_through_seq=cl["context"]["instructions"][-1]["seq"])["ok"]
    ups = [upload_file(anon, ex, cid, name, data, f"upload-{key}-{i:03d}")[0] for i, (name, data) in enumerate(files)]
    return cl["run_id"], ups


def test_declared_revisions(client, anon):
    intake, ex, cid, _, _ = setup(client, anon)
    v1 = tool(anon, intake, "append_message", conversation_id=cid, text="原稿",
              attachment_upload_ids=[upload_file(anon, intake, cid, "pelican.svg", svg("aaaaaa"), "orig-svg-01")[0]],
              idempotency_key="orig-msg-01")["attachments"][0]
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="鹈鹕", instructions="改进剪影",
               executor=ex["id"], idempotency_key="rev-wi-0001")["work_item"]["work_item_id"]
    run, (u2, other) = run_and_upload(anon, ex, cid, wid, "r1", [("pelican-v2.svg", svg("bbbbbb")), ("notes.txt", b"other")])
    # A reference to a file in another conversation is refused and nothing is saved.
    foreign = upload(client, new_conversation(client, "别处")["id"], "x.svg", svg("cccccc"))
    bad = tool(anon, ex, "submit_work_result", run_id=run, summary="x", upload_ids=[u2],
               revisions=[{"upload_id": u2, "revises_attachment_id": foreign["id"]}], idempotency_key="rev-res-000")
    assert "same conversation" in bad["error"]
    res = tool(anon, ex, "submit_work_result", run_id=run, upload_ids=[u2, other], idempotency_key="rev-res-001",
               summary="第二版好了：剪影更利落，原稿未改动。", details="sha256 check ok; resvg 0.45",
               revisions=[{"upload_id": u2, "revises_attachment_id": v1["attachment_id"], "change_note": "剪影更利落"}])
    a2, a_other = (f["attachment_id"] for f in res["files"])
    fam = client.get(f"/api/attachments/{a2}/revisions").json()
    assert [(v["version"], v["attachment_id"]) for v in fam["versions"]] == [(1, v1["attachment_id"]), (2, a2)]
    assert fam["versions"][1]["change_note"] == "剪影更利落" and fam["versions"][1]["by"]["token_id"] == ex["id"]
    assert fam["versions"][1]["sha256"] == hashlib.sha256(svg("bbbbbb")).hexdigest()
    assert fam["versions"][0]["sha256"] == hashlib.sha256(svg("aaaaaa")).hexdigest()  # original untouched
    assert client.get(f"/api/attachments/{a_other}/revisions").json()["linked"] is False  # same task, not grouped
    msgs = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    assert msgs[-1]["text"] == "第二版好了：剪影更利落，原稿未改动。" and msgs[-1]["work"]["details"].startswith("sha256")
    # MCP get_attachment shows the versions to agents.
    got = tool(anon, intake, "get_attachment", attachment_id=a2)
    assert [r["version"] for r in got["revisions"]] == [1, 2]

    # Version 3 from version 2, then a revision made from the ORIGINAL: shown honestly.
    tool(anon, intake, "continue_work_item", work_item_id=wid, text="再自然一点", idempotency_key="rev-cont-01")
    run, (u3,) = run_and_upload(anon, ex, cid, wid, "r2", [("pelican-v3.svg", svg("dddddd"))])
    a3 = tool(anon, ex, "submit_work_result", run_id=run, upload_ids=[u3], summary="第三版好了。", idempotency_key="rev-res-002",
              revisions=[{"upload_id": u3, "revises_attachment_id": a2}])["files"][0]["attachment_id"]
    tool(anon, intake, "continue_work_item", work_item_id=wid, text="从原稿另做一版", idempotency_key="rev-cont-02")
    run, (u4,) = run_and_upload(anon, ex, cid, wid, "r3", [("pelican-alt.svg", svg("eeeeee"))])
    a4 = tool(anon, ex, "submit_work_result", run_id=run, upload_ids=[u4], summary="另一版好了。", idempotency_key="rev-res-003",
              revisions=[{"upload_id": u4, "revises_attachment_id": v1["attachment_id"]}])["files"][0]["attachment_id"]
    fam = {v["attachment_id"]: v for v in client.get(f"/api/attachments/{a4}/revisions").json()["versions"]}
    assert fam[a3]["based_on_version"] == 2 and fam[a3]["based_on_older"] is False
    assert fam[a4]["based_on_version"] == 1 and fam[a4]["based_on_older"] is True

    # Deleting version 2 keeps the family; it shows as unavailable without its name.
    assert client.delete(f"/api/attachments/{a2}").status_code == 200
    vs = client.get(f"/api/attachments/{a3}/revisions").json()["versions"]
    assert [v["available"] for v in vs] == [True, False, True, True]
    assert "original_name" not in vs[1] and vs[2]["based_on_available"] is False
    assert client.get(f"/api/attachments/{a2}/revisions").status_code == 404
    assert client.get(f"/api/attachments/{a2}/view").status_code == 404
    # After the worker purged it, it keeps its place (version 2) and the others keep their numbers.
    with session_scope() as db:
        db.execute(delete(Attachment).where(Attachment.id == a2))
    vs = client.get(f"/api/attachments/{a3}/revisions").json()["versions"]
    assert [(v["version"], v["available"]) for v in vs] == [(1, True), (2, False), (3, True), (4, True)]
    assert vs[2]["based_on_version"] == 2 and vs[2]["based_on_available"] is False


def test_admin_link_and_access(client, anon):
    c = new_conversation(client, "历史文件")
    a = upload(client, c["id"], "logo-old.png", _png((200, 0, 0)))
    b = upload(client, c["id"], "logo-new.png", _png((0, 200, 0)))
    send(client, c["id"], "旧", [a["id"]])
    send(client, c["id"], "新", [b["id"]])
    assert client.get(f"/api/attachments/{b['id']}/revisions").json()["linked"] is False  # nothing inferred
    r = client.put(f"/api/attachments/{b['id']}/revision", json={"revises_attachment_id": a["id"], "note": "换了颜色"})
    assert r.status_code == 200 and [v["attachment_id"] for v in r.json()["versions"]] == [a["id"], b["id"]]
    # Cycles and cross-conversation links are refused; tokens cannot link.
    assert client.put(f"/api/attachments/{a['id']}/revision", json={"revises_attachment_id": b["id"]}).status_code == 400
    other = new_conversation(client, "另一个")
    o = upload(client, other["id"], "o.png", _png((0, 0, 200)))
    send(client, other["id"], "o", [o["id"]])
    assert client.put(f"/api/attachments/{o['id']}/revision", json={"revises_attachment_id": a["id"]}).status_code == 400
    tok = make_token(client, "reader", [c["id"]], permissions=["read", "export"])
    assert anon.put(f"/api/attachments/{b['id']}/revision", json={"revises_attachment_id": None},
                    headers={"Authorization": f"Bearer {tok['token']}"}).status_code in (401, 403)
    # A token scoped to another conversation sees nothing of this family.
    tok2 = make_token(client, "elsewhere", [other["id"]], permissions=["read", "export"])
    assert anon.get(f"/api/attachments/{b['id']}/revisions", headers={"Authorization": f"Bearer {tok2['token']}"}).status_code == 404
    # Unlink restores two plain files.
    assert client.put(f"/api/attachments/{b['id']}/revision", json={"revises_attachment_id": None}).json()["linked"] is False
    assert client.get(f"/api/attachments/{a['id']}/revisions").json()["linked"] is False


def _png(rgb) -> bytes:  # noqa: ANN001
    buf = io.BytesIO()
    Image.new("RGB", (60, 40), rgb).save(buf, "PNG")
    return buf.getvalue()


def _render(client, att_id: str) -> Image.Image:
    r = client.get(f"/api/attachments/{att_id}/view")
    assert r.status_code == 200 and r.headers["content-type"] == "image/webp", (r.status_code, r.text[:200])
    return Image.open(io.BytesIO(r.content)).convert("RGBA")


def test_svg_preview_is_sanitized_and_isolated(client, tmp_path):
    c = new_conversation(client, "SVG")
    secret = tmp_path / "secret.png"
    Image.new("RGB", (40, 40), (255, 0, 0)).save(secret)
    hostile = (f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" '
               f'height="100" onload="alert(1)"><script>alert(2)</script>'
               f'<rect width="100" height="100" fill="#00aa00"/>'
               f'<image x="0" y="0" width="100" height="100" xlink:href="{secret}"/>'
               f'<image x="0" y="0" width="100" height="100" href="http://127.0.0.1:9/x.png"/>'
               f'<foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>'
               f'</svg>').encode()
    a = upload(client, c["id"], "hostile.svg", hostile, "image/svg+xml")
    send(client, c["id"], "svg", [a["id"]])
    assert a["preview"] == "svg" and a["previewable_image"]
    im = _render(client, a["id"])
    r_, g_, b_ = im.getpixel((im.width // 2, im.height // 2))[:3]
    assert g_ > 150 and r_ < 30 and b_ < 30, (r_, g_, b_)  # green rect, not the red local file
    assert client.get(f"/api/attachments/{a['id']}/thumbnail").headers["content-type"] == "image/webp"
    # The markup itself is never served inline.
    r = client.get(f"/api/attachments/{a['id']}/content?inline=1")
    assert r.headers["content-type"] == "application/octet-stream" and r.headers["content-disposition"].startswith("attachment")
    assert hashlib.sha256(r.content).hexdigest() == a["sha256"]

    # Entity declarations: a clear failure, recorded; the original stays downloadable.
    bomb = (b'<?xml version="1.0"?><!DOCTYPE s [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]>'
            b'<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><text>&b;</text></svg>')
    b = upload(client, c["id"], "bomb.svg", bomb, "image/svg+xml")
    send(client, c["id"], "bomb", [b["id"]])
    r = client.get(f"/api/attachments/{b['id']}/view")
    assert r.status_code == 422 and "entity" in r.json()["detail"]
    with session_scope() as db:
        assert db.get(Attachment, b["id"]).preview_status == "failed"
    assert client.get(f"/api/attachments/{b['id']}/content").status_code == 200
    msg = client.get(f"/api/conversations/{c['id']}/messages").json()["items"][-1]
    assert msg["attachments"][0]["preview"] is None  # the app shows a file card with download

    # Absurd declared dimensions do not decide the output size.
    huge = upload(client, c["id"], "huge.svg", b'<svg xmlns="http://www.w3.org/2000/svg" width="900000" height="900000">'
                  b'<rect width="10" height="10"/></svg>', "image/svg+xml")
    send(client, c["id"], "huge", [huge["id"]])
    assert max(_render(client, huge["id"]).size) <= 1600


def test_gif_and_raster_view_serve_originals(client):
    c = new_conversation(client, "GIF")
    frames = [Image.new("RGB", (30, 30), col) for col in ((255, 0, 0), (0, 0, 255))]
    buf = io.BytesIO()
    frames[0].save(buf, "GIF", save_all=True, append_images=frames[1:], duration=200, loop=0)
    g = upload(client, c["id"], "anim.gif", buf.getvalue(), "image/gif")
    p = upload(client, c["id"], "photo.png", _png((10, 20, 30)), "image/png")
    send(client, c["id"], "imgs", [g["id"], p["id"]])
    assert g["preview"] == "gif" and p["preview"] == "image"
    r = client.get(f"/api/attachments/{g['id']}/view")
    assert r.headers["content-type"] == "image/gif" and hashlib.sha256(r.content).hexdigest() == g["sha256"]
    assert client.get(f"/api/attachments/{p['id']}/view").headers["content-type"] == "image/png"
    # A thumbnail is a static WebP (no animation in the stream).
    assert client.get(f"/api/attachments/{g['id']}/thumbnail").headers["content-type"] == "image/webp"


def test_existing_clients_need_no_revision_metadata(client, anon):
    intake, ex, cid, _, _ = setup(client, anon)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="t", instructions="i", executor=ex["id"],
               idempotency_key="norev-wi-01")["work_item"]["work_item_id"]
    run, (u,) = run_and_upload(anon, ex, cid, wid, "nr", [("out.svg", svg("123456"))])
    res = tool(anon, ex, "submit_work_result", run_id=run, upload_ids=[u], summary="ok", idempotency_key="norev-res-01")
    assert res["saved"] and "revision" not in res["files"][0]
    assert EXECUTOR  # same fixtures as the work-item tests


def test_return_local_copy(client, anon):
    cid = new_conversation(client, "修订")["id"]
    base = upload(client, cid, "report.docx", b"initial")
    send(client, cid, "A", [base["id"]])
    path = f"/api/conversations/{cid}/revisions"
    new = upload(client, cid, "report.docx", b"edited")["id"]
    data = dict(attachment_id=new, revises_attachment_id=base["id"], client_message_id="return-01")
    assert anon.post(path, json=data).status_code in (401, 403)
    other = new_conversation(client, "another")["id"]
    foreign = upload(client, other, "report.docx", b"foreign")["id"]
    send(client, other, "other", [foreign])
    assert client.post(path, json={**data, "revises_attachment_id": foreign}).status_code == 404
    same = upload(client, cid, "report.docx", b"initial")["id"]
    assert client.post(path, json={**data, "attachment_id": same}).status_code == 400
    r = client.post(path, json=data)
    assert r.status_code == 201, r.text
    again = client.post(path, json=data)
    assert again.status_code == 200 and again.json() == r.json()
    assert client.post(path, json={**data, "attachment_id": same}).status_code == 400
    branch = upload(client, cid, "other.docx", b"independent edit")["id"]
    assert client.post(path, json={**data, "client_message_id": "return-02", "attachment_id": branch}).status_code == 201
    state = client.get(f"/api/attachments/{branch}/revisions").json()
    assert state["conversation_id"] == cid
    assert [v["attachment_id"] for v in state["versions"]] == [base["id"], new, branch]
    assert state["versions"][-1]["based_on_older"]
    assert client.get(f"/api/conversations/{cid}").json()["message_count"] == 3


def test_return_copy_in_project(client, anon, settings):
    from .conftest import provision_user, login

    sid = client.post("/api/spaces", json={"name": "Workshop"}).json()["id"]
    headers = {"X-Convault-Space": str(sid)}
    cid = client.post("/api/conversations", headers=headers, json={"title": "Budget"}).json()["id"]
    path = f"/api/conversations/{cid}"
    base = client.post(path + "/uploads?filename=budget.csv", content=b"before", headers=headers).json()["id"]
    client.post(path + "/messages", json={"attachment_ids": [base]}, headers=headers).raise_for_status()
    user = provision_user(settings.database_url, "editor", "editor-password-123")
    editor = login(anon, password="editor-password-123", username="editor")
    members = f"/api/spaces/{sid}/members"
    client.post(members, json={"username": "editor", "role": "member"}).raise_for_status()
    data = b"updated"
    up = editor.post(path + "/upload-sessions", headers=headers,
                     json={"filename": "budget.csv", "size_bytes": len(data)}).json()
    url = "/api/upload-sessions/" + up["upload_id"]
    editor.put(url + "/chunks/0", content=data, headers=headers).raise_for_status()
    ready = editor.post(url + "/complete", headers=headers, json={"sha256": hashlib.sha256(data).hexdigest()}).json()
    body = dict(attachment_id=ready["attachment"]["id"], revises_attachment_id=base, client_message_id="revision-member")
    assert client.post(path + "/revisions", headers=headers, json=body).status_code == 404
    r = editor.post(path + "/revisions", headers=headers, json=body)
    assert r.status_code == 201, r.text
    assert editor.post(path + "/revisions", headers=headers, json=body).status_code == 200
    client.delete(f"{members}/{user['id']}").raise_for_status()
    assert editor.post(path + "/revisions", headers=headers, json=body).status_code in (401, 403, 404)


def test_only_static_html_shell_has_frame_policy(settings, tmp_path):
    from fastapi.testclient import TestClient
    from app.main import create_app

    root = tmp_path / "dist"
    root.mkdir()
    (root / "index.html").write_text("host")
    (root / "html-sandbox.html").write_text("shell")
    with TestClient(create_app(settings.model_copy(update={"serve_frontend_dir": root}), init_db=False)) as c:
        host = c.get("/")
        shell = c.get("/html-sandbox.html")
        assert host.headers["x-frame-options"] == "DENY"
        assert "script-src 'self';" in host.headers["content-security-policy"]
        assert shell.text == "shell"
        assert shell.headers["x-frame-options"] == "SAMEORIGIN"
        policy = set(shell.headers["content-security-policy"].split("; "))
        assert {"frame-ancestors 'self'", "sandbox allow-scripts", "default-src 'none'",
                "frame-src about:", "connect-src 'none'", "form-action 'none'", "base-uri 'none'",
                "worker-src 'none'", "object-src 'none'"} <= policy
        assert shell.headers["cache-control"] == "no-store"
        assert shell.headers["x-dns-prefetch-control"] == "off"
        assert "microphone=()" in shell.headers["permissions-policy"]
