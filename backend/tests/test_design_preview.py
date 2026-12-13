"""Temporary design preview: /design-preview/ forwards to an isolated preview copy for the signed-in web user
only; nothing of this site's credentials goes upstream and the copy cannot set cookies here. The copy
trusts the shared secret as its own web user; production never does."""

from __future__ import annotations

import httpx2
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.main import create_app

from .conftest import login, make_token

SECRET = "preview-secret-for-tests"


def upstream(app, seen: list):
    def handler(req: httpx2.Request) -> httpx2.Response:
        req.read()
        seen.append(req)
        if req.url.path == "/down":
            raise httpx2.ConnectError("no preview")
        # A real network response streams; so does this one.
        return httpx2.Response(200, headers={"Set-Cookie": "cv_session=evil; Path=/", "X-Up": "1"},
                               stream=httpx2.ByteStream(b"preview:" + req.url.path.encode()))

    app.state.design_preview_client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))


def enabled(settings):
    return create_app(settings.model_copy(update={"design_preview_url": "http://preview:8080", "design_preview_secret": SecretStr(SECRET)}), init_db=False)


def test_off_unless_configured(client):
    assert client.get("/design-preview/").status_code == 404
    assert "design_preview" not in client.get("/api/config").json()  # no entry in the interface


def test_only_the_signed_in_user_reaches_the_copy(settings):
    app = enabled(settings)
    seen: list = []
    upstream(app, seen)
    with TestClient(app) as anon:
        r = anon.get("/design-preview/", follow_redirects=False)
        assert r.status_code == 303 and r.headers["location"] == "/"
        assert anon.get("/design-preview/api/conversations").status_code == 401
    with TestClient(app) as c:
        login(c)
        tok = make_token(c, "reader")["token"]
        with TestClient(app) as t:
            assert t.get("/design-preview/api/conversations", headers={"Authorization": f"Bearer {tok}"}).status_code == 401
        assert seen == []
        r = c.get("/design-preview/api/conversations?archived=only")
        assert r.status_code == 200 and r.text == "preview:/api/conversations" and r.headers["x-up"] == "1"
        assert "set-cookie" not in r.headers  # the copy cannot set cookies on this site
        req = seen[-1]
        assert str(req.url) == "http://preview:8080/api/conversations?archived=only"
        assert req.headers["x-convault-preview-auth"] == SECRET
        assert "cookie" not in req.headers and "authorization" not in req.headers
        # Writes follow this site's CSRF rule before anything is forwarded.
        n = len(seen)
        bare = TestClient(app)
        bare.cookies = c.cookies
        assert bare.post("/design-preview/api/conversations", json={"title": "x"}).status_code == 403
        assert len(seen) == n
        assert c.post("/design-preview/api/conversations", json={"title": "x"}).status_code == 200
        assert seen[-1].method == "POST" and seen[-1].content == b'{"title":"x"}'
        assert c.get("/design-preview/down").status_code == 502
        assert c.get("/design-preview", follow_redirects=False).headers["location"] == "/design-preview/"


def test_the_copy_trusts_the_secret_production_does_not(settings, client):
    assert client.get("/api/conversations").status_code == 200
    with TestClient(client.app) as prod:
        assert prod.get("/api/conversations", headers={"X-Convault-Preview-Auth": SECRET}).status_code == 401
    copy = create_app(settings.model_copy(update={"design_preview_trust_secret": SecretStr(SECRET)}), init_db=False)
    with TestClient(copy) as c:
        assert c.get("/api/conversations", headers={"X-Convault-Preview-Auth": "wrong"}).status_code == 401
        h = {"X-Convault-Preview-Auth": SECRET}
        assert c.get("/api/auth/me", headers=h).json()["kind"] == "user"
        assert c.post("/api/conversations", json={"title": "预览"}, headers=h).status_code == 201
