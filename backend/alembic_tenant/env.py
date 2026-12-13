"""Alembic environment for per-user tenant schemas (`u_<user_id>`)."""

from logging.config import fileConfig

from alembic import context
from sqlalchemy import create_engine, pool, text

from app.config import get_settings
from app.db import validate_tenant_schema
from app.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = Base.metadata


def _url() -> str:
    return config.attributes.get("database_url") or get_settings().database_url


def _schema() -> str:
    raw = config.attributes.get("tenant_schema") or config.get_main_option("tenant_schema") or ""
    return validate_tenant_schema(raw)


def run_migrations_offline() -> None:
    schema = _schema()
    context.configure(
        url=_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        version_table_schema=schema,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    schema = _schema()
    engine = create_engine(_url(), poolclass=pool.NullPool)
    with engine.connect() as connection:
        connection.execute(text(f"CREATE SCHEMA IF NOT EXISTS {schema}"))
        connection.commit()
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            version_table_schema=schema,
        )
        with context.begin_transaction():
            connection.execute(text(f"SET LOCAL search_path TO {schema}, public"))
            # Preserve only active bearer identities when the same transaction
            # crosses both the published revocation and scoped-compatibility revisions.
            if schema.startswith("s_") and context.get_context().get_current_revision() in (
                "t0004_space_authors", "t0005_project_access"
            ):
                connection.execute(text("LOCK TABLE api_tokens IN SHARE ROW EXCLUSIVE MODE"))
                connection.execute(text("""
                    CREATE TEMP TABLE pre_role_tokens ON COMMIT DROP AS
                    SELECT id FROM api_tokens WHERE token_prefix <> 'org-agent'
                      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
                """))
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
