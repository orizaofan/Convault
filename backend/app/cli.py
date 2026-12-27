"""Administrative CLI.

  python -m app.cli set-password [--username admin]       (prompts)
  python -m app.cli create-user --username alice [--role user|admin] [--password-stdin]
  python -m app.cli disable-user --username alice
  python -m app.cli enable-user --username alice
  python -m app.cli create-token [--username admin] --name "Claude Code" --conversation conv_... [--conversation ...] [--expires-days 30]
  python -m app.cli create-token [--username admin] --name "..." --all-conversations   (unrestricted; prefer scoped tokens)
  python -m app.cli backup-record --bytes N   (called by scripts/backup.sh)
  python -m app.cli unlock-login       (clear login-throttle locks)
  python -m app.cli revoke-token [--username admin] tok_...
  python -m app.cli create-mock-connection [--username admin] --account demo --secret-env MOCK_IM_WEBHOOK_SECRET
  python -m app.cli ingest-mock --connection imc_... events.json
  python -m app.cli staging-cleanup    (one cleanup pass; the worker does this continuously)
  python -m app.cli blobs-export [--output files.tgz]   (archive all durable blobs as blobs/<key> tar.gz)
  python -m app.cli blobs-import [--input files.tgz]    (restore blobs/<key> tar.gz into configured BlobStore)
"""

from __future__ import annotations

import argparse
import getpass
import json
import sys
from pathlib import Path

from .config import get_settings
from .db import control_session, init_engine, session_scope, tenant_session


def _resolve_user(username: str):
    from sqlalchemy import select

    from .models import User

    with control_session() as db:
        u = db.scalar(select(User).where(User.username == username))
        if u is None:
            print(f"user not found: {username}", file=sys.stderr)
            return None
        if u.status != "active":
            print(f"user {username} is not active (status={u.status})", file=sys.stderr)
            return None
        return (u.id, u.tenant_schema)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m app.cli")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("set-password")
    sp.add_argument("--username", default=None)
    sp.add_argument("--password-stdin", action="store_true")
    br = sub.add_parser("backup-record", help="used by scripts/backup.sh once a backup is complete")
    br.add_argument("--bytes", type=int, required=True)
    cu = sub.add_parser("create-user")
    cu.add_argument("--username", required=True)
    cu.add_argument("--role", choices=("user", "admin"), default="user")
    cu.add_argument("--password-stdin", action="store_true")
    du = sub.add_parser("disable-user")
    du.add_argument("--username", required=True)
    eu = sub.add_parser("enable-user")
    eu.add_argument("--username", required=True)
    ct = sub.add_parser("create-token")
    ct.add_argument("--username", default=None)
    ct.add_argument("--name", required=True)
    ct.add_argument("--expires-days", type=int, default=None)
    ct.add_argument("--conversation", action="append", default=[], help="conversation id (repeatable)")
    ct.add_argument("--all-conversations", action="store_true",
                    help="explicitly allow every conversation, including future ones")
    rt = sub.add_parser("revoke-token")
    rt.add_argument("--username", default=None)
    rt.add_argument("token_id")
    mc = sub.add_parser("create-mock-connection")
    mc.add_argument("--username", default=None)
    mc.add_argument("--account", required=True)
    mc.add_argument("--name", default="Mock IM")
    mc.add_argument("--secret-env", default="MOCK_IM_WEBHOOK_SECRET")
    im = sub.add_parser("ingest-mock")
    im.add_argument("--connection", required=True)
    im.add_argument("file", type=Path)
    sub.add_parser("staging-cleanup")
    sub.add_parser("unlock-login")
    be = sub.add_parser("blobs-export")
    be.add_argument("--output", type=Path, default=None, help="tar.gz path (default: binary stdout)")
    sub.add_parser("blobs-check-target", help="verify empty S3 restore destination")
    bi = sub.add_parser("blobs-import")
    bi.add_argument("--input", type=Path, default=None, help="tar.gz path (default: binary stdin)")
    bi.add_argument("--wipe", action="store_true", help="local storage only: delete existing keys after archive validation")
    bi.add_argument("--check-only", action="store_true", help="validate archive without changing storage")
    sub.add_parser("restore-reconcile")
    args = ap.parse_args(argv)

    settings = get_settings()
    settings.ensure_dirs()
    if args.cmd == "blobs-export":
        from .storage.archives import WEBHOOK_KEY_MEMBER, export_blobs
        from .storage.blobs import build_blob_store

        store = build_blob_store(settings, read_only=True)
        out_stream = open(args.output, "wb") if args.output else sys.stdout.buffer
        try:
            export_blobs(store, out_stream, webhook_key_path=settings.data_dir / WEBHOOK_KEY_MEMBER)
        finally:
            if args.output:
                out_stream.close()
        return 0
    if args.cmd == "blobs-check-target":
        from .storage.archives import check_import_target
        from .storage.blobs import build_blob_store

        store = build_blob_store(settings)
        if store.kind != "minio":
            raise ValueError("expected an S3 restore destination")
        check_import_target(store)
        return 0
    if args.cmd == "blobs-import":
        from .storage.archives import WEBHOOK_KEY_MEMBER, import_blobs, validated_archive
        from .storage.blobs import build_blob_store

        in_stream = open(args.input, "rb") if args.input else sys.stdin.buffer
        try:
            with validated_archive(in_stream, settings.tmp_dir) as archive:
                if args.check_only:
                    return 0
                store = build_blob_store(settings)
                restored = import_blobs(
                    store,
                    archive,
                    wipe=args.wipe,
                    webhook_key_dest=settings.data_dir / WEBHOOK_KEY_MEMBER,
                )
        finally:
            if args.input:
                in_stream.close()
        print(json.dumps({"restored_blobs": restored, "backend": store.kind}), file=sys.stderr)
        return 0
    if args.cmd == "restore-reconcile":
        from .storage.archives import reconcile_restored_state

        init_engine(settings.database_url)
        summary = reconcile_restored_state(settings)
        print(json.dumps(summary), file=sys.stderr)
        return 0

    init_engine(settings.database_url)

    if args.cmd == "backup-record":
        from .services.backups import record_backup

        with control_session() as db:
            record_backup(db, args.bytes)
        return 0
    if args.cmd == "set-password":
        from sqlalchemy import select

        from .models import User
        from .security import revoke_user_download_grants, set_password

        username = args.username or settings.admin_username
        pw = sys.stdin.readline().rstrip("\n") if args.password_stdin else getpass.getpass("New password: ")
        if len(pw) < 10:
            print("password must be at least 10 characters", file=sys.stderr)
            return 2
        with control_session() as db:
            existing = db.scalar(select(User).where(User.username == username))
            if existing is None:
                print(f"user not found: {username} (use `python -m app.cli create-user --username {username}` to create a new user with its schema)", file=sys.stderr)
                return 2
            set_password(db, username, pw)
            uid, sc, st = existing.id, existing.tenant_schema, existing.status
        revoke_user_download_grants(uid, sc, st)
        print(f"password set for {username}")
    elif args.cmd == "create-user":
        from sqlalchemy import func, select

        from . import provisioner
        from .db import tenant_schema_for
        from .models import User, new_tenant_key
        from .security import hash_password
        from .services.users import validate_username

        try:
            username = validate_username(args.username)
        except Exception as e:
            print(str(e), file=sys.stderr)
            return 2
        pw = sys.stdin.readline().rstrip("\n") if args.password_stdin else getpass.getpass("Password: ")
        if len(pw) < 10:
            print("password must be at least 10 characters", file=sys.stderr)
            return 2
        with control_session() as db:
            if db.scalar(select(User.id).where(func.lower(User.username) == username.lower())) is not None:
                print(f"username already exists: {username}", file=sys.stderr)
                return 2
            u = User(
                username=username,
                password_hash=hash_password(pw),
                role=args.role,
                status="provisioning",
                tenant_schema="__pending__",
                tenant_key=new_tenant_key(),
            )
            db.add(u)
            db.flush()
            u.tenant_schema = tenant_schema_for(u.id)
            uid, sc = u.id, u.tenant_schema
        provisioner.provision_user_schema(settings.database_url, uid, sc)
        print(json.dumps({"id": uid, "username": username, "role": args.role, "tenant_schema": sc}))
    elif args.cmd == "disable-user":
        from sqlalchemy import select, update

        from . import clock
        from .models import User, WebSession
        from .security import revoke_user_download_grants

        with control_session() as db:
            u = db.scalar(select(User).where(User.username == args.username))
            if u is None:
                print(f"user not found: {args.username}", file=sys.stderr)
                return 2
            now = clock.now()
            u.disabled_at = now
            uid, sc, st = u.id, u.tenant_schema, u.status
            db.execute(
                update(WebSession)
                .where(WebSession.user_id == u.id, WebSession.revoked_at.is_(None))
                .values(revoked_at=now)
            )
        revoke_user_download_grants(uid, sc, st)
        print(f"disabled {args.username}")
    elif args.cmd == "enable-user":
        from sqlalchemy import select

        from .models import User

        with control_session() as db:
            u = db.scalar(select(User).where(User.username == args.username))
            if u is None:
                print(f"user not found: {args.username}", file=sys.stderr)
                return 2
            u.disabled_at = None
        print(f"enabled {args.username}")
    elif args.cmd == "create-token":
        from .security import create_api_token

        from datetime import timedelta

        from . import clock

        if bool(args.conversation) == args.all_conversations:
            print("give either --conversation ID (repeatable) or --all-conversations", file=sys.stderr)
            return 2
        target = _resolve_user(args.username or settings.admin_username)
        if target is None:
            return 2
        exp = clock.now() + timedelta(days=args.expires_days) if args.expires_days else None
        with tenant_session(target[0], target[1]) as db:
            from sqlalchemy import select

            from .models import Conversation

            found = set(db.scalars(select(Conversation.id).where(Conversation.id.in_(args.conversation),
                                                                 Conversation.deleted_at.is_(None))))
            missing = [c for c in args.conversation if c not in found]
            if missing:
                print(f"conversation(s) not found: {', '.join(missing)}", file=sys.stderr)
                return 2
            tok, raw = create_api_token(db, args.name, exp, conversation_ids=args.conversation,
                                        all_conversations=args.all_conversations)
            print(json.dumps({"id": tok.id, "token": raw, "expires_at": exp.isoformat() if exp else None,
                              "conversations": "all" if args.all_conversations else args.conversation}))
    elif args.cmd == "unlock-login":
        from sqlalchemy import delete

        from .models import LoginThrottleEntry

        with control_session() as db:
            n = db.execute(delete(LoginThrottleEntry)).rowcount
        print(f"cleared {n} login-throttle entries")
    elif args.cmd == "revoke-token":
        from .security import revoke_api_token

        target = _resolve_user(args.username or settings.admin_username)
        if target is None:
            return 2
        with tenant_session(target[0], target[1]) as db:
            print("revoked" if revoke_api_token(db, args.token_id) else "not found / already revoked")
    elif args.cmd == "create-mock-connection":
        from .models import ImConnection

        target = _resolve_user(args.username or settings.admin_username)
        if target is None:
            return 2
        with control_session() as db:
            c = ImConnection(provider="mock", external_account_id=args.account, display_name=args.name,
                             target_user_id=target[0],
                             config={"secret_env": {"webhook_secret": args.secret_env}})
            db.add(c)
            db.flush()
            print(json.dumps({"id": c.id, "webhook_path": f"/api/im/webhooks/{c.id}"}))
    elif args.cmd == "ingest-mock":
        from .messaging.ingest import IngestionService
        from .messaging.mock import MockAdapter
        from .messaging.registry import build_adapters
        from .storage.blobs import build_blob_store

        adapters = build_adapters()
        mock: MockAdapter = adapters["mock"]  # type: ignore[assignment]
        svc = IngestionService(settings, build_blob_store(settings), adapters)
        data = json.loads(args.file.read_text(encoding="utf-8"))
        for d in data if isinstance(data, list) else [data]:
            print(json.dumps(svc.ingest(mock.event_from_dict(args.connection, d)), ensure_ascii=False))
    elif args.cmd == "staging-cleanup":
        from .staging.registry import build_registry
        from .staging.service import run_cleanup

        print(json.dumps(run_cleanup(settings, build_registry(settings))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
