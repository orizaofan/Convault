"""Frozen external posts. Only explicitly released quotations enter a work item."""
from datetime import timedelta

from sqlalchemy import func, select

from .. import clock
from ..db import get_current_tenant
from ..models import Attachment, Consultation as Post, ConsultationResponse as Reply, Conversation, Message
from ..security import random_routed_token, sha256_hex
from . import attachments, work
from .conversations import Invalid, NotFound, get_conversation, iso
from .project_links import link_issuer, valid_owner
from .sharing import DURATIONS_HOURS, Gone, MAX_ACTIVE_PER_CONVERSATION

PREFIX = "cvq_"
GROUP_LIMIT = 20


def _sources(db, post):
    if post.message_ids:
        found = db.scalar(select(func.count()).select_from(Message).where(
            Message.conversation_id == post.conversation_id, Message.id.in_(post.message_ids)))
        if found != len(post.message_ids):
            raise Gone()
    if not post.image_ids:
        return {}
    images = {a.id: a for a in db.scalars(select(Attachment).where(
        Attachment.id.in_(post.image_ids), Attachment.conversation_id == post.conversation_id,
        Attachment.message_id.in_(post.message_ids), Attachment.status == "bound"))}
    if len(images) != len(post.image_ids):
        raise Gone()
    return images


def publish(db, settings, store, p, cid, data):
    link_issuer(db)
    conv = get_conversation(db, cid, lock=True)
    if conv.archived_at or data.hours not in DURATIONS_HOURS:
        raise Invalid("会话已归档或有效期不正确 / Archived or invalid duration")
    active = db.scalar(select(func.count()).select_from(Post).where(
        Post.conversation_id == cid, Post.revoked_at.is_(None), Post.expires_at > clock.now()))
    if active >= MAX_ACTIVE_PER_CONVERSATION:
        raise Invalid("请先撤销不用的征询链接 / Revoke unused posts first")
    raw = random_routed_token(db, PREFIX)
    post = Post(conversation_id=cid, issuer_user_id=p.user_id, question=data.question, body=data.body,
                message_ids=list(dict.fromkeys(data.message_ids)), image_ids=list(dict.fromkeys(data.image_ids)),
                capacity=GROUP_LIMIT if data.group else 1, token_hash=sha256_hex(raw),
                expires_at=clock.now() + timedelta(hours=data.hours))
    try:
        for a in _sources(db, post).values():
            if attachments.ensure_thumbnail(settings, store, a) is None:
                raise Invalid("图片预览不可用 / Image preview unavailable")
    except Gone as e:
        raise Invalid("材料不可用，请重新选择 / Source unavailable") from e
    db.add(post)
    db.flush()
    return {**summary(post, 0), "url": f"{settings.public_base_url}/p/{raw}"}


def public_post(db, key, *, writing=False):
    ctx = get_current_tenant()
    if not ctx or not key.startswith(PREFIX) or len(key) > 100:
        raise NotFound("Unknown post")
    stmt = select(Post).where(Post.token_hash == sha256_hex(key))
    post = db.scalar(stmt.with_for_update() if writing else stmt)
    if not post:
        raise NotFound("Unknown post")
    if post.revoked_at or post.expires_at <= clock.now():
        raise Gone()
    if ctx.is_space and not valid_owner(db, ctx.space_id, post.issuer_user_id, post.created_at):
        raise Gone()
    conv = db.get(Conversation, post.conversation_id)
    if not conv or conv.deleted_at:
        raise Gone()
    return post, _sources(db, post)


def count(db, post):
    return db.scalar(select(func.count()).select_from(Reply).where(Reply.post_id == post.id))


def respond(db, post, nonce, text):
    # Caller holds the post row lock. Replaying a committed form never uses a second seat.
    receipt = sha256_hex(nonce)
    previous = db.scalar(select(Reply).where(Reply.post_id == post.id, Reply.receipt == receipt))
    if previous:
        return "ok" if previous.body == text else "conflict"
    number = count(db, post) + 1
    if post.closed_at or number > post.capacity:
        return "closed"
    db.add(Reply(post_id=post.id, number=number, body=text, receipt=receipt))
    return "ok"


def summary(post, n):
    state = ("revoked" if post.revoked_at else "expired" if post.expires_at <= clock.now() else
             "closed" if post.closed_at else "full" if n >= post.capacity else "open")
    return dict(id=post.id, question=post.question, capacity=post.capacity, state=state,
                created_at=iso(post.created_at), expires_at=iso(post.expires_at), count=n)


def inbox(db, p, cid, offset):
    get_conversation(db, cid)
    counts = select(func.count()).select_from(Reply).where(Reply.post_id == Post.id).scalar_subquery()
    rows = db.execute(select(Post, counts).where(
        Post.conversation_id == cid, Post.issuer_user_id == p.user_id
    ).order_by(Post.created_at.desc(), Post.id.desc()).offset(offset).limit(21)).all()
    return {"items": [summary(post, n) for post, n in rows[:20]], "more": len(rows) > 20}


def owned(db, p, cid, pid, *, writing=False):
    if writing:
        link_issuer(db)
    get_conversation(db, cid)
    stmt = select(Post).where(Post.id == pid, Post.conversation_id == cid, Post.issuer_user_id == p.user_id)
    post = db.scalar(stmt.with_for_update() if writing else stmt)
    if not post:
        raise NotFound("Unknown post")
    return post


def detail(db, post, *, known_count=None):
    try:
        _sources(db, post)
    except Gone:
        return {**summary(post, count(db, post)), "state": "removed", "body": "", "image_ids": [], "responses": []}
    # Posts are frozen and replies append-only. Avoid re-sending private text on idle polls.
    if known_count is not None and summary(post, known_count)["state"] == "open" and count(db, post) == known_count:
        return None
    rows = db.scalars(select(Reply).where(Reply.post_id == post.id).order_by(Reply.number)).all()
    result = summary(post, len(rows))
    return {**result, "body": post.body, "image_ids": post.image_ids,
            "responses": [dict(number=r.number, body=r.body, created_at=iso(r.created_at)) for r in rows]}


def compare(db, settings, p, cid, pid, data):
    link_issuer(db)
    post = owned(db, p, cid, pid)
    item = detail(db, post)
    numbers = set(data.numbers)
    opinions = [{"number": r["number"], "text": r["body"]} for r in item["responses"] if r["number"] in numbers]
    if len(opinions) != len(numbers) or not data.confirm_conversation:
        raise Invalid("请确认所选意见和可见范围 / Confirm selection and audience")
    if not any(t["token_id"] == data.executor_token_id and t["has_access"] and t["assignable_by_you"]
               for t in work.list_executors(db, p, cid)["executors"]):
        raise Invalid("请选择已获本会话授权的 AI / Select an authorized executor")
    reference = dict(post_id=pid, issued_at=item["created_at"], question=post.question, body=post.body,
                     image_count=len(post.image_ids), opinions=opinions)
    labels = "、".join(f"#{r['number']}" for r in opinions)
    single = len(opinions) == 1
    return work.create(
        settings, p, conversation_id=cid, title=f"{'分析意见' if single else '对照意见'} · {post.question[:100]}",
        objective="提炼原意、前提和待核实事项，供发起人决定。" if single else "列出观点、依据和分歧，供发起人决定。",
        instructions=(f"请简短整理外部意见 {labels} 的原意，保留前提和限定，只列必要的待核实事项。"
                      "不要推测动机或替我做决定。" if single else
                      f"请简短对照外部意见 {labels}，保留各自的依据和前提，指出实际分歧和待核实事项，先不做决定。"),
        consultation=reference, executor=data.executor_token_id, grant_access=False,
        client_message_id=data.client_message_id, session=db,
    )
