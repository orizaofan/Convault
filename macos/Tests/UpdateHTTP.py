"""Exercise the native update request with a loopback-only release server."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from subprocess import run
from sys import argv
from threading import Thread


current = b'{"schema":1,"macos":{"version":"0.4.0","build":6}}'
newer = b'{"schema":1,"macos":{"version":"0.4.1","build":7}}'
responses = [
    (200, "application/json", current),
    (200, "application/json; charset=utf-8", newer),
    (302, "application/json", b""),
    (200, "application/json", b"<html>"),
    (200, "text/html", current),
    (200, "application/json", current + b" " * 9000),
    (404, "application/json", b"{}"),
    (200, "application/json", current),
]
requests = []


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        index = len(requests)
        requests.append((self.path, self.headers))
        status, mime, data = responses[index] if index < len(responses) else (500, "text/plain", b"")
        self.send_response(status)
        self.send_header("Content-Type", mime)
        if status == 302:
            self.send_header("Location", "/unexpected-redirect")
        # The client must cap the body even without a declared length.
        if len(data) < 8192:
            self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


with HTTPServer(("127.0.0.1", 0), Handler) as server:
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        run([argv[1], f"http://127.0.0.1:{server.server_port}/app/"], check=True, timeout=30)
    finally:
        server.shutdown()
        thread.join()

assert len(requests) == len(responses)
for path, headers in requests:
    assert path == "/apple-clients.json"
    assert "Cookie" not in headers and "Authorization" not in headers
    assert headers.get("Cache-Control") == "no-cache"
    assert headers.get("Accept") == "application/json"
