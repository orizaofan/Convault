"""Web Clipper tests: SSRF defense, HTML-to-Markdown extraction, image archiving, and scoped-token extension flow."""

from __future__ import annotations

import http.server
import threading

import pytest

from app.services import clipper
from app.services.conversations import Invalid

from .conftest import new_conversation

PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\rIDATx\x9cc`\x00\x00\x00\x02\x00\x01H\xaf\xa4q\x00\x00\x00\x00IEND\xaeB`\x82"
)


def test_ssrf_blocks_private_hosts_and_schemes():
    for bad in (
        "file:///etc/passwd",
        "ftp://example.com/a",
        "javascript:alert(1)",
        "http://user:pass@example.com/",
        "http://localhost/admin",
        "http://127.0.0.1:8080/healthz",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/secret",
        "http://[::1]/",
        "http://service.internal/",
    ):
        with pytest.raises(Invalid):
            clipper.validate_clip_url(bad, allow_private=False)


def test_extract_html_to_markdown_strips_noise_and_keeps_structure():
    html = """<!doctype html>
    <html>
      <head>
        <title>Fallback Title</title>
        <meta property="og:title" content="深入理解分布式锁" />
        <meta property="og:site_name" content="技术博客" />
        <meta name="author" content="张三" />
        <style>.x { color: red; }</style>
        <script>alert('xss')</script>
      </head>
      <body>
        <nav><a href="/home">首页</a><a href="/about">关于</a></nav>
        <article>
          <h1>深入理解分布式锁</h1>
          <p>这是一段正文，包含<strong>加粗</strong>和<a href="/ref">参考链接</a>。</p>
          <pre><code class="language-python">def lock():\n    return True</code></pre>
          <ul><li>第一条</li><li>第二条</li></ul>
          <table><tr><th>方案</th><th>特点</th></tr><tr><td>PG</td><td>强一致</td></tr></table>
          <img data-src="/img/arch.png" alt="架构图" />
          <img src="/pixel.gif" width="1" height="1" />
        </article>
        <footer>版权所有</footer>
      </body>
    </html>"""
    page = clipper.extract_html(html, "https://blog.example.com/post/1", "https://blog.example.com/post/1")
    assert page.title == "深入理解分布式锁"
    assert page.site_name == "技术博客"
    assert page.author == "张三"
    assert "alert('xss')" not in page.markdown
    assert "版权所有" not in page.markdown
    assert "**加粗**" in page.markdown
    assert "[参考链接](https://blog.example.com/ref)" in page.markdown
    assert "```python" in page.markdown
    assert "| 方案 | 特点 |" in page.markdown
    assert len(page.images) == 1
    assert page.images[0]["url"] == "https://blog.example.com/img/arch.png"


@pytest.fixture
def local_web_server():
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            pass

        def do_GET(self):
            if self.path == "/article":
                body = (
                    "<html><head><title>测试文章</title><meta property='og:site_name' content='本地站点'></head>"
                    "<body><article><h1>测试文章</h1><p>核心正文段落，用于验证网页剪藏和图片归档流程。</p>"
                    "<img src='/pic.png' alt='示意图' /></article></body></html>"
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path == "/pic.png":
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(PNG_1X1)))
                self.end_headers()
                self.wfile.write(PNG_1X1)
            elif self.path == "/redir-meta":
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
                self.end_headers()
            else:
                self.send_response(404)
                self.end_headers()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.shutdown()
        srv.server_close()


def test_clip_preview_and_url_with_localized_images(client, settings, local_web_server, monkeypatch):
    monkeypatch.setattr(settings, "webhook_allow_private", True)
    pv = client.post("/api/clip/preview", json={"url": f"{local_web_server}/article"})
    assert pv.status_code == 200, pv.text
    pvd = pv.json()
    assert pvd["title"] == "测试文章" and pvd["image_count"] == 1

    clipped = client.post("/api/clip/url", json={
        "url": f"{local_web_server}/article",
        "note": "重点参考",
        "save_images": True,
    })
    assert clipped.status_code == 201, clipped.text
    data = clipped.json()
    assert data["images_saved"] == 1 and data["images_failed"] == 0
    msg = data["message"]
    assert msg["source"]["kind"] == "web_clip"
    assert msg["source"]["provider_metadata"]["url"] == f"{local_web_server}/article"
    assert "重点参考" in msg["text"] and "测试文章" in msg["text"]
    assert len(msg["attachments"]) == 1
    att_id = msg["attachments"][0]["id"]
    assert client.get(f"/api/attachments/{att_id}/content").content == PNG_1X1


def test_clip_extension_token_permissions_and_upload(client):
    conv = new_conversation(client, "剪藏目标会话")

    # Read-only token is rejected
    ro = client.post("/api/tokens", json={
        "name": "只读", "permissions": ["read"], "conversation_ids": [conv["id"]], "expires_in_days": 7,
    }).json()["token"]
    r_ro = client.post(
        "/api/clip/content",
        headers={"Authorization": f"Bearer {ro}"},
        json={"url": "https://example.com/a", "title": "A", "markdown": "hello", "conversation_id": conv["id"]},
    )
    assert r_ro.status_code == 403

    # Clipper token with create + append + upload succeeds end-to-end
    tok = client.post("/api/tokens", json={
        "name": "浏览器剪藏",
        "permissions": ["read", "create_conversations", "append_messages", "upload_attachments"],
        "conversation_ids": [],
        "expires_in_days": 30,
    }).json()["token"]
    hdr = {"Authorization": f"Bearer {tok}"}

    c_new = client.post("/api/clip/conversations", headers=hdr, json={"title": "扩展剪藏会话"})
    assert c_new.status_code == 201, c_new.text
    cid = c_new.json()["id"]

    up = client.post(
        f"/api/clip/conversations/{cid}/upload?filename=shot.png",
        headers={**hdr, "Content-Type": "image/png"},
        content=PNG_1X1,
    )
    assert up.status_code == 201, up.text
    att_id = up.json()["attachment_id"]

    res = client.post("/api/clip/content", headers=hdr, json={
        "url": "https://mp.weixin.qq.com/s/demo",
        "title": "需登录的公众号文章",
        "site_name": "微信公众平台",
        "markdown": "正文内容段落",
        "conversation_id": cid,
        "attachment_ids": [att_id],
    })
    assert res.status_code == 201, res.text
    msg = res.json()["message"]
    assert msg["source"]["kind"] == "web_clip"
    assert msg["source"]["provider_metadata"]["clipped_via"] == "browser_extension"
    assert len(msg["attachments"]) == 1


def test_lossless_content_and_retry(client):
    cid = new_conversation(client, "Review")["id"]
    token = client.post("/api/tokens", json={"name": "Clip", "permissions": ["read", "append_messages"],
                                             "conversation_ids": [cid]}).json()["token"]
    body = {"url": "https://example.com/", "conversation_id": cid, "markdown": "字" * 120000 + "END",
            "request_id": "content-review"}
    r = client.post("/api/clip/content", json=body, headers={"Authorization": "Bearer " + token})
    assert r.status_code == 400 and "Nothing saved" in r.text
    first = client.post("/api/clip/content", json=body)
    assert first.status_code == 201, first.text
    result = first.json()
    assert result["saved_as_file"]
    aid = result["message"]["attachments"][0]["id"]
    assert body["markdown"] in client.get(f"/api/attachments/{aid}/content").content.decode()
    assert client.post("/api/clip/content", json=body).json()["message_id"] == result["message_id"]
    assert client.post("/api/clip/content", json={**body, "title": "changed"}).status_code == 409


def test_project_clip_retry_without_open_transaction(client, monkeypatch):
    from app.db import get_engine
    from sqlalchemy import text

    sid = client.post("/api/spaces", json={"name": "Clips"}).json()["id"]
    headers = {"X-Convault-Space": str(sid)}
    u = "https://example.com/"
    page = clipper.ExtractedPage(u, u, "example.com", "title", "site", None, None, "text", "text", [{"url": u}])
    monkeypatch.setattr(clipper, "preview_url", lambda *a, **kw: {"_page": page})
    idle = []

    def fetch(*a, **kw):
        with get_engine().connect() as db:
            idle.append(db.scalar(text("SELECT count(*) FROM pg_stat_activity "
                                       "WHERE datname=current_database() AND state='idle in transaction'")))
        return u, 200, "image/png", PNG_1X1

    monkeypatch.setattr(clipper, "_fetch_bytes", fetch)
    body = {"url": u, "request_id": "clip-retry"}
    results = [client.post("/api/clip/url", headers=headers, json=body) for _ in range(2)]
    assert all(r.status_code == 201 for r in results)
    assert idle == [0]
    first, second = [r.json() for r in results]
    assert first["message_id"] == second["message_id"]
    assert second["images_saved"] == 1
    assert second["web_url"].endswith(f"/#/w/{sid}/c/" + first["conversation_id"])


def test_large_table_keeps_all_rows():
    rows = "".join(f"<tr><td>Row {i}</td></tr>" for i in range(101))
    url = "https://example.com/"
    page = clipper.extract_html(f"<article><table>{rows}</table></article>", url, url)
    assert "Row 100" in page.markdown


def test_extension_create_retry(client):
    body = {"title": "Clip", "request_id": "extension-create"}
    first = client.post("/api/clip/conversations", json=body)
    second = client.post("/api/clip/conversations", json=body)
    assert first.status_code == second.status_code == 201
    assert first.json()["id"] == second.json()["id"]
