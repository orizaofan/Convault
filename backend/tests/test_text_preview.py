"""Reading a file as text (2026-11-14): which files are offered as text, and the bounded read the viewer uses
— original bytes, never converted, never read past the limit, refused for binary content whatever its name;
the same access rules as the original. And 资料库: every conversation's files in one listing."""

from __future__ import annotations

from .conftest import make_token, new_conversation, send, upload


def text(client, aid, **params):
    return client.get(f"/api/attachments/{aid}/text", params=params)


def test_text_files_are_read_as_original_bytes(client):
    c = new_conversation(client, "文本")
    cases = {
        "notes.txt": "中英混排 mixed text\n第二行\n".encode(),
        "README.md": b"# Title\n<script>alert(1)</script>\n",
        "data.csv": b"a,b\n1,2\n",
        "rows.jsonl": b'{"a":1}\n{"a":2}\n',
        "app.config.yaml": b"key: value\n",
        "server.log": b"2026-11-14 INFO started\n",
        "main.py": b"print('hi')\n",
        "gbk.txt": "简体中文编码".encode("gb18030"),
        "utf16.txt": b"\xff\xfe" + "UTF-16 文本".encode("utf-16-le"),
        "empty.txt": b"",
    }
    ids = {}
    for name, data in cases.items():
        a = upload(client, c["id"], name, data)
        ids[name] = a["id"]
    send(client, c["id"], "files", attachment_ids=list(ids.values()))
    files = {f["original_name"]: f for f in client.get(f"/api/conversations/{c['id']}/files").json()["items"]}
    for name, data in cases.items():
        assert files[name]["text_preview"], name
        r = text(client, ids[name])
        assert r.status_code == 200, (name, r.text)
        assert r.content == data, name  # byte for byte: the viewer decodes, the server never converts
        assert r.headers["x-truncated"] == "0" and r.headers["content-type"] == "application/octet-stream"
        assert "sandbox" in r.headers["content-security-policy"] and r.headers["x-content-type-options"] == "nosniff"


def test_bounded_read_and_binary_refusal(client):
    c = new_conversation(client, "边界")
    big = b"".join(f"line {i} 行\n".encode() for i in range(200_000))  # ~2.4 MB
    a_big = upload(client, c["id"], "big.log", big)
    png = upload(client, c["id"], "fake.txt", b"\x89PNG\r\n\x1a\n" + b"\x00" * 64)  # binary named .txt
    zipped = upload(client, c["id"], "notes.md", b"PK\x03\x04" + b"\x00" * 100)
    nul = upload(client, c["id"], "weird.txt", b"abc\x00def" * 10)
    send(client, c["id"], "x", attachment_ids=[a_big["id"], png["id"], zipped["id"], nul["id"]])
    r = text(client, a_big["id"], max_bytes=4096)
    assert r.status_code == 200 and len(r.content) == 4096 and r.content == big[:4096]
    assert r.headers["x-truncated"] == "1" and r.headers["x-total-bytes"] == str(len(big))
    assert text(client, a_big["id"], max_bytes=10 * 1024 * 1024).status_code == 422  # beyond the cap
    files = {f["original_name"]: f for f in client.get(f"/api/conversations/{c['id']}/files").json()["items"]}
    for name, att in (("fake.txt", png), ("notes.md", zipped), ("weird.txt", nul)):
        r = text(client, att["id"])
        assert r.status_code == 415 and r.json()["code"] == "not_text", (name, r.text)
    assert not files["fake.txt"]["text_preview"] and not files["notes.md"]["text_preview"]


def test_access_follows_the_original(client, anon):
    c = new_conversation(client, "权限")
    other = new_conversation(client, "别处")
    a = upload(client, c["id"], "a.txt", b"secret text\n")
    send(client, c["id"], "x", attachment_ids=[a["id"]])
    scoped = make_token(client, "scoped", [other["id"]])
    r = anon.get(f"/api/attachments/{a['id']}/text", headers={"Authorization": f"Bearer {scoped['token']}"})
    assert r.status_code == 404
    assert anon.get(f"/api/attachments/{a['id']}/text").status_code == 401
    staged = upload(client, c["id"], "staged.txt", b"not sent\n")
    assert text(client, staged["id"]).status_code == 200  # the owner previews before sending
    client.delete(f"/api/attachments/{a['id']}")
    assert text(client, a["id"]).status_code in (404, 410)


def test_library_lists_every_conversation(client, anon):
    c1, c2 = new_conversation(client, "甲"), new_conversation(client, "乙")
    for c, name in ((c1, "one.txt"), (c2, "two.csv")):
        a = upload(client, c["id"], name, b"x\n")
        send(client, c["id"], "f", attachment_ids=[a["id"]])
    r = client.get("/api/files")
    items = {f["original_name"]: f for f in r.json()["items"]}
    assert items["one.txt"]["conversation_title"] == "甲" and items["two.csv"]["conversation_title"] == "乙"
    assert items["two.csv"]["message_seq"] == 1 and items["one.txt"]["text_preview"]
    assert client.get("/api/files", params={"q": "two"}).json()["total"] == 1
    client.delete(f"/api/conversations/{c2['id']}")
    assert "two.csv" not in {f["original_name"] for f in client.get("/api/files").json()["items"]}
    tok = make_token(client, "t", [c1["id"]])
    assert anon.get("/api/files", headers={"Authorization": f"Bearer {tok['token']}"}).status_code in (401, 403)
