from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.ui_assets import publish


def test_live_and_historical_static_routes(tmp_path):
    old = tmp_path / "old"
    old.mkdir()
    (old / "index-00000001.js").write_bytes(b"// old")
    (old / "chunk-abcdefgh.css").write_bytes(b".old {}")
    archive = tmp_path / "releases.sqlite3"
    publish(old, archive)
    root = tmp_path / "dist"
    live = root / "assets"
    live.mkdir(parents=True)
    (live / "index-00000002.js").write_bytes(b"// new")
    (live / "chunk-abcdefgh.css").write_bytes(b".live {}")
    (root / "index.html").write_text("<html>SPA</html>")
    (live / "escape-hash0001.js").symlink_to(root / "index.html")
    settings = Settings(data_dir=tmp_path / "data", serve_frontend_dir=root, ui_asset_archive=archive)
    # No lifespan or authenticated requests: this tests only static HTTP routes.
    c = TestClient(create_app(settings, init_db=False))
    for name, content, media_type in (("index-00000001.js", b"// old", "javascript"),
                                       ("index-00000002.js", b"// new", "javascript"),
                                       ("chunk-abcdefgh.css", b".live {}", "text/css")):
        response = c.get("/assets/" + name)
        assert response.status_code == 200 and response.content == content
        assert media_type in response.headers["content-type"]
        assert "immutable" in response.headers["cache-control"]
        assert c.head("/assets/" + name).headers["content-length"] == str(len(content))
    for path in ("/assets", "/assets/", "/assets/missing-abcdefgh.js", "/assets/foo.js", "/assets/%2e%2e%2findex.html",
                 "/assets/%00.js", "/assets/escape-hash0001.js", "/assets/nested/index-00000001.js"):
        for method in (c.get, c.head):
            response = method(path)
            assert response.status_code == 404 and response.headers["cache-control"] == "no-store", path
    assert c.get("/ordinary-spa-route").text == "<html>SPA</html>"
