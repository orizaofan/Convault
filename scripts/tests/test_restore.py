"""Exercise actual shell control flow; failed preflight must never reach dropdb."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class RestoreSafetyTests(unittest.TestCase):
    def run_restore(self, backend, fail_stage, *, project="restore-isolated", profiles="", ready_failures=0, entries=("db.dump", "files.tgz")):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            envfile = root / "restore.env"
            envfile.write_text(f"BLOB_BACKEND={backend}\nCOMPOSE_PROJECT_NAME=file-project\nCOMPOSE_PROFILES={profiles}\n")
            backup = root / "backup"; backup.mkdir()
            (backup / "files.tgz").write_bytes(b"test")
            (backup / "db.dump").write_bytes(b"test")
            digest = hashlib.sha256(b"test").hexdigest()
            (backup / "SHA256SUMS").write_text("".join(f"{digest}  {name}\n" for name in entries))
            bindir=root / "bin"; bindir.mkdir()
            docker=bindir / "docker"
            docker.write_text('''#!/usr/bin/env python3
import json, os, sys
args=sys.argv[1:]
from pathlib import Path
with open(os.environ["CALL_LOG"],"a") as f: f.write(json.dumps(args)+"\\n")
if any("pg_isready" in arg for arg in args):
    # The temporary initialization server accepts sockets but not TCP.
    if "-h 127.0.0.1" not in args[-1]: sys.exit(0)
    counter=Path(os.environ["READY_COUNTER"])
    attempts=int(counter.read_text()) if counter.exists() else 0
    counter.write_text(str(attempts+1))
    if attempts < int(os.environ["READY_FAILURES"]): sys.exit(1)
if os.environ["FAIL_STAGE"] == "roles" and "run" in args and args[-1] == "migrate": sys.exit(3)
if any("pg_restore" in arg for arg in args):
    stage = "dump-check" if "--file=/dev/null" in args else "database"
    if os.environ["FAIL_STAGE"] == stage: sys.exit(3)
if "blobs-check-target" in args and os.environ["FAIL_STAGE"] == "target": sys.exit(3)
if "stop" in args and os.environ["FAIL_STAGE"] == "stop": sys.exit(3)
if "blobs-import" in args:
    stage="check" if "--check-only" in args else "import"
    if stage == os.environ["FAIL_STAGE"]: sys.exit(3)
''')
            docker.chmod(0o755)
            sleep=bindir / "sleep"; sleep.write_text("#!/bin/sh\nexit 0\n"); sleep.chmod(0o755)
            log=root / "calls"
            env=dict(os.environ, PATH=str(bindir)+os.pathsep+os.environ["PATH"],
                     CONVAULT_ENV_FILE=str(envfile),
                     FAIL_STAGE=fail_stage, CALL_LOG=str(log),
                     READY_COUNTER=str(root / "ready-count"), READY_FAILURES=str(ready_failures))
            env.pop("COMPOSE_PROFILES", None)
            if project:
                env["COMPOSE_PROJECT_NAME"] = project
            else:
                env.pop("COMPOSE_PROJECT_NAME", None)
            result=subprocess.run(["bash", str(ROOT / "scripts/restore.sh"), str(backup)],
                                  env=env, capture_output=True, text=True, timeout=20)
            calls=[json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            for call in calls:
                if call[0] == "compose":
                    assert call[call.index("--env-file")+1] == str(envfile)
                    assert call[call.index("-p")+1] == (project or "file-project")
            return result, calls

    def test_invalid_manifest_never_starts_docker(self):
        for entries in [
            ("db.dump",), ("files.tgz",), ("db.dump", "db.dump", "files.tgz"),
            ("db.dump", "files.tgz extra"), ("db.dump", "files.tgz", "unexpected"),
        ]:
            with self.subTest(entries=entries):
                result, calls = self.run_restore("local", "", entries=entries)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Expected one checksum", result.stderr)
                self.assertEqual(calls, [])

    def test_invalid_archive_does_not_stop_or_drop_database(self):
        for backend in ("local", "minio"):
            result,calls=self.run_restore(backend,"check")
            self.assertNotEqual(result.returncode,0)
            self.assertEqual(len(calls),1)
            self.assertIn("--check-only",calls[0])

    def test_unreadable_dump_stops_before_any_writes(self):
        for backend in ("local", "minio", "s3"):
            result, calls = self.run_restore(backend, "dump-check")
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(len(calls), 2)
            self.assertIn("--check-only", calls[0])
            self.assertIn("--file=/dev/null", calls[1])
            self.assertIn("--exit-on-error", calls[1])
            self.assertIn("--no-deps", calls[1])

    def test_nonempty_s3_target_does_not_stop_or_drop_database(self):
        result,calls=self.run_restore("minio","target")
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any("stop" in c or any("dropdb" in v for v in c) for c in calls))
        self.assertFalse(any("--wipe" in c for c in calls))

    def test_local_and_minio_import_precedes_database_replacement(self):
        for backend in ("local", "minio"):
            result,calls=self.run_restore(backend,"")
            self.assertEqual(result.returncode,0,result.stderr)
            imported=next(i for i,c in enumerate(calls) if "blobs-import" in c and "--check-only" not in c)
            dropped=next(i for i,c in enumerate(calls) if any("dropdb" in v for v in c))
            self.assertLess(imported,dropped)
            self.assertLess(next(i for i, c in enumerate(calls) if "stop" in c), imported)

    def test_external_s3_uses_env_project_and_skips_bundled_minio(self):
        for profiles in ("", "minio,extra"):
            result, calls = self.run_restore("minio", "", project=None, profiles=profiles)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(any(c[-3:] == ["up", "-d", "minio"] for c in calls), bool(profiles))

    def test_stop_and_import_failure_prevent_database_replacement(self):
        for backend in ("local", "minio"):
            for stage in ("stop", "import"):
                result, calls = self.run_restore(backend, stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any("dropdb" in v for c in calls for v in c))
                if stage == "stop":
                    self.assertFalse(any("blobs-import" in c and "--check-only" not in c for c in calls))

    def test_waits_for_final_tcp_server_before_any_destructive_operation(self):
        result, calls = self.run_restore("local", "", ready_failures=2)
        self.assertEqual(result.returncode, 0, result.stderr)
        probes = [i for i, call in enumerate(calls) if any("pg_isready" in arg for arg in call)]
        self.assertEqual(len(probes), 3)
        self.assertTrue(all("-h 127.0.0.1" in calls[i][-1] for i in probes))
        destructive = [i for i, call in enumerate(calls) if "--wipe" in call or any("dropdb" in arg for arg in call)]
        self.assertTrue(all(i > probes[-1] for i in destructive))

    def test_unready_database_times_out_without_wiping_local_data(self):
        result, calls = self.run_restore("local", "", ready_failures=100)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not become ready on TCP", result.stderr)
        self.assertFalse(any("--wipe" in call or any("dropdb" in arg for arg in call) for call in calls))

    def test_target_roles_are_initialized_after_data_and_before_services(self):
        result, calls = self.run_restore("minio", "")
        self.assertEqual(result.returncode, 0, result.stderr)
        restore = next(i for i, call in enumerate(calls) if "exec" in call and any("pg_restore" in arg for arg in call))
        self.assertIn("--no-acl", calls[restore][-1])
        self.assertIn("--exit-on-error", calls[restore][-1])
        roles = next(i for i, call in enumerate(calls) if "run" in call and call[-1] == "migrate")
        self.assertIn("--no-deps", calls[roles])
        startup = next(i for i, call in enumerate(calls) if call[-2:] == ["up", "-d"])
        self.assertLess(restore, roles)
        self.assertLess(roles, startup)

    def test_failed_database_or_role_restore_never_starts_services(self):
        for failure in ("database", "roles"):
            result, calls = self.run_restore("local", failure)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn("restore complete", result.stdout)
            self.assertFalse(any(call[-2:] == ["up", "-d"] for call in calls))
            if failure == "database":
                self.assertFalse(any("run" in call and call[-1] == "migrate" for call in calls))
