"""Exercise the shipped nginx snippets with a disposable loopback proxy.

Run where nginx is installed: python3 -m unittest discover -s scripts/tests
-p test_nginx_security.py. No production configuration or log is touched.
"""

import http.client
import http.server
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
NGINX = shutil.which("nginx") or ("/usr/sbin/nginx" if Path("/usr/sbin/nginx").exists() else None)


class Upstream(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(410 if self.path == "/gone" else 503 if self.path == "/busy" else 200)
        if self.path in ("/gone", "/busy"):
            self.send_header("X-Request-ID", "1" * 32 if self.path == "/gone" else "2" * 32)
        else:
            self.send_header("X-Request-ID", "AUDITSECRET")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    do_POST = do_GET

    def log_message(self, *args):
        pass


@unittest.skipUnless(NGINX, "nginx is required for the real proxy regression")
class NginxSecurityTest(unittest.TestCase):
    def test_alias_redaction_and_auth_limits_preserve_other_routes(self):
        with tempfile.TemporaryDirectory(prefix="convault-nginx-test-") as directory:
            root = Path(directory)
            upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
            thread = threading.Thread(target=upstream.serve_forever, daemon=True)
            thread.start()
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            config = root / "nginx.conf"
            config.write_text(f'''
daemon off;
master_process off;
pid {root}/nginx.pid;
error_log {root}/error.log crit;
events {{ worker_connections 128; }}
http {{
    include {ROOT}/deploy/nginx/convault-security-http.conf;
    client_body_temp_path {root}/body;
    proxy_temp_path {root}/proxy;
    server {{
        listen 127.0.0.1:{port};
        include {ROOT}/deploy/nginx/convault-security-server.conf;
        access_log {root}/access.log convault_secure;
        location = /edge-busy {{ return 503; }}
        location /app/ {{ proxy_pass http://127.0.0.1:{upstream.server_port}/; }}
        location / {{ proxy_pass http://127.0.0.1:{upstream.server_port}; }}
    }}
}}
''')
            subprocess.run([NGINX, "-t", "-p", directory, "-c", str(config)], check=True, capture_output=True)
            process = subprocess.Popen([NGINX, "-p", directory, "-c", str(config)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

            ids = {}

            def request(path, method="GET"):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    conn.request(method, path, headers={"X-Request-ID": "f" * 32, "User-Agent": "cvs_AUDITSECRET123456",
                                                       "Referer": "/s/cvs_AUDITSECRET123456"})
                    response = conn.getresponse()
                    response.read()
                    rid = response.getheader("X-Request-ID")
                    self.assertRegex(rid, "^[a-f0-9]{32}$")
                    self.assertNotEqual(rid, "f" * 32)
                    ids[path] = rid
                    return response.status
                finally:
                    conn.close()

            try:
                for _ in range(100):
                    if process.poll() is not None:
                        self.fail(process.stderr.read().decode())
                    try:
                        if request("/healthz") == 200:
                            break
                    except OSError:
                        time.sleep(0.02)
                else:
                    self.fail("isolated nginx did not start")
                self.assertEqual(request("/gone"), 410)
                self.assertEqual(request("/app/busy"), 503)
                self.assertEqual(request("/edge-busy"), 503)
                self.assertEqual(ids["/gone"], "1" * 32)
                self.assertEqual(ids["/app/busy"], "2" * 32)
                self.assertEqual(request("/app/dl/cvd_AUDITSECRET/report-AUDITSECRET.pdf?test=AUDITSECRET"), 200)
                self.assertEqual(request("/api/attachments/AUDITSECRET/content?token=AUDITSECRET"), 200)
                self.assertEqual(request("/unknown/AUDITSECRET"), 200)
                for prefix in ("", "/app"):
                    for path in ("/s/cvs_", "/dl/cvd_", "/i/cvi_", "/join/cvr_",
                                 "/api/space-invites/cvp_", "/api/org-invites/cvo_",
                                 "/api/auth/signup-invites/cvr_"):
                        self.assertEqual(request(prefix + path + "AUDITSECRET123456?token=AUDITSECRET123456"), 200)
                self.assertEqual(request("/unknown/cvt_AUDITSECRET123456"), 200)
                codes = [request(("/app" if i % 2 else "") + "/api/auth/login", "POST") for i in range(30)]
                self.assertIn(200, codes)
                self.assertIn(429, codes)
                # Exhausted password-auth buckets must not rate-limit agents or SSE/uploads.
                for path in ("/mcp", "/app/mcp", "/api/events", "/api/conversations/x/uploads"):
                    self.assertEqual(request(path, "POST"), 200)
            finally:
                process.terminate()
                process.communicate(timeout=5)
                upstream.shutdown()
                upstream.server_close()
                thread.join(timeout=5)
            logs = (root / "access.log").read_text()
            self.assertNotIn("AUDITSECRET", logs)
            self.assertIn("/api/attachments/*/content", logs)
            for path, status in (("/gone", "410"), ("/app/busy", "503"), ("/edge-busy", "-")):
                self.assertIn(f'request_id={ids[path]} upstream_status="{status}" upstream_seconds=', logs)
            self.assertIn("/dl/[redacted]", logs)
            self.assertIn("/api/auth/signup-invites/[redacted]", logs)
            self.assertIn("/[redacted-capability]", logs)


if __name__ == "__main__":
    unittest.main()
