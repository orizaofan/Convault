"""Tests for self-host admin settings, default invited-user/space quotas, and new-user onboarding + bot risk ack."""

from __future__ import annotations

from fastapi.testclient import TestClient
import pytest

from app.config import GIB, Settings
from tests.conftest import login

MIB = 1024**2


def test_bootstrap_admin_skips_onboarding_and_stays_unlimited(client: TestClient):
    me = client.get("/api/auth/me").json()
    assert me["role"] == "admin"
    assert me["storage_quota_bytes"] is None
    assert me["onboarding_pending"] is False
    assert me["bot_risk_ack"] is True


def test_self_host_settings_default_quotas_and_onboarding_flow(app, client: TestClient, settings: Settings):
    # 1. Inspect initial self-host settings as admin
    sh = client.get("/api/admin/self-host-settings")
    assert sh.status_code == 200, sh.text
    info = sh.json()
    assert info["default_user_quota_bytes"] == 2 * GIB
    assert info["default_space_quota_bytes"] == 5 * GIB
    assert info["mcp_url"].endswith("/mcp")
    assert info["google_oauth"]["callback_url"].endswith("/api/auth/google/callback")
    assert "secret" not in str(info["google_oauth"]).lower()

    # 2. Invite a regular user without explicit per-invite quota -> receives 2 GiB default + onboarding pending
    inv = client.post("/api/admin/signup-invites", json={"hours": 24, "max_uses": 3}).json()
    with TestClient(app) as alice:
        reg = alice.post(
            "/api/auth/register",
            json={"invite": inv["secret"], "username": "alice_new", "password": "alice-password-123"},
        )
        assert reg.status_code == 201, reg.text
        reg_body = reg.json()
        assert reg_body["onboarding_pending"] is True
        assert reg_body["bot_risk_ack"] is False

        alice.headers["X-CSRF-Token"] = alice.cookies.get("cv_csrf")
        me1 = alice.get("/api/auth/me").json()
        assert me1["storage_quota_bytes"] == 2 * GIB
        assert me1["onboarding_pending"] is True
        assert me1["bot_risk_ack"] is False

        # Non-admin cannot access or mutate self-host settings
        assert alice.get("/api/admin/self-host-settings").status_code == 403
        assert (
            alice.put(
                "/api/admin/self-host-settings",
                json={"default_user_quota_bytes": 100 * MIB},
            ).status_code
            == 403
        )

        # Dismissing onboarding ("Read later") completes onboarding but keeps bot_risk_ack False
        ack1 = alice.post(
            "/api/account/onboarding-ack",
            json={"complete_onboarding": True, "ack_bot_risk": False},
        )
        assert ack1.status_code == 200, ack1.text
        assert ack1.json() == {"ok": True, "onboarding_pending": False, "bot_risk_ack": False}

        # Confirming bot risk gate sets bot_risk_ack True permanently
        ack2 = alice.post(
            "/api/account/onboarding-ack",
            json={"complete_onboarding": False, "ack_bot_risk": True},
        )
        assert ack2.status_code == 200, ack2.text
        assert ack2.json() == {"ok": True, "onboarding_pending": False, "bot_risk_ack": True}

    # Re-login verifies persistence
    with TestClient(app) as alice_again:
        login(alice_again, username="alice_new", password="alice-password-123")
        me2 = alice_again.get("/api/auth/me").json()
        assert me2["onboarding_pending"] is False
        assert me2["bot_risk_ack"] is True

    # 3. Default shared space quota is 5 GiB when omitted
    sp1 = client.post("/api/spaces", json={"name": "Default Quota Space"})
    assert sp1.status_code == 201, sp1.text
    assert sp1.json()["storage_quota_bytes"] == 5 * GIB

    # 4. Admin updates runtime default quotas via PUT /api/admin/self-host-settings
    bad = client.put("/api/admin/self-host-settings", json={"default_user_quota_bytes": -1})
    assert bad.status_code == 400

    upd = client.put(
        "/api/admin/self-host-settings",
        json={
            "default_user_quota_bytes": 512 * MIB,
            "default_space_quota_bytes": 1024 * MIB,
        },
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["default_user_quota_bytes"] == 512 * MIB
    assert upd.json()["default_space_quota_bytes"] == 1024 * MIB

    # Subsequent invited user and shared space immediately pick up the new defaults
    with TestClient(app) as bob:
        reg_bob = bob.post(
            "/api/auth/register",
            json={"invite": inv["secret"], "username": "bob_new", "password": "bob-password-123"},
        )
        assert reg_bob.status_code == 201
        bob.headers["X-CSRF-Token"] = bob.cookies.get("cv_csrf")
        assert bob.get("/api/auth/me").json()["storage_quota_bytes"] == 512 * MIB

    sp2 = client.post("/api/spaces", json={"name": "Updated Quota Space"})
    assert sp2.status_code == 201, sp2.text
    assert sp2.json()["storage_quota_bytes"] == 1024 * MIB


@pytest.mark.parametrize("explicit_quota", [None, 0, 700])
def test_invite_quotas_resolve_at_redemption_without_overriding_explicit_values(app, client, explicit_quota):
    body = {"hours": 24, "max_uses": 1}
    if explicit_quota is not None:
        body["default_quota_bytes"] = explicit_quota
    invitation = client.post("/api/admin/signup-invites", json=body).json()
    assert invitation["default_quota_bytes"] == explicit_quota
    assert client.put("/api/admin/self-host-settings", json={"default_user_quota_bytes": 900}).status_code == 200
    with TestClient(app) as invited:
        result = invited.post("/api/auth/register", json={
            "invite": invitation["secret"], "username": "quota_invited", "password": "quota-password-123",
        })
        assert result.status_code == 201, result.text
        assert invited.get("/api/auth/me").json()["storage_quota_bytes"] == (900 if explicit_quota is None else explicit_quota)


def test_unlimited_defaults_override_bounded_global_quota_for_real_uploads(app, client, settings):
    settings.storage_quota_bytes = 8
    assert client.put("/api/admin/self-host-settings", json={
        "default_user_quota_bytes": 0, "default_space_quota_bytes": 0,
    }).status_code == 200
    invitation = client.post("/api/admin/signup-invites", json={"hours": 24, "max_uses": 1}).json()
    with TestClient(app) as invited:
        result = invited.post("/api/auth/register", json={
            "invite": invitation["secret"], "username": "unlimited_user", "password": "quota-password-123",
        })
        assert result.status_code == 201, result.text
        invited.headers["X-CSRF-Token"] = invited.cookies.get("cv_csrf")
        assert invited.get("/api/account/usage").json()["quota_bytes"] == 0
        conv = invited.post("/api/conversations", json={"title": "Unlimited personal"}).json()
        upload = invited.post(f"/api/conversations/{conv['id']}/uploads?filename=test.txt", content=b"x" * 100,
                              headers={"Content-Type": "application/octet-stream"})
        assert upload.status_code == 201, upload.text
    space = client.post("/api/spaces", json={"name": "Unlimited project"}).json()
    assert space["storage_quota_bytes"] == 0
    headers = {"X-Convault-Space": str(space["id"])}
    conv = client.post("/api/conversations", json={"title": "Unlimited shared"}, headers=headers).json()
    upload = client.post(f"/api/conversations/{conv['id']}/uploads?filename=test.txt", content=b"x" * 100,
                         headers={**headers, "Content-Type": "application/octet-stream"})
    assert upload.status_code == 201, upload.text


@pytest.mark.parametrize("explicit_quota", [None, 0, 700])
def test_google_signup_uses_the_same_quota_semantics(client, settings, monkeypatch, explicit_quota):
    from app.services import google_oauth
    from app.db import control_session
    from app.models import User

    monkeypatch.setattr(google_oauth, "sync_google_picture_best_effort", lambda *a, **k: None)
    invitation = client.post("/api/admin/signup-invites", json={
        "hours": 24, "max_uses": 1, "default_quota_bytes": explicit_quota,
    }).json()
    assert client.put("/api/admin/self-host-settings", json={"default_user_quota_bytes": 900}).status_code == 200
    uid, _, _ = google_oauth.authenticate_or_register_google(settings, claims={
        "sub": "review-quota-sub", "email": "quota@example.com", "name": "Quota", "picture": None,
    }, invite_secret=invitation["secret"], preferred_username="quota_google")
    with control_session() as db:
        assert db.get(User, uid).storage_quota_bytes == (900 if explicit_quota is None else explicit_quota)
