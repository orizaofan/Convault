"""Read wizard defaults and atomically update only wizard-owned dotenv settings.

Never source .env as shell code. Preserve unrelated settings, comments, quoted
credentials and custom database roles, including on repeated setup runs.
"""
from __future__ import annotations

import os
from pathlib import Path
import re
import sys
import tempfile

ASSIGNMENT = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)$")
MANAGED = (
    "ADMIN_USERNAME", "ADMIN_PASSWORD", "PUBLIC_BASE_URL", "CONVAULT_BIND", "CONVAULT_PORT",
    "COMPOSE_PROFILES", "BLOB_BACKEND", "MINIO_ENDPOINT_URL", "MINIO_REGION", "MINIO_BUCKET",
    "MINIO_PREFIX", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "MINIO_ACCESS_KEY", "MINIO_SECRET_KEY",
    "MINIO_INDEXER_ACCESS_KEY", "MINIO_INDEXER_SECRET_KEY",
    "MINIO_FORCE_PATH_STYLE", "MINIO_AUTO_CREATE_BUCKET", "MINIO_CONSOLE_BIND", "MINIO_CONSOLE_PORT",
    "DEFAULT_USER_QUOTA_BYTES", "DEFAULT_SPACE_QUOTA_BYTES", "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET", "GOOGLE_ALLOWED_DOMAINS", "GOOGLE_ALLOWED_EMAILS",
)


def quoted_value(raw: str) -> str | None:
    quote, out, i = raw[0], [], 1
    while i < len(raw):
        char = raw[i]
        if char == quote:
            value = "".join(out)
            return value.replace("$$", "$") if quote == '"' else value
        if char == "\\" and i + 1 < len(raw) and raw[i + 1] in ((quote, "\\") if quote == '"' else (quote,)):
            i += 1
            char = raw[i]
        out.append(char)
        i += 1
    return None


def entries(content: str):
    lines = iter(content.splitlines(keepends=True))
    for line in lines:
        match = ASSIGNMENT.match(line.rstrip("\r\n"))
        if not match:
            yield None, None, line
            continue
        key, raw = match.groups()
        if raw.startswith(("'", '"')):
            # Quoted values can span lines. Keep the entire original block intact.
            while True:
                value = quoted_value(raw)
                if value is not None:
                    break
                extra = next(lines, None)
                if extra is None:
                    raise ValueError(f"Unclosed quoted value for {key}")
                line += extra
                raw += "\n" + extra.rstrip("\r\n")
        else:
            value = re.split(r"\s+#", raw, maxsplit=1)[0].strip()
        yield key, value, line


def encode(value: str) -> str:
    if "\n" in value or "\r" in value or "\x00" in value:
        raise ValueError("Setup values must be single-line")
    if re.fullmatch(r"[A-Za-z0-9_./:@,+%=-]*", value):
        return value
    # Compose uses $$ for a literal dollar; quote/backslash escaping also handles
    # passwords ending in a backslash, which would escape a single closing quote.
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("$", "$$") + '"'


def update(path: Path) -> None:
    path = path.resolve()
    content = ""
    if path.exists():
        with path.open(newline="") as source:
            content = source.read()
    original = list(entries(content))
    values = {key: os.environ[key] for key in MANAGED}
    defaults = {
        "POSTGRES_PASSWORD": os.environ["PG_PW"], "APP_DB_USER": "convault_app",
        "APP_DB_PASSWORD": os.environ["APP_PW"], "INDEXER_DB_USER": "convault_indexer",
        "INDEXER_DB_PASSWORD": os.environ["IDX_PW"], "FORWARDED_ALLOW_IPS": "127.0.0.1",
        "COOKIE_SECURE": "auto", "MAX_UPLOAD_BYTES": "2147483648", "STORAGE_QUOTA_BYTES": "0",
        "MAX_ATTACHMENTS_PER_MESSAGE": "50", "STAGED_UPLOAD_ABANDON_HOURS": "24",
        "EXPORT_TTL_HOURS": "24", "DOWNLOAD_URL_TTL_SECONDS": "900", "LOG_LEVEL": "INFO",
        "OUTBOUND_MESSAGING_ENABLED": "false", "STAGING_LOCAL_ENABLED": "true",
        "STAGING_GDRIVE_ENABLED": "false", "STAGING_OSS_ENABLED": "false", "STAGING_S3_ENABLED": "false",
    }
    # Validate before opening any output file.
    encoded = {key: encode(value) for key, value in {**defaults, **values}.items()}
    seen = set()
    output = []
    for key, value, line in original:
        seen.add(key)
        output.append(f"{key}={encoded[key]}\n" if key in values and value != values[key] else line)
    if output and not output[-1].endswith("\n"):
        output.append("\n")
    output.extend(f"{key}={value}\n" for key, value in encoded.items() if key not in seen)
    fd, tmp = tempfile.mkstemp(prefix=".convault-setup-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            stream.write("".join(output))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)  # mkstemp creates mode 0600 before any credentials are written.
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


if __name__ == "__main__":
    action, file = sys.argv[1:3]
    path = Path(file)
    if action == "read":
        key = sys.argv[3]
        found = [v for k, v, _ in entries(path.read_text()) if k == key] if path.exists() else []
        print(found[-1] if found else "")
    elif action == "write":
        update(path)
    else:
        raise SystemExit("Expected read or write")
