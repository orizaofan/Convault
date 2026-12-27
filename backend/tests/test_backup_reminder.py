"""The last-backup record and the administrators' reminder."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import cli
from app import clock as clock_mod
from app.db import control_session
from app.services.backups import record_backup

from .conftest import login, provision_user

DAY = 86400


@pytest.fixture
def fake():
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    return fake


def status(c: TestClient) -> dict:
    r = c.get("/api/ops/backup")
    assert r.status_code == 200, r.text
    assert c.get("/api/ops/status").json()["backup"] == r.json()
    return r.json()


def test_reminder_follows_the_last_backup(app, fake):
    with TestClient(app) as c:
        login(c)
        assert status(c) == {"last_at": None, "bytes": None, "reminder_days": 7, "overdue": False}  # just installed
        fake.advance(seconds=8 * DAY)
        assert status(c)["overdue"]
        with control_session() as db:
            record_backup(db, 2048)
        now = status(c)
        assert now["bytes"] == 2048 and now["last_at"] and not now["overdue"]
        fake.advance(seconds=7 * DAY + 60)
        assert status(c)["overdue"]


def test_reminder_can_be_changed_and_turned_off(app, fake):
    with TestClient(app) as c:
        login(c)
        fake.advance(seconds=20 * DAY)
        assert not c.put("/api/ops/backup", json={"reminder_days": 30}).json()["overdue"]
        assert c.put("/api/ops/backup", json={"reminder_days": 14}).json()["overdue"]
        assert not c.put("/api/ops/backup", json={"reminder_days": 0}).json()["overdue"]
        assert c.put("/api/ops/backup", json={"reminder_days": 3}).status_code in (400, 422)
        assert status(c)["reminder_days"] == 0


def test_only_administrators_see_backups(app, settings):
    provision_user(settings.database_url, "bob", "bob-password-123")
    with TestClient(app) as c:
        login(c, "bob-password-123", "bob")
        assert c.get("/api/ops/backup").status_code == 403
        assert c.put("/api/ops/backup", json={"reminder_days": 0}).status_code == 403


def test_backup_script_command_records_the_size(app, settings, monkeypatch):
    monkeypatch.setattr(cli, "get_settings", lambda: settings)
    assert cli.main(["backup-record", "--bytes", "4096"]) == 0
    with TestClient(app) as c:
        login(c)
        assert status(c)["bytes"] == 4096
