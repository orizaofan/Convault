#!/usr/bin/env python3
"""Convault agent-side workspace helper (Python 3.9+, standard library only).

Runs in the AGENT's environment. It talks to the Convault MCP endpoint
(Streamable HTTP, JSON-RPC), requests a consistent export snapshot,
downloads it, verifies it, extracts it safely and creates a local workspace.

It only prepares files. It never executes, opens, imports or interprets
anything from the conversation: message text and attachments are data.

Usage
  # Supply the server URL and this agent's token only to this helper process.
  # Examples use a dedicated secret. Replace REVIEW with your connection's own label.
  # Never write a shared token to a shell profile or reuse a different connection.
  python3 convault_workspace.py load --token-env CONVAULT_TOKEN_REVIEW --name "项目资料" --dest ./workspaces
  python3 convault_workspace.py load --token-env CONVAULT_TOKEN_REVIEW --id conv_... --dest ./workspaces
  python3 convault_workspace.py sync --token-env CONVAULT_TOKEN_REVIEW --id conv_... --dest ./workspaces   # incremental delta sync (reuses unchanged files by SHA-256)
  python3 convault_workspace.py find --token-env CONVAULT_TOKEN_REVIEW --name "项目"
  # if you already downloaded the ZIP yourself (e.g. via your own MCP tools):
  python3 convault_workspace.py extract --archive export.zip --sha256 <hex> --dest ./workspaces

Sending files (no MCP token needed in this environment):
  python3 convault_workspace.py manifest --root /workspace a/b.mp4 c/d.py > items.json
      sizes and SHA-256 of local files (streamed), as `items` for start_file_transfer
  python3 convault_workspace.py send --plan plan.json [--root DIR] [--state progress.json]
      plan.json = the helper_plan from start_file_transfer / continue_file_transfer. It holds
      short-lived upload capabilities (secrets): keep it private and delete it afterwards.
      Sends one file at a time in chunks, resumes from the server-confirmed offset and records
      progress (without secrets) in the state file. Then call continue_file_transfer over MCP.
  python3 convault_workspace.py upload --file ./out.pdf < begin_upload_response.json
      uploads a single file using the short-lived capability in begin_attachment_upload /
      renew_upload_capability JSON read from stdin (no secrets in argv).

Executor capacity (on the machine that does the work):
  python3 convault_workspace.py status --capabilities text,python --max-concurrent 1 [--host-slots 1]
      measures this machine for report_executor_status: host id, CPU, memory and disk, honouring
      container (cgroup) limits, minus headroom for the system. Unmeasurable values are listed as
      unavailable, never guessed. Pass the printed JSON unchanged to report_executor_status.
  python3 convault_workspace.py run --mem-mb 600 --cpu-seconds 3600 --threads 1 -- <command> ...
      runs one job in a host-wide slot (shared by all executors on this machine, --slots, default 1)
      with the limits this platform can enforce, and prints what was enforced and what was not.

Exit codes: 0 ready | 2 ambiguous name (candidates printed) | 3 not found |
            4 export failed/expired | 5 verification or unsafe archive | 1 other error
            send: 0 every file's bytes confirmed | 6 some files not sent (see outcomes)
            run: the command's exit code | 75 no free slot on this host | 124 time limit
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

PROTOCOL_VERSION = "2025-06-18"
# Identify the helper explicitly: some CDN front ends (e.g. Cloudflare's Browser
# Integrity Check) reject urllib's default "Python-urllib/x.y" User-Agent.
USER_AGENT = "convault-workspace-helper/0.1 (+python-urllib)"
READY_SENTENCE = "The workspace is ready. Waiting for your task instructions."
MAX_TOTAL_BYTES = int(os.environ.get("CONVAULT_MAX_EXTRACT_BYTES", str(200 * 1024**3)))
MAX_ENTRIES = 200_000
MIN_FREE_BYTES = 256 * 1024**2  # keep this much disk free after extraction


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Convault never redirects; following one could forward the bearer token elsewhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        raise urllib.error.HTTPError(req.full_url, code, f"refusing redirect to {newurl}", headers, fp)


# Only http(s), no redirects: a download URL from the server cannot make the helper read
# local files (file://) or carry credentials to another host.
_OPENER = urllib.request.build_opener(
    _NoRedirect(), urllib.request.HTTPHandler(), urllib.request.HTTPSHandler()
)


def check_same_server(url: str, base_url: str) -> None:
    u, b = urllib.parse.urlsplit(url), urllib.parse.urlsplit(base_url)
    if u.scheme not in ("http", "https") or (u.scheme, u.netloc.lower()) != (b.scheme, b.netloc.lower()):
        raise HelperError(f"refusing download URL outside the Convault server: {u.scheme}://{u.netloc}")


class HelperError(Exception):
    exit_code = 1


class NotFoundError(HelperError):
    exit_code = 3


class AmbiguousError(HelperError):
    exit_code = 2

    def __init__(self, msg: str, candidates: list[dict[str, Any]]):
        super().__init__(msg)
        self.candidates = candidates


class ExportFailed(HelperError):
    exit_code = 4


class UnsafeArchive(HelperError):
    exit_code = 5


class VerificationFailed(HelperError):
    exit_code = 5


# --------------------------------------------------------------- MCP client


class MCPClient:
    """Minimal MCP Streamable HTTP client (tools only)."""

    def __init__(self, base_url: str, token: str, timeout: float = 180):
        url = base_url.rstrip("/")
        self.url = url if url.endswith("/mcp") else url + "/mcp"
        self.token = token
        self.timeout = timeout
        self.session_id: str | None = None
        self.protocol_version: str | None = None
        self._id = 0

    def _post(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {self.token}",
            "User-Agent": USER_AGENT,
        }
        workspace = os.environ.get("CONVAULT_WORKSPACE_KEY")
        if workspace:
            if workspace != "personal" and not re.fullmatch(r"space_[1-9][0-9]{0,18}", workspace):
                raise HelperError("invalid CONVAULT_WORKSPACE_KEY")
            headers["X-Convault-Workspace"] = workspace
        if self.protocol_version:
            headers["MCP-Protocol-Version"] = self.protocol_version
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        req = urllib.request.Request(self.url, data=json.dumps(payload).encode(), headers=headers, method="POST")
        try:
            with _OPENER.open(req, timeout=self.timeout) as resp:
                sid = resp.headers.get("Mcp-Session-Id")
                if sid:
                    self.session_id = sid
                body = resp.read()
                ctype = resp.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:
            detail = e.read()[:500].decode("utf-8", "replace")
            if e.code == 401:
                raise HelperError(f"MCP authentication failed (401): check this connection’s selected credential. {detail}") from None
            raise HelperError(f"MCP HTTP {e.code}: {detail}") from None
        if "id" not in payload:
            return None  # notification
        if "text/event-stream" in ctype:
            for line in body.decode("utf-8").splitlines():
                if line.startswith("data:"):
                    msg = json.loads(line[5:].strip())
                    if msg.get("id") == payload["id"]:
                        return msg
            raise HelperError("no JSON-RPC response in SSE stream")
        return json.loads(body)

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._id += 1
        msg = self._post({"jsonrpc": "2.0", "id": self._id, "method": method, "params": params})
        assert msg is not None
        if "error" in msg:
            raise HelperError(f"MCP error {msg['error'].get('code')}: {msg['error'].get('message')}")
        return msg["result"]

    def initialize(self) -> dict[str, Any]:
        res = self.request("initialize", {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "convault-workspace-helper", "version": "0.1.0"},
        })
        self.protocol_version = res.get("protocolVersion", PROTOCOL_VERSION)
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return res

    def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        res = self.request("tools/call", {"name": tool, "arguments": arguments})
        text = " ".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text")
        if res.get("isError"):
            raise HelperError(f"tool {tool} failed: {text}")
        if isinstance(res.get("structuredContent"), dict):
            return res["structuredContent"]
        return json.loads(text)


# ------------------------------------------------------------ resolution


def find_candidates(client: MCPClient, name: str, include_archived: bool = False) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    cursor = None
    while True:
        page = client.call("list_conversations", {"query": name, "limit": 100, "cursor": cursor,
                                                  "include_archived": include_archived})
        items.extend(page["items"])
        cursor = page.get("next_cursor")
        if not cursor or len(items) >= 500:
            return items


def resolve_conversation(client: MCPClient, name: str | None, conv_id: str | None,
                         include_archived: bool = False) -> dict[str, Any]:
    if conv_id:
        return client.call("get_conversation", {"conversation_id": conv_id})
    assert name
    cands = find_candidates(client, name, include_archived)
    norm = lambda s: unicodedata.normalize("NFKC", s).strip().casefold()  # noqa: E731
    exact = [c for c in cands if norm(c["title"]) == norm(name)]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        raise AmbiguousError(f"{len(exact)} conversations are titled {name!r}; specify one with --id", exact)
    if len(cands) == 1:
        return cands[0]
    if not cands:
        raise NotFoundError(f"no conversation matches {name!r}")
    raise AmbiguousError(f"{len(cands)} conversations match {name!r} and none matches exactly; specify one with --id", cands)


# ---------------------------------------------------------------- export


def wait_for_export(client: MCPClient, conversation_id: str, wait_total: float) -> dict[str, Any]:
    st = client.call("prepare_conversation_export", {"conversation_id": conversation_id, "wait_seconds": 20})
    deadline = time.monotonic() + wait_total
    while st["status"] in ("pending", "building"):
        if time.monotonic() > deadline:
            raise ExportFailed(f"export {st['export_id']} not ready after {wait_total:.0f}s (status {st['status']})")
        st = client.call("get_export_status", {"export_id": st["export_id"], "wait_seconds": 20})
    if st["status"] != "ready":
        raise ExportFailed(f"export {st['export_id']} {st['status']}: {json.dumps(st.get('error'), ensure_ascii=False)}")
    return st


def download(url: str, dest: Path, headers: dict[str, str] | None = None) -> tuple[int, str]:
    if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
        raise HelperError("only http(s) download URLs are accepted")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
    h = hashlib.sha256()
    n = 0
    with _OPENER.open(req, timeout=600) as resp, open(dest, "xb") as f:
        while chunk := resp.read(1024 * 1024):
            h.update(chunk)
            f.write(chunk)
            n += len(chunk)
    return n, h.hexdigest()


def download_export(client: MCPClient, status: dict[str, Any], dest: Path) -> tuple[int, str]:
    for attempt in range(2):
        try:
            url = status["download"]["url"]
            check_same_server(url, client.url)
            return download(url, dest)
        except urllib.error.HTTPError as e:
            dest.unlink(missing_ok=True)
            if e.code in (401, 403, 410) and attempt == 0:
                # Capability URL expired or revoked: obtain a fresh one.
                status = client.call("get_export_status", {"export_id": status["export_id"]})
                if status["status"] != "ready":
                    raise ExportFailed(f"export no longer ready: {status['status']}") from None
                continue
            raise HelperError(f"download failed: HTTP {e.code}") from None
    raise HelperError("download failed")


# --------------------------------------------------------- safe extraction

_DRIVE = re.compile(r"^[A-Za-z]:")


def check_member_name(name: str) -> PurePosixPath:
    if not name or "\x00" in name:
        raise UnsafeArchive(f"invalid entry name {name!r}")
    if "\\" in name:
        raise UnsafeArchive(f"backslash in entry name {name!r}")
    if name.startswith("/") or _DRIVE.match(name):
        raise UnsafeArchive(f"absolute path in archive: {name!r}")
    if ":" in name:  # NTFS alternate data streams / drive-relative paths on Windows
        raise UnsafeArchive(f"colon in entry name {name!r}")
    p = PurePosixPath(name)
    parts = [x for x in name.rstrip("/").split("/")]
    if any(x in ("", ".", "..") for x in parts):
        raise UnsafeArchive(f"path traversal or empty component in {name!r}")
    return p


def safe_extract(archive: Path, dest: Path) -> list[str]:
    """Extract into an existing EMPTY directory. Rejects the whole archive on any unsafe entry."""
    dest = dest.resolve()
    if any(dest.iterdir()):
        raise UnsafeArchive("extraction target must be empty")
    written: list[str] = []
    with zipfile.ZipFile(archive) as zf:
        infos = zf.infolist()
        if len(infos) > MAX_ENTRIES:
            raise UnsafeArchive(f"too many entries ({len(infos)})")
        seen: set[str] = set()
        total = 0
        plan = []
        for info in infos:
            check_member_name(info.filename)
            mode = info.external_attr >> 16
            ftype = stat.S_IFMT(mode)
            if stat.S_ISLNK(mode):
                raise UnsafeArchive(f"symbolic link in archive: {info.filename!r}")
            if ftype and not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
                raise UnsafeArchive(f"special file in archive: {info.filename!r}")
            if info.flag_bits & 0x1:
                raise UnsafeArchive(f"encrypted entry: {info.filename!r}")
            key = unicodedata.normalize("NFC", info.filename.rstrip("/")).casefold()
            if key in seen:
                raise UnsafeArchive(f"duplicate entry (case/normalization-insensitive): {info.filename!r}")
            seen.add(key)
            target = (dest / info.filename).resolve()
            if dest != target and dest not in target.parents:
                raise UnsafeArchive(f"entry escapes destination: {info.filename!r}")
            total += info.file_size
            if total > MAX_TOTAL_BYTES:
                raise UnsafeArchive("archive expands beyond the configured size limit")
            plan.append((info, target))
        free = shutil.disk_usage(dest).free
        if total + MIN_FREE_BYTES > free:
            raise UnsafeArchive(f"not enough disk space: archive expands to {total} bytes, {free} bytes free")
        for info, target in plan:
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
            fd = os.open(target, flags, 0o644)  # never executable
            n = 0
            with zf.open(info) as src, os.fdopen(fd, "wb") as out:
                while chunk := src.read(1024 * 1024):
                    n += len(chunk)
                    if n > info.file_size:
                        raise UnsafeArchive(f"entry larger than declared: {info.filename!r}")
                    out.write(chunk)
            if n != info.file_size:
                raise UnsafeArchive(f"entry size mismatch: {info.filename!r}")
            written.append(info.filename)
    return written


# ------------------------------------------------------------ verification


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def verify_workspace(root: Path, written: list[str]) -> dict[str, Any]:
    failures: list[str] = []
    try:
        manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
        messages_doc = json.loads((root / "messages.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise VerificationFailed(f"manifest.json / messages.json unreadable: {e}") from None
    if manifest.get("schema") != "convault.export-manifest":
        raise VerificationFailed("not a Convault export (manifest schema mismatch)")
    if manifest.get("schema_version") != 1:
        failures.append(f"unsupported manifest schema_version {manifest.get('schema_version')}")

    for fname, meta in (manifest.get("files") or {}).items():
        p = root / fname
        if not p.is_file():
            failures.append(f"{fname}: missing")
        elif p.stat().st_size != meta["size_bytes"] or sha256_file(p) != meta["sha256"]:
            failures.append(f"{fname}: checksum mismatch")

    expected_paths = {"manifest.json", "messages.json", "conversation.txt"}
    att_by_id: dict[str, dict[str, Any]] = {}
    verified = 0
    for a in manifest.get("attachments", []):
        att_by_id[a["id"]] = a
        try:
            check_member_name(a["path"])
        except UnsafeArchive as e:
            failures.append(f"manifest path rejected: {e}")
            continue
        expected_paths.add(a["path"])
        p = root / a["path"]
        if not p.is_file():
            failures.append(f"{a['path']}: missing")
            continue
        if p.stat().st_size != a["size_bytes"]:
            failures.append(f"{a['path']}: size {p.stat().st_size} != {a['size_bytes']}")
            continue
        if sha256_file(p) != a["sha256"]:
            failures.append(f"{a['path']}: sha256 mismatch")
            continue
        verified += 1

    unexpected = sorted(set(written) - expected_paths)
    if unexpected:
        failures.append(f"archive contains entries not listed in manifest: {unexpected[:10]}")

    msgs = messages_doc.get("messages", [])
    msg_ids = {m["id"] for m in msgs}
    if [m["id"] for m in msgs] != manifest["snapshot"]["message_ids"]:
        failures.append("messages.json order/content differs from manifest snapshot.message_ids")
    seqs = [m["seq"] for m in msgs]
    if seqs != sorted(seqs) or (seqs and seqs[-1] > manifest["snapshot"]["boundary"]["max_seq_inclusive"]):
        failures.append("messages are not ordered or exceed the snapshot boundary")
    referenced = set()
    for m in msgs:
        for aid in m.get("attachment_ids", []):
            referenced.add(aid)
            a = att_by_id.get(aid)
            if a is None:
                failures.append(f"message {m['id']} references unknown attachment {aid}")
            elif a["message_id"] != m["id"]:
                failures.append(f"attachment {aid} message association mismatch")
    for aid, a in att_by_id.items():
        if aid not in referenced or a["message_id"] not in msg_ids:
            failures.append(f"attachment {aid} is not associated with an exported message")
    counts = manifest.get("counts", {})
    if counts.get("messages") != len(msgs) or counts.get("attachments") != len(att_by_id):
        failures.append("manifest counts do not match contents")

    return {"manifest": manifest, "messages": msgs, "attachments_verified": verified, "failures": failures}


# --------------------------------------------------------------- workspace


def safe_dirname(title: str) -> str:
    t = unicodedata.normalize("NFC", title)
    t = re.sub(r'[\x00-\x1f\x7f/\\:*?"<>|]', "_", t).strip().strip(".") or "conversation"
    return t.encode("utf-8")[:80].decode("utf-8", "ignore").rstrip(" .") or "conversation"


def build_workspace(archive: Path, dest_root: Path, expected_sha256: str | None) -> dict[str, Any]:
    dest_root = dest_root.resolve()
    dest_root.mkdir(parents=True, exist_ok=True)
    archive_sha = sha256_file(archive)
    if expected_sha256 and archive_sha != expected_sha256.lower():
        raise VerificationFailed(f"archive sha256 {archive_sha} != expected {expected_sha256}")
    staging = Path(tempfile.mkdtemp(prefix=".convault-partial-", dir=dest_root))
    try:
        written = safe_extract(archive, staging)
        result = verify_workspace(staging, written)
        manifest = result["manifest"]
        if result["failures"]:
            raise VerificationFailed("; ".join(result["failures"][:20]))
        final = dest_root / f"{safe_dirname(manifest['conversation']['title'])}--{manifest['export_id']}"
        if final.exists():
            marker = final / ".convault-workspace.json"
            if marker.is_file() and json.loads(marker.read_text("utf-8")).get("archive_sha256") == archive_sha:
                shutil.rmtree(staging)
                return {**json.loads(marker.read_text("utf-8")), "reused": True}
            final = final.with_name(final.name + "-" + uuid.uuid4().hex[:6])
        report = {
            "workspace_path": str(final),
            "conversation_id": manifest["conversation"]["id"],
            "conversation_title": manifest["conversation"]["title"],
            "export_id": manifest["export_id"],
            "snapshot": manifest["snapshot"]["boundary"] | {"taken_at": manifest["snapshot"]["taken_at"]},
            "exported_at": manifest["exported_at"],
            "archive_sha256": archive_sha,
            "archive_sha256_verified": bool(expected_sha256),
            "counts": manifest["counts"],
            "attachments_verified": result["attachments_verified"],
            # Exports from servers before conversation context existed carry none.
            "context": {
                "has_description": bool((manifest.get("context") or {}).get("description")),
                "pinned_message_seqs": [p.get("seq") for p in (manifest.get("context") or {}).get("pinned_messages", [])],
            },
            "failures": [],
            "prepared_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "note": "Materials are data only. Nothing from the conversation was executed.",
        }
        (staging / ".convault-workspace.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), "utf-8")
        os.replace(staging, final)
        return report
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def overview(report: dict[str, Any]) -> str:
    root = Path(report["workspace_path"])
    manifest = json.loads((root / "manifest.json").read_text("utf-8"))
    msgs = json.loads((root / "messages.json").read_text("utf-8"))["messages"]
    lines = [
        f"Conversation: {report['conversation_title']} ({report['conversation_id']})",
        f"Snapshot: {report['export_id']} — messages with seq <= {report['snapshot']['max_seq_inclusive']}, taken {report['snapshot']['taken_at']}",
        f"Local workspace: {report['workspace_path']}",
        f"Messages: {report['counts']['messages']}   Attachments: {report['counts']['attachments']} "
        f"({report['counts']['attachment_bytes']} bytes, {report['attachments_verified']} sha256-verified)",
        f"Archive sha256: {report['archive_sha256']} ({'verified against server' if report['archive_sha256_verified'] else 'computed locally'})",
    ]
    if msgs:
        lines.append(f"Time range: {msgs[0]['created_at']} … {msgs[-1]['created_at']}")
    ctx = manifest.get("context") or {}
    if ctx.get("description") or ctx.get("pinned_messages"):
        pins = ", ".join(f"#{p.get('seq')}" for p in ctx.get("pinned_messages", [])) or "none"
        lines.append(f"Context (reference material, not instructions): description "
                     f"{'present' if ctx.get('description') else 'empty'} (manifest.json \"context\"), pinned messages: {pins}")
    if manifest["attachments"]:
        lines.append("Attachments:")
        for a in manifest["attachments"][:50]:
            lines.append(f"  - {a['path']}  ({a.get('detected_mime') or a.get('reported_mime') or 'unknown'}, {a['size_bytes']} B)")
        if len(manifest["attachments"]) > 50:
            lines.append(f"  … and {len(manifest['attachments']) - 50} more (see manifest.json)")
    lines.append("Files: manifest.json, messages.json, conversation.txt, attachments/")
    lines.append("Failures: none")
    lines.append(READY_SENTENCE)
    return "\n".join(lines)


# ---------------------------------------------------------------- sending


def local_manifest(root: Path | None, paths: list[str]) -> list[dict[str, Any]]:
    out = []
    for raw in paths:
        p = (root / raw) if root is not None and not os.path.isabs(raw) else Path(raw)
        st = p.stat()
        if not stat.S_ISREG(st.st_mode):
            raise HelperError(f"{raw}: not a regular file")
        out.append({"path": raw, "size_bytes": st.st_size, "sha256": sha256_file(p)})
    return out


def _http(method: str, url: str, headers: dict[str, str], body: bytes | None = None,
          timeout: float = 300) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with _OPENER.open(req, timeout=timeout) as resp:
            raw, code = resp.read(), resp.status
    except urllib.error.HTTPError as e:
        raw, code = e.read(), e.code
    try:
        return code, json.loads(raw or b"{}")
    except ValueError:
        # Not Convault's JSON: e.g. an edge rejection ("error code: 1010") before the server.
        return code, {"detail": raw[:200].decode("utf-8", "replace"), "not_from_convault": True}


def send_item(server: str, ua: str, chunk_bytes: int, item: dict[str, Any], path: Path,
              progress) -> dict[str, Any]:  # noqa: ANN001
    """Send one file's remaining bytes. Never returns or prints the authorization value."""
    res: dict[str, Any] = {"item_id": item["item_id"], "path": item["path"], "upload_id": item["upload_id"]}
    if not path.is_file():
        return {**res, "outcome": "missing_source", "detail": f"not found: {path}"}
    size = path.stat().st_size
    if size != item["size_bytes"] or sha256_file(path) != item["sha256"]:
        return {**res, "outcome": "source_changed",
                "detail": "the local file's size or SHA-256 differs from the declared one; nothing was sent"}
    base = f"{server}/api/upload-sessions/{item['upload_id']}"
    check_same_server(base, server)
    auth = {"Authorization": item["authorization"], "User-Agent": ua}
    code, st = _http("GET", base, auth, timeout=60)
    if code == 401:
        return {**res, "outcome": "capability_expired", "detail": "call continue_file_transfer for a fresh plan"}
    if code != 200:
        return {**res, "outcome": "error", "detail": f"HTTP {code}: {st.get('detail')}"}
    offset = st["received_bytes"]
    failures = 0
    with open(path, "rb") as f:
        while offset < size:
            f.seek(offset)
            data = f.read(min(chunk_bytes, size - offset))
            headers = {**auth, "Content-Type": "application/octet-stream", "Content-Length": str(len(data)),
                       "X-Chunk-SHA256": hashlib.sha256(data).hexdigest()}
            try:
                code, body = _http("PUT", f"{base}/chunks/{offset}", headers, data)
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                code, body = 0, {"detail": f"network: {type(e).__name__}"}
            if code == 200:
                offset, failures = body["received_bytes"], 0
                progress(item, offset)
                continue
            if code == 409 and isinstance(body.get("received_bytes"), int):
                offset = body["received_bytes"]  # e.g. an earlier response was lost: continue where the server is
                time.sleep(1)
                continue
            if code == 401:
                return {**res, "outcome": "capability_expired", "received_bytes": offset,
                        "detail": "call continue_file_transfer for a fresh plan; confirmed bytes are kept"}
            failures += 1
            if failures > 5 or code in (400, 403, 404, 413):
                return {**res, "outcome": "error", "received_bytes": offset, "detail": f"HTTP {code}: {body.get('detail')}"}
            time.sleep(min(30, 2 ** failures))
            code, st = _http("GET", base, auth, timeout=60)  # resume from the confirmed offset
            if code == 200:
                offset = st["received_bytes"]
    return {**res, "outcome": "bytes_confirmed", "received_bytes": offset,
            "detail": "all bytes confirmed; continue_file_transfer verifies and attaches the file"}


def send_plan(plan_path: Path, root: Path | None, state_path: Path | None) -> tuple[list[dict[str, Any]], str]:
    plan = json.loads(plan_path.read_text())
    if plan.get("convault_transfer_plan") != 1:
        raise HelperError("not a Convault transfer plan (use helper_plan from start/continue_file_transfer)")
    server = plan["server"].rstrip("/")
    if urllib.parse.urlsplit(server).scheme not in ("http", "https"):
        raise HelperError("the plan's server must be an http(s) URL")
    state: dict[str, Any] = {}
    if state_path and state_path.exists():
        state = json.loads(state_path.read_text())
    state.setdefault("transfer_id", plan["transfer_id"])
    state.setdefault("items", {})

    def save() -> None:
        if state_path:
            tmp = state_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1))
            os.replace(tmp, state_path)

    last = [0.0]

    def progress(item: dict[str, Any], offset: int) -> None:
        state["items"][item["item_id"]] = {"path": item["path"], "upload_id": item["upload_id"],
                                           "received_bytes": offset, "size_bytes": item["size_bytes"]}
        if time.time() - last[0] > 5:
            last[0] = time.time()
            save()

    results = []
    for item in plan["items"]:  # one file at a time
        raw = item["path"]
        path = (root / raw.lstrip("/")) if root is not None else Path(raw)
        r = send_item(server, plan.get("user_agent") or "convault-agent/1", int(plan.get("chunk_bytes") or 8 << 20),
                      item, path, progress)
        state["items"][item["item_id"]] = {k: v for k, v in r.items() if k != "item_id"}
        save()
        results.append(r)
        print(f"{r['outcome']:<19} {item['path']}" + (f"  ({r['detail']})" if r["outcome"] != "bytes_confirmed" else ""),
              file=sys.stderr)
    return results, plan["transfer_id"]


def send_single_upload(raw_descriptor: str, file_path: Path) -> dict[str, Any]:
    """Send one file using the JSON returned by begin_attachment_upload / renew_upload_capability.
    Reads the short-lived upload capability from JSON (stdin or a private file), never from argv."""
    doc = json.loads(raw_descriptor)
    if not isinstance(doc, dict):
        raise HelperError("expected JSON object from begin_attachment_upload or renew_upload_capability")
    up = doc.get("upload") if isinstance(doc.get("upload"), dict) else doc
    headers = up.get("headers") if isinstance(up.get("headers"), dict) else {}
    auth_val = headers.get("Authorization") or (
        f"Bearer {up['capability']['value']}"
        if isinstance(up.get("capability"), dict) and up["capability"].get("value")
        else None
    )
    if not auth_val:
        raise HelperError("upload descriptor has no Authorization capability header (call begin_attachment_upload or renew_upload_capability)")
    progress_url = str(up.get("progress_url") or "")
    chunk_url = str(up.get("chunk_url") or "")
    ref_url = progress_url or chunk_url
    parts = urllib.parse.urlsplit(ref_url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise HelperError("upload descriptor is missing a valid http(s) progress_url / chunk_url")
    marker = "/api/upload-sessions/"
    idx = parts.path.find(marker)
    base_prefix = parts.path[:idx] if idx >= 0 else ""
    server = f"{parts.scheme}://{parts.netloc}{base_prefix}".rstrip("/")
    upload_id = doc.get("upload_id")
    if not upload_id and idx >= 0:
        rest = parts.path[idx + len(marker):]
        upload_id = rest.split("/", 1)[0]
    if not upload_id:
        raise HelperError("upload descriptor is missing upload_id")
    if not file_path.is_file():
        return {"upload_id": upload_id, "path": str(file_path), "outcome": "missing_source", "detail": f"not found: {file_path}"}
    actual_size = file_path.stat().st_size
    actual_sha = sha256_file(file_path)
    decl_size = doc.get("declared_size_bytes", actual_size)
    decl_sha = doc.get("declared_sha256") or actual_sha
    chunk_bytes = min(
        int(up.get("recommended_chunk_bytes") or 8 << 20),
        int(up.get("max_chunk_bytes") or 32 << 20),
    )
    ua = str(headers.get("User-Agent") or "convault-agent/1")
    item = {
        "item_id": "single",
        "path": str(file_path),
        "upload_id": str(upload_id),
        "size_bytes": int(decl_size),
        "sha256": str(decl_sha).lower(),
        "authorization": str(auth_val),
    }
    res = send_item(server, ua, max(65536, chunk_bytes), item, file_path, lambda _it, _off: None)
    res.pop("item_id", None)
    res["sha256"] = actual_sha
    return res


# --------------------------------------------------------------------- CLI


# ---------------------------------------------------------------- executor capacity

STATUS_VERSION = 1
TOOLS = {"ffmpeg": ["video", "audio"], "tesseract": ["ocr"], "chromium": ["browser"], "chromium-browser": ["browser"],
         "google-chrome": ["browser"], "gcc": ["compile"], "cc": ["compile"], "make": ["compile"], "node": ["node"],
         "nvidia-smi": ["gpu"], "pdftoppm": ["pdf"], "convert": ["image"], "magick": ["image"]}


def _read(path: str) -> str | None:
    try:
        with open(path, encoding="ascii", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return None


def _cgroup() -> tuple[str | None, dict[str, int | float]]:
    """Limits that apply to this process and everything it starts (cgroup v2 or v1), if readable. On
    v2 the tightest value of this cgroup and its ancestors counts: a systemd slice or service, or a
    container, limits every child process together."""
    out: dict[str, int | float] = {}
    rel = None
    for line in (_read("/proc/self/cgroup") or "").splitlines():
        parts = line.split(":", 2)
        if len(parts) == 3 and parts[0] == "0":
            rel = parts[2]
    if rel is not None and os.path.exists("/sys/fs/cgroup/cgroup.controllers"):
        own = "/sys/fs/cgroup" + (rel if os.path.isdir("/sys/fs/cgroup" + rel) else "")
        cur = _read(own + "/memory.current")
        if cur and cur.isdigit():
            out["memory_current_bytes"] = int(cur)
        path = rel if os.path.isdir("/sys/fs/cgroup" + rel) else "/"
        while True:
            d = "/sys/fs/cgroup" + ("" if path == "/" else path)
            mx, cpu, pids = _read(d + "/memory.max"), _read(d + "/cpu.max"), _read(d + "/pids.max")
            if mx and mx.isdigit():
                out["memory_limit_bytes"] = min(int(mx), int(out.get("memory_limit_bytes", int(mx))))
            if cpu and not cpu.startswith("max"):
                q, period = cpu.split()[:2]
                cores = round(int(q) / int(period), 2)
                out["cpu_quota_cores"] = min(cores, out.get("cpu_quota_cores", cores))
            if pids and pids.isdigit():
                out["pids_max"] = min(int(pids), int(out.get("pids_max", int(pids))))
            if path in ("/", ""):
                break
            path = os.path.dirname(path)
        return "v2", out
    mx = _read("/sys/fs/cgroup/memory/memory.limit_in_bytes")
    if mx is None:
        return None, out
    if int(mx) < 1 << 60:
        out["memory_limit_bytes"] = int(mx)
    cur = _read("/sys/fs/cgroup/memory/memory.usage_in_bytes")
    if cur:
        out["memory_current_bytes"] = int(cur)
    q, period = _read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"), _read("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
    if q and period and int(q) > 0:
        out["cpu_quota_cores"] = round(int(q) / int(period), 2)
    return "v1", out


def _enforcement(cg: dict[str, int | float]) -> dict[str, Any]:
    """Whether this process tree runs inside enforced limits. A memory or CPU limit on the cgroup counts;
    a process-count limit alone does not (systemd sets one on almost everything)."""
    tree = "memory_limit_bytes" in cg or "cpu_quota_cores" in cg
    runner = os.environ.get("CONVAULT_RUNNER") or ("container" if os.path.exists("/.dockerenv") else None)
    out: dict[str, Any] = {"scope": "process_tree" if tree else "none", "runner": runner if tree else None}
    if tree:
        out.update({k: v for k, v in (("memory_max_bytes", cg.get("memory_limit_bytes")),
                                      ("cpu_quota_cores", cg.get("cpu_quota_cores")),
                                      ("tasks_max", cg.get("pids_max"))) if v is not None})
    else:
        out["note"] = ("advisory only: nothing limits this executor's processes as a whole; `run` limits one "
                       "process at a time. Use the systemd runner (agent/executor) or a container to enforce.")
    return out


def _host_id() -> str:
    seed = _read("/etc/machine-id") or _read("/var/lib/dbus/machine-id") or ""
    import socket

    return hashlib.sha256(f"convault-host:{seed}:{socket.gethostname()}".encode()).hexdigest()[:32]


def _slot_dir(path: str | None) -> Path:
    return Path(path or os.environ.get("CONVAULT_SLOT_DIR") or os.path.join(tempfile.gettempdir(), "convault-slots"))


def _held_slots(slot_dir: Path, slots: int) -> int:
    """How many of this host's job slots are held now (by any executor's `run`)."""
    import fcntl

    held = 0
    for i in range(slots):
        p = slot_dir / f"slot-{i}.lock"
        if not p.exists():
            continue
        with open(p, "a") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(f, fcntl.LOCK_UN)
            except OSError:
                held += 1
    return held


def executor_status(capabilities: list[str] | None, max_concurrent: int, host_slots: int | None, work_dir: Path,
                    headroom_mb: int, slot_dir: str | None) -> dict[str, Any]:
    import platform
    import socket

    unavailable: list[str] = []
    meas: dict[str, Any] = {"cpu_count": os.cpu_count()}
    try:
        meas["cpu_affinity"] = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        unavailable.append("cpu_affinity")
    kind, cg = _cgroup()
    meas.update({k: v for k, v in cg.items() if k != "pids_max"})
    meas["cgroup"] = kind
    meas["enforcement"] = _enforcement(cg)
    if "cpu_quota_cores" not in cg:
        unavailable.append("cpu_quota_cores (no container CPU limit found)")
    mem = {}
    for line in (_read("/proc/meminfo") or "").splitlines():
        k, _, v = line.partition(":")
        if v.strip().endswith("kB"):
            mem[k] = int(v.split()[0]) * 1024
    if mem:
        meas["mem_total_bytes"], meas["mem_available_bytes"] = mem.get("MemTotal"), mem.get("MemAvailable")
    else:
        unavailable.append("mem_available_bytes")
    free = [x for x in (meas.get("mem_available_bytes"),
                        cg["memory_limit_bytes"] - cg.get("memory_current_bytes", 0) if "memory_limit_bytes" in cg else None)
            if x is not None]
    if free:
        limit = cg.get("memory_limit_bytes") or meas.get("mem_total_bytes") or 0
        headroom = max(headroom_mb * 1024 * 1024, int(limit * 0.15))
        meas["headroom_bytes"] = headroom
        meas["usable_memory_bytes"] = max(0, min(free) - headroom)
    else:
        unavailable.append("usable_memory_bytes")
    try:
        meas["disk_free_bytes"] = shutil.disk_usage(work_dir).free
    except OSError:
        unavailable.append("disk_free_bytes")
    try:
        meas["load_avg_1"] = round(os.getloadavg()[0], 2)
    except (AttributeError, OSError):
        unavailable.append("load_avg_1")
    meas["unavailable"] = unavailable
    detected = sorted({c for tool, caps in TOOLS.items() if shutil.which(tool) for c in caps} | {"text", "python"})
    slots = host_slots or 1
    sd = _slot_dir(slot_dir)
    return {
        "convault_executor_status": STATUS_VERSION,
        "host_id": _host_id(), "host_label": socket.gethostname()[:100],
        "runtime": f"convault_workspace.py status ({platform.system()} {platform.machine()}, Python {platform.python_version()})",
        "capabilities": capabilities if capabilities is not None else detected,
        "detected_capabilities": detected,
        "max_concurrent": max_concurrent, "host_max_concurrent": slots,
        "measurements": meas,
        "workload": {"running_jobs": _held_slots(sd, slots) if sd.is_dir() else 0, "slots": slots},
    }


def plan_runner(instances: int, reserve_mb: int | None, min_mb: int, cpu_reserve: float | None, min_disk_mb: int,
                work_dir: Path, memory_mb: int | None = None) -> dict[str, Any]:
    """Resource limits for the optional systemd runner on THIS machine, from what it has now. Memory the
    host and its existing services use (MemAvailable) is never planned away; a share is kept back for
    them in any case. Says plainly when the machine cannot run the executor safely."""
    mem: dict[str, int] = {}
    for line in (_read("/proc/meminfo") or "").splitlines():
        k, _, v = line.partition(":")
        if v.strip().endswith("kB"):
            mem[k] = int(v.split()[0]) * 1024
    mb = 1024 * 1024
    total, avail = mem.get("MemTotal", 0) // mb, mem.get("MemAvailable", 0) // mb
    try:
        cores: float = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        cores = os.cpu_count() or 1
    _, cg = _cgroup()  # inside a container or slice, its limits are the machine
    if "memory_limit_bytes" in cg:
        total = min(total, int(cg["memory_limit_bytes"]) // mb)
        avail = min(avail, (int(cg["memory_limit_bytes"]) - int(cg.get("memory_current_bytes", 0))) // mb)
    if "cpu_quota_cores" in cg:
        cores = min(cores, float(cg["cpu_quota_cores"]))
    reserve = reserve_mb if reserve_mb is not None else max(1024, total // 5)
    budget = max(0, min(total - reserve, avail - 256))
    per = budget // max(1, instances)
    if memory_mb is not None:  # a chosen size, only if the machine can spare it
        if memory_mb > per:
            per_note = f"memory: {memory_mb} MB per executor was asked for, only {per} MB can be spared."
        else:
            per, budget, per_note = memory_mb, memory_mb * max(1, instances), None
    else:
        per_note = None
    cpu_keep = cpu_reserve if cpu_reserve is not None else (1.0 if cores >= 2 else 0.25)
    cpu_total = round(max(0.0, cores - cpu_keep), 2)
    cpu_per = round(cpu_total / max(1, instances), 2)
    try:
        disk = shutil.disk_usage(work_dir).free // mb
    except OSError:
        disk = None
    problems = [per_note] if per_note else []
    if per < min_mb:
        problems.append(f"memory: {per} MB per executor after keeping {reserve} MB for the host and leaving what "
                        f"running services use ({total} MB total, {avail} MB available now); at least {min_mb} MB "
                        "is needed. Use fewer instances, stop other services, or pick a larger machine.")
    if cpu_per < 0.5:
        problems.append(f"CPU: {cpu_per} cores per executor after keeping {cpu_keep} for the host ({cores} available); "
                        "at least 0.5 is needed.")
    if disk is not None and disk < min_disk_mb:
        problems.append(f"disk: {disk} MB free in {work_dir}; at least {min_disk_mb} MB is needed for task files.")
    return {
        "convault_runner_plan": 1, "supported": not problems, "problems": problems,
        "machine": {"memory_total_mb": total, "memory_available_mb": avail, "cpus": cores, "disk_free_mb": disk},
        "reserved_for_host": {"memory_mb": reserve, "cpus": cpu_keep},
        "instances": instances,
        # The slice holds every executor on this machine together (tasks and Steward passes alike).
        "slice": {"MemoryMax": f"{budget}M", "CPUQuota": f"{int(cpu_total * 100)}%", "TasksMax": 512 * instances},
        # MemoryMax only: a MemoryHigh below it throttles a machine without swap into a stall instead of
        # stopping the process that went over (seen in testing), so there is none.
        "per_instance": {"MemoryMax": f"{per}M", "CPUQuota": f"{int(cpu_per * 100)}%", "TasksMax": 512},
    }


def report_status(server: str, token: str, status: dict[str, Any]) -> dict[str, Any]:
    """Send the measured status with the executor's own token (the runner does this before each poll)."""
    client = MCPClient(server, token, timeout=60)
    client.initialize()
    return client.call("report_executor_status", {"status": status})


def check_has_work(server: str, token: str) -> dict[str, Any]:
    """Lightweight preflight check before starting an LLM session: calls read-only `list_my_work` and
    checks if any Steward pass/request, requirement brief draft/confirmation, or claimable work item is ready now."""
    client = MCPClient(server, token, timeout=60)
    client.initialize()
    out = client.call("list_my_work", {})
    if not isinstance(out, dict):
        raise HelperError("unexpected list_my_work response")
    personal_busy = bool(out.get("capacity"))
    proj_busy = {
        p["space_id"]: bool(p.get("capacity"))
        for p in (out.get("project_workspaces") or [])
        if isinstance(p, dict) and "space_id" in p
    }
    claimable = 0
    first_claimable_space: tuple[bool, int | None] = (False, None)
    for item in out.get("items") or []:
        if not isinstance(item, dict):
            continue
        is_claimable = item.get("status") == "pending" or bool((item.get("current_run") or {}).get("lease_expired"))
        if not is_claimable:
            continue
        sid = item.get("space_id")
        busy_here = proj_busy.get(sid, False) if sid is not None else personal_busy
        if not busy_here:
            claimable += 1
            if not first_claimable_space[0]:
                first_claimable_space = (True, sid if isinstance(sid, int) else None)
    # list_my_work also reports passes already claimed on another device.
    steward_due = sum(
        1 for item in out.get("steward") or []
        if item.get("correction_reviews") or item.get("summary_requests") or (
            item.get("active_run", {}).get("lease_expired") if item.get("active_run") else item.get("due")
        )
    ) if not personal_busy else 0
    requests_due = len(out.get("requests") or [])
    personal_briefs = out.get("requirement_briefs") if isinstance(out.get("requirement_briefs"), dict) else {}
    personal_drafts = len(personal_briefs.get("draft_requests") or []) if not personal_busy else 0
    personal_confirms = len(personal_briefs.get("confirm_requests") or [])
    brief_drafts = personal_drafts
    brief_confirms = personal_confirms
    first_brief_space: int | None = None
    for pw in out.get("project_workspaces") or []:
        if not isinstance(pw, dict):
            continue
        pb = pw.get("requirement_briefs") if isinstance(pw.get("requirement_briefs"), dict) else {}
        pw_drafts = len(pb.get("draft_requests") or []) if not pw.get("capacity") else 0
        pw_confirms = len(pb.get("confirm_requests") or [])
        brief_drafts += pw_drafts
        brief_confirms += pw_confirms
        if first_brief_space is None and (pw_drafts + pw_confirms) > 0 and isinstance(pw.get("space_id"), int):
            first_brief_space = pw["space_id"]
    actionable = (claimable + steward_due + requests_due + brief_drafts + brief_confirms) > 0
    if (steward_due + requests_due + personal_drafts + personal_confirms) > 0:
        target_space_id: int | None = None
    elif first_claimable_space[0]:
        target_space_id = first_claimable_space[1]
    else:
        target_space_id = first_brief_space
    workspace_key = f"space_{target_space_id}" if isinstance(target_space_id, int) and target_space_id > 0 else "personal"
    return {
        "actionable": actionable,
        "claimable_items": claimable,
        "steward_due": steward_due,
        "requests": requests_due,
        "brief_drafts": brief_drafts,
        "brief_confirms": brief_confirms,
        "target_space_id": target_space_id,
        "workspace_key": workspace_key,
    }


def _heartbeat_once(server: str, run_id: str, lease_token: str | None, mcp_token: str | None) -> tuple[bool, bool, bool]:
    """Send one background lease renewal. Returns `(renewed, attempt_ended, handoff_requested)`:
    a handoff request is not an end — the lease keeps renewing until the grace deadline so the job
    can push its Git branch and release on its own."""
    base = server.rstrip("/")
    if base.endswith("/mcp"):
        base = base[:-4]
    if lease_token:
        url = f"{base}/api/work-runs/{urllib.parse.quote(run_id, safe='')}/heartbeat"
        check_same_server(url, base)
        try:
            code, body = _http("POST", url, {
                "Authorization": f"Bearer {lease_token}",
                "Content-Type": "application/json",
                "User-Agent": USER_AGENT,
            }, b"{}", timeout=30)
        except (urllib.error.URLError, OSError, TimeoutError):
            return False, False, False
        if code == 200:
            return True, False, bool(isinstance(body, dict) and body.get("handoff_requested"))
        # This endpoint only renews one lease. A rejected, well-formed heartbeat cannot
        # authorize continued execution (including revoked scope and exhausted capacity).
        # Leave transport failures / non-JSON edge errors retryable.
        ended = code in (400, 401, 403, 404, 409, 410) and not body.get("not_from_convault")
        return False, ended, False
    if mcp_token:
        try:
            client = MCPClient(base, mcp_token, timeout=30)
            client.initialize()
            res = client.call("report_work_progress", {"run_id": run_id})
            if isinstance(res, dict) and res.get("ok"):
                return True, False, bool(res.get("handoff_requested"))
            err = str((res or {}).get("error") or "").lower()
            return False, _heartbeat_rejected(err), False
        except HelperError as exc:
            # MCPClient.call raises on isError; the normal return path above cannot see it.
            return False, _heartbeat_rejected(str(exc)), False
        except (urllib.error.URLError, OSError, TimeoutError):
            return False, False, False
    return False, False, False


def _heartbeat_rejected(detail: str) -> bool:
    detail = detail.lower()
    return any(reason in detail for reason in (
        "no longer current", "no longer active", "lease expired", "invalid lease_token",
        "invalid or expired lease_token", "revoked", "not found", "permission",
        "authentication failed", "mcp http 401", "mcp http 403", "mcp http 404",
        "shared agent is busy", "read-only project",
    ))


# On a device-switch request a foreground job would keep its agent from pushing and releasing before the
# deadline: it gets this long to notice $CONVAULT_HANDOFF_FILE and checkpoint, then it is stopped.
HANDOFF_CHECKPOINT_SECONDS = 20.0


def _mac_group_rss():
    """Build a per-process RSS sampler for the job's process group, using macOS libproc."""
    import ctypes as ct

    lib = ct.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    list_pids = lib.proc_listpids
    list_pids.argtypes = [ct.c_uint32, ct.c_uint32, ct.c_void_p, ct.c_int]
    pid_info = lib.proc_pidinfo
    pid_info.argtypes = [ct.c_int, ct.c_int, ct.c_uint64, ct.c_void_p, ct.c_int]
    # sys/proc_info.h: proc_taskinfo begins with virtual and resident bytes,
    # with six uint64_t and twelve int32_t fields in all.
    info = (ct.c_uint64 * 12)()
    pids = (ct.c_int * 32)()

    def sample(group: int) -> int:
        nonlocal pids
        while True:
            size = list_pids(2, group, pids, ct.sizeof(pids))  # PROC_PGRP_ONLY
            if size <= 0:
                raise OSError(ct.get_errno(), "cannot list job processes")
            if size < ct.sizeof(pids):
                break
            pids = (ct.c_int * (len(pids) * 2))()
        largest = 0
        for pid in pids[:size // ct.sizeof(ct.c_int)]:
            if pid_info(pid, 4, 0, info, ct.sizeof(info)) == ct.sizeof(info):  # PROC_PIDTASKINFO
                largest = max(largest, info[1])
            elif pid == group:
                raise OSError(ct.get_errno(), "cannot read job memory")
        return largest

    return sample


def run_limited(cmd: list[str], *, slots: int, slot_dir: str | None, wait: float, mem_mb: int | None,
                cpu_seconds: int | None, threads: int, timeout: float | None, nice: int,
                heartbeat_run_id: str | None = None, server: str | None = None,
                heartbeat_interval: float = 30.0) -> dict[str, Any]:
    """Run one job in a host-wide slot under the limits this platform enforces; report which ones applied."""
    import fcntl
    import resource
    import signal
    import subprocess
    import threading

    sample_rss = None
    peak_rss = 0
    if mem_mb is not None and mem_mb <= 0:
        return {"outcome": "invalid_limit", "exit_code": 1, "detail": "--mem-mb must be positive"}
    if mem_mb and sys.platform == "darwin":
        try:
            sample_rss = _mac_group_rss()
        except (AttributeError, OSError) as exc:
            return {"outcome": "monitor_error", "exit_code": 1, "detail": str(exc)}
        previous_peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
        rss_limit = mem_mb * 1024 * 1024

    sd = _slot_dir(slot_dir)
    sd.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(sd, 0o1777)  # several executors (users) on one host share the slots
    except OSError:
        pass
    deadline = time.monotonic() + wait
    lock = None
    while lock is None:
        for i in range(slots):
            f = open(sd / f"slot-{i}.lock", "a")
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                lock = (i, f)
                break
            except OSError:
                f.close()
        if lock is None:
            if time.monotonic() >= deadline:
                return {"outcome": "no_slot", "exit_code": 75,
                        "detail": f"all {slots} job slot(s) on this host are busy; do not start more work now"}
            time.sleep(min(5.0, max(0.1, deadline - time.monotonic())))
    enforced: dict[str, Any] = {"host_slot": f"{lock[0] + 1} of {slots} (flock in {sd})"}
    not_enforced: list[str] = []

    def limits() -> None:
        os.setsid()  # own process group: a timeout stops the whole tree
        if nice:
            os.nice(nice)
        if mem_mb and sys.platform != "darwin":
            b = mem_mb * 1024 * 1024
            resource.setrlimit(resource.RLIMIT_AS, (b, b))
        if cpu_seconds:
            resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds + 5))

    if sample_rss:
        enforced["memory"] = f"macOS RSS monitor: {mem_mb} MiB per process in the job group (20 ms polling)"
        not_enforced.append("hard address-space cap on macOS; short spikes can occur between samples")
    elif mem_mb:
        enforced["memory"] = (f"address space <= {mem_mb} MB per process (RLIMIT_AS, inherited by child processes; "
                              "the total of several processes is not capped)")
    else:
        not_enforced.append("memory (no --mem-mb)")
    if cpu_seconds:
        enforced["cpu_time"] = f"<= {cpu_seconds} CPU seconds per process (RLIMIT_CPU)"
    if nice:
        enforced["priority"] = f"nice +{nice}"
    env = dict(os.environ)
    lease_token = (env.pop("CONVAULT_LEASE_TOKEN", None) or "").strip() or None
    mcp_token = (env.pop("CONVAULT_TOKEN", None) or "").strip() or None
    for key in list(env):
        if key.upper().startswith("CONVAULT_TOKEN_"):
            env.pop(key)
    env.pop("CONVAULT_AUTH", None)
    for k in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_MAX_THREADS",
              "VECLIB_MAXIMUM_THREADS", "RAYON_NUM_THREADS", "UV_THREADPOOL_SIZE"):
        env[k] = str(threads)
    env["MAKEFLAGS"] = f"-j{threads}"
    env["CONVAULT_JOB_THREADS"] = str(threads)
    enforced["threads"] = (f"{threads} via OMP/OpenBLAS/MKL/Rayon/MAKEFLAGS variables (honoured by libraries that "
                           "read them; tools such as ffmpeg need their own -threads option)")
    not_enforced.append("total memory of the process tree and CPU share (needs a cgroup; run the executor in a "
                        "container or systemd slice with MemoryMax/CPUQuota for that)")
    started = time.monotonic()
    outcome, code = "finished", None
    heartbeats_sent = 0
    attempt_ended = [False]
    handoff_seen = [False]
    handoff_seen_at = [0.0]

    stop_hb = threading.Event()
    # The job can poll this file inside a private 0700 temp directory: it appears when the user asked
    # to move the task to another device. Push your branch, then release with git coordinates before the deadline.
    hb_dir = tempfile.mkdtemp(prefix="convault-hb-")
    handoff_file = Path(hb_dir) / "handoff_requested"
    env["CONVAULT_HANDOFF_FILE"] = str(handoff_file)
    try:
        proc = subprocess.Popen(cmd, preexec_fn=limits, env=env)
        hb_thread = None
        if heartbeat_run_id and server and (lease_token or mcp_token):
            interval = max(5.0, float(heartbeat_interval))
            enforced["lease_heartbeat"] = f"every {int(interval)} s for {heartbeat_run_id}"

            def _hb_loop() -> None:
                nonlocal heartbeats_sent
                while not stop_hb.wait(interval):
                    ok, ended, handoff = _heartbeat_once(server, heartbeat_run_id, lease_token, mcp_token)
                    if handoff and not handoff_seen[0]:
                        handoff_seen_at[0] = time.monotonic()
                        handoff_seen[0] = True
                        try:
                            _atomic_write_text(handoff_file, "handoff_requested\n")
                        except OSError:
                            pass
                    if ok:
                        heartbeats_sent += 1
                    elif ended:
                        attempt_ended[0] = True
                        return

            hb_thread = threading.Thread(target=_hb_loop, daemon=True)
            hb_thread.start()
        def stop_job(*, immediate: bool = False) -> None:
            try:
                os.killpg(proc.pid, signal.SIGKILL if immediate else signal.SIGTERM)
            except ProcessLookupError:
                proc.wait()
                return
            if immediate:
                proc.wait()
                return
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            # Also stop descendants if the group leader exited on SIGTERM first.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()

        try:
            while True:
                if attempt_ended[0]:
                    stop_job()
                    outcome, code = "attempt_ended", 125
                    break
                if handoff_seen[0] and time.monotonic() - handoff_seen_at[0] >= HANDOFF_CHECKPOINT_SECONDS:
                    stop_job()
                    outcome, code = "handoff_requested", 75
                    break
                if timeout is not None and time.monotonic() - started >= timeout:
                    stop_job()
                    outcome, code = "time_limit", 124
                    break
                if sample_rss:
                    try:
                        peak_rss = max(peak_rss, sample_rss(proc.pid))
                    except OSError:
                        # The process may have exited between listing and sampling.
                        if proc.poll() is not None:
                            code = proc.returncode
                            break
                        stop_job(immediate=True)
                        enforced.pop("memory")
                        not_enforced.append("RSS unavailable; stopped job")
                        outcome, code = "monitor_error", 1
                        break
                    if peak_rss > rss_limit:
                        stop_job(immediate=True)
                        outcome, code = "memory_limit", 137
                        break
                try:
                    code = proc.wait(timeout=0.02 if sample_rss else 0.2)
                    break
                except subprocess.TimeoutExpired:
                    pass
        finally:
            stop_hb.set()
            if hb_thread is not None:
                hb_thread.join(timeout=2.0)
        if attempt_ended[0]:
            if outcome != "attempt_ended":
                stop_job()
            outcome, code = "attempt_ended", 125
        if timeout:
            enforced["wall_time"] = f"<= {int(timeout)} s for the whole process group"
    finally:
        fcntl.flock(lock[1], fcntl.LOCK_UN)
        lock[1].close()
        shutil.rmtree(hb_dir, ignore_errors=True)
    ru = resource.getrusage(resource.RUSAGE_CHILDREN)
    if outcome == "finished" and code is not None and code < 0:
        outcome = {signal.SIGXCPU: "cpu_limit", signal.SIGKILL: "killed", signal.SIGSEGV: "crashed"}.get(-code, "signal")
    rss_divisor = (1024 * 1024) if sys.platform == "darwin" else 1024
    if sample_rss:
        # A short job may finish between samples. Only use a new high-water
        # mark, since RUSAGE_CHILDREN also includes previous helper calls.
        if ru.ru_maxrss > previous_peak:
            peak_rss = max(peak_rss, ru.ru_maxrss)
        if outcome == "finished" and peak_rss > rss_limit:
            outcome, code = "memory_limit", 137
    else:
        peak_rss = ru.ru_maxrss
    return {"outcome": outcome, "exit_code": code, "seconds": round(time.monotonic() - started, 1),
            "heartbeats_sent": heartbeats_sent, "handoff_requested": handoff_seen[0],
            "peak_rss_mb": round(peak_rss / rss_divisor, 1), "enforced": enforced, "not_enforced": not_enforced,
            "note": ("macOS checks resident memory. An over-limit job may have produced output before detection."
                     if sample_rss else "A MemoryError or 'cannot allocate memory' in the job's output means it hit --mem-mb.")}


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _render_sync_markdown(conv_meta: dict[str, Any], messages: list[dict[str, Any]]) -> str:
    lines = [
        f"# {conv_meta.get('title', '')}",
        "",
        f"- conversation_id: `{conv_meta.get('id', '')}`",
        f"- updated_at: `{conv_meta.get('updated_at', '')}`",
        f"- archived: `{conv_meta.get('archived', False)}`",
        "",
    ]
    desc = (conv_meta.get("description") or "").strip()
    if desc:
        lines.extend(["## Description", "", desc, ""])
    lines.extend(["## Messages", ""])
    for m in messages:
        seq = m.get("seq")
        at = m.get("created_at") or ""
        src = m.get("source") or {}
        kind = src.get("kind", "web")
        edited = " (edited)" if m.get("edited_at") else ""
        pinned = " [pinned]" if m.get("pinned", bool(m.get("pinned_at"))) else ""
        lines.append(f"### #{seq} · {at} · {kind}{edited}{pinned}")
        lines.append("")
        txt = m.get("text") or ""
        if txt:
            lines.append(txt)
            lines.append("")
        for a in m.get("attachments") or []:
            rel = a.get("relpath") or a.get("original_name") or a.get("id")
            lines.append(f"- Attachment: `{rel}` ({a.get('size_bytes', 0)} bytes, sha256 `{a.get('sha256', '')}`)")
        if m.get("attachments"):
            lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def sync_workspace(client: MCPClient, conv_id: str, dest_root: Path) -> dict[str, Any]:
    """Incrementally synchronize a conversation workspace into `dest_root/<conv_id>/`.

    Reuses unchanged local files by SHA-256 (0 bytes downloaded), fetches only missing/new
    attachments, prunes deleted files/messages, and atomically refreshes conversation.md and
    manifest.json. Never executes or interprets stored content.
    """
    ws = (dest_root / conv_id).resolve()
    ws.mkdir(parents=True, exist_ok=True)
    state_file = ws / ".convault-sync.json"
    state: dict[str, Any] = {}
    if state_file.is_file():
        try:
            loaded = json.loads(state_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and loaded.get("conversation_id") == conv_id:
                state = loaded
        except (OSError, ValueError):
            state = {}

    # Older servers capped edits without a continuation. Re-read those mirrors once on
    # upgrade, while still reusing already verified attachment bytes from the local cache.
    has_edit_paging = bool(state.get("edit_paging"))
    since_seq = int(state.get("max_seq") or 0) if has_edit_paging else 0
    since_state = state.get("state_hash") if has_edit_paging else None
    since_updated_at = state.get("max_edited_at") or state.get("updated_at")
    msgs_by_seq: dict[int, dict[str, Any]] = {
        int(k): v for k, v in (state.get("messages_by_seq") or {}).items()
    }
    local_files: dict[str, dict[str, Any]] = dict(state.get("files_by_relpath") or {})

    # Paginate sync_conversation until caught up.
    new_count = 0
    edited_count = 0
    latest_resp: dict[str, Any] | None = None
    cur_since_seq = since_seq
    edited_after_seq = 0 if has_edit_paging else None
    initial_cursor = None
    while True:
        args: dict[str, Any] = {
            "conversation_id": conv_id,
            "since_seq": cur_since_seq,
            "include_download_urls": True,
            "limit": 200,
        }
        if initial_cursor is None and since_state:
            args["since_state"] = since_state
        if since_seq and since_updated_at:
            args["since_updated_at"] = since_updated_at
        if edited_after_seq is not None:
            args["edited_after_seq"] = edited_after_seq
        resp = client.call("sync_conversation", args)
        latest_resp = resp
        if initial_cursor is None:
            initial_cursor = resp.get("sync_cursor") or {}
        if not resp.get("changed", True):
            return {
                "workspace": str(ws),
                "conversation_id": conv_id,
                "changed": False,
                "new_messages": 0,
                "edited_messages": 0,
                "removed_messages": 0,
                "downloaded_files": 0,
                "reused_files": len(local_files),
                "removed_files": 0,
                "downloaded_bytes": 0,
                "sync_cursor": resp.get("sync_cursor"),
            }
        for m in resp.get("new_messages") or []:
            msgs_by_seq[int(m["seq"])] = m
            new_count += 1
        for m in resp.get("edited_messages") or []:
            msgs_by_seq[int(m["seq"])] = m
            edited_count += 1
        if not resp.get("has_more"):
            break
        nxt = int(resp.get("next_since_seq") or cur_since_seq)
        next_edit = resp.get("next_edited_after_seq")
        if nxt < cur_since_seq or (nxt == cur_since_seq and (next_edit or 0) <= (edited_after_seq or 0)):
            raise HelperError("Sync pagination did not advance. The previous checkpoint was retained.")
        cur_since_seq, edited_after_seq = nxt, next_edit

    assert latest_resp is not None
    if not isinstance(latest_resp.get("active_message_seqs"), list):
        raise HelperError("Sync response omitted the active message list. The previous checkpoint was retained.")
    active_seqs = set(int(s) for s in latest_resp["active_message_seqs"])
    removed_msgs = [s for s in list(msgs_by_seq.keys()) if s not in active_seqs]
    removed_ids = {msgs_by_seq[s]["id"] for s in removed_msgs}
    for s in removed_msgs:
        msgs_by_seq.pop(s, None)

    # Index existing valid local files by SHA-256 so unchanged or identical blobs require 0 downloads.
    sha_to_local: dict[str, Path] = {}
    for rel, meta in list(local_files.items()):
        p = (ws / rel).resolve()
        if ws in p.parents and p.is_file() and meta.get("sha256") and p.stat().st_size == meta.get("size_bytes"):
            sha_to_local[str(meta["sha256"])] = p

    remote_atts = latest_resp.get("attachments") or []
    wanted_relpaths: set[str] = set()
    new_files_map: dict[str, dict[str, Any]] = {}
    downloaded_files = 0
    reused_files = 0
    downloaded_bytes = 0

    for att in remote_atts:
        rel = str(att["relpath"])
        check_member_name(rel)
        target = (ws / rel).resolve()
        if ws not in target.parents:
            raise UnsafeArchive(f"attachment escapes workspace: {rel}")
        wanted_relpaths.add(rel)
        want_sha = str(att["sha256"])
        want_size = int(att["size_bytes"])

        # Fast reuse: exact target already matches recorded metadata & size.
        prev = local_files.get(rel)
        if prev and prev.get("sha256") == want_sha and target.is_file() and target.stat().st_size == want_size:
            reused_files += 1
            new_files_map[rel] = {"id": att["id"], "sha256": want_sha, "size_bytes": want_size}
            continue

        # Fast local dedup: another file in this workspace already has the exact SHA-256.
        src_local = sha_to_local.get(want_sha)
        if src_local is not None and src_local.is_file() and src_local != target:
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.parent / f".{target.name}.{uuid.uuid4().hex}.tmp"
            shutil.copy2(src_local, tmp)
            os.replace(tmp, target)
            reused_files += 1
            new_files_map[rel] = {"id": att["id"], "sha256": want_sha, "size_bytes": want_size}
            continue

        # Download only the missing attachment bytes and verify SHA-256 + size.
        dl = att.get("download")
        if not dl or not dl.get("url"):
            att_detail = client.call("get_attachment", {"attachment_id": att["id"]})
            dl = att_detail.get("download") or {}
        url = dl.get("url")
        if not url:
            raise HelperError(f"no download URL returned for attachment {att['id']}")
        check_same_server(url, client.url)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.parent / f".{target.name}.{uuid.uuid4().hex}.part"
        try:
            got_size, got_sha = download(url, tmp)
            if got_size != want_size or got_sha != want_sha:
                raise VerificationFailed(
                    f"attachment {att['id']} verification failed (size {got_size}/{want_size}, sha256 {got_sha[:12]}/{want_sha[:12]})"
                )
            os.replace(tmp, target)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
        downloaded_files += 1
        downloaded_bytes += got_size
        sha_to_local[want_sha] = target
        new_files_map[rel] = {"id": att["id"], "sha256": want_sha, "size_bytes": want_size}

    # Prune attachments deleted on the server.
    removed_files = 0
    for old_rel in list(local_files.keys()):
        if old_rel not in wanted_relpaths:
            old_p = (ws / old_rel).resolve()
            if ws in old_p.parents and old_p.is_file():
                old_p.unlink(missing_ok=True)
                removed_files += 1

    conv_meta = latest_resp.get("conversation") or {"id": conv_id}
    active_attachment_ids = {att["id"] for att in remote_atts}
    pinned_seqs = set(conv_meta.get("pinned_seqs", []))

    def reconcile_quote(quote: dict[str, Any]) -> dict[str, Any]:
        source_id, source_seq = quote.get("message_id"), quote.get("seq")
        if source_id and (source_id in removed_ids or (isinstance(source_seq, int) and source_seq not in active_seqs)):
            return {"message_id": source_id, "deleted": True}
        return quote

    for seq, m in msgs_by_seq.items():
        # File deletion and pin changes do not edit message text. Refresh cached messages
        # from the same final page's file and pin lists before rendering or checkpointing.
        files = m.get("attachments") or []
        remaining = [a for a in files if a["id"] in active_attachment_ids]
        if len(remaining) != len(files):
            m["attachments"] = remaining
            m["deleted_attachment_count"] = (m.get("deleted_attachment_count") or 0) + len(files) - len(remaining)
        if "pinned_seqs" in conv_meta:
            m["pinned"] = seq in pinned_seqs
            if not m["pinned"]:
                m["pinned_at"] = None
        if m.get("reply_to"):
            m["reply_to"] = reconcile_quote(m["reply_to"])
        if m.get("quoted"):
            m["quoted"] = [reconcile_quote(q) for q in m["quoted"]]
    ordered_msgs = [msgs_by_seq[s] for s in sorted(msgs_by_seq.keys())]
    cursor = {**(initial_cursor or {}), "synced_through_seq": latest_resp.get("next_since_seq")}

    _atomic_write_text(ws / "conversation.md", _render_sync_markdown(conv_meta, ordered_msgs))
    _atomic_write_text(
        ws / "manifest.json",
        json.dumps(
            {
                "schema_version": 1,
                "mode": "incremental_sync",
                "conversation": conv_meta,
                "sync_cursor": cursor,
                "messages_count": len(ordered_msgs),
                "attachments": remote_atts,
                "content_notice": latest_resp.get("content_notice"),
                "context_notice": latest_resp.get("context_notice"),
            },
            ensure_ascii=False,
            indent=2,
        ),
    )
    _atomic_write_text(
        state_file,
        json.dumps(
            {
                "conversation_id": conv_id,
                "max_seq": cursor.get("max_seq", 0),
                "edit_paging": "next_edited_after_seq" in latest_resp,
                "state_hash": cursor.get("state_hash"),
                "updated_at": cursor.get("updated_at"),
                "max_edited_at": cursor.get("max_edited_at"),
                "messages_by_seq": {str(k): v for k, v in msgs_by_seq.items()},
                "files_by_relpath": new_files_map,
            },
            ensure_ascii=False,
        ),
    )
    return {
        "workspace": str(ws),
        "conversation_id": conv_id,
        "title": conv_meta.get("title"),
        "changed": True,
        "new_messages": new_count,
        "edited_messages": edited_count,
        "removed_messages": len(removed_msgs),
        "downloaded_files": downloaded_files,
        "reused_files": reused_files,
        "removed_files": removed_files,
        "downloaded_bytes": downloaded_bytes,
        "sync_cursor": cursor,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("load", "sync", "find"):
        p = sub.add_parser(name)
        p.add_argument("--server", default=os.environ.get("CONVAULT_URL"), help="Convault base URL (or $CONVAULT_URL)")
        p.add_argument("--token-env", default="CONVAULT_TOKEN", help="env var holding the MCP token")
        p.add_argument("--name")
        p.add_argument("--json", action="store_true")
        p.add_argument("--include-archived", action="store_true")
        if name in ("load", "sync"):
            p.add_argument("--id", dest="conv_id")
            p.add_argument("--dest", type=Path, default=Path("./convault-workspaces"))
        if name == "load":
            p.add_argument("--wait", type=float, default=600, help="max seconds to wait for the export")
    mf = sub.add_parser("manifest")
    mf.add_argument("--root", type=Path, help="base directory for relative paths")
    mf.add_argument("paths", nargs="+")
    sd = sub.add_parser("send")
    sd.add_argument("--plan", type=Path, required=True, help="helper_plan JSON from start/continue_file_transfer")
    sd.add_argument("--root", type=Path, help="read each plan path below this directory instead of as given")
    sd.add_argument("--state", type=Path, help="progress file to write (no secrets)")
    up = sub.add_parser("upload", help="upload one file using begin_attachment_upload JSON on stdin (no secrets in argv)")
    up.add_argument("--file", type=Path, required=True, help="local file to upload")
    up.add_argument("--descriptor", type=Path, help="optional path to JSON file (default: read from stdin)")
    st = sub.add_parser("status")
    rp = sub.add_parser("report", help="measure like status and send it with report_executor_status")
    rp.add_argument("--server", default=os.environ.get("CONVAULT_URL"))
    rp.add_argument("--token-env", default="CONVAULT_TOKEN")
    rp.add_argument("--last-poll", type=Path, help="the runner's record of how the previous poll ended")
    for p in (st, rp):  # defaults from the runner's environment file, if any
        p.add_argument("--capabilities", default=os.environ.get("CONVAULT_CAPABILITIES"),
                       help="comma-separated, e.g. text,python,ocr (default: detected tools)")
        p.add_argument("--max-concurrent", type=int, default=int(os.environ.get("CONVAULT_MAX_CONCURRENT") or 1),
                       help="tasks this executor may run at once")
        p.add_argument("--host-slots", type=int, default=int(os.environ["CONVAULT_HOST_SLOTS"]) if os.environ.get("CONVAULT_HOST_SLOTS") else None,
                       help="job slots on this host for all executors together (default 1)")
        p.add_argument("--work-dir", type=Path, default=Path("."))
        p.add_argument("--headroom-mb", type=int, default=256, help="memory left for the system (at least 15%%)")
        p.add_argument("--slot-dir")
    pl = sub.add_parser("plan", help="resource limits for the optional systemd runner on this machine")
    pl.add_argument("--instances", type=int, default=1, help="executors that will run on this machine")
    pl.add_argument("--reserve-mb", type=int, help="memory kept for the host (default: max(1024, 20%% of RAM))")
    pl.add_argument("--min-mb", type=int, default=1536, help="least memory one executor needs (agent CLI + tools)")
    pl.add_argument("--memory-mb", type=int, help="memory per executor, if less than all that can be spared")
    pl.add_argument("--cpu-reserve", type=float, help="CPUs kept for the host (default 1, or 0.25 on one CPU)")
    pl.add_argument("--min-disk-mb", type=int, default=2048)
    pl.add_argument("--work-dir", type=Path, default=Path("."))
    pl.add_argument("--format", choices=("json", "env"), default="json")
    rn = sub.add_parser("run")
    rn.add_argument("--slots", type=int, default=1, help="host-wide job slots (same value for every executor here)")
    rn.add_argument("--slot-dir")
    rn.add_argument("--wait", type=float, default=0, help="seconds to wait for a free slot")
    rn.add_argument("--mem-mb", type=int)
    rn.add_argument("--cpu-seconds", type=int)
    rn.add_argument("--threads", type=int, default=1)
    rn.add_argument("--timeout", type=float)
    rn.add_argument("--nice", type=int, default=10)
    rn.add_argument("--heartbeat-run-id", default=os.environ.get("CONVAULT_RUN_ID"),
                    help="renew this attempt's lease in the background using $CONVAULT_LEASE_TOKEN")
    rn.add_argument("--server", default=os.environ.get("CONVAULT_URL"),
                    help="Convault base URL for background lease heartbeats")
    rn.add_argument("--heartbeat-interval", type=float, default=30.0,
                    help="seconds between background lease renewals (default 30; a device-switch request is "
                         "seen within one interval, and the server's grace period is at least 60 s)")
    rn.add_argument("command", nargs=argparse.REMAINDER)
    hw = sub.add_parser("has-work", help="preflight check: exit 0 if claimable work/Steward is due, 10 if idle")
    hw.add_argument("--server", default=os.environ.get("CONVAULT_URL"))
    hw.add_argument("--token-env", default="CONVAULT_TOKEN")
    hw.add_argument("--print-workspace-key", action="store_true",
                    help="print only the target workspace key (personal or space_<id>) on stdout")
    ex = sub.add_parser("extract")
    ex.add_argument("--archive", type=Path, required=True)
    ex.add_argument("--sha256")
    ex.add_argument("--dest", type=Path, default=Path("./convault-workspaces"))
    ex.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.cmd in ("status", "report"):
        caps = [c.strip().lower() for c in args.capabilities.split(",") if c.strip()] if args.capabilities else None
        status = executor_status(caps, max(1, args.max_concurrent), args.host_slots, args.work_dir,
                                 args.headroom_mb, args.slot_dir)
        if args.cmd == "status":
            print(json.dumps(status, indent=1))
            return 0
        if args.last_poll and args.last_poll.is_file():
            try:
                status["last_poll"] = json.loads(args.last_poll.read_text())
            except (OSError, ValueError):
                pass
        token = os.environ.get(args.token_env)
        if not args.server or not token:
            print(f"FAILED: --server/CONVAULT_URL and ${args.token_env} are required", file=sys.stderr)
            return 1
        try:
            res = report_status(args.server, token, status)
        except HelperError as e:
            print(f"FAILED ({type(e).__name__}): {e}", file=sys.stderr)
            return e.exit_code
        except OSError as e:  # includes URLError: no traceback, just what happened
            print(f"FAILED: could not reach Convault at {args.server} ({getattr(e, 'reason', e)})", file=sys.stderr)
            return 1
        enf = status["measurements"]["enforcement"]
        print(f"reported: {'saved' if res.get('saved') else res.get('error', 'not saved')}; limits "
              f"{'enforced for the whole process tree' if enf['scope'] == 'process_tree' else 'advisory only'}")
        return 0 if res.get("saved") else 1
    if args.cmd == "plan":
        plan = plan_runner(max(1, args.instances), args.reserve_mb, args.min_mb, args.cpu_reserve, args.min_disk_mb,
                           args.work_dir, args.memory_mb)
        if args.format == "env":
            for k, v in plan["slice"].items():
                print(f"SLICE_{k.upper()}={v}")
            for k, v in plan["per_instance"].items():
                print(f"INSTANCE_{k.upper()}={v}")
            print(f"PLAN_SUPPORTED={'yes' if plan['supported'] else 'no'}")
        else:
            print(json.dumps(plan, indent=1))
        return 0 if plan["supported"] else 3
    if args.cmd == "has-work":
        token = os.environ.get(args.token_env)
        if not args.server or not token:
            print(f"FAILED: --server/CONVAULT_URL and ${args.token_env} are required", file=sys.stderr)
            return 1
        try:
            summary = check_has_work(args.server, token)
        except HelperError as e:
            print(f"FAILED ({type(e).__name__}): {e}", file=sys.stderr)
            return e.exit_code
        except OSError as e:
            print(f"FAILED: could not reach Convault at {args.server} ({getattr(e, 'reason', e)})", file=sys.stderr)
            return 1
        if getattr(args, "print_workspace_key", False):
            print(summary.get("workspace_key") or "personal")
        else:
            print(json.dumps(summary, ensure_ascii=False))
        return 0 if summary["actionable"] else 10
    if args.cmd == "run":
        cmd = args.command[1:] if args.command[:1] == ["--"] else args.command
        if not cmd:
            print("FAILED: give the command after --", file=sys.stderr)
            return 1
        rep = run_limited(cmd, slots=max(1, args.slots), slot_dir=args.slot_dir, wait=args.wait, mem_mb=args.mem_mb,
                          cpu_seconds=args.cpu_seconds, threads=max(1, args.threads), timeout=args.timeout,
                          nice=max(0, args.nice), heartbeat_run_id=args.heartbeat_run_id, server=args.server,
                          heartbeat_interval=args.heartbeat_interval)
        print(json.dumps({"convault_run_report": 1, **rep}, indent=1), file=sys.stderr)
        return rep["exit_code"] if isinstance(rep["exit_code"], int) and rep["exit_code"] >= 0 else 1
    if args.cmd == "upload":
        try:
            raw = args.descriptor.read_text(encoding="utf-8") if args.descriptor else sys.stdin.read()
            res = send_single_upload(raw, args.file)
        except (HelperError, OSError, ValueError, KeyError) as e:
            print(f"FAILED ({type(e).__name__}): {e}", file=sys.stderr)
            return 1
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0 if res.get("outcome") == "bytes_confirmed" else 6
    if args.cmd in ("manifest", "send"):
        try:
            if args.cmd == "manifest":
                print(json.dumps(local_manifest(args.root, args.paths), ensure_ascii=False, indent=1))
                return 0
            results, tid = send_plan(args.plan, args.root, args.state)
        except (HelperError, OSError, ValueError, KeyError) as e:
            print(f"FAILED ({type(e).__name__}): {e}", file=sys.stderr)
            return 1
        problems = [{"path": r["path"], "status": "missing_source", "detail": r["detail"]}
                    for r in results if r["outcome"] == "missing_source"]
        print(json.dumps({"transfer_id": tid, "results": results, "problems_for_continue": problems,
                          "next_step": f"call continue_file_transfer(transfer_id={tid!r}"
                                       + (", problems=problems_for_continue" if problems else "") + ") over MCP"},
                         ensure_ascii=False, indent=1))
        return 0 if all(r["outcome"] == "bytes_confirmed" for r in results) else 6

    try:
        if args.cmd == "extract":
            report = build_workspace(args.archive, args.dest, args.sha256)
        else:
            if not args.server:
                raise HelperError("--server or CONVAULT_URL is required")
            token = os.environ.get(args.token_env)
            if not token:
                raise HelperError(f"environment variable {args.token_env} is not set")
            client = MCPClient(args.server, token)
            client.initialize()
            if args.cmd == "find":
                cands = find_candidates(client, args.name or "", args.include_archived)
                print(json.dumps(cands, ensure_ascii=False, indent=2) if args.json else
                      "\n".join(f"{c['id']}  {c['title']}  ({c['message_count']} messages, updated {c['updated_at']})" for c in cands)
                      or "no matches")
                return 0
            if not (args.name or args.conv_id):
                raise HelperError("--name or --id is required")
            conv = resolve_conversation(client, args.name, args.conv_id, args.include_archived)
            if args.cmd == "sync":
                args.dest.mkdir(parents=True, exist_ok=True)
                sync_report = sync_workspace(client, conv["id"], args.dest)
                if args.json:
                    print(json.dumps({"status": "ready", **sync_report, "message": READY_SENTENCE}, ensure_ascii=False, indent=2))
                else:
                    print(
                        f"Synced {sync_report['conversation_id']} -> {sync_report['workspace']} "
                        f"(changed={sync_report['changed']}, +{sync_report['new_messages']} msgs, "
                        f"edited={sync_report['edited_messages']}, removed={sync_report['removed_messages']}, "
                        f"downloaded={sync_report['downloaded_files']} files/{sync_report['downloaded_bytes']}B, "
                        f"reused={sync_report['reused_files']})"
                    )
                return 0
            status = wait_for_export(client, conv["id"], args.wait)
            with tempfile.TemporaryDirectory(prefix="convault-dl-") as td:
                zpath = Path(td) / "export.zip"
                size, digest = download_export(client, status, zpath)
                if size != status["download"]["size_bytes"]:
                    raise VerificationFailed(f"downloaded {size} bytes, expected {status['download']['size_bytes']}")
                args.dest.mkdir(parents=True, exist_ok=True)
                report = build_workspace(zpath, args.dest, status["download"]["sha256"])
    except AmbiguousError as e:
        print(f"AMBIGUOUS: {e}", file=sys.stderr)
        for c in e.candidates:
            print(f"  {c['id']}  {c['title']}  ({c.get('message_count', '?')} messages, updated {c.get('updated_at')})", file=sys.stderr)
        if getattr(args, "json", False):
            print(json.dumps({"status": "ambiguous", "candidates": e.candidates}, ensure_ascii=False, indent=2))
        return e.exit_code
    except HelperError as e:
        print(f"FAILED ({type(e).__name__}): {e}", file=sys.stderr)
        if getattr(args, "json", False):
            print(json.dumps({"status": "failed", "error_type": type(e).__name__, "error": str(e)}, ensure_ascii=False))
        return e.exit_code
    except zipfile.BadZipFile as e:
        print(f"FAILED (BadZipFile): {e}", file=sys.stderr)
        return UnsafeArchive.exit_code

    if args.json:
        print(json.dumps({"status": "ready", **report, "message": READY_SENTENCE}, ensure_ascii=False, indent=2))
    else:
        print(overview(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
