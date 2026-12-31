"""Logging with credential redaction (capability URLs, bearer tokens, cookies)."""

from __future__ import annotations

import logging
import re

from . import request_trace

_PATTERNS = [
    (re.compile(r"([?&](?:code|state)=)[^&\s\"]+"), r"\1[redacted]"),
    (re.compile(r"/dl/cvd_[A-Za-z0-9_\-]+"), "/dl/[redacted]"),
    (re.compile(r"cvt_[A-Za-z0-9_\-]{8,}"), "cvt_[redacted]"),
    (re.compile(r"cvd_[A-Za-z0-9_\-]{8,}"), "cvd_[redacted]"),
    (re.compile(r"cvq_[A-Za-z0-9_\-]{8,}"), "cvq_[redacted]"),  # consultation posts
    (re.compile(r"cvs_[A-Za-z0-9_\-]{8,}"), "cvs_[redacted]"),  # share links (/s/<secret>)
    (re.compile(r"cvi_[A-Za-z0-9_\-]{8,}"), "cvi_[redacted]"),  # collaboration invitations (/i/<secret>)
    (re.compile(r"cvr_[A-Za-z0-9_\-]{8,}"), "cvr_[redacted]"),  # signup invitations (/join/<secret>)
    (re.compile(r"cvp_[A-Za-z0-9_\-]{8,}"), "cvp_[redacted]"),  # project space invitations
    (re.compile(r"cvo_[A-Za-z0-9_\-]{8,}"), "cvo_[redacted]"),  # organization invitations
    (re.compile(r"cvx_[A-Za-z0-9_\-]{8,}"), "cvx_[redacted]"),  # shared-bot extension keys
    (re.compile(r"cvk_[A-Za-z0-9_\-]{8,}"), "cvk_[redacted]"),  # conversation ingest keys
    (re.compile(r"cvu_[A-Za-z0-9_\-]{8,}"), "cvu_[redacted]"),  # web session tokens
    (re.compile(r"cvl_[A-Za-z0-9_\-]{8,}"), "cvl_[redacted]"),  # work run lease tokens
    (re.compile(r"(?i)(authorization:\s*bearer\s+)\S+"), r"\1[redacted]"),
    (re.compile(r"(?i)(Signature|X-Amz-Signature|X-Amz-Credential|OSSAccessKeyId|x-oss-signature|x-oss-credential)=[^&\s\"]+"), r"\1=[redacted]"),
]


def redact(s: str) -> str:
    for pat, rep in _PATTERNS:
        s = pat.sub(rep, s)
    return s


class RedactFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # Uvicorn logs raw paths including query strings, capability suffixes and filenames.
        if record.name == "uvicorn.access" and isinstance(record.args, tuple) and len(record.args) == 5:
            _, method, _, version, status = record.args
            # Preserve AccessFormatter's five arguments. Use the correlation ID instead of client IP.
            record.args = (f"request_id={request_trace.request_id()}", request_trace.safe_method(method),
                           request_trace.route_template(), version, status)
        if isinstance(record.msg, str):
            record.msg = redact(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(redact(a) if isinstance(a, str) else a for a in record.args)
            elif isinstance(record.args, dict):
                record.args = {k: redact(v) if isinstance(v, str) else v for k, v in record.args.items()}
        return True


_filter = RedactFilter()


def install(level: str = "INFO") -> None:
    logging.basicConfig(level=level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    for name in ("", "uvicorn", "uvicorn.access", "uvicorn.error", "app"):
        lg = logging.getLogger(name)
        lg.addFilter(_filter)
        for h in lg.handlers:
            h.addFilter(_filter)
    for h in logging.getLogger().handlers:
        h.addFilter(_filter)
