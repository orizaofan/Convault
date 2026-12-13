"""Can also run with stdlib only: python -m unittest tests.test_ui_asset_archive."""
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

from app.ui_assets import publish, read_asset


class AssetArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.archive = self.root / "UI #1.sqlite3"

    def release(self, number):
        source = self.root / f"dist-{number}"
        source.mkdir()
        (source / f"index-{number:08x}.js").write_bytes(f"// release {number}".encode())
        (source / "sha256.worker-a_Bc1-z9.js").write_bytes(b"// shared worker")
        (source / "panel-12345678.css").write_bytes(b".panel {}")
        return source

    def read(self, number):
        return read_asset(self.archive, f"index-{number:08x}.js")

    def test_retention_restart_and_rollback(self):
        one, two, three, four = map(self.release, (1, 2, 3, 4))
        for source in (one, two, three, three, three):
            publish(source, self.archive)
        self.assertEqual([self.read(n) for n in (1, 2, 3)], [b"// release 1", b"// release 2", b"// release 3"])
        publish(one, self.archive)  # roll back, then deploy another distinct build
        publish(four, self.archive)
        self.assertEqual([self.read(n) for n in (1, 2, 3, 4)], [b"// release 1", None, b"// release 3", b"// release 4"])
        self.assertEqual(read_asset(self.archive, "panel-12345678.css"), b".panel {}")
        self.assertEqual(read_asset(self.archive, "sha256.worker-a_Bc1-z9.js"), b"// shared worker")

    def test_archive_allowlist_and_read_only_miss(self):
        self.assertIsNone(self.read(1))
        self.assertFalse(self.archive.exists())
        source = self.release(1)
        for name in ("index.html", "index.js", "source-a_Bc1-z9.js.map"):
            (source / name).write_text("private")
        publish(source, self.archive)
        for name in ("index.html", "index.js", "source-a_Bc1-z9.js.map", "../index-00000001.js",
                     "/index-00000001.js", "deep/index-00000001.js", r"..\index-00000001.js"):
            self.assertIsNone(read_asset(self.archive, name))
        with closing(sqlite3.connect(self.archive)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM assets").fetchone()[0], 3)
        (source / "link-00000001.js").symlink_to(source / "index.html")
        with self.assertRaises(ValueError):
            publish(source, self.archive)
        self.assertIsNone(read_asset(self.archive, "link-00000001.js"))

    def test_failed_publication_is_atomic(self):
        for n in (1, 2, 3):
            publish(self.release(n), self.archive)
        with closing(sqlite3.connect(self.archive)) as db, db:
            db.execute("""CREATE TRIGGER fail_publication BEFORE INSERT ON assets
                          WHEN NEW.name = 'index-00000004.js' BEGIN SELECT RAISE(ABORT,'test failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            publish(self.release(4), self.archive)
        self.assertIsNone(self.read(4))
        self.assertTrue(all(self.read(n) is not None for n in (1, 2, 3)))
        with closing(sqlite3.connect(self.archive)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM releases").fetchone()[0], 3)

    def test_concurrent_publications(self):
        releases = list(map(self.release, (1, 2, 3)))
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda source: publish(source, self.archive), releases * 3))
        self.assertTrue(all(self.read(n) is not None for n in (1, 2, 3)))
