"""User profile avatars (`core.user_avatars` + `core.users.avatar_rev`).

Uploaded images and synced Google profile pictures are decoded in-memory via Pillow,
stripped of EXIF metadata, center-cropped to a square, resized to 128x128, and stored
as compact WebP bytes (~4-12 KB) in `core.user_avatars` so:
  1. `SELECT * FROM core.users` on every authenticated request stays tiny;
  2. `pg_dump` backups and multi-container deployments retain avatars automatically;
  3. browsers never hotlink external CDNs (`googleusercontent.com`), preserving CSP
     (`img-src 'self'`) and preventing third-party IP/Referer tracking.
"""

from __future__ import annotations

import io
import logging
from urllib.parse import urlsplit

import requests
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import exists, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .. import clock
from ..db import control_session
from ..models import OrganizationMember, SpaceMember, User, UserAvatar
from .conversations import Invalid, NotFound

log = logging.getLogger(__name__)

MAX_AVATAR_UPLOAD_BYTES = 8 * 1024 * 1024  # 8 MiB raw input limit
MAX_REMOTE_AVATAR_BYTES = 2 * 1024 * 1024  # 2 MiB remote Google picture limit
MAX_SOURCE_PIXELS = 25_000_000
AVATAR_SIZE = 128
ALLOWED_GOOGLE_AVATAR_HOSTS = (".googleusercontent.com", ".ggpht.com")


def avatar_url_for(user_id: int | None, avatar_rev: int | None) -> str | None:
    if not user_id or not avatar_rev or avatar_rev <= 0:
        return None
    return f"/api/users/{user_id}/avatar?v={avatar_rev}"


def encode_avatar_webp(raw: bytes) -> bytes:
    """Validate, EXIF-transpose, square-crop, and encode raster image bytes as 128x128 WebP."""
    if not raw:
        raise Invalid("头像文件为空 / empty avatar file")
    if len(raw) > MAX_AVATAR_UPLOAD_BYTES:
        raise Invalid("头像文件过大（最大 8 MB）/ avatar image exceeds 8 MB")
    # Reject SVG/XML/HTML upfront even if disguised.
    head = raw[:256].lstrip().lower()
    if head.startswith((b"<svg", b"<?xml", b"<!doctype", b"<html")):
        raise Invalid("仅支持 PNG、JPEG、WebP 或 GIF 位图格式 / raster images only")

    try:
        with Image.open(io.BytesIO(raw), formats=["PNG", "JPEG", "WEBP", "GIF"]) as src:
            w, h = src.size
            if w < 1 or h < 1 or w * h > MAX_SOURCE_PIXELS:
                raise Invalid("图片尺寸超出限制 / image dimensions out of bounds")
            img = ImageOps.exif_transpose(src).convert("RGBA")
    except Image.DecompressionBombError as exc:
        raise Invalid("图片像素过大 / image dimensions too large") from exc
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise Invalid("无法解析该图片，请上传 PNG、JPEG 或 WebP 格式 / unsupported or corrupt image") from exc

    w, h = img.size
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    square = img.crop((left, top, left + side, top + side))
    if side != AVATAR_SIZE:
        square = square.resize((AVATAR_SIZE, AVATAR_SIZE), Image.Resampling.LANCZOS)

    out = io.BytesIO()
    square.save(out, format="WEBP", quality=84, method=4)
    return out.getvalue()


def set_user_avatar(user_id: int, raw: bytes, *, source: str = "custom") -> str:
    """Decode `raw`, store 128x128 WebP in `core.user_avatars`, bump `avatar_rev`, and return URL."""
    webp = encode_avatar_webp(raw)
    now = clock.now()
    with control_session() as db:
        u = db.get(User, user_id, with_for_update=True)
        if u is None or u.disabled_at is not None:
            raise NotFound("用户不存在 / user not found")
        if source == "google" and u.avatar_source in ("custom", "none"):
            raise Invalid("Avatar changed during import")
        u.avatar_rev = abs(int(u.avatar_rev or 0)) + 1
        u.avatar_source = source
        stmt = (
            pg_insert(UserAvatar)
            .values(user_id=user_id, mime_type="image/webp", data=webp, updated_at=now)
            .on_conflict_do_update(
                index_elements=[UserAvatar.user_id],
                set_={"mime_type": "image/webp", "data": webp, "updated_at": now},
            )
        )
        db.execute(stmt)
        rev = u.avatar_rev
    url = avatar_url_for(user_id, rev)
    assert url is not None
    return url


def delete_user_avatar(user_id: int) -> None:
    """Remove stored avatar and mark `avatar_source='none'` so auto-sync will not overwrite removal."""
    with control_session() as db:
        u = db.get(User, user_id, with_for_update=True)
        if u is None:
            raise NotFound("用户不存在 / user not found")
        u.avatar_rev = -abs(u.avatar_rev)  # retain the version across deletion
        u.avatar_source = "none"
        av = db.get(UserAvatar, user_id)
        if av is not None:
            db.delete(av)


def can_view_user_avatar(db: Session, caller_user_id: int, caller_role: str, target_user_id: int) -> bool:
    if caller_user_id == target_user_id or caller_role == "admin":
        return True
    s1 = SpaceMember.__table__.alias("s1")
    s2 = SpaceMember.__table__.alias("s2")
    shares_space = db.scalar(
        select(
            exists(
                select(1)
                .select_from(s1.join(s2, s1.c.space_id == s2.c.space_id))
                .where(s1.c.user_id == caller_user_id, s2.c.user_id == target_user_id)
            )
        )
    )
    if shares_space:
        return True
    o1 = OrganizationMember.__table__.alias("o1")
    o2 = OrganizationMember.__table__.alias("o2")
    return bool(
        db.scalar(
            select(
                exists(
                    select(1)
                    .select_from(o1.join(o2, o1.c.organization_id == o2.c.organization_id))
                    .where(o1.c.user_id == caller_user_id, o2.c.user_id == target_user_id)
                )
            )
        )
    )


def get_user_avatar_bytes(caller_user_id: int, caller_role: str, target_user_id: int) -> tuple[bytes, str, int]:
    with control_session() as db:
        if not can_view_user_avatar(db, caller_user_id, caller_role, target_user_id):
            raise NotFound("头像不存在 / avatar not found")
        u = db.get(User, target_user_id)
        if u is None or u.disabled_at is not None or not u.avatar_rev or u.avatar_rev <= 0:
            raise NotFound("头像不存在 / avatar not found")
        av = db.get(UserAvatar, target_user_id)
        if av is None or not av.data:
            raise NotFound("头像不存在 / avatar not found")
        return bytes(av.data), av.mime_type or "image/webp", int(u.avatar_rev)


def _is_allowed_google_avatar_url(url: str | None) -> bool:
    if not url:
        return False
    if chr(92) in url or any(ord(c) < 32 for c in url):
        return False
    try:
        parts = urlsplit(url.strip())
        if parts.username is not None or parts.port not in (None, 443):
            return False
    except ValueError:
        return False
    if parts.scheme != "https" or not parts.hostname:
        return False
    host = parts.hostname.lower()
    return any(host.endswith(suffix) for suffix in ALLOWED_GOOGLE_AVATAR_HOSTS)


def sync_google_picture_best_effort(user_id: int, picture_url: str | None, *, force: bool = False) -> str | None:
    """Fetch a Google profile image from allowlisted Google CDN hosts and store as 128x128 WebP.

    Never overwrites a user's custom uploaded avatar or explicit removal unless `force=True`.
    Network or image errors are logged at debug level and never fail authentication.
    """
    if not _is_allowed_google_avatar_url(picture_url):
        return None
    with control_session() as db:
        u = db.get(User, user_id)
        if u is None or u.disabled_at is not None:
            return None
        if not force and (u.avatar_source in ("custom", "none") or (u.avatar_rev and u.avatar_rev > 0)):
            return avatar_url_for(u.id, u.avatar_rev)

    try:
        assert picture_url is not None
        with requests.get(picture_url.strip(), stream=True, timeout=5, allow_redirects=False) as resp:
            if resp.status_code != 200:
                return None
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_content(chunk_size=16384):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_REMOTE_AVATAR_BYTES:
                    return None
                chunks.append(chunk)
        raw = b"".join(chunks)
        if not raw:
            return None
        return set_user_avatar(user_id, raw, source="google")
    except Exception:  # noqa: BLE001
        log.debug("google avatar sync skipped for user %s", user_id, exc_info=True)
        return None
