"""Run with python3 -m unittest discover -s scripts/tests."""
import importlib.util
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("setup_env", ROOT / "scripts/setup_env.py")
dotenv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dotenv)


class SetupTests(unittest.TestCase):
    def run_setup(self, path, **values):
        env = {k: v for k, v in os.environ.items() if k not in dotenv.MANAGED}
        env.update(CONVAULT_ENV_FILE=str(path), **values)
        subprocess.run(["bash", str(ROOT / "scripts/setup.sh"), "--non-interactive"],
                       env=env, check=True, capture_output=True, text=True)

    def test_fresh_setup_and_repeat_preserve_credentials(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            self.run_setup(path)
            first = path.read_bytes()
            self.run_setup(path)
            self.assertEqual(path.read_bytes(), first)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertGreaterEqual(len(values["POSTGRES_PASSWORD"]), 32)
            self.assertGreaterEqual(len(values["ADMIN_PASSWORD"]), 10)
            # Bundled MinIO is preferred by default on fresh setup and preserves credentials on repeat runs.
            self.assertEqual(values["COMPOSE_PROFILES"], "minio")
            self.assertEqual(values["BLOB_BACKEND"], "minio")
            self.assertEqual(values["MINIO_ENDPOINT_URL"], "http://minio:9000")
            self.assertEqual(values["MINIO_BUCKET"], "convault-blobs")
            self.assertGreaterEqual(len(values["MINIO_ROOT_PASSWORD"]), 32)
            self.assertEqual(values["MINIO_SECRET_KEY"], values["MINIO_ROOT_PASSWORD"])
            self.assertNotEqual(values["MINIO_INDEXER_ACCESS_KEY"], values["MINIO_ROOT_USER"])
            self.assertNotEqual(values["MINIO_INDEXER_SECRET_KEY"], values["MINIO_ROOT_PASSWORD"])
            self.assertGreaterEqual(len(values["MINIO_INDEXER_SECRET_KEY"]), 32)

    def test_legacy_install_keeps_local_storage_unless_explicitly_switched(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            path.write_text("POSTGRES_PASSWORD=existing-db-password\nADMIN_PASSWORD=existing-admin-password\n")
            self.run_setup(path, PUBLIC_BASE_URL="https://updated.example.com")
            values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(values["BLOB_BACKEND"], "local")
            self.assertEqual(values["COMPOSE_PROFILES"], "")
            self.run_setup(path, STORAGE_CHOICE="minio")
            values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(values["BLOB_BACKEND"], "minio")

    def test_storage_mode_switching_external_and_local(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            # Choose external MinIO / S3
            self.run_setup(
                path,
                STORAGE_CHOICE="external",
                MINIO_ENDPOINT_URL="https://s3.corp.example.com",
                MINIO_BUCKET="corp-convault",
                MINIO_ACCESS_KEY="corp-ak",
                MINIO_SECRET_KEY="corp-super-secret-key-12345",
            )
            ext_bytes = path.read_bytes()
            ext_vals = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(ext_vals["COMPOSE_PROFILES"], "")
            self.assertEqual(ext_vals["BLOB_BACKEND"], "minio")
            self.assertEqual(ext_vals["MINIO_ENDPOINT_URL"], "https://s3.corp.example.com")
            self.assertEqual(ext_vals["MINIO_BUCKET"], "corp-convault")
            self.assertEqual(ext_vals["MINIO_ACCESS_KEY"], "corp-ak")
            self.assertEqual(ext_vals["MINIO_SECRET_KEY"], "corp-super-secret-key-12345")
            # Re-run without STORAGE_CHOICE preserves external mode byte-for-byte
            self.run_setup(path)
            self.assertEqual(path.read_bytes(), ext_bytes)

            # Switch to local disk mode and verify re-run idempotency
            self.run_setup(path, STORAGE_CHOICE="local")
            local_bytes = path.read_bytes()
            local_vals = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(local_vals["COMPOSE_PROFILES"], "")
            self.assertEqual(local_vals["BLOB_BACKEND"], "local")
            self.run_setup(path)
            self.assertEqual(path.read_bytes(), local_bytes)

    def test_rerun_changes_only_requested_settings(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            retained = """# Keep deployment-specific integrations and literal secrets.
POSTGRES_PASSWORD='change-me-but-already-initialized'
APP_DB_USER=custom_app
APP_DB_PASSWORD='old app $password'
INDEXER_DB_USER=custom_index
INDEXER_DB_PASSWORD=old-index-password
OUTBOUND_MESSAGING_ENABLED=true
STAGING_S3_ENABLED=true
S3_BUCKET=existing-bucket
TELEGRAM_BOT_TOKEN='placeholder # secret'
FORWARDED_ALLOW_IPS=10.0.0.0/8
MAX_UPLOAD_BYTES=123456
STORAGE_QUOTA_BYTES=987654
DEFAULT_USER_QUOTA_BYTES=1234567
ADMIN_PASSWORD='existing admin password'
CUSTOM_MULTILINE='line one
STAGING_S3_ENABLED=false
line three'
"""
            path.write_text(retained + 'PUBLIC_BASE_URL="https://old.example.com"\nCONVAULT_PORT=8080\n')
            self.run_setup(path, PUBLIC_BASE_URL="https://new.example.com", CONVAULT_PORT="9090")
            self.assertIn(retained, path.read_text())
            values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(values["PUBLIC_BASE_URL"], "https://new.example.com")
            self.assertEqual(values["CONVAULT_PORT"], "9090")
            first = path.read_bytes()
            self.run_setup(path)
            self.assertEqual(path.read_bytes(), first)

    def test_special_characters_are_data_and_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            path, marker = Path(d) / ".env", Path(d) / "must-not-exist"
            password = f"safe ' # $value \\ $(touch {marker})\\"
            self.run_setup(path, ADMIN_PASSWORD=password)
            self.run_setup(path)
            values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(values["ADMIN_PASSWORD"], password)
            self.assertFalse(marker.exists())

    def test_invalid_input_leaves_existing_file_intact(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            original = "CUSTOM_SETTING=keep\n"
            path.write_text(original)
            with self.assertRaises(subprocess.CalledProcessError):
                self.run_setup(path, PUBLIC_BASE_URL="https://example.com\nINJECTED=true")
            self.assertEqual(path.read_text(), original)

    def test_local_url_tracks_port_and_preserves_proxy_origin(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            for port, overrides, expected in (
                ("18080", {}, "http://localhost:18080"),
                ("18081", {}, "http://localhost:18081"),
                ("18082", {"PUBLIC_BASE_URL": "https://files.example.org"}, "https://files.example.org"),
                ("18083", {}, "https://files.example.org"),
            ):
                self.run_setup(path, CONVAULT_PORT=port, **overrides)
                values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
                self.assertEqual(values["PUBLIC_BASE_URL"], expected)
                self.assertEqual(values["CONVAULT_PORT"], port)

    def test_deploy_rejects_invalid_options_before_config_changes(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            original = "CUSTOM_SETTING=keep\n"
            path.write_text(original)
            for option, value in (("--storage", "locl"), ("--storage", ""), ("--port", ""),
                                  ("--url", "--no-start"), ("--bind", "--no-build"), ("--port", "0"),
                                  ("--port", "65536"), ("--port", "abc"), ("--wait", "soon")):
                with self.subTest(option=option, value=value):
                    result = subprocess.run(
                        ["bash", str(ROOT / "scripts/deploy.sh"), "-y", "--no-start", option, value],
                        env=dict(os.environ, CONVAULT_ENV_FILE=str(path)), capture_output=True,
                    )
                    self.assertEqual(result.returncode, 2)
                    self.assertEqual(path.read_text(), original)

    def test_deploy_preflight_and_local_image_build_order(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            docker = Path(d) / "docker"
            docker.write_text(
                '#!/bin/sh\n'
                'echo "$*" >> "$CALLS"\n'
                'if [ "$1" = info ]; then exit "$INFO_STATUS"; fi\n'
                # Stop before polling HTTP. This test never starts real containers.
                'case "$*" in *" up "*) exit 42;; esac\n'
            )
            docker.chmod(0o700)
            calls = Path(d) / "calls"
            env = {k: v for k, v in os.environ.items() if k not in dotenv.MANAGED}
            env.update(PATH=d + os.pathsep + env["PATH"], CONVAULT_ENV_FILE=str(path),
                       CALLS=str(calls), INFO_STATUS="1")
            command = ["bash", str(ROOT / "scripts/deploy.sh"), "-y", "--storage", "local"]
            result = subprocess.run(command, env=env, capture_output=True)
            self.assertEqual(result.returncode, 1)
            self.assertFalse(path.exists())
            env["INFO_STATUS"] = "0"
            for options in ([], ["--no-build"]):
                calls.write_text("")
                result = subprocess.run(command + options, env=env, capture_output=True)
                self.assertEqual(result.returncode, 42)
                actions = [line.split(str(path) + " ", 1)[1] for line in calls.read_text().splitlines()
                           if "--env-file" in line]
                expected = ["config --quiet"] + ([] if options else ["build"]) + ["up -d --no-build"]
                self.assertEqual(actions, expected)

    def test_one_click_deploy_script_non_interactive_no_start(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / ".env"
            env = {k: v for k, v in os.environ.items() if k not in dotenv.MANAGED}
            env["CONVAULT_ENV_FILE"] = str(path)
            res = subprocess.run(
                [
                    "bash",
                    str(ROOT / "scripts/deploy.sh"),
                    "-y",
                    "--no-start",
                    "--url",
                    "https://hub.convault.example.com/",
                    "--bind",
                    "0.0.0.0",
                    "--port",
                    "8090",
                    "--storage",
                    "local",
                    "--admin",
                    "opsadmin",
                ],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertIn("https://hub.convault.example.com", res.stdout)
            values = {k: v for k, v, _ in dotenv.entries(path.read_text())}
            self.assertEqual(values["PUBLIC_BASE_URL"], "https://hub.convault.example.com")
            self.assertEqual(values["CONVAULT_BIND"], "0.0.0.0")
            self.assertEqual(values["CONVAULT_PORT"], "8090")
            self.assertEqual(values["BLOB_BACKEND"], "local")
            self.assertEqual(values["COMPOSE_PROFILES"], "")
            self.assertEqual(values["ADMIN_USERNAME"], "opsadmin")
            self.assertGreaterEqual(len(values["ADMIN_PASSWORD"]), 16)
            # Repeat run preserves generated secrets byte-for-byte
            first = path.read_bytes()
            subprocess.run(
                ["bash", str(ROOT / "scripts/deploy.sh"), "-y", "--no-start"],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertEqual(path.read_bytes(), first)
