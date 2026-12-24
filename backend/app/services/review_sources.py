"""Bounded evidence for the latest synthesis. Never return text for removed sources."""
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from ..models import Attachment, Message, WorkItem
from . import work_links


def excerpt(text):
    return text[:240] + ('…' if len(text) > 240 else '')


def message_row(m, kind, branch_id=None):
    # Forward transcripts can be redacted later when their original is deleted.
    return dict(kind=kind, id=m.id, seq=m.seq, branch_id=branch_id, revision=m.text_revision,
                text=None if m.forward else excerpt(m.text), digest=work_links.fingerprint(m), files=len(m.attachments))


def load(db, item, dependencies=None):
    """Batch the sources once for the existing evidence digest and optional display snapshot."""
    from .work import INPUT_KINDS

    inputs = list(db.scalars(select(Message).options(selectinload(Message.attachments)).where(
        Message.work_item_id == item.id, Message.work['kind'].astext.in_(INPUT_KINDS)).order_by(Message.seq)))
    refs = sorted({ref['id'] for m in inputs for ref in (m.work or {}).get('refs', [])})
    deps = {d['source_work_item_id']: d['current_result_id'] for d in dependencies or []}
    file_ids = {key for key in refs if key.startswith('att_')}
    ids = (set(refs) - file_ids) | {mid for mid in deps.values() if mid}
    messages = {m.id: m for m in db.scalars(select(Message).options(selectinload(Message.attachments))
                .where(Message.conversation_id == item.conversation_id, Message.id.in_(ids)))} if ids else {}
    files = {a.id: a for a in db.scalars(select(Attachment).where(
        Attachment.conversation_id == item.conversation_id, Attachment.id.in_(file_ids)))} if file_ids else {}

    # Preserve ordering and the original digest format for pre-existing confirmations.
    materials = []
    rows = {}
    for mid in refs:
        if mid in file_ids:
            a = files.get(mid)
            materials.append([mid, [a.sha256, a.status] if a else None])
            if dependencies is not None and a and a.status == 'bound':
                rows[mid] = dict(kind='file', id=mid, digest=a.sha256)
        else:
            m = messages.get(mid)
            materials.append([mid, work_links.fingerprint(m)])
            if dependencies is not None and m:
                rows[mid] = message_row(m, 'material')
    if dependencies is not None:
        # Key by branch so a later delivery is compared to the original one.
        rows.update({bid: message_row(messages[mid], 'branch', bid) for bid, mid in deps.items() if mid in messages})
        rows.update({m.id: message_row(m, 'input') for m in inputs})
    return inputs, materials, rows


def begin(db, item, run):
    _, _, rows = load(db, item, run.dependency_basis)
    item.collaboration = {**item.collaboration, 'claim_sources': rows}


def delivered(db, item, result):
    from .collaboration import evidence
    cfg = dict(item.collaboration)
    rows = cfg.pop('claim_sources', {})
    rows[result.id] = message_row(result, 'summary')
    item.collaboration = {**cfg, 'review_sources': rows, 'result_evidence': evidence(db, item)[0]}


def changes(before, now):
    changed = []
    for key, old in before.items():
        new = now.get(key)
        if new and old['id'] == new['id'] and old['digest'] == new['digest']:
            continue
        entry = dict(kind=old['kind'], branch_id=old.get('branch_id'), removed=not new)
        if new:
            entry.update(seq=new.get('seq'), previous_seq=old.get('seq'),
                         previous_revision=old.get('revision'), revision=new.get('revision'),
                         files_changed=new.get('files') != old.get('files'))
            if old['id'] == new['id'] and new.get('text') != old.get('text'):
                entry.update(before=old.get('text'), after=new.get('text'))
        changed.append(entry)
    return changed


def forget_message(db, message):
    """Drop copied text, retaining the fingerprint so a missing source still invalidates approval."""
    # Work writes lock the task before the conversation. Include pending summaries so
    # a simultaneous claim cannot put the old excerpt back after deletion.
    items = db.scalars(select(WorkItem).where(
        WorkItem.conversation_id == message.conversation_id,
        WorkItem.collaboration['branch_ids'].is_not(None)
    ).order_by(WorkItem.id).with_for_update())
    for item in items:
        cfg = item.collaboration
        for field in ('claim_sources', 'review_sources'):
            rows = cfg.get(field, {})
            for key in (message.id, message.work_item_id):
                row = rows.get(key)
                if row and row['id'] == message.id and row.get('text') is not None:
                    rows = {**rows, key: {**row, 'text': None}}
                    cfg = {**cfg, field: rows}
        if cfg is not item.collaboration:
            item.collaboration = cfg
