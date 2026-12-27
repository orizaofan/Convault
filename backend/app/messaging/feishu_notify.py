"""Opt-in private notices. Queue IDs, never source text or credentials."""
from __future__ import annotations

import hashlib
import json
import threading
import time

import requests
from sqlalchemy import select

from ..db import get_current_tenant, control_session, session_scope
from ..jobs import enqueue
from ..models import ImConnection, User, SpaceMember, Space, Conversation, WorkItem
from ..services.conversations import Invalid, NotFound
from ..services.webhooks import _encrypt_secret, _decrypt_secret
from ..services.recorder import web_url

JOB_KIND = 'feishu_private_notice'
LABELS = {'receipt': '飞书文本已保存到 Convault 收件箱。', 'question': '协作任务有一个问题等待你回答。',
          'failed': '协作任务执行失败，请重试或调整范围。',
          'stalled': '协作任务停止响应，请唤醒、换执行者或跳过。',
          'question_expired': '协作提问超时未答，任务已自动取消，请补充回答后继续。',
          'review': '协作汇总已交付，等待你确认成果。', 'confirmed': '协作成果已确认采用。'}

_token_lock = threading.Lock()
_token_cache: dict[tuple[str, str], tuple[str, float]] = {}


def notify_context(iid: str) -> str:
    # This value is part of the persisted notification format, including backups.
    return "feishu-send:" + iid


def configure(db, settings, uid, iid, enabled, app_secret=None):
    c = db.get(ImConnection, iid, with_for_update=True)
    if not c or c.target_user_id != uid or c.provider != 'feishu' or not c.config.get('private_box'):
        raise NotFound('connection not found')
    cfg = dict(c.config)
    if app_secret:
        cfg['notify_box'] = _encrypt_secret(settings, notify_context(iid), app_secret)
    if enabled and (not cfg.get('notify_box') or not cfg.get('paired')):
        raise Invalid('请先绑定飞书账号并填写 App Secret / pair your account and provide App Secret first')
    cfg['notify_enabled'] = enabled
    # Changing this generation also invalidates previously queued notifications.
    cfg['notify_generation'] = time.time_ns()
    c.config = cfg


def queue(db, uid, kind, cid, event_id, wid=None):
    if not uid or kind not in LABELS:
        return
    ctx = get_current_tenant()
    for c in db.scalars(select(ImConnection).where(ImConnection.provider == 'feishu',
            ImConnection.target_user_id == uid, ImConnection.enabled.is_(True))):
        cfg = c.config
        if not cfg.get('notify_enabled') or not cfg.get('paired') or not cfg.get('notify_box'):
            continue
        # Same event in a transaction is enqueued only at the original write, not on replay.
        enqueue(db, JOB_KIND, dict(connection_id=c.id, user_id=uid, kind=kind, conversation_id=cid,
            work_item_id=wid, space_id=ctx.space_id if ctx else None, identity=cfg['paired'], since=cfg['since'],
            generation=cfg.get('notify_generation'), expires=time.time()+3300,
            uuid=hashlib.sha256(f'{c.id}:{kind}:{event_id}'.encode()).hexdigest()[:32]))


def work_notice(db, w, kind, event_id):
    from ..services.collaboration import _summary
    final = _summary(db, w)
    if final is None:
        return
    ctx = get_current_tenant()
    uid = final.collaboration['reviewer_user_id'] if kind == 'review' else ((final.created_by or {}).get('user_id') or (ctx.user_id if ctx and not ctx.is_space else None))
    queue(db, uid, kind, w.conversation_id, event_id, w.id)


def _post(path, body, token=None):
    try:
        r = requests.post('https://open.feishu.cn/open-apis/' + path, json=body,
            headers={'Authorization': 'Bearer '+token} if token else {}, timeout=(5, 10), allow_redirects=False)
        data = r.json() if r.status_code == 200 else {}
        if r.status_code != 200 or data.get('code') != 0:
            raise RuntimeError('Feishu request rejected')
        return data
    except (requests.RequestException, ValueError):
        # Provider bodies and exception strings can contain secrets; never persist them in job errors.
        raise RuntimeError('Feishu request failed') from None


def _get_tenant_token(app_id: str, secret: str) -> str:
    cache_key = (app_id, hashlib.sha256(secret.encode()).hexdigest())
    now = time.monotonic()
    with _token_lock:
        cached = _token_cache.get(cache_key)
        if cached and cached[1] > now:
            return cached[0]
    res = _post('auth/v3/tenant_access_token/internal', {'app_id': app_id, 'app_secret': secret})
    token = res.get('tenant_access_token')
    if not isinstance(token, str) or not token:
        raise RuntimeError('Feishu access token unavailable')
    expire = res.get('expire')
    if isinstance(expire, int) and expire > 180:
        with _token_lock:
            _token_cache[cache_key] = (token, time.monotonic() + min(expire - 120, 7000))
    return token


def _evict_tenant_token(app_id: str, secret: str) -> None:
    cache_key = (app_id, hashlib.sha256(secret.encode()).hexdigest())
    with _token_lock:
        _token_cache.pop(cache_key, None)


def _delivery_snapshot(settings, payload):
    if time.time() >= payload['expires']:
        return  # API UUID deduplication lasts one hour; don't deliver older retries.
    uid, iid = payload['user_id'], payload['connection_id']
    with session_scope() as db:
        ctx = get_current_tenant()
        if not ctx or ctx.space_id != payload.get('space_id') or (not ctx.is_space and ctx.user_id != uid):
            return
        conv = db.get(Conversation, payload['conversation_id'])
        if not conv or conv.deleted_at or conv.archived_at:
            return
        w = db.get(WorkItem, payload['work_item_id']) if payload.get('work_item_id') else None
        if payload.get('work_item_id') and (not w or w.conversation_id != conv.id):
            return
        if payload['kind'] == 'question' and w.status != 'waiting_for_user':
            return
        if payload['kind'] == 'failed' and w.status != 'failed':
            return
        if payload['kind'] in ('stalled', 'question_expired'):
            from ..services.stuck import current
            if not w or not current(w, payload['kind']):
                return
        if payload['kind'] in ('review', 'confirmed'):
            from ..services.collaboration import describe
            view = describe(db, w)
            if not view or view['state'] != ('pending_confirmation' if payload['kind'] == 'review' else 'confirmed') or (payload['kind'] == 'review' and view['reviewer_user_id'] != uid):
                return
        url = web_url(settings, conv.id) + ('/w/' + w.id if w else '')

    # Read-only snapshot check before releasing the DB connection for outbound HTTP.
    with control_session() as db:
        c = db.get(ImConnection, iid)
        user = db.get(User, uid)
        if not c or not c.enabled or c.target_user_id != uid or not user or user.disabled_at or user.status != 'active':
            return
        cfg = c.config
        if (not cfg.get('notify_enabled') or cfg.get('paired') != payload['identity']
                or cfg.get('since') != payload['since'] or cfg.get('notify_generation') != payload.get('generation')):
            return
        if payload.get('space_id'):
            space = db.get(Space, payload['space_id'])
            if not space or space.status != 'active' or space.archived_at or not db.get(SpaceMember, (space.id, uid)):
                return
        app_id = c.external_account_id
        notify_box = cfg['notify_box']
        receive_open_id = cfg['paired'][1]
        expected_gen = cfg.get('notify_generation')

    return url, app_id, notify_box, receive_open_id, expected_gen


def deliver(settings, payload):
    snapshot = _delivery_snapshot(settings, payload)
    if snapshot is None:
        return
    url, app_id, notify_box, receive_open_id, expected_gen = snapshot
    iid = payload['connection_id']
    secret = _decrypt_secret(settings, notify_context(iid), notify_box)
    token = _get_tenant_token(app_id, secret)
    # Token acquisition can block while the user revokes access or the work changes.
    # Recheck immediately before dispatch, without retaining a transaction across HTTP.
    if _delivery_snapshot(settings, payload) != snapshot:
        return
    msg_body = dict(
        receive_id=receive_open_id,
        msg_type='text',
        content=json.dumps({'text': LABELS[payload['kind']] + '\n' + url}, ensure_ascii=False),
        uuid=payload['uuid'],
    )
    try:
        _post('im/v1/messages?receive_id_type=open_id', msg_body, token)
    except RuntimeError:
        _evict_tenant_token(app_id, secret)
        raise

    # Short transaction after HTTP completes; never overwrite a concurrent unbind/toggle.
    with control_session() as db:
        c = db.get(ImConnection, iid, with_for_update=True)
        if c and c.config.get('notify_generation') == expected_gen and c.config.get('paired') == payload['identity']:
            c.config = {**c.config, 'notify_last_sent_at': time.time()}
