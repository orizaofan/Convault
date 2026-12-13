"""Provision the bundled MinIO indexer's scoped, read-only identity.

Runs only in the one-shot minio-init container, never in the indexer.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile


def read_policy(bucket: str, prefix: str) -> dict:
    # S3 policy resources interpret wildcards: reject them in configuration.
    if not bucket or any(c in bucket for c in "/:*?${}") or any(c in prefix for c in "*?${}"):
        raise ValueError("invalid bucket/prefix for a scoped MinIO policy")
    prefix = prefix.strip().lstrip("/")
    if prefix and not prefix.endswith("/"):
        prefix += "/"
    bucket_arn = f"arn:aws:s3:::{bucket}"
    listing = {"Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": [bucket_arn]}
    if prefix:
        listing["Condition"] = {"StringLike": {"s3:prefix": [prefix + "*"]}}
    return {"Version": "2012-10-17", "Statement": [
        {"Effect": "Allow", "Action": ["s3:GetBucketLocation"], "Resource": [bucket_arn]},
        listing,
        {"Effect": "Allow", "Action": ["s3:GetObject"], "Resource": [bucket_arn + "/" + prefix + "*"]},
    ]}


def main() -> None:
    env = os.environ
    root_user, root_secret = env["MINIO_ROOT_USER"], env["MINIO_ROOT_PASSWORD"]
    user, secret = env["MINIO_INDEXER_ACCESS_KEY"], env["MINIO_INDEXER_SECRET_KEY"]
    if not user or len(secret) < 16 or secret.startswith("change-me") or user == root_user or secret == root_secret:
        raise ValueError("configure a distinct MinIO indexer identity and strong secret")
    bucket = env.get("MINIO_BUCKET", "convault-blobs").strip()
    policy = read_policy(bucket, env.get("MINIO_PREFIX", ""))
    policy_name = "convault-indexer-" + hashlib.sha256(user.encode()).hexdigest()[:16]
    with tempfile.TemporaryDirectory(prefix="minio-init-") as tmp:
        def mc(*args: str, allow_missing: bool = False):
            result = subprocess.run(["mc", "--config-dir", tmp, "--json", *args], capture_output=True, text=True, timeout=60)
            if result.returncode:
                # Never echo credential-bearing argv or uncontrolled tool output.
                if allow_missing:
                    try:
                        error = json.loads(result.stdout or result.stderr)
                        if error.get("error", {}).get("cause", {}).get("error", {}).get("Code") == "XMinioAdminNoSuchUser":
                            return None
                    except (ValueError, AttributeError):
                        pass
                raise RuntimeError(f"MinIO initialization failed during {' '.join(args[:3])} (exit {result.returncode})")
            lines = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
            return lines[-1] if lines else {}

        mc("alias", "set", "local", env.get("MINIO_ENDPOINT_URL", "http://minio:9000"), root_user, root_secret)
        info = mc("admin", "user", "info", "local", user, allow_missing=True)
        # Do not silently repurpose an existing identity with broader policies.
        existing_policies = set(filter(None, (info or {}).get("policyName", "").split(",")))
        if existing_policies - {policy_name} or (info or {}).get("memberOf"):
            raise ValueError("MinIO indexer identity already has unrelated policies or groups; choose a dedicated identity")
        mc("mb", "--ignore-existing", f"local/{bucket}")
        policy_file = Path(tmp) / "policy.json"
        policy_file.write_text(json.dumps(policy))
        mc("admin", "policy", "create", "local", policy_name, str(policy_file))
        mc("admin", "user", "add", "local", user, secret)
        if policy_name not in existing_policies:
            mc("admin", "policy", "attach", "local", policy_name, "--user", user)
    print("MinIO indexer read-only identity ready")


if __name__ == "__main__":
    main()
