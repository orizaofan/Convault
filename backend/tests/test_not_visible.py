"""A conversation a scoped token cannot see: the error says it may exist but not be shared, in the same
words whether it is missing or unshared (existence is not revealed)."""

from __future__ import annotations

from .conftest import make_token, new_conversation
from .test_recorder import tool


def test_not_found_message_says_it_may_not_be_shared(client, anon):
    t = make_token(client, "限定", [new_conversation(client, "a")["id"]])
    hidden = new_conversation(client, "没授权")
    errs = {cid: tool(anon, t, "get_conversation", conversation_id=cid)["error"] for cid in (hidden["id"], "conv_missing")}
    for cid, err in errs.items():
        assert "not found, or not shared with this token" in err
    assert errs[hidden["id"]].replace(hidden["id"], "X") == errs["conv_missing"].replace("conv_missing", "X")
