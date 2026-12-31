"""Security regression tests: access control on every route, sessions/CSRF, throttling, limits."""

from __future__ import annotations

import importlib.util
import re
import struct
import zlib
from pathlib import Path

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.main import create_app
from app.models import Export
from app.services import exports as exp_svc

from . import samples
from .conftest import ADMIN_PASSWORD, login, make_token, new_conversation, send, upload

PUBLIC = {
    ("POST", "/api/auth/google/register"),
    ("GET", "/api/auth/providers"), ("GET", "/api/auth/google/start"), ("GET", "/api/auth/google/callback"),
    ("GET", "/api/space-invites/{secret}"),
    ("GET", "/api/org-invites/{secret}"),
    ("POST", "/api/auth/login"), ("POST", "/api/auth/login/captcha"), ("POST", "/api/auth/logout"),
    ("GET", "/api/auth/signup-invites/{secret}"), ("POST", "/api/auth/register"),
    ("GET", "/healthz"),
    ("GET", "/agent/skills"), ("HEAD", "/agent/skills"),
    ("GET", "/agent/skills/{name}/SKILL.md"), ("HEAD", "/agent/skills/{name}/SKILL.md"),
    ("GET", "/readyz"), ("GET", "/agent/convault_workspace.py"), ("GET", "/agent/executor/{name}"),
    ("GET", "/api/im/webhooks/{connection_id}"), ("POST", "/api/im/webhooks/{connection_id}"),
    ("GET", "/p/{key}"), ("GET", "/p/{key}/images/{index}"), ("POST", "/p/{key}"),
    ("GET", "/s/{secret}"), ("GET", "/s/{secret}/files/{attachment_id}"),
    ("GET", "/i/{secret}"), ("POST", "/api/invitations/accept"),
    ("GET", "/share-target"), ("POST", "/share-target"),
}
# Internal-auth routes have dedicated capability, ingest, preview and heartbeat tests.
CUSTOM_AUTH = {
    ("POST", "/api/work-runs/{run_id}/heartbeat"),
    ("GET", "/design-preview"),
    ("GET", "/design-preview/{path:path}"), ("HEAD", "/design-preview/{path:path}"),
    ("POST", "/design-preview/{path:path}"), ("PUT", "/design-preview/{path:path}"),
    ("PATCH", "/design-preview/{path:path}"), ("DELETE", "/design-preview/{path:path}"),
}
CUSTOM_AUTH |= {(method, path) for path in ("/dl/{token}", "/dl/{token}/{filename}")
                for method in ("GET", "HEAD", "OPTIONS")}
INGEST_AUTH = {
    ("GET", "state"), ("POST", "files/reuse"), ("POST", "files"),
    ("POST", "upload-sessions"), ("GET", "upload-sessions/{upload_id}"),
    ("PUT", "upload-sessions/{upload_id}/chunks/{offset}"),
    ("POST", "upload-sessions/{upload_id}/complete"),
    ("DELETE", "upload-sessions/{upload_id}"), ("POST", "messages"),
}
CUSTOM_AUTH |= {(method, "/api/conversations/{conversation_id}/ingest/" + suffix)
                for method, suffix in INGEST_AUTH}


def _deps(d, out):
    for sub in d.dependencies:
        out.add(getattr(sub.call, "__name__", ""))
        _deps(sub, out)
    return out


def _walk_routes(routes):
    for r in routes:
        if isinstance(r, APIRoute):
            yield r
        elif hasattr(r, "original_router") and hasattr(r.original_router, "routes"):
            yield from _walk_routes(r.original_router.routes)
        elif hasattr(r, "routes"):
            yield from _walk_routes(r.routes)


def all_routes(app):
    """Introspect every APIRoute mounted on the FastAPI app so new routers can never be missed."""
    for r in _walk_routes(app.routes):
        if r.path == "/{path:path}" and getattr(r.endpoint, "__name__", "") == "spa":
            continue
        for m in sorted(r.methods):
            deps = _deps(r.dependant, set())
            level = ("admin" if "require_admin" in deps
                     else "user" if "require_user" in deps
                     else "reader" if "require_reader" in deps
                     else "token" if deps & {"require_uploader", "transfer_sender", "require_clip_creator", "require_clip_writer"} else "public")
            yield m, r.path, level


def fill(path: str) -> str:
    return re.sub(r"\{[^}]+\}", "x_does_not_exist", path)


def mcp_post(c: TestClient, payload: dict, token: str | None, **extra) -> object:
    h = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json", **extra}
    if token:
        h["Authorization"] = f"Bearer {token}"
    return c.post("/mcp", json=payload, headers=h)


INIT = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}}
LIST = {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}


# ------------------------------------------------------------ access control


def test_every_route_has_the_intended_access_level(app):
    """Inventory guard: every mounted APIRoute must be classified deliberately."""
    seen = {}
    for m, path, level in all_routes(app):
        seen[m, path] = level
        if (m, path) in PUBLIC or (m, path) in CUSTOM_AUTH:
            assert level == "public", (m, path)
        else:
            assert level in ("admin", "user", "reader", "token"), f"{m} {path} has no authentication dependency"
    # Sanity check that the newer routers are actually covered.
    assert ("GET", "/api/steward") in seen
    assert ("POST", "/api/conversations/{conversation_id}/share-links") in seen
    posts = "/api/conversations/{cid}/consultations"
    for method, suffix in (("GET", ""), ("POST", ""), ("GET", "/{pid}"), ("DELETE", "/{pid}"),
                           ("POST", "/{pid}/close"), ("POST", "/{pid}/compare")):
        assert seen[method, posts + suffix] == "user"
    assert ("POST", "/api/conversations/{conversation_id}/invitations") in seen
    assert ("GET", "/api/admin/users") in seen
    assert ("POST", "/api/spaces") in seen
    assert ("GET", "/api/space-invites/{secret}") in seen
    # Public sign-in must not make account linking or registration policy management public.
    assert seen["POST", "/api/auth/google/link"] == "user"
    assert seen["DELETE", "/api/auth/google/link"] == "user"
    assert seen["GET", "/api/admin/registration-policy"] == "admin"
    assert seen["PUT", "/api/admin/registration-policy"] == "admin"


def test_anonymous_and_token_matrix(app, client, anon, settings):
    from .conftest import provision_user

    tok = make_token(client)["token"]
    bearer = {"Authorization": f"Bearer {tok}"}
    provision_user(settings.database_url, "member1", "member-password-123", role="user")
    with TestClient(app) as member:
        login(member, "member-password-123", username="member1")
        for m, path, level in all_routes(app):
            if (m, path) in PUBLIC or (m, path) in CUSTOM_AUTH:
                continue
            url = fill(path)
            r = anon.request(m, url)
            assert r.status_code == 401, (m, path, r.status_code)
            assert "x_does_not_exist" not in r.text  # no object metadata leaks before auth
            r = anon.request(m, url, headers=bearer, json={})
            if level in ("admin", "user", "token"):
                # Admin/user routes, and Recorder writes for a token without write permissions.
                assert r.status_code == 403, f"read-only MCP token reached admin/write route {m} {path}: {r.status_code}"
            else:
                assert r.status_code not in (401, 403), (m, path, r.status_code)
            if level == "admin":
                rm = member.request(m, url, json={})
                assert rm.status_code == 403, f"non-admin user reached admin route {m} {path}: {rm.status_code}"


def test_custom_download_and_ingest_auth_rejects_normal_credentials(client, anon):
    token = make_token(client)["token"]
    for method, path in CUSTOM_AUTH:
        if not (path.startswith("/dl/") or "/ingest/" in path):
            continue
        for caller, headers in ((anon, {}), (anon, {"Authorization": f"Bearer {token}"}), (client, {})):
            url = fill(path.replace("{offset}", "0"))
            body = {"filename": "probe.txt", "size_bytes": 0, "sha256": "0" * 64, "messages": []}
            response = caller.request(method, url, headers=headers, json=body)
            if method == "OPTIONS":
                assert response.status_code == 200  # capability CORS preflight only
                assert not response.content
            else:
                assert response.status_code in (401, 403), (method, path, response.status_code)


def test_invalid_expired_and_logged_out_sessions(settings, app):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    with TestClient(app) as c:
        c.cookies.set("cv_session", "forged-session-value")
        assert c.get("/api/conversations").status_code == 401
    with TestClient(app) as c:
        login(c)
        fake.advance(hours=settings.session_ttl_hours + 1)
        assert c.get("/api/conversations").status_code == 401
    with TestClient(app) as c:
        login(c)
        stolen = c.cookies.get("cv_session")
        assert c.post("/api/auth/logout").status_code == 200
        with TestClient(app) as thief:
            thief.cookies.set("cv_session", stolen)
            assert thief.get("/api/conversations").status_code == 401


def test_revoked_and_expired_tokens_on_api_and_mcp(client, anon):
    t = make_token(client)
    assert mcp_post(anon, INIT, t["token"]).status_code == 200
    assert client.delete(f"/api/tokens/{t['id']}").status_code == 200
    assert anon.get("/api/conversations", headers={"Authorization": f"Bearer {t['token']}"}).status_code == 401
    assert mcp_post(anon, LIST, t["token"]).status_code == 401
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    c = new_conversation(client, "expiring")
    t2 = client.post("/api/tokens", json={"name": "short", "conversation_ids": [c["id"]], "expires_in_days": 1}).json()
    assert t2["expires_at"] and "token" in t2
    assert "token" not in client.get("/api/tokens").json()["items"][0]  # shown only at creation
    fake.advance(days=2)
    assert anon.get("/api/conversations", headers={"Authorization": f"Bearer {t2['token']}"}).status_code == 401


def test_mcp_session_id_does_not_replace_the_token(client, anon):
    t = make_token(client)
    r = mcp_post(anon, INIT, t["token"])
    sid = r.headers.get("mcp-session-id") or "made-up-session"
    assert mcp_post(anon, LIST, None, **{"Mcp-Session-Id": sid}).status_code == 401
    assert mcp_post(anon, LIST, "cvt_wrong", **{"Mcp-Session-Id": sid}).status_code == 401


def test_download_capabilities(client, anon):
    conv = new_conversation(client, "授权")
    a = upload(client, conv["id"], "a.pdf", samples.pdf())
    send(client, conv["id"], "", [a["id"]])
    t = make_token(client)
    h = {"Authorization": f"Bearer {t['token']}"}
    d = anon.post(f"/api/attachments/{a['id']}/download-url", headers=h, json={"ttl_seconds": 60}).json()
    path = "/dl/" + d["url"].split("/dl/")[1]
    assert anon.get(path).status_code == 200
    altered = path[:-2] + ("AA" if not path.endswith("AA") else "BB")
    assert anon.get(altered).status_code == 401
    assert anon.get("/dl/" + a["id"]).status_code == 401  # an object id is not a capability
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    d2 = anon.post(f"/api/attachments/{a['id']}/download-url", headers=h, json={"ttl_seconds": 30}).json()
    fake.advance(seconds=31)
    assert anon.get("/dl/" + d2["url"].split("/dl/")[1]).status_code == 401
    clock_mod.set_clock(clock_mod.Clock())
    client.delete(f"/api/tokens/{t['id']}")
    assert anon.get(path).status_code == 401  # parent token revoked


# --------------------------------------------------------- sessions and CSRF


def test_csrf_token_is_bound_to_the_session(client, app):
    """Cookie tossing: a sibling subdomain plants a known cv_csrf cookie and echoes it."""
    conv = new_conversation(client, "csrf")
    with TestClient(app) as victim:
        victim.cookies.set("cv_session", client.cookies.get("cv_session"))
        victim.cookies.set("cv_csrf", "attacker-chosen")
        r = victim.patch(f"/api/conversations/{conv['id']}", json={"title": "pwned"},
                         headers={"X-CSRF-Token": "attacker-chosen"})
        assert r.status_code == 403
    assert client.get(f"/api/conversations/{conv['id']}").json()["title"] == "csrf"


def test_cross_origin_writes_rejected(client, anon):
    conv = new_conversation(client, "origin")
    for h in ({"Origin": "https://evil.example.com"}, {"Sec-Fetch-Site": "same-site"}, {"Sec-Fetch-Site": "cross-site"}):
        assert client.patch(f"/api/conversations/{conv['id']}", json={"title": "x"}, headers=h).status_code == 403
        assert client.delete(f"/api/conversations/{conv['id']}", headers=h).status_code == 403
    assert client.patch(f"/api/conversations/{conv['id']}", json={"title": "ok"},
                        headers={"Origin": "http://testserver", "Sec-Fetch-Site": "same-origin"}).status_code == 200
    r = anon.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PASSWORD},
                  headers={"Origin": "https://evil.example"})
    assert r.status_code == 403


def test_https_cookies_are_host_only_and_hardened(settings):
    s = settings.model_copy(update={"public_base_url": "https://convault.example"})
    app = create_app(s, init_db=False)
    with TestClient(app, base_url="https://convault.example") as c:
        r = c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PASSWORD})
        assert r.status_code == 200
        cookies = {h.split("=", 1)[0]: h.lower() for h in r.headers.get_list("set-cookie") if "max-age=0" not in h.lower()}
        assert set(cookies) == {"__Host-cv_session", "__Host-cv_csrf"}
        for name, h in cookies.items():
            assert "secure" in h and "path=/" in h and "domain=" not in h
        assert "httponly" in cookies["__Host-cv_session"] and "samesite=lax" in cookies["__Host-cv_session"]
        assert "samesite=strict" in cookies["__Host-cv_csrf"]
        assert r.headers["strict-transport-security"] == "max-age=31536000"  # no includeSubDomains
        csrf = c.cookies.get("__Host-cv_csrf")
        conv = c.post("/api/conversations", json={"title": "t"}, headers={"X-CSRF-Token": csrf})
        assert conv.status_code == 201
        # A pre-`__Host-` session is migrated by /api/auth/me without logging the user out.
        raw = c.cookies.get("__Host-cv_session")
    with TestClient(app, base_url="https://convault.example") as old:
        old.cookies.set("cv_session", raw)
        old.cookies.set("cv_csrf", "old-random-value")
        r = old.get("/api/auth/me")
        assert r.status_code == 200
        assert any(h.startswith("__Host-cv_csrf=") for h in r.headers.get_list("set-cookie"))


def test_password_change_ends_other_sessions(app):
    with TestClient(app) as a, TestClient(app) as b:
        login(a)
        login(b)
        r = a.post("/api/auth/password", json={"current_password": ADMIN_PASSWORD, "new_password": "new-password-456"})
        assert r.status_code == 200
        assert a.get("/api/conversations").status_code == 200  # the changing session stays
        assert b.get("/api/conversations").status_code == 401  # a stolen session dies


# ------------------------------------------------------------- throttling


def test_login_throttle_is_shared_across_workers_and_bounded(settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    s = settings.model_copy(update={"login_max_failures": 3, "login_lockout_seconds": 60, "login_captcha_after_failures": 0})
    app1, app2 = create_app(s, init_db=False), create_app(s, init_db=False)  # two worker processes
    with TestClient(app1) as c1, TestClient(app2) as c2:
        for _ in range(3):
            assert c1.post("/api/auth/login", json={"username": "admin", "password": "wrong"}).status_code == 401
        r = c2.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PASSWORD})
        assert r.status_code == 429 and int(r.headers["retry-after"]) <= 61
        fake.advance(seconds=61)
        for _ in range(3):  # the guessing continues after the lock expires
            c1.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
        r = c1.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
        assert r.status_code == 429 and 61 < int(r.headers["retry-after"]) <= 121  # repeated offence: doubled
        fake.advance(seconds=121)  # bounded: never a permanent lockout
        assert c2.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PASSWORD}).status_code == 200


def test_spoofed_forwarding_headers_do_not_change_the_throttle_key(settings):
    s = settings.model_copy(update={"login_max_failures": 2})
    with TestClient(create_app(s, init_db=False)) as c:
        for i in range(2):
            c.post("/api/auth/login", json={"username": "admin", "password": "x"},
                   headers={"X-Forwarded-For": f"10.0.0.{i}", "X-Real-IP": f"10.0.1.{i}"})
        r = c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PASSWORD},
                   headers={"X-Forwarded-For": "10.9.9.9"})
        assert r.status_code == 429


# --------------------------------------------------------------- limits


def test_oversized_bodies_rejected_before_parsing(client, anon):
    big = b'{"username": "admin", "password": "' + b"a" * (2 * 1024 * 1024) + b'"}'
    assert anon.post("/api/auth/login", content=big, headers={"Content-Type": "application/json"}).status_code == 413
    # without Content-Length (chunked) too
    assert anon.post("/api/auth/login", content=iter([big[:1000], big[1000:]]),
                     headers={"Content-Type": "application/json"}).status_code == 413
    conv = new_conversation(client, "big")
    a = upload(client, conv["id"], "big.bin", b"\0" * (3 * 1024 * 1024))  # uploads are exempt
    assert a["size_bytes"] == 3 * 1024 * 1024


def test_export_creation_is_bounded(settings):
    s = settings.model_copy(update={"max_active_exports": 2, "max_live_exports_per_conversation": 3})
    with TestClient(create_app(s, init_db=False)) as c:
        login(c)
        tok = make_token(c)["token"]
        h = {"Authorization": f"Bearer {tok}"}
        convs = [new_conversation(c, f"e{i}")["id"] for i in range(3)]
        for cid in convs[:2]:
            assert c.post(f"/api/conversations/{cid}/exports", headers=h, json={}).status_code == 202
        r = c.post(f"/api/conversations/{convs[2]}/exports", headers=h, json={})
        assert r.status_code == 429 and r.headers["retry-after"]


def test_export_refuses_to_fill_the_disk(client, worker, settings, monkeypatch):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    conv = new_conversation(client, "disk")
    a = upload(client, conv["id"], "a.bin", samples.unknown_binary())
    send(client, conv["id"], "", [a["id"]])
    e = client.post(f"/api/conversations/{conv['id']}/exports").json()
    monkeypatch.setattr(exp_svc.shutil, "disk_usage", lambda p: type("U", (), {"free": 10})())
    for backoff in (30, 60):
        assert worker.run_one_job()
        assert client.get(f"/api/exports/{e['export_id']}").json()["status"] == "pending"
        assert not list(settings.exports_dir.iterdir())
        fake.advance(seconds=backoff)
    assert worker.run_one_job()
    r = client.get(f"/api/exports/{e['export_id']}").json()
    assert r["status"] == "failed" and r["error"]["code"] == "insufficient_disk_space"
    with session_scope() as db:
        assert db.get(Export, e["export_id"]).archive_key is None


def _png_header_only(w: int, h: int) -> bytes:
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IEND", b"")


def test_image_bomb_is_not_decoded(client):
    conv = new_conversation(client, "bomb")
    a = upload(client, conv["id"], "bomb.png", _png_header_only(30000, 30000), "image/png")  # 900 MP claimed
    send(client, conv["id"], "", [a["id"]])
    assert client.get(f"/api/attachments/{a['id']}/thumbnail").status_code == 404
    r = client.get(f"/api/attachments/{a['id']}/content")
    assert r.status_code == 200 and r.content == _png_header_only(30000, 30000)  # still downloadable as-is


# ---------------------------------------------------- active content, paths


def test_active_content_is_inert_and_names_are_neutralised(client):
    conv = new_conversation(client, "<img src=x onerror=alert(1)>")
    name = '../../etc/<script>alert(1)</script>"; filename=evil.html'
    a = upload(client, conv["id"], name, b"<html><script>alert(document.cookie)</script></html>", "text/html")
    assert "/" not in a["original_name"] and ".." not in a["original_name"].split("/")
    send(client, conv["id"], "<script>alert(1)</script>", [a["id"]])
    r = client.get(f"/api/attachments/{a['id']}/content?inline=1")
    assert r.headers["content-type"] == "application/octet-stream"
    assert r.headers["content-disposition"].startswith("attachment;")
    assert '"; filename=evil' not in r.headers["content-disposition"]
    assert "sandbox" in r.headers["content-security-policy"] and r.headers["x-content-type-options"] == "nosniff"
    svg = upload(client, conv["id"], "x.svg", samples.svg_with_script(), "image/svg+xml")
    send(client, conv["id"], "svg", [svg["id"]])
    # Only a re-encoded raster of a sanitized copy is ever shown; the markup itself never inline.
    t = client.get(f"/api/attachments/{svg['id']}/thumbnail")
    assert t.headers["content-type"] == "image/webp" and b"<script" not in t.content
    r = client.get(f"/api/attachments/{svg['id']}/content?inline=1")
    assert r.headers["content-type"] == "application/octet-stream"


def test_apple_manifest_is_anonymous_and_never_falls_back_to_html(settings, tmp_path):
    root = tmp_path / "dist"
    root.mkdir()
    (root / "index.html").write_text("<html>app</html>")
    manifest = root / "apple-clients.json"
    s = settings.model_copy(update={"serve_frontend_dir": root})
    with TestClient(create_app(s, init_db=False)) as c:
        missing = c.get("/apple-clients.json", follow_redirects=False)
        assert missing.status_code == 404 and missing.headers["cache-control"] == "no-store"
        assert c.get("/app/").text == "<html>app</html>"
        manifest.write_text('{"schema":1,"ios":{"version":"0.4.1","build":11}}')
        for method in ("GET", "HEAD"):
            r = c.request(method, "/apple-clients.json", follow_redirects=False)
            assert r.status_code == 200 and r.headers["content-type"].startswith("application/json")
            assert r.headers["cache-control"] == "no-cache"
            assert r.content == (manifest.read_bytes() if method == "GET" else b"")


def test_spa_static_files_cannot_escape(settings, tmp_path):
    root = tmp_path / "dist"
    (root / "assets").mkdir(parents=True)
    (root / "index.html").write_text("<html>app</html>")
    (tmp_path / "secret.txt").write_text("SECRET")
    s = settings.model_copy(update={"serve_frontend_dir": root})
    with TestClient(create_app(s, init_db=False)) as c:
        for p in ("/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/..%5csecret.txt"):
            assert "SECRET" not in c.get(p).text, p


def test_mock_webhook_disabled_unless_enabled(settings):
    s = settings.model_copy(update={"im_mock_enabled": False})
    with TestClient(create_app(s, init_db=False)) as c:
        login(c)
        conn = c.post("/api/im/connections", json={"provider": "mock", "external_account_id": "a", "display_name": "m",
                                                   "config": {"secret_env": {"webhook_secret": "NOPE"}}})
        cid = conn.json().get("id", "x")
        assert c.post(f"/api/im/webhooks/{cid}", content=b"{}").status_code == 404


def test_mcp_rejects_foreign_browser_origins(client, anon):
    tok = make_token(client)["token"]
    assert mcp_post(anon, INIT, tok, Origin="https://evil.example").status_code == 403
    assert mcp_post(anon, INIT, tok).status_code == 200  # native clients send no Origin


def test_api_docs_off_by_default(anon):
    assert anon.get("/api/docs").status_code == 404
    assert anon.get("/api/openapi.json").status_code == 404


# ---------------------------------------------------------------- helper


def _helper():
    p = Path(__file__).resolve().parents[2] / "agent" / "convault_workspace.py"
    spec = importlib.util.spec_from_file_location("cvhelper_sec", p)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_helper_refuses_foreign_urls_schemes_and_colons(tmp_path):
    h = _helper()
    with pytest.raises(h.HelperError):
        h.download("file:///etc/passwd", tmp_path / "x")
    with pytest.raises(h.HelperError):
        h.check_same_server("https://evil.example/dl/x", "https://convault.example/mcp")
    with pytest.raises(h.HelperError):
        h.check_same_server("http://convault.example/dl/x", "https://convault.example/mcp")
    h.check_same_server("https://convault.example/dl/x", "https://convault.example/mcp")
    with pytest.raises(h.UnsafeArchive):
        h.check_member_name("attachments/a.txt:stream")


def test_helper_does_not_follow_redirects():
    import http.server
    import threading

    h = _helper()

    class Redirect(http.server.BaseHTTPRequestHandler):
        seen_auth = []

        def do_GET(self):  # noqa: N802
            Redirect.seen_auth.append(self.headers.get("Authorization"))
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/elsewhere")
            self.end_headers()

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), Redirect)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        with pytest.raises(Exception):
            h.download(f"http://127.0.0.1:{srv.server_port}/dl/x", Path("/nonexistent-dir/never-written"),
                       headers={"Authorization": "Bearer secret"})
        assert len(Redirect.seen_auth) == 1  # the redirect target was never requested
    finally:
        srv.shutdown()


def test_helper_checks_free_space(tmp_path, monkeypatch):
    import zipfile

    h = _helper()
    z = tmp_path / "a.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("manifest.json", "{}")
    dest = tmp_path / "out"
    dest.mkdir()
    monkeypatch.setattr(h.shutil, "disk_usage", lambda p: type("U", (), {"free": 10})())
    with pytest.raises(h.UnsafeArchive, match="disk space"):
        h.safe_extract(z, dest)
    assert not any(dest.iterdir())
