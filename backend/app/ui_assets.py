"""Keep the three most recently deployed Vite asset sets in a dedicated volume."""

from __future__ import annotations

import argparse
import hashlib
import re
import sqlite3
from contextlib import closing
from pathlib import Path

ARCHIVE = Path("/app/ui-assets/releases.sqlite3")
SOURCE = Path("/app/frontend-dist/assets")
HASHED_ASSET = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:js|css)")


def publish(source: Path, archive: Path) -> None:
    files = sorted(p for p in source.iterdir() if HASHED_ASSET.fullmatch(p.name))
    if not any(p.name.startswith("index-") and p.suffix == ".js" for p in files):
        raise ValueError(f"no hashed Vite entry script in {source}")
    assets = []
    fingerprint = hashlib.sha256()
    for path in files:
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"expected a regular asset file: {path.name}")
        body = path.read_bytes()
        fingerprint.update(path.name.encode("ascii") + b"\0" + hashlib.sha256(body).digest())
        assets.append((path.name, body))

    version = fingerprint.hexdigest()
    with closing(sqlite3.connect(archive)) as db, db:
        db.execute("PRAGMA foreign_keys = ON")
        # One writer at a time; readers see either the complete old set or the complete new one.
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS releases(version TEXT PRIMARY KEY, deployed INTEGER NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS assets(
            name TEXT NOT NULL, version TEXT NOT NULL REFERENCES releases(version) ON DELETE CASCADE,
            body BLOB NOT NULL, PRIMARY KEY(name, version))""")
        history = [row[0] for row in db.execute("SELECT version FROM releases ORDER BY deployed DESC")]
        if history[:1] == [version]:
            return
        position = db.execute("SELECT COALESCE(MAX(deployed), 0) + 1 FROM releases").fetchone()[0]
        if version in history:
            db.execute("UPDATE releases SET deployed=? WHERE version=?", (position, version))
        else:
            db.execute("INSERT INTO releases VALUES(?, ?)", (version, position))
            db.executemany("INSERT INTO assets(name, version, body) VALUES(?, ?, ?)",
                           ((name, version, body) for name, body in assets))
        db.execute("""DELETE FROM releases WHERE version NOT IN
                      (SELECT version FROM releases ORDER BY deployed DESC LIMIT 3)""")


def read_asset(archive: Path | None, name: str) -> bytes | None:
    if not HASHED_ASSET.fullmatch(name) or archive is None or not archive.is_file():
        return None
    with closing(sqlite3.connect(archive.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute("""SELECT body FROM assets JOIN releases USING(version)
                            WHERE name=? ORDER BY deployed DESC LIMIT 1""", (name,)).fetchone()
        return row[0] if row else None


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=SOURCE)
    parser.add_argument("--archive", type=Path, default=ARCHIVE)
    args = parser.parse_args()
    publish(args.source, args.archive)
