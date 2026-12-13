"""Security regressions for pre-hash admission and MCP trace metadata parsing."""

import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack

import pytest
from fastapi import HTTPException

from app.config import Settings
from app.security.login_admission import LoginAdmission


def test_registration_is_bounded_before_provisioning_and_separate_from_login(app, anon, monkeypatch):
    from app.api import routes_users

    now = [0.0]
    gate = LoginAdmission(Settings(registration_attempt_burst=1, registration_attempt_window_seconds=60),
                          monotonic=lambda: now[0], registration=True)
    monkeypatch.setattr(app.state, "registration_admission", gate)
    calls = []

    def register(settings, **kwargs):
        calls.append(kwargs["username"])
        return 1, kwargs["username"], "provisioning"

    monkeypatch.setattr(routes_users.user_svc, "register_with_invite", register)
    body = {"username": "newuser", "password": "example-pass-123"}
    with gate.admit("testclient"):
        assert anon.post("/api/auth/register", json=body).status_code == 429
    assert not calls
    now[0] += 60
    assert anon.post("/api/auth/register", json=body).status_code == 202
    limited = anon.post("/api/auth/register", json={**body, "username": "otheruser"})
    assert limited.status_code == 429 and int(limited.headers["Retry-After"]) == 60
    assert calls == ["newuser"]
    with app.state.login_admission.admit("testclient"):
        now[0] += 60
        assert anon.post("/api/auth/register", json=body).status_code == 202


def test_simultaneous_login_rejected_before_hash_and_failure_commit(anon, settings, monkeypatch):
    from app.api import routes_core

    settings.login_max_failures = 1
    entered, release = threading.Event(), threading.Event()
    calls = []

    def verify(*args):
        calls.append(True)
        entered.set()
        assert release.wait(10)
        return False

    monkeypatch.setattr(routes_core, "verify_password", verify)

    def post():
        return anon.post("/api/auth/login", json={"username": "missing", "password": "invalid"})

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(post)
        try:
            assert entered.wait(10)
            for _ in range(7):
                rejected = post()
                assert rejected.status_code == 429
                assert int(rejected.headers["retry-after"]) > 0
            assert len(calls) == 1
        finally:
            release.set()
        assert first.result(timeout=10).status_code == 401
    # Failure lock was committed before the admission slot became reusable.
    assert post().status_code == 429
    assert len(calls) == 1


def test_total_concurrency_and_exception_release():
    gate = LoginAdmission(Settings(login_max_concurrent=2))
    with ExitStack() as active:
        active.enter_context(gate.admit("client-a"))
        active.enter_context(gate.admit("client-b"))
        for address in ("client-a", "client-c"):
            with pytest.raises(HTTPException) as exc:
                with gate.admit(address):
                    pytest.fail("excess request was admitted")
            assert exc.value.status_code == 429
    with pytest.raises(RuntimeError):
        with gate.admit("client-a"):
            raise RuntimeError("database failure")
    with gate.admit("client-a"):
        pass


def test_rate_limit_refills_and_address_churn_cannot_evict_depleted_bucket():
    now = [0.0]
    gate = LoginAdmission(Settings(login_attempt_burst=2, login_attempt_window_seconds=60,
                                   login_admission_max_clients=2), monotonic=lambda: now[0])
    for _ in range(2):
        with gate.admit("client-a"):
            pass
    with gate.admit("client-b"):
        pass
    for address in ("client-a", "client-c"):
        with pytest.raises(HTTPException) as exc:
            with gate.admit(address):
                pytest.fail("empty/full bucket was bypassed")
        assert exc.value.status_code == 429
    now[0] = 30
    with gate.admit("client-a"):
        pass
    now[0] = 91
    with gate.admit("client-c"):
        pass
    assert len(gate._clients) <= 2


def test_mcp_trace_metadata_has_bounded_parse_time():
    # Run the real SDK path in a killable child, never on the test server loop.
    # Old vulnerable parsing takes quadratic time on this sub-body-limit input.
    code = '''
import signal
import time
from mcp.shared._otel import extract_trace_context
# Importing the SDK can take longer than the parse budget on a busy CI host.
# Start the hard deadline only after import. Also measure on platforms without SIGALRM.
if hasattr(signal, "alarm"):
    signal.alarm(5)
started = time.monotonic()
valid = "00-" + "1"*32 + "-" + "2"*16 + "-01"
assert extract_trace_context({"traceparent": valid}) is not None
assert extract_trace_context({"traceparent": valid + "-" + " "*131072 + "\\n!"}) is None
assert time.monotonic() - started < 5
'''
    subprocess.run([sys.executable, "-c", code], check=True, timeout=60, capture_output=True)
