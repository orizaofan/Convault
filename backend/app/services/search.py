"""Search over stored text and metadata, shared by the web API (/api/search) and MCP (search_content).

Matching (documented in docs/search.md):
  * The query is split into terms at whitespace; "double-quoted" (or “Chinese-quoted”) text is one
    term including its spaces. Every term must occur in the same field (AND), as a substring.
  * Case-insensitive (PostgreSQL ILIKE / lower() under the database's UTF-8 locale); no stemming,
    no word segmentation. So "合同" matches "采购合同草案" and "convault" matches "Convault发布".
    % _ and \\ in the query are ordinary characters.
  * Folding (2026-11-11): stored text and the query are folded character by character with the same
    table (fold_table.py; SQL cv_fold(), migration 0021): full-width -> half-width, Traditional ->
    Simplified. "ＡＢＣ123", "ABC１２３" and "abc123" all match each other, as do "資料庫" and "资料库",
    also when mixed. Matching runs on the folded copies; excerpts come from the original text at the
    same positions (the fold is one character to one character), highlighting the stored characters.
  * Fields: conversation titles ("conversation"), descriptions ("description"), message text
    ("message"), original attachment filenames ("attachment") and, for files the user indexed,
    their extracted text / OCR ("content", services/content_index.py). A "content" result is one
    file: every term must occur in the same chunk (a PDF page, an image, or a ~2,000-character
    segment of a text/DOCX file); the excerpt comes from the first matching chunk.
  * Newest first by the result's timestamp, which is also what the date filter uses:
      conversation -> conversation created_at        description -> description_updated_at (else created_at)
      message      -> message created_at (stored)    attachment, content -> created_at of the message it was sent with

Authorization is part of every query: deleted conversations, unsent or deleted attachments and
conversations outside the caller's scope are excluded in SQL before anything is ranked, excerpted
or counted. A cursor only records the position after the last returned result plus a digest of the
query; it carries no authority, and every page is evaluated against the caller's current access.
"""

from __future__ import annotations

import base64
import hashlib
from time import monotonic
import json
import re
from collections.abc import Collection
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from typing import Any

from sqlalchemy import and_, func, literal, or_, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from .project_links import conversation_url
from ..models import Attachment, AttachmentContent, AttachmentTextChunk, Conversation, Message, WorkItem
from .conversations import INLINE_IMAGE_MIMES, Invalid, iso, text_by_type
from .fold_table import FROM, TO

TYPES = ("conversation", "description", "message", "attachment", "content")
RANK = {t: i for i, t in enumerate(TYPES)}  # tie-break between types with equal timestamps
MAX_QUERY_CHARS = 200
MAX_TERMS = 8
DEFAULT_LIMIT = 20
MAX_LIMIT = 50
EXCERPT_CHARS = 160
EXCERPT_LEAD = 50  # characters shown before the first match
MAX_FILENAME_CHARS = 300
STATEMENT_TIMEOUT_MS = 5000

_TERM_RE = re.compile(r'"([^"]*)"|“([^”]*)”|(\S+)')


class SearchTimeout(Invalid):
    pass


CONTENT_TIMEOUT = ("文件内容搜索超时，未包含文件内容结果：请使用 3 个字以上的关键词或缩小范围 / "
                   "file-content search timed out and is not included; use a term of 3+ characters or narrow the scope")


def _timed_out(e: OperationalError) -> bool:
    return "statement timeout" in str(e).lower() or "canceling statement" in str(e).lower()


def parse_terms(query: str | None) -> list[str]:
    q = (query or "").strip()
    if not q:
        raise Invalid("请输入搜索内容 / query must not be empty")
    if len(q) > MAX_QUERY_CHARS:
        raise Invalid(f"搜索内容过长（最多 {MAX_QUERY_CHARS} 字）/ query too long")
    terms: dict[str, str] = {}
    for m in _TERM_RE.finditer(q):
        t = " ".join((m.group(1) if m.group(1) is not None else m.group(2) if m.group(2) is not None else m.group(3)).split())
        if t:
            terms.setdefault(_fold(fold(t)), t)
    if not terms:
        raise Invalid("请输入搜索内容 / query must not be empty")
    if len(terms) > MAX_TERMS:
        raise Invalid(f"关键词过多（最多 {MAX_TERMS} 个）/ too many terms")
    return list(terms.values())


_FOLD = str.maketrans(FROM, TO)


def fold(s: str) -> str:
    """Width and Traditional/Simplified folding, one character to one character (same as SQL cv_fold)."""
    return s.translate(_FOLD)


def _fold(s: str) -> str:
    """Lower-case without changing the length (offsets in the excerpt must stay valid)."""
    return "".join(c.lower() if len(c.lower()) == 1 else c for c in s)


def _like(term: str) -> str:
    return "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def parse_time(value: str | None, *, end: bool) -> datetime | None:
    """ISO date (a whole day, UTC) or datetime (naive = UTC). `end`: exclusive upper bound."""
    if value is None or str(value).strip() == "":
        return None
    v = str(value).strip()
    try:
        if len(v) == 10:
            d = date.fromisoformat(v)
            return datetime.combine(d + timedelta(days=1) if end else d, time(), tzinfo=timezone.utc)
        dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError as e:
        raise Invalid(f"无效的日期 {v!r}（格式 YYYY-MM-DD 或 ISO 8601）/ invalid date") from e
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


@dataclass
class SearchRequest:
    query: str
    conversation_id: str | None = None
    types: Collection[str] | None = None
    date_from: str | None = None
    date_to: str | None = None
    include_archived: bool = False
    cursor: str | None = None
    limit: int = DEFAULT_LIMIT
    adopted_only: bool = False
    current_only: bool = False


def _digest(terms: list[str], r: SearchRequest, types: list[str], lo, hi) -> str:  # noqa: ANN001
    fields = [[_fold(t) for t in terms], r.conversation_id, types, iso(lo), iso(hi), bool(r.include_archived)]
    if r.current_only:
        fields.append("current")
    elif r.adopted_only:
        fields.append('adopted')
    key = json.dumps(fields, ensure_ascii=False)
    return hashlib.sha256(key.encode()).hexdigest()[:16]


def _encode_cursor(digest: str, ts: datetime, rank: int, rid: str) -> str:
    raw = json.dumps({"v": 1, "q": digest, "k": [ts.isoformat(), rank, rid]})
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def _decode_cursor(cursor: str, digest: str) -> tuple[datetime, int, str]:
    try:
        d = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        ts, rank, rid = d["k"]
        ts_dt, rank, rid = datetime.fromisoformat(ts), int(rank), str(rid)
    except Exception as e:  # noqa: BLE001
        raise Invalid("invalid cursor") from e
    if d.get("v") != 1 or d.get("q") != digest:
        raise Invalid("cursor does not belong to this query; start again without a cursor")
    return ts_dt, rank, rid


def _after(ts_col, id_col, rank: int, pos: tuple[datetime, int, str] | None):  # noqa: ANN001
    """Keyset condition: rows strictly after `pos` in (timestamp desc, type rank asc, id desc)."""
    if pos is None:
        return None
    ts0, r0, id0 = pos
    if rank > r0:
        return ts_col <= ts0
    if rank < r0:
        return ts_col < ts0
    return or_(ts_col < ts0, and_(ts_col == ts0, id_col < id0))


def _excerpt_cols(col, fcol, terms: list[str], width: int):  # noqa: ANN001
    """SQL: a bounded window of `col` starting a little before the earliest match, found in its folded
    copy `fcol` (same length, so the position applies to the original)."""
    first = func.least(*[func.strpos(func.lower(fcol), func.lower(literal(fold(t)))) for t in terms])
    start = func.greatest(first - EXCERPT_LEAD, 1)
    return func.substr(col, start, width).label("ex"), start.label("ex_start"), func.char_length(col).label("ex_len")


def excerpt_parts(fragment: str, terms: list[str]) -> list[list[Any]]:
    """[[text, is_match], ...] for safe highlighting (rendered as text, never as HTML)."""
    low = _fold(fold(fragment))  # same length as the fragment: hits are sliced from the original
    needles = sorted({_fold(fold(t)) for t in terms}, key=len, reverse=True)
    parts: list[list[Any]] = []
    i = plain = 0
    while i < len(fragment):
        hit = next((n for n in needles if n and low.startswith(n, i)), None)
        if hit is None:
            i += 1
            continue
        if plain < i:
            parts.append([fragment[plain:i], False])
        parts.append([fragment[i:i + len(hit)], True])
        i += len(hit)
        plain = i
    if plain < len(fragment):
        parts.append([fragment[plain:], False])
    return parts


def _excerpt(raw: str, start: int, total: int) -> tuple[str, bool, bool]:
    before = start > 1
    after = start - 1 + len(raw) < total
    return " ".join(raw.split()), before, after


def search(db: Session, r: SearchRequest, *, only_ids: Collection[str] | None, base_url: str) -> dict[str, Any]:
    """`only_ids`: the caller's conversation scope (None = all). The caller has already checked the
    read permission and, if r.conversation_id is set, that this conversation is visible to it."""
    terms = parse_terms(r.query)
    types = [t for t in TYPES if t in set(r.types or TYPES)]
    unknown = set(r.types or ()) - set(TYPES)
    if unknown:
        raise Invalid(f"unknown result type(s): {', '.join(sorted(unknown))} (use {', '.join(TYPES)})")
    if r.adopted_only or r.current_only:
        types = ['message']
    limit = max(1, min(int(r.limit or DEFAULT_LIMIT), MAX_LIMIT))
    lo, hi = parse_time(r.date_from, end=False), parse_time(r.date_to, end=True)
    if lo and hi and lo >= hi:
        raise Invalid("date_from must be before date_to")
    digest = _digest(terms, r, types, lo, hi)
    pos = _decode_cursor(r.cursor, digest) if r.cursor else None
    result: dict[str, Any] = {"items": [], "next_cursor": None, "has_more": False, "terms": terms}
    if only_ids is not None and not only_ids:
        return result

    conv_conds = [Conversation.deleted_at.is_(None)]
    if only_ids is not None:
        conv_conds.append(Conversation.id.in_(list(only_ids)))
    if r.conversation_id:
        conv_conds.append(Conversation.id == r.conversation_id)
    elif not r.include_archived:  # searching inside one conversation always includes it
        conv_conds.append(Conversation.archived_at.is_(None))
    width = max(EXCERPT_CHARS, max(len(t) for t in terms) + EXCERPT_LEAD + 20)

    def window(ts_col, id_col, rank: int) -> list:  # noqa: ANN001
        c = []
        if lo:
            c.append(ts_col >= lo)
        if hi:
            c.append(ts_col < hi)
        after = _after(ts_col, id_col, rank, pos)
        if after is not None:
            c.append(after)
        return c

    def matches(fcol) -> list:  # noqa: ANN001
        # Every term (AND), folded, against the folded copy of the field.
        return [fcol.ilike(_like(fold(t)), escape="\\") for t in terms]

    rows: list[tuple[datetime, int, str, dict[str, Any]]] = []
    try:
        db.execute(text(f"SET LOCAL statement_timeout = {STATEMENT_TIMEOUT_MS}"))
        if "conversation" in types:
            ts, rank = Conversation.created_at, RANK["conversation"]
            q = (select(Conversation.id, Conversation.title, Conversation.archived_at, ts.label("ts"))
                 .where(*conv_conds, *matches(Conversation.title_fold), *window(ts, Conversation.id, rank))
                 .order_by(ts.desc(), Conversation.id.desc()).limit(limit + 1))
            for row in db.execute(q):
                ex = " ".join(row.title.split())
                rows.append((row.ts, rank, row.id, {
                    "type": "conversation", "conversation_id": row.id, "conversation_title": row.title,
                    "conversation_archived": row.archived_at is not None,
                    "excerpt": ex, "truncated_before": False, "truncated_after": False,
                    "web_url": conversation_url(base_url, row.id)}))
        if "description" in types:
            ts, rank = func.coalesce(Conversation.description_updated_at, Conversation.created_at), RANK["description"]
            q = (select(Conversation.id, Conversation.title, Conversation.archived_at, ts.label("ts"),
                        *_excerpt_cols(Conversation.description, Conversation.description_fold, terms, width))
                 .where(*conv_conds, Conversation.description != "", *matches(Conversation.description_fold),
                        *window(ts, Conversation.id, rank))
                 .order_by(ts.desc(), Conversation.id.desc()).limit(limit + 1))
            for row in db.execute(q):
                ex, before, after = _excerpt(row.ex, row.ex_start, row.ex_len)
                rows.append((row.ts, rank, row.id, {
                    "type": "description", "conversation_id": row.id, "conversation_title": row.title,
                    "conversation_archived": row.archived_at is not None,
                    "excerpt": ex, "truncated_before": before, "truncated_after": after,
                    "web_url": conversation_url(base_url, row.id) + "/description"}))
        if "message" in types:
            ts, rank = Message.created_at, RANK["message"]
            q = (select(Message.id, Message.seq, Message.conversation_id, Conversation.title, Conversation.archived_at,
                        ts.label("ts"), *_excerpt_cols(Message.text, Message.text_fold, terms, width))
                 .join(Conversation, Conversation.id == Message.conversation_id)
                 .where(*conv_conds, *window(ts, Message.id, rank)))
            if r.adopted_only or r.current_only:
                recorded = func.jsonb_build_array(func.jsonb_build_object('result_message_id', Message.id))
                q = q.join(WorkItem, (WorkItem.id == Message.work_item_id) &
                           (WorkItem.conversation_id == Message.conversation_id)).where(
                    Message.work['kind'].astext == 'result',
                    WorkItem.collaboration['confirmations'].bool_op('@>')(recorded),
                    or_(and_(*matches(Message.text_fold)), and_(*matches(func.cv_fold(WorkItem.title)))))
            else:
                q = q.where(*matches(Message.text_fold))
            q = q.order_by(ts.desc(), Message.id.desc())
            if r.current_only:
                # A changed approval can sort before an entire page of valid results.
                # Stream candidates and check live dependencies before counting hits.
                q = q.where(WorkItem.latest_result_message_id == Message.id,
                            WorkItem.status == "completed").execution_options(yield_per=64)
            else:
                q = q.limit(limit + 1)
            deadline = monotonic() + STATEMENT_TIMEOUT_MS / 1000
            with db.execute(q) as stream:
                for batch in stream.partitions(64):
                    hits = []
                    for row in batch:
                        ex, before, after = _excerpt(row.ex, row.ex_start, row.ex_len)
                        hits.append({
                            "type": "message", "conversation_id": row.conversation_id, "conversation_title": row.title,
                            "conversation_archived": row.archived_at is not None,
                            "message_id": row.id, "message_seq": row.seq,
                            "excerpt": ex, "truncated_before": before, "truncated_after": after,
                            "web_url": conversation_url(base_url, row.conversation_id) + f"/m/{row.seq}"})
                    if r.current_only:
                        from .conclusions import annotate
                        if monotonic() > deadline:
                            raise SearchTimeout("生效记录搜索超时，请缩小范围 / In-force search timed out; narrow the scope")
                        annotate(db, hits)
                    for row, hit in zip(batch, hits):
                        if r.current_only and hit.get("conclusion", {}).get("state") not in ("adopted", "recorded"):
                            continue
                        rows.append((row.ts, rank, row.id, hit))
                    if r.current_only and len(rows) > limit:
                        break
        if "attachment" in types:
            ts, rank = Message.created_at, RANK["attachment"]
            q = (select(Attachment.id, Attachment.original_name, Attachment.size_bytes, Attachment.conversation_id,
                        Attachment.detected_mime, Message.id.label("message_id"), Message.seq, Conversation.title, Conversation.archived_at,
                        ts.label("ts"), *_excerpt_cols(Attachment.original_name, Attachment.name_fold, terms, MAX_FILENAME_CHARS))
                 .join(Message, Message.id == Attachment.message_id)
                 .join(Conversation, Conversation.id == Attachment.conversation_id)
                 .where(*conv_conds, Attachment.status == "bound", *matches(Attachment.name_fold),
                        *window(ts, Attachment.id, rank))
                 .order_by(ts.desc(), Attachment.id.desc()).limit(limit + 1))
            for row in db.execute(q):
                if len(row.original_name) <= MAX_FILENAME_CHARS:  # the usual case: the whole original name
                    name, before, after = row.original_name, False, False
                else:
                    name, before, after = row.ex, row.ex_start > 1, row.ex_start - 1 + len(row.ex) < row.ex_len
                rows.append((row.ts, rank, row.id, {
                    "type": "attachment", "conversation_id": row.conversation_id, "conversation_title": row.title,
                    "conversation_archived": row.archived_at is not None,
                    "message_id": row.message_id, "message_seq": row.seq,
                    "attachment_id": row.id, "filename": name, "size_bytes": row.size_bytes,
                    "text_preview": text_by_type(row.detected_mime, row.original_name),
                    "excerpt": name, "truncated_before": before, "truncated_after": after,
                    "web_url": conversation_url(base_url, row.conversation_id) + f"/m/{row.seq}/a/{row.id}"}))
        if "content" in types:
            ts, rank = Message.created_at, RANK["content"]
            ch = AttachmentTextChunk
            # 1. Files newest first that have a matching chunk extracted from this exact version, among
            #    live, sent attachments of readable conversations. EXISTS lets the planner walk the
            #    time index and stop after one page for common terms (or start from the trigram index
            #    for rare ones) instead of examining every matching chunk.
            #    With a term of 3+ characters the trigram index finds the (few) candidate files first;
            #    with only 1-2 character terms (no trigrams) files are walked newest first, which
            #    stops early for common terms.
            if any(len(t) >= 3 for t in terms):
                cand = select(ch.attachment_id).where(*matches(ch.text_fold)).distinct().cte("cand").prefix_with("MATERIALIZED")
                hit = Attachment.id.in_(select(cand.c.attachment_id))
            else:
                hit = select(ch.id).where(ch.attachment_id == Attachment.id, *matches(ch.text_fold)).exists()
            q = (select(Attachment.id, Attachment.original_name, Attachment.size_bytes, Attachment.detected_mime,
                        Attachment.conversation_id, Message.id.label("message_id"), Message.seq,
                        Conversation.title, Conversation.archived_at, ts.label("ts"))
                 .join(Message, Message.id == Attachment.message_id)
                 .join(Conversation, Conversation.id == Attachment.conversation_id)
                 .join(AttachmentContent, AttachmentContent.attachment_id == Attachment.id)
                 .where(*conv_conds, Attachment.status == "bound", AttachmentContent.chunks_sha256 == Attachment.sha256,
                        hit, *window(ts, Attachment.id, rank))
                 .order_by(ts.desc(), Attachment.id.desc()).limit(limit + 1))
            # A file-content scan that exceeds the time limit does not take the other result types
            # down with it: they are returned, with `incomplete` saying what is missing.
            try:
                with db.begin_nested():
                    files = list(db.execute(q))
            except OperationalError as e:
                if not _timed_out(e):
                    raise
                files = []
                result["incomplete"] = {"content": "timeout", "message": CONTENT_TIMEOUT}
            # 2. For those files only: the first matching chunk (excerpt, page) and all matching pages.
            part = {"partition_by": ch.attachment_id}
            inner = (select(ch.attachment_id, ch.page, ch.method, *_excerpt_cols(ch.text, ch.text_fold, terms, width),
                            func.row_number().over(**part, order_by=ch.ordinal).label("rn"),
                            func.count().over(**part).label("n"),
                            func.array_agg(ch.page).over(**part).label("pages"))
                     .where(ch.attachment_id.in_([f.id for f in files]), *matches(ch.text_fold))
                     .subquery())
            first = {r.attachment_id: r for r in db.execute(select(inner).where(inner.c.rn == 1))} if files else {}
            for f in files:
                row = first.get(f.id)
                if row is None:  # the file was re-indexed between the two statements
                    continue
                ex, before, after = _excerpt(row.ex, row.ex_start, row.ex_len)
                pages = sorted({p for p in (row.pages or ()) if p is not None})
                rows.append((f.ts, rank, f.id, {
                    "type": "content", "conversation_id": f.conversation_id, "conversation_title": f.title,
                    "conversation_archived": f.archived_at is not None,
                    "message_id": f.message_id, "message_seq": f.seq,
                    "attachment_id": f.id, "filename": f.original_name, "size_bytes": f.size_bytes,
                    "detected_mime": f.detected_mime, "previewable_image": f.detected_mime in INLINE_IMAGE_MIMES,
                    "text_preview": text_by_type(f.detected_mime, f.original_name),
                    # Only PDFs have pages; nothing is reported for other files.
                    "page": row.page, "matching_pages": pages[:20], "match_count": row.n,
                    "method": row.method,  # text: from the file's own text; ocr: recognised in an image or scan
                    "excerpt": ex, "truncated_before": before, "truncated_after": after,
                    "web_url": conversation_url(base_url, f.conversation_id) + f"/m/{f.seq}/a/{f.id}"}))
    except OperationalError as e:
        if _timed_out(e):
            raise SearchTimeout("搜索超时，请使用更长的关键词或缩小范围（会话、类型、日期）/ "
                                "search timed out; use a longer term or narrow the scope") from e
        raise

    # Newest first; ids are compared descending (as text, like PostgreSQL's ORDER BY id DESC).
    rows.sort(key=lambda x: (x[0], -x[1], x[2]), reverse=True)
    page = rows[:limit]
    for ts_v, _, _, d in page:
        d["timestamp"] = iso(ts_v)
        result["items"].append(d)
    if len(rows) > limit:
        ts_v, rank, rid, _ = page[-1]
        result["has_more"] = True
        result["next_cursor"] = _encode_cursor(digest, ts_v, rank, rid)
    return result
