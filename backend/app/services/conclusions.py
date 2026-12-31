"""Read-only lookup of a particular synthesis and the messages used in that round."""
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.orm import aliased, load_only

from ..models import Attachment, Message, WorkItem, WorkRun
from .conversations import NotFound


def _changed_sources(db, items):
    """Check revision counters and attachment membership for a page together, without loading bodies."""
    sources = {w.id: w.collaboration['review_sources'] for w in items if w.collaboration.get('review_sources')}
    ids = {r['id'] for rows in sources.values() for r in rows.values()}
    if not ids:
        return set()
    count = (select(func.count()).select_from(Attachment).where(
        Attachment.message_id == Message.id, Attachment.status == 'bound').correlate(Message).scalar_subquery())
    messages = {mid: (cid, rev, n) for mid, cid, rev, n in db.execute(select(
        Message.id, Message.conversation_id, Message.text_revision, count).where(Message.id.in_(ids)))}
    files = {mid for mid in ids if mid.startswith('att_')}
    bound = set(db.scalars(select(Attachment.id).where(
        Attachment.id.in_(files), Attachment.status == 'bound'))) if files else set()
    bids = {r['branch_id'] for rows in sources.values() for r in rows.values() if r.get('branch_id')}
    results = dict(db.execute(select(WorkItem.id, WorkItem.latest_result_message_id).where(
        WorkItem.id.in_(bids), WorkItem.status == 'completed')).all()) if bids else {}
    from .work_links import pending_sources
    for branch_id in pending_sources(db, bids):
        results.pop(branch_id, None)
    changed = set()
    for w in items:
        for row in sources.get(w.id, {}).values():
            mid = row['id']
            if row['kind'] == 'file':
                stale = mid not in bound
            else:
                stale = (messages.get(mid) != (w.conversation_id, row['revision'], row['files']) or
                         (row.get('branch_id') and results.get(row['branch_id']) != mid))
            if stale:
                changed.add(w.id)
                break
    return changed


def _latest_completed(db, ids):
    # A failed retry also sets latest_result_message_id. Only a successful
    # delivery still present in the conversation can supersede an adoption.
    if not ids:
        return {}
    rows = (select(WorkRun.work_item_id, Message.id)
            .join(Message, (Message.id == WorkRun.result_message_id) &
                  (Message.work_item_id == WorkRun.work_item_id))
            .where(WorkRun.work_item_id.in_(ids), WorkRun.status == 'completed')
            .ext(distinct_on(WorkRun.work_item_id))
            .order_by(WorkRun.work_item_id, Message.seq.desc()))
    return dict(db.execute(rows).all())


def annotate(db, hits):
    """Annotate visible hits in place and return links to newer completed summaries."""
    mids = [h['message_id'] for h in hits if h['type'] == 'message']
    if not mids:
        return {}
    from .work import INPUT_KINDS
    extra = aliased(Message)
    added = select(extra.id).where(extra.work_item_id == WorkItem.id,
        extra.seq > WorkRun.inputs_through_seq, extra.work['kind'].astext.in_(INPUT_KINDS)).exists()
    rows = db.execute(select(Message.id, WorkItem, added)
        .options(load_only(WorkItem.conversation_id, WorkItem.title, WorkItem.latest_result_message_id,
                           WorkItem.collaboration, WorkItem.status))
        .join(WorkItem, (Message.work_item_id == WorkItem.id) & (Message.conversation_id == WorkItem.conversation_id))
        .join(WorkRun, (WorkRun.id == Message.work['run_id'].astext) &
              (WorkRun.work_item_id == WorkItem.id) & (WorkRun.result_message_id == Message.id))
        .where(Message.id.in_(mids), Message.work['kind'].astext == 'result', WorkRun.status == 'completed',
               WorkItem.collaboration['branch_ids'][0].astext.is_not(None)))
    by_id = {mid: (item, additions) for mid, item, additions in rows}
    latest = [w for mid, (w, _) in by_id.items() if w.latest_result_message_id == mid]
    changed = _changed_sources(db, latest)
    completed = _latest_completed(db, {w.id for mid, (w, _) in by_id.items() if w.latest_result_message_id != mid})
    newer = {}
    for hit in hits:
        if hit['type'] != 'message' or hit['message_id'] not in by_id:
            continue
        mid = hit['message_id']
        w, additions = by_id[mid]
        if w.conversation_id != hit['conversation_id']:
            continue
        cfg = w.collaboration
        records = cfg.get('confirmations', [])
        accepted = next((c for c in reversed(records) if c['result_message_id'] == mid), None)
        if mid != w.latest_result_message_id:
            if completed.get(w.id) and completed[w.id] != mid:
                newer[mid] = completed[w.id]
                state = 'previous' if accepted else 'draft'
            else:
                state = 'changed'
        elif additions or w.id in changed or w.status != 'completed':
            state = 'changed'
        elif accepted:
            if accepted['user_id'] != cfg['reviewer_user_id'] or accepted['evidence'] != cfg.get('result_evidence'):
                state = 'changed'
            else:
                state = 'adopted' if cfg.get('review_sources') else 'recorded'
        else:
            state = 'revision' if records else 'draft'
        hit['conclusion'] = dict(state=state, title=w.title, **(
            {'by': accepted['name'], 'at': accepted['at']} if accepted else {}))
    return newer


def details(db, p, mid):
    from . import collaboration, work

    message = db.get(Message, mid)
    if not message or not message.work_item_id or (message.work or {}).get('kind') != 'result':
        raise NotFound('Conclusion unavailable')
    item = work._readable_item(db, p, message.work_item_id)
    run = db.scalar(select(WorkRun).where(WorkRun.work_item_id == item.id,
        WorkRun.result_message_id == mid, WorkRun.status == 'completed'))
    cid = item.conversation_id
    if not item.collaboration or item.collaboration.get('planning') or message.conversation_id != cid or not run:
        raise NotFound('Conclusion unavailable')
    hit = dict(type='message', message_id=mid, conversation_id=cid)
    newer = annotate(db, [hit])
    info = hit.get('conclusion')
    if not info:
        raise NotFound('Conclusion unavailable')
    if item.latest_result_message_id == mid:
        # Reuse the actual approval rules on open, including legacy results without snapshots.
        view = collaboration.describe(db, item, p)
        if view['state'] == 'confirmed':
            info['state'] = 'adopted'
        elif view['basis_changed'] or info.get('at'):
            info['state'] = 'changed'

    # Use recorded dependencies, never today's branch list. A later question or
    # replacement delivery must not silently become a source of an earlier decision.
    basis = {d['source_work_item_id']: d.get('source_result_id') or d.get('current_result_id')
             for d in run.dependency_basis or []}
    deliveries = {m.id: m for m in db.execute(select(Message.id, Message.seq, Message.work_item_id, WorkRun.inputs_through_seq)
        .join(WorkRun, (WorkRun.id == Message.work['run_id'].astext) & (WorkRun.result_message_id == Message.id)).where(
        Message.conversation_id == cid, Message.id.in_(list(basis.values())), Message.seq < message.seq))}
    cutoffs = {item.id: (message.seq, run.inputs_through_seq)}
    refs = {}
    for wid, rid in basis.items():
        branch = deliveries.get(rid)
        if branch and branch.work_item_id == wid:
            cutoffs[wid] = (branch.seq, branch.inputs_through_seq)
            refs[rid] = 'branch'
    records = db.execute(select(Message.id, Message.seq, Message.work_item_id, Message.work).where(
        Message.conversation_id == cid, Message.work_item_id.in_(cutoffs), Message.seq < message.seq,
        Message.work['kind'].astext.in_((*work.INPUT_KINDS, 'question'))).order_by(Message.seq))
    for source_id, seq, wid, tag in records:
        result_seq, inputs_through = cutoffs[wid]
        if seq >= result_seq or (tag['kind'] != 'question' and seq > inputs_through):
            continue
        if tag['kind'] in ('question', 'answer', 'follow_up', 'decision'):
            refs[source_id] = tag['kind']
        for ref in tag.get('refs', []):
            refs.setdefault(ref['id'], 'material')
    files = [key for key in refs if key.startswith('att_')]
    if files:
        for parent in db.scalars(select(Attachment.message_id).where(
                Attachment.id.in_(files), Attachment.conversation_id == cid, Attachment.status == 'bound')):
            refs.setdefault(parent, 'material')
    if mid in newer:
        refs[newer[mid]] = 'latest'
    links = []
    if refs:
        has_file = select(Attachment.id).where(Attachment.message_id == Message.id, Attachment.status == 'bound').exists()
        board_link = Message.provider_metadata['board_snapshot']['version'].astext.is_not(None) & has_file
        for key, seq, text, board in db.execute(select(Message.id, Message.seq, func.left(Message.text, 90), board_link).where(
                Message.conversation_id == cid, Message.id.in_(refs)).order_by(Message.seq)):
            links.append(dict(seq=seq, kind='board' if board else refs[key], text=text))
    return dict(message_id=mid, conversation_id=cid, conclusion=info, links=links)
