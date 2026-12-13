"""One-use numeric login challenges, scoped to an existing (address, username) bucket."""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import secrets
from datetime import timedelta

from PIL import Image, ImageDraw, ImageFont
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..models import LoginThrottleEntry


def _digits() -> str:
    return f"{secrets.randbelow(100_000):05d}"


def _render(code: str) -> str:
    rng = secrets.SystemRandom()
    image = Image.new("RGB", (250, 88), "#eef3f9")
    draw = ImageDraw.Draw(image)
    for _ in range(4):
        draw.line([(x, rng.randrange(88)) for x in range(0, 261, 65)], "#b8cce0", 3)
    font = ImageFont.load_default(size=54)
    for i, digit in enumerate(code):
        glyph = Image.new("RGBA", (60, 76))
        ImageDraw.Draw(glyph).text((30, 38), digit, font=font, anchor="mm",
                                   fill=rng.choice(("#243554", "#125769", "#344b85")))
        glyph = glyph.rotate(rng.randint(-14, 14), Image.Resampling.BICUBIC)
        image.paste(glyph, (46 * i + 3, rng.randrange(12)), glyph)
    out = io.BytesIO()
    image.save(out, format="PNG")
    return base64.b64encode(out.getvalue()).decode("ascii")


def check_or_issue(db: Session, settings: Settings, keys: list[str], nonce: str = "",
                   answer: str = "") -> dict[str, str] | None:
    """Commit this transaction before checking a password or returning a challenge.
    A bad or expired answer rotates the image. No challenge state is created for fresh logins.
    """
    threshold = settings.login_captcha_after_failures
    if not threshold or not keys[-1].startswith("ip_user:"):
        return None
    entry = db.get(LoginThrottleEntry, keys[-1], with_for_update=True)
    now = clock.now()
    if (not entry or entry.failures < threshold or
            now - entry.window_start > timedelta(seconds=settings.login_failure_window_seconds)):
        return None
    if (entry.captcha_until and entry.captcha_until > now and entry.captcha_digest and
            len(nonce) == 32 and len(answer) == 5 and
            hmac.compare_digest(entry.captcha_digest, _digest(nonce, answer))):
        entry.captcha_digest = entry.captcha_until = None
        return None
    nonce = secrets.token_hex(16)
    code = _digits()
    entry.captcha_digest = _digest(nonce, code)
    entry.captcha_until = now + timedelta(minutes=2)
    return {"id": nonce, "png": _render(code)}


def _digest(nonce: str, code: str) -> str:
    return hashlib.sha256(f"{nonce}:{code}".encode()).hexdigest()
