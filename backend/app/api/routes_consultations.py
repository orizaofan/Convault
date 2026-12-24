"""Owner-only consultations and a script-free guest page with a separate capability."""
from collections import OrderedDict
from datetime import UTC, timedelta, timezone
from html import escape
import hmac
import re
import secrets
from threading import Lock
from time import monotonic
from urllib.parse import parse_qs

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.orm import Session

from .. import clock, recipient_pages as pages
from ..db import DB
from ..security import sha256_hex
from ..security.auth import Principal, check_same_origin, require_space_owner
from ..services import attachments, consultations as svc
from ..services.conversations import NotFound
from ..services.recorder import IdempotencyConflict
from ..services.sharing import Gone
from .common import settings_of, store_of
from .routes_share import PUBLIC_HEADERS

router = APIRouter()
ROOT = "/api/conversations/{cid}/consultations"


class Publish(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question: str = Field(min_length=1, max_length=160)
    body: str = Field(default="", max_length=8000)
    message_ids: list[str] = Field(default_factory=list, max_length=50)
    image_ids: list[str] = Field(default_factory=list, max_length=4)
    hours: int = 24
    group: bool = False

    @field_validator("question", "body")
    @classmethod
    def plain(cls, value):
        if "\0" in value:
            raise ValueError("Invalid text")
        return value


class Comparison(BaseModel):
    model_config = ConfigDict(extra="forbid")
    numbers: list[int] = Field(min_length=1, max_length=svc.GROUP_LIMIT)
    executor_token_id: str = Field(min_length=1, max_length=40)
    client_message_id: str = Field(min_length=1, max_length=100)
    confirm_conversation: bool


@router.post(ROOT, status_code=201)
def publish(cid: str, body: Publish, request: Request, p: Principal = Depends(require_space_owner), db: Session = DB):
    return svc.publish(db, settings_of(request), store_of(request), p, cid, body)


@router.get(ROOT)
def inbox(cid: str, offset: int = Query(0, ge=0), p: Principal = Depends(require_space_owner), db: Session = DB):
    return svc.inbox(db, p, cid, offset)


@router.get(ROOT + "/{pid}")
def details(cid: str, pid: str, known_count: int | None = Query(None, ge=0, le=svc.GROUP_LIMIT),
            p: Principal = Depends(require_space_owner), db: Session = DB):
    result = svc.detail(db, svc.owned(db, p, cid, pid), known_count=known_count)
    return result if result is not None else Response(status_code=204)


@router.post(ROOT + "/{pid}/close")
@router.delete(ROOT + "/{pid}")
def close(cid: str, pid: str, request: Request, p: Principal = Depends(require_space_owner), db: Session = DB):
    post = svc.owned(db, p, cid, pid, writing=True)
    if request.method == "DELETE":
        post.revoked_at = post.revoked_at or clock.now()
    else:
        post.closed_at = post.closed_at or clock.now()
    return svc.detail(db, post)


@router.post(ROOT + "/{pid}/compare", status_code=201)
def compare(cid: str, pid: str, body: Comparison, request: Request,
            p: Principal = Depends(require_space_owner), db: Session = DB):
    try:
        return svc.compare(db, settings_of(request), p, cid, pid, body)
    except IdempotencyConflict as exc:
        raise HTTPException(409, str(exc)) from exc


# The database enforces the total quota under lock. This bounded per-process
# limiter also covers malformed submissions; shared networks can answer together.
_windows = OrderedDict()
_guard = Lock()


async def read_form(request: Request, key: str):
    check_same_origin(request)
    peer = (request.client.host if request.client else "", sha256_hex(key))
    now = monotonic()
    with _guard:
        start, n = _windows.pop(peer, (now, 0))
        if now - start >= 60:
            start, n = now, 0
        _windows[peer] = start, n + 1
        if len(_windows) > 4096:
            _windows.popitem(last=False)
    if n >= 60:
        raise HTTPException(429, "请稍后再试 / Please try later")
    if request.headers.get("content-type", "").split(";")[0] != "application/x-www-form-urlencoded":
        raise HTTPException(415, "Expected form")
    try:
        fields = parse_qs((await request.body()).decode(), max_num_fields=3, errors="strict")
    except ValueError as exc:
        raise HTTPException(400, "Invalid form") from exc
    return {k: v[0] for k, v in fields.items() if len(v) == 1}


_POST_STYLE = """<style>
body{max-width:620px;padding:0 clamp(17px,5.6vw,36px) 36px;color:#141416}
header,.send,.brand{display:flex;align-items:center;justify-content:space-between;gap:9px}
header{height:62px}.brand{font-size:17px;letter-spacing:-.04em}
.brand:before{content:"";width:25px;height:25px;background:url(/icon.svg) center/cover;border-radius:7px}
.switch{line-height:44px;padding-left:12px;color:#60616b;text-decoration:none}
h1{font-size:clamp(23px,6.4vw,28px);line-height:1.4;letter-spacing:-.03em;margin:13px 0 10px}
.muted{color:#62636e;font-size:13px}.text{line-height:1.8;margin-top:21px;color:#343439}
article{margin-bottom:24px}article img{display:block;max-width:100%;border-radius:14px;margin:20px auto}
.reply{border:1px solid #dadbe2;border-radius:18px;padding:14px 16px 12px;box-shadow:0 3px 12px #00000006}
.reply:focus-within{border-color:#82838b}
textarea{display:block;width:100%;font:inherit;color:inherit;border:0;outline:none;box-sizing:border-box;
padding:0;min-height:64px;resize:vertical;margin-bottom:6px}
button{background:#141416;color:white;font:600 14px system-ui;min-height:42px;border-radius:24px;
padding:0 19px;border:none;cursor:pointer}
textarea:placeholder-shown + .send button{background:#65656b}
#visibility{margin:12px 3px;font-size:13px;line-height:1.7}
[role=alert]{color:#ac2a27}
</style>"""


def _page(request, title, content="", status=200, *, article=False):
    lang, explicit = pages.guest_lang(request, "zh")
    heading = "" if article else f"<h1>{escape(title)}</h1>"
    response = pages.page(lang, title, _POST_STYLE + heading + content, explicit, request.url.path,
                          settings_of(request).secure_cookies, feedback=True)
    response.status_code = status
    response.headers["Content-Security-Policy"] = (
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; "
        "form-action 'self'; frame-ancestors 'none'")
    return response


def _form_tag(key, nonce):
    return hmac.digest(key.encode(), ("consultation:" + nonce).encode(), "sha256").hex()


def _render(request, key, post, full, error="", nonce=None):
    zh = pages.guest_lang(request, "zh")[0] == "zh"
    label = ("限收一份" if zh else "One response") if post.capacity == 1 else ("多人征询" if zh else "Group feedback")
    # Public pages do not run scripts. Always name the time zone instead of guessing the visitor's.
    deadline = (post.expires_at.astimezone(timezone(timedelta(hours=8))).strftime("%m-%d %H:%M 截止（北京时间）")
                if zh else "Closes " + pages.when(post.expires_at.astimezone(UTC).isoformat()))
    body = f"""<article><h1>{escape(post.question)}</h1>
<div class="muted">{label} · {deadline}</div>"""
    if post.body:
        body += f'<div class="text">{escape(post.body)}</div>'
    for i in range(len(post.image_ids)):
        body += f'<img src="{escape(request.url.path)}/images/{i}" alt="{"配图" if zh else "Image"} {i+1}">'
    body += "</article>"
    if full:
        body += "<p>本轮征询已结束。</p>" if zh else "<p>Feedback is closed.</p>"
    else:
        nonce = nonce or secrets.token_hex(16)
        if error:
            body += f'<p role="alert">{escape(error)}</p>'
        hint = ("只有发起人会收到你的建议。发起人可将它分享给会话成员和 AI，其他访客看不到。请勿填写敏感信息。" if zh else
                "Only the author receives your feedback. They may share it with conversation members and AI. "
                "Other visitors cannot see it. Avoid sensitive information.")
        body += f"""<form method="post">
<input type="hidden" name="nonce" value="{nonce}"><input type="hidden" name="tag" value="{_form_tag(key, nonce)}">
<div class="reply"><textarea id="opinion" name="body" maxlength="1200" required rows="2"
aria-label="{'你的建议' if zh else 'Your feedback'}" aria-describedby="visibility"
placeholder="{'写下你的建议…' if zh else 'Write a suggestion…'}"></textarea>
<div class="send"><span class="muted">{'无需登录' if zh else 'No sign-in'}</span>
<button type="submit">{'提交建议' if zh else 'Submit feedback'}</button></div></div>
<p id="visibility" class="muted">{hint}</p></form>"""
    return _page(request, "Convault · 征询意见" if zh else "Convault · Feedback", body, 400 if error else 200, article=True)


def _missing(request, err):
    zh = pages.guest_lang(request, "zh")[0] == "zh"
    return _page(request, "征询链接不可用" if zh else "Feedback link unavailable", status=410 if isinstance(err, Gone) else 404)


@router.get("/p/{key}", include_in_schema=False)
def guest(key: str, request: Request, db: Session = DB):
    try:
        post, _ = svc.public_post(db, key)
    except (NotFound, Gone) as err:
        return _missing(request, err)
    return _render(request, key, post, post.closed_at or svc.count(db, post) >= post.capacity)


@router.get("/p/{key}/images/{index}", include_in_schema=False)
def image(key: str, index: int, request: Request, db: Session = DB):
    try:
        post, images = svc.public_post(db, key)
    except (NotFound, Gone) as err:
        return _missing(request, err)
    if index < 0 or index >= len(post.image_ids):
        raise NotFound("Image unavailable")
    path = attachments.ensure_thumbnail(settings_of(request), store_of(request), images[post.image_ids[index]])
    if not path:
        raise NotFound("Image unavailable")
    return FileResponse(path, media_type="image/webp", headers=PUBLIC_HEADERS)


@router.post("/p/{key}", include_in_schema=False)
def submit(key: str, request: Request, form: dict = Depends(read_form), db: Session = DB):
    nonce, tag = form.get("nonce", ""), form.get("tag", "")
    if not re.fullmatch("[0-9a-f]{32}", nonce) or not hmac.compare_digest(tag.encode(), _form_tag(key, nonce).encode()):
        raise HTTPException(403, "Invalid form")
    try:
        post, _ = svc.public_post(db, key, writing=True)
    except (NotFound, Gone) as err:
        return _missing(request, err)
    zh = pages.guest_lang(request, "zh")[0] == "zh"
    text = form.get("body", "").strip()
    if not text or len(text) > 1200 or "\0" in text:
        return _render(request, key, post, False, "请填写 1 至 1200 字的意见" if zh else "Enter 1–1200 characters", nonce)
    result = svc.respond(db, post, nonce, text)
    if result == "ok":
        return _page(request, "已收到你的意见" if zh else "Feedback received",
                     "<p>感谢你提供参考，可以关闭此页。</p>" if zh else "<p>Thank you. You can close this page.</p>")
    if result == "conflict":
        return _page(request, "这份表单已提交" if zh else "This form has already been submitted", status=409)
    return _page(request, "本轮征询已结束" if zh else "Feedback is closed", status=409)
