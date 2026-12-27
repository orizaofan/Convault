"""scripts/backup.sh: the backup is reported once it is complete, and reporting can never fail it."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]

DOCKER = '''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["CALL_LOG"], "a") as f: f.write(json.dumps(args) + "\\n")
if "ps" in args: print("app\\nworker")
if any("pg_dump" in a for a in args):
    if os.environ["FAIL_STAGE"] == "dump": sys.exit(3)
    print("dump", end="")
if "blobs-export" in args: print("files", end="")
if "backup-record" in args and os.environ["FAIL_STAGE"] == "record": sys.exit(3)
'''


class BackupTests(unittest.TestCase):
    def run_backup(self, fail_stage=""):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            envfile = root / "backup.env"
            envfile.write_text("BLOB_BACKEND=local\nCOMPOSE_PROJECT_NAME=backup-test\n")
            (root / "bin").mkdir()
            docker = root / "bin" / "docker"
            docker.write_text(DOCKER)
            docker.chmod(0o755)
            env = dict(os.environ, PATH=f"{root / 'bin'}{os.pathsep}{os.environ['PATH']}", CONVAULT_ENV_FILE=str(envfile),
                       FAIL_STAGE=fail_stage, CALL_LOG=str(root / "calls"))
            env.pop("COMPOSE_PROJECT_NAME", None)
            result = subprocess.run(["bash", str(ROOT / "scripts/backup.sh"), str(root / "out")],
                                    env=env, capture_output=True, text=True, timeout=20)
            calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
            return result, calls, sorted(p.name for p in (root / "out").iterdir())

    def test_complete_backup_is_recorded_before_services_resume(self):
        result, calls, files = self.run_backup()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(files, ["SHA256SUMS", "db.dump", "files.tgz"])
        record = next(i for i, c in enumerate(calls) if "backup-record" in c)
        self.assertEqual(calls[record][-2:], ["--bytes", str(len("dump") + len("files"))])
        self.assertIn("start", calls[-1])
        self.assertLess(record, len(calls) - 1)

    def test_failed_backup_is_not_recorded(self):
        result, calls, files = self.run_backup("dump")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(files, [])
        self.assertFalse(any("backup-record" in c for c in calls))
        self.assertIn("start", calls[-1])

    def test_an_unrecorded_backup_still_succeeds(self):
        result, _, files = self.run_backup("record")
        self.assertEqual(result.returncode, 0)
        self.assertIn("could not record", result.stderr)
        self.assertEqual(len(files), 3)


if __name__ == "__main__":
    unittest.main()
