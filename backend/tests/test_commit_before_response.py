"""A route's writes are committed before its response is sent (QA, 2026-11-14).

FastAPI ends a yield dependency after the response unless it is declared with scope="function". get_db
commits when it ends, so with the default a client could be given an export id and read it back (404)
before the row was committed. Every route takes the session as app.db.DB, which ends before the response.
"""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.db import get_db, session_scope
from app.main import create_app
from app.models import Export

from .conftest import login, new_conversation, send


def _routes(routes):  # noqa: ANN001
    for r in routes:
        if hasattr(r, "dependant"):
            yield r
        if hasattr(r, "original_router"):  # an included router
            yield from _routes(r.original_router.routes)


def _get_db_uses(dependant, path):  # noqa: ANN001
    for d in dependant.dependencies:
        if d.call is get_db:
            yield path, d.scope
        yield from _get_db_uses(d, path)


def test_every_route_ends_its_session_before_the_response(settings):
    app = create_app(settings, init_db=False)
    uses = [u for r in _routes(app.routes) for u in _get_db_uses(r.dependant, r.path)]
    assert len(uses) > 50  # the session routes are all found
    late = sorted({path for path, scope in uses if scope != "function"})
    assert not late, f"routes that would commit after responding: {late}"


def test_export_is_committed_before_its_id_is_sent(settings):
    # When the response starts, another connection must already see the export it announces.
    seen: list[int] = []
    app = create_app(settings, init_db=False)
    conv_id = ""

    async def observed(scope, receive, send_):  # noqa: ANN001
        async def watch(message):  # noqa: ANN001
            if message["type"] == "http.response.start" and scope["method"] == "POST" and scope["path"].endswith("/exports"):
                with session_scope() as db:
                    seen.append(db.scalar(select(func.count()).select_from(Export).where(Export.conversation_id == conv_id)))
            await send_(message)

        await app(scope, receive, watch)

    with TestClient(observed) as c:
        login(c)
        conv_id = new_conversation(c, "commit order")["id"]
        send(c, conv_id, "x")
        r = c.post(f"/api/conversations/{conv_id}/exports", json={"reuse_existing": False})
        assert r.status_code == 202, r.text
        assert seen == [1], f"exports visible to another connection when the response started: {seen}"
