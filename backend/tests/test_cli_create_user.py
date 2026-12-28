import io
import json

from sqlalchemy import select

from app import cli
from app.db import control_session
from app.models import User
from app.services import users


def test_cli_create_user(settings, monkeypatch, capsys):
    monkeypatch.setattr(cli, "get_settings", lambda: settings)
    monkeypatch.setattr("sys.stdin", io.StringIO("short\nvalid-password\nvalid-password\n"))
    cmd = ["create-user", "--username", "cli-new", "--password-stdin"]
    assert cli.main(cmd) == 2
    assert not capsys.readouterr().out
    assert cli.main(cmd) == 0
    data = json.loads(capsys.readouterr().out)
    assert data == dict(id=data["id"], username="cli-new", role="user",
                        tenant_schema=f"u_{data['id']}", status="active")
    assert cli.main(cmd) == 2
    assert "already exists" in capsys.readouterr().err


def test_cli_reports_delayed_provisioning(settings, monkeypatch, capsys):
    monkeypatch.setattr(cli, "get_settings", lambda: settings.model_copy(update={"inline_provisioning": False}))
    monkeypatch.setattr(users, "PROVISION_WAIT_SECONDS", 0)
    monkeypatch.setattr("sys.stdin", io.StringIO("valid-password\n"))
    assert cli.main(["create-user", "--username", "cli-pending", "--password-stdin"]) == 3
    result = capsys.readouterr()
    assert "Do not repeat" in result.err
    assert "valid-password" not in result.out + result.err
    data = json.loads(result.out)
    assert data["status"] == "provisioning"
    with control_session() as db:
        assert db.scalar(select(User.status).where(User.id == data["id"])) == "provisioning"
