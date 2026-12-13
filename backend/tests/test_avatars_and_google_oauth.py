"""Tests for user profile avatars (`core.user_avatars`) and optional Google OAuth 2.0 + PKCE."""

from __future__ import annotations

import io
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
from PIL import Image
from pydantic import SecretStr

from app.config import Settings
from app.main import create_app
from app.services import google_oauth as google_svc
from tests.conftest import login, provision_user


def _make_png(width: int = 300, height: int = 200, color: tuple[int, int, int] = (24, 144, 255)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def _login_user(app, username: str, password: str = "member-pass-1234") -> TestClient:
    c = TestClient(app)
    return login(c, password=password, username=username)


def _space_headers(c: TestClient, space_id: int) -> dict[str, str]:
    return {"X-Convault-Space": str(space_id), "X-CSRF-Token": c.headers["X-CSRF-Token"]}


def test_user_avatar_upload_visibility_and_shared_space_messages(app, client: TestClient, settings: Settings):
    peer = provision_user(settings.database_url, "peer_member", "member-pass-1234")
    outsider = provision_user(settings.database_url, "stranger", "member-pass-1234")

    # Rejects disguised SVG uploads
    bad = client.put(
        "/api/account/avatar",
        content=b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        headers={"Content-Type": "image/svg+xml"},
    )
    assert bad.status_code == 400

    with _login_user(app, "peer_member") as cf:
        up = cf.put("/api/account/avatar", content=_make_png(320, 200), headers={"Content-Type": "image/png"})
        assert up.status_code == 200, up.text
        avatar_url = up.json()["avatar_url"]
        assert avatar_url == f"/api/users/{peer['id']}/avatar?v=1"

        # Owner of the avatar can read their own 128x128 WebP avatar
        own_get = cf.get(avatar_url)
        assert own_get.status_code == 200
        assert own_get.headers["content-type"] == "image/webp"
        assert "no-store" in own_get.headers["cache-control"]
        with Image.open(io.BytesIO(own_get.content)) as decoded:
            assert decoded.format == "WEBP"
            assert decoded.size == (128, 128)

    # Unrelated non-admin user cannot enumerate or fetch peer_member's avatar before sharing a space/org
    with _login_user(app, "stranger") as cs:
        assert cs.get(avatar_url).status_code == 404

    # Create a shared space with peer_member and stranger -> stranger can now view peer_member's avatar,
    # and messages authored by peer_member include `source.author_avatar_url`.
    sp = client.post("/api/spaces", json={"name": "Design Space"}).json()
    sid = sp["id"]
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "peer_member", "role": "member"}).status_code == 201
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "stranger", "role": "viewer"}).status_code == 201

    detail = client.get(f"/api/spaces/{sid}").json()
    by_name = {m["username"]: m for m in detail["members"]}
    assert by_name["peer_member"]["avatar_url"] == avatar_url

    conv_r = client.post("/api/conversations", json={"title": "Review"}, headers=_space_headers(client, sid))
    cid = conv_r.json()["id"]

    with _login_user(app, "peer_member") as cf:
        msg_r = cf.post(
            f"/api/conversations/{cid}/messages",
            json={"text": "请你帮我分析下近期状态"},
            headers=_space_headers(cf, sid),
        )
        assert msg_r.status_code == 201
        assert msg_r.json()["source"]["author_avatar_url"] == avatar_url

    with _login_user(app, "stranger") as cs:
        assert cs.get(avatar_url).status_code == 200
        listed = cs.get(f"/api/conversations/{cid}/messages", headers=_space_headers(cs, sid)).json()["items"]
        assert listed[0]["source"]["author_name"] == "peer_member"
        assert listed[0]["source"]["author_avatar_url"] == avatar_url

    # Deleting avatar resets `avatar_url` to None
    with _login_user(app, "peer_member") as cf:
        assert cf.delete("/api/account/avatar").status_code == 200
        assert cf.get("/api/auth/me").json()["avatar_url"] is None
        assert cf.get(avatar_url).status_code == 404
        replacement = cf.put("/api/account/avatar", content=_make_png(32, 32), headers={"Content-Type":"image/png"})
        assert replacement.json()["avatar_url"] != avatar_url
        assert cf.get(avatar_url).status_code == 404


def test_google_oauth_invite_only_signup_account_linking_and_password_guard(
    client: TestClient, settings: Settings, monkeypatch
):
    # Off by default when credentials are unset
    assert client.get("/api/auth/providers").json() == {"google": False, "require_invite": True}

    g_settings = settings.model_copy(
        update={
            "google_client_id": "test-client-id.apps.googleusercontent.com",
            "google_client_secret": SecretStr("test-google-client-secret-xyz"),
        }
    )
    g_app = create_app(g_settings)

    # Avoid real outbound avatar HTTP calls in tests
    monkeypatch.setattr(google_svc, "sync_google_picture_best_effort", lambda uid, pic, force=False: None)

    with TestClient(g_app) as anon:
        assert anon.get("/api/auth/providers").json() == {"google": True, "require_invite": True}

        # 1. Uninvited Google user cannot self-register on an invite-only instance
        monkeypatch.setattr(
            google_svc,
            "exchange_and_verify_google_code",
            lambda s, *, code, code_verifier: {
                "sub": "google-sub-stranger",
                "email": "stranger@example.com",
                "name": "Stranger",
                "picture": None,
            },
        )
        start = anon.get("/api/auth/google/start?mode=login&next=%2F%23%2F", follow_redirects=False)
        assert start.status_code == 302
        state = parse_qs(urlsplit(start.headers["location"]).query)["state"][0]
        cb_denied = anon.get(f"/api/auth/google/callback?code=fake-code&state={state}", follow_redirects=False)
        assert cb_denied.status_code == 303
        assert "google_error=" in cb_denied.headers["location"]
        assert anon.get("/api/auth/me").status_code == 401

        # 2. Admin issues a signup invitation (`cvr_...`) -> invited Google user registers passwordlessly
        admin_c = login(TestClient(g_app), password="test-password-123", username="admin")
        inv = admin_c.post("/api/admin/signup-invites", json={"hours": 24, "max_uses": 1}).json()
        invite_secret = inv["secret"]
        prev = anon.get(f"/api/auth/signup-invites/{invite_secret}").json()
        assert prev["google_enabled"] is True

        monkeypatch.setattr(
            google_svc,
            "exchange_and_verify_google_code",
            lambda s, *, code, code_verifier: {
                "sub": "google-sub-alice",
                "email": "alice.chen@example.com",
                "name": "Alice Chen",
                "picture": None,
            },
        )
        assert anon.get("/api/auth/google/start?mode=link", follow_redirects=False).status_code == 422
        reg_start = anon.post("/api/auth/google/register", json={"invite":invite_secret, "username":"alice_g", "next":"/#/space-join/test?conv=c1"})
        assert reg_start.status_code == 200
        assert invite_secret not in reg_start.json()["url"]
        reg_state = parse_qs(urlsplit(reg_start.json()["url"]).query)["state"][0]
        reg_cb = anon.get(f"/api/auth/google/callback?code=code-alice&state={reg_state}", follow_redirects=False)
        assert reg_cb.status_code == 303
        assert reg_cb.headers["location"] == "/#/space-join/test?conv=c1"

        me = anon.get("/api/auth/me").json()
        assert me["username"] == "alice_g"
        assert me["google_email"] == "alice.chen@example.com"
        assert me["has_password"] is False
        csrf = anon.cookies.get("cv_csrf") or ""

        # Cannot unlink Google before setting a local password (prevents lockout)
        unlink_blocked = anon.delete("/api/auth/google/link", headers={"X-CSRF-Token": csrf, "Origin": "http://testserver"})
        assert unlink_blocked.status_code == 400

        # Setting initial password works without current_password when has_password is False
        set_pw = anon.post(
            "/api/auth/password",
            json={"current_password": "", "new_password": "new-local-password-123"},
            headers={"X-CSRF-Token": csrf, "Origin": "http://testserver"},
        )
        assert set_pw.status_code == 200, set_pw.text
        assert anon.get("/api/auth/me").json()["has_password"] is True

        # Unlinking Google now succeeds cleanly
        unlink_ok = anon.delete("/api/auth/google/link", headers={"X-CSRF-Token": csrf, "Origin": "http://testserver"})
        assert unlink_ok.status_code == 200
        assert anon.get("/api/auth/me").json()["google_email"] is None

        assert anon.post("/api/auth/google/link").status_code == 403
        link = anon.post("/api/auth/google/link", headers={"X-CSRF-Token": csrf, "Origin": "http://testserver"})
        assert link.status_code == 200
        state = parse_qs(urlsplit(link.json()["url"]).query)["state"][0]
        callback = anon.get(f"/api/auth/google/callback?code=code-alice&state={state}", follow_redirects=False)
        assert "google_linked=1" in callback.headers["location"]


def test_avatar_url_rejects_ambiguous_authority():
    from app.services.avatars import _is_allowed_google_avatar_url
    assert _is_allowed_google_avatar_url("https://lh3.googleusercontent.com/photo")
    for url in ("https://example.org\\@lh3.googleusercontent.com/x",
                "https://lh3.googleusercontent.com:8443/x", "https://[bad"):
        assert not _is_allowed_google_avatar_url(url)


def test_registration_policy_toggle_enforces_or_allows_open_signup(client, anon, settings, monkeypatch):
    # Default policy: invitation-only
    prov = anon.get("/api/auth/providers")
    assert prov.status_code == 200 and prov.json()["require_invite"] is True
    pol = client.get("/api/admin/registration-policy")
    assert pol.status_code == 200 and pol.json() == {"require_invite": True}

    # Without an invite, password registration is rejected with 410 while require_invite=True
    denied = anon.post("/api/auth/register", json={"invite": "", "username": "openuser1", "password": "openpassword123"})
    assert denied.status_code == 410

    # Admin enables open registration
    saved = client.put("/api/admin/registration-policy", json={"require_invite": False})
    assert saved.status_code == 200 and saved.json() == {"require_invite": False}
    assert anon.get("/api/auth/providers").json()["require_invite"] is False

    # Non-admin cannot change registration policy
    created = anon.post("/api/auth/register", json={"invite": "", "username": "openuser1", "password": "openpassword123"})
    assert created.status_code in (201, 202)
    assert anon.put("/api/admin/registration-policy", json={"require_invite": True}).status_code == 403

    # Re-enable invitation-only policy
    client.put("/api/admin/registration-policy", json={"require_invite": True})
    assert anon.get("/api/auth/providers").json()["require_invite"] is True
