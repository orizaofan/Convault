"""Application configuration, loaded from environment variables (prefix-free).

Secrets (passwords, cloud keys) are only read from the environment or from files
referenced by the environment; they are never written to the database or logs.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

GIB = 1024**3


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=None, extra="ignore", case_sensitive=False)

    # --- core -----------------------------------------------------------------
    database_url: str = "postgresql+psycopg://convault:convault@localhost:5432/convault"
    data_dir: Path = Path("./data")
    # Externally reachable base URL used in every link handed to agents/browsers.
    public_base_url: str = "http://localhost:8080"
    log_level: str = "INFO"
    serve_frontend_dir: Path | None = None
    ui_asset_archive: Path | None = None

    # Apple push is opt-in. The API and worker must use the same topic and key.
    apns_environment: str = ""
    apns_topic: str = ""
    apns_team_id: str = ""
    apns_key_id: str = ""
    apns_key_file: Path | None = None

    @property
    def apns_enabled(self) -> bool:
        return bool(self.apns_environment in ("development", "production") and self.apns_topic
                    and self.apns_team_id and self.apns_key_id and self.apns_key_file
                    and self.apns_key_file.is_file())

    # --- bootstrap admin (single-user V1) --------------------------------------
    admin_username: str = "admin"
    admin_password: SecretStr | None = None

    # --- optional Google OAuth 2.0 (off unless both ID & secret are set) -------
    google_client_id: str | None = None
    google_client_secret: SecretStr | None = None
    # Optional comma-separated email addresses or verified Workspace domains allowed to
    # self-register via Google without an explicit signup invitation link (`cvr_...`).
    google_allowed_emails: str = ""
    google_allowed_domains: str = ""

    # --- sessions ------------------------------------------------------------
    session_ttl_hours: int = 24 * 30
    # "auto" => Secure cookies when public_base_url is https.
    cookie_secure: str = "auto"
    # Login throttle (persistent, see security/auth.py): per client address and global.
    login_max_failures: int = 10
    login_captcha_after_failures: int = Field(default=2, ge=0)
    login_lockout_seconds: int = 300
    login_lockout_max_seconds: int = 3600
    login_global_max_failures: int = 100
    login_global_lockout_seconds: int = 120
    login_global_lockout_max_seconds: int = 900
    login_failure_window_seconds: int = 900
    # Per-process admission bounds; the proxy adds shared limits across workers.
    login_max_concurrent: int = Field(default=4, ge=1, le=32)
    login_attempt_burst: int = Field(default=20, ge=1, le=100)
    login_attempt_window_seconds: int = Field(default=60, ge=1, le=3600)
    login_admission_max_clients: int = Field(default=4096, ge=1, le=65536)
    registration_max_concurrent: int = Field(default=2, ge=1, le=32)
    registration_attempt_burst: int = Field(default=5, ge=1, le=100)
    registration_attempt_window_seconds: int = Field(default=300, ge=1, le=3600)
    # Interactive API docs (/api/docs, /api/openapi.json); off in production.
    api_docs_enabled: bool = False
    # Tests only: run tenant schema provisioning inline instead of waiting for the `provisioner` container.
    inline_provisioning: bool = False

    # --- temporary design preview (all off unless set) -------------------------
    # Production side: an isolated preview copy (its own database, synthetic data) that the signed-in
    # web user reaches at /design-preview/; the proxy sends design_preview_secret with every request.
    design_preview_url: str | None = None
    design_preview_secret: SecretStr | None = None
    # Preview side only: a request carrying this value (sent by the production proxy, which has already
    # authenticated the user and checked CSRF) acts as this copy's web user. Never set it in production.
    design_preview_trust_secret: SecretStr | None = None

    # --- request limits ------------------------------------------------------
    # Bodies are buffered up to this size before routing (uploads are streamed separately).
    max_request_body_bytes: int = 1024 * 1024
    max_webhook_body_bytes: int = 16 * 1024 * 1024
    # Outbound agent wake-up webhooks (services/webhooks.py): HTTPS + global IPs only by default.
    webhook_allow_private: bool = False
    webhook_timeout_seconds: int = 10
    # Optional declarative JSON file with custom risk-reminder rules (services/risk_signals.py).
    risk_rules_file: Path | None = None

    # --- uploads / storage ---------------------------------------------------
    # Durable attachment backend: "local" (/data/blobs) or "minio" (bundled or external S3-compatible; "s3" alias).
    blob_backend: str = "local"
    minio_endpoint_url: str = "http://minio:9000"
    minio_region: str = "us-east-1"
    minio_bucket: str = "convault-blobs"
    minio_prefix: str = ""
    minio_access_key: SecretStr | None = None
    minio_secret_key: SecretStr | None = None
    minio_indexer_access_key: SecretStr | None = None
    minio_indexer_secret_key: SecretStr | None = None
    minio_root_user: str | None = None
    minio_root_password: SecretStr | None = None
    minio_force_path_style: bool = True
    minio_auto_create_bucket: bool = True
    blob_cache_max_bytes: int = 2 * GIB

    max_upload_bytes: int = 2 * GIB
    storage_quota_bytes: int = 0  # 0 = unlimited (fallback when per-user/space quota is None; keeps admin unlimited)
    # Default storage quotas applied automatically to newly invited/registered users & newly created shared spaces
    # (0 = unlimited; overridable live in Settings -> 用户管理 without restarting containers).
    default_user_quota_bytes: int = 2 * GIB
    default_space_quota_bytes: int = 5 * GIB
    max_attachments_per_message: int = 50
    max_message_chars: int = 100_000
    staged_upload_abandon_hours: int = 24
    # Resumable upload sessions (web UI and Recorder tokens). MAX_UPLOAD_BYTES is the per-file limit;
    # each chunk is its own HTTP request, so a proxy's per-request body limit (Cloudflare: 100 MB on
    # most plans) only has to exceed the chunk size.
    upload_chunk_bytes: int = 8 * 1024 * 1024  # recommended chunk size
    upload_max_chunk_bytes: int = 32 * 1024 * 1024  # largest accepted chunk request
    # Private temporary bucket, separate from the archive. Explicit pilot users only.
    gcs_upload_bucket: str = Field(default="", pattern=r"^(?:[a-z0-9][a-z0-9_-]{1,61}[a-z0-9])?$")
    gcs_upload_user_ids: str = ""

    upload_session_ttl_seconds: int = 24 * 3600
    upload_capability_ttl_seconds: int = 1800  # short-lived per-upload capability (cvu_), renewable over MCP
    upload_max_open_sessions: int = 100  # per web user (Recorder tokens: recorder_max_open_uploads)
    upload_min_free_bytes: int = 1024**3  # refuse new sessions that would leave less disk free
    # Whole-file PUT /api/agent-uploads/{id} (Recorder compatibility): files up to this size only.
    single_request_upload_max_bytes: int = 95 * 1024 * 1024
    partial_upload_max_age_minutes: int = 60
    thumbnail_max_source_bytes: int = 50 * 1024 * 1024
    thumbnail_max_pixels: int = 50_000_000
    thumbnail_max_concurrency: int = 2

    # --- Recorder tokens (MCP writes) ------------------------------------------
    recorder_max_note_chars: int = 20_000
    recorder_max_conversations_per_day: int = 30  # per token
    recorder_max_messages_per_minute: int = 20  # per token
    recorder_max_messages_per_hour: int = 300  # per token
    recorder_max_uploads_per_hour: int = 60  # upload sessions started, per token
    recorder_max_open_uploads: int = 10  # not yet attached/cancelled/expired, per token
    recorder_idempotency_retention_days: int = 7

    # --- exports / downloads -------------------------------------------------
    export_ttl_hours: int = 24
    max_active_exports: int = 4  # pending + building, all conversations
    max_live_exports_per_conversation: int = 10
    export_min_free_bytes: int = 1024**3  # keep this much disk free when building
    download_url_ttl_seconds: int = 900
    download_url_max_ttl_seconds: int = 24 * 3600

    # --- worker --------------------------------------------------------------
    worker_poll_seconds: float = 2.0
    job_lease_seconds: int = 600
    work_question_ttl_hours: int = 72
    staging_cleanup_interval_seconds: int = 30
    staging_reconcile_interval_seconds: int = 3600
    maintenance_interval_seconds: int = 300

    # --- content index (services/content_index.py; run by the `indexer` worker) ---
    # Each file is processed by its own child process with these bounds; anything beyond them
    # becomes a clear per-file status (partial / failed / unsupported), never a stuck worker.
    task_reader_socket: Path | None = None
    index_max_file_bytes: int = 200 * 1024 * 1024  # PDF and DOCX
    index_max_text_bytes: int = 20 * 1024 * 1024  # TXT / Markdown
    index_max_image_bytes: int = 50 * 1024 * 1024
    index_max_image_pixels: int = 50_000_000
    index_max_pdf_pages: int = 1000
    index_max_ocr_pages: int = 100  # scanned pages per PDF
    index_max_chars: int = 2_000_000  # extracted text kept per file
    index_max_docx_xml_bytes: int = 200 * 1024 * 1024  # uncompressed document.xml (zip bomb guard)
    index_file_timeout_seconds: int = 900
    index_child_memory_bytes: int = 3 * 1024**3  # decoder memory limit (address space on Linux, resident memory on macOS)
    index_ocr_threads: int = 2

    # --- messaging adapters --------------------------------------------------
    # Outbound IM messages are never sent unless explicitly enabled.
    outbound_messaging_enabled: bool = False
    # The mock adapter (synthetic test traffic) accepts webhooks only when explicitly enabled.
    im_mock_enabled: bool = False

    # --- temporary staging ---------------------------------------------------
    staging_instance_id: str = "default"
    staging_default_ttl_hours: int = 24
    staging_max_ttl_hours: int = 24 * 7
    staging_delete_backoff_base_seconds: int = 30
    staging_delete_backoff_max_seconds: int = 3600
    staging_overdue_grace_seconds: int = 900

    staging_local_enabled: bool = True

    staging_gdrive_enabled: bool = False
    staging_gdrive_credentials_file: Path | None = None
    staging_gdrive_folder_id: str | None = None
    staging_gdrive_folder_name: str = "convault-staging"
    staging_gdrive_scope: str = "https://www.googleapis.com/auth/drive.file"

    staging_oss_enabled: bool = False
    staging_oss_endpoint: str | None = None  # e.g. https://oss-cn-hangzhou.aliyuncs.com
    staging_oss_region: str | None = None  # e.g. cn-hangzhou (enables V4 signing)
    staging_oss_bucket: str | None = None
    staging_oss_prefix: str = "convault-staging/"
    staging_oss_access_key_id: SecretStr | None = None
    staging_oss_access_key_secret: SecretStr | None = None
    staging_oss_security_token: SecretStr | None = None

    staging_s3_enabled: bool = False
    staging_s3_endpoint_url: str | None = None
    staging_s3_region: str = "us-east-1"
    staging_s3_bucket: str | None = None
    staging_s3_prefix: str = "convault-staging/"
    staging_s3_access_key_id: SecretStr | None = None
    staging_s3_secret_access_key: SecretStr | None = None
    staging_s3_force_path_style: bool = True

    @field_validator("public_base_url")
    @classmethod
    def _strip_slash(cls, v: str) -> str:
        return v.rstrip("/")

    @field_validator("blob_backend")
    @classmethod
    def _normalize_blob_backend(cls, v: str) -> str:
        norm = (v or "local").strip().lower()
        if norm not in ("local", "minio", "s3"):
            raise ValueError("BLOB_BACKEND must be 'local' or 'minio' (or 's3')")
        return "minio" if norm == "s3" else norm

    # --- derived paths -------------------------------------------------------
    @property
    def effective_blob_backend(self) -> str:
        return "minio" if (self.blob_backend or "").strip().lower() in ("minio", "s3") else "local"

    @property
    def blobs_dir(self) -> Path:
        return self.data_dir / "blobs"

    @property
    def blob_cache_dir(self) -> Path:
        return self.data_dir / "blob-cache"

    @property
    def tmp_dir(self) -> Path:
        return self.data_dir / "tmp"

    @property
    def resumable_dir(self) -> Path:
        """Partial files of upload sessions (kept across requests until finalized or cleaned up)."""
        return self.data_dir / "uploads"

    @property
    def exports_dir(self) -> Path:
        return self.data_dir / "exports"

    @property
    def derived_dir(self) -> Path:
        return self.data_dir / "derived"

    @property
    def staging_local_dir(self) -> Path:
        return self.data_dir / "staging-local"

    @property
    def secure_cookies(self) -> bool:
        if self.cookie_secure == "auto":
            return self.public_base_url.startswith("https://")
        return self.cookie_secure.lower() in ("1", "true", "yes")

    def gcs_upload_allowed(self, user_id: int | None) -> bool:
        return bool(self.gcs_upload_bucket and user_id and
                    str(user_id) in {v.strip() for v in self.gcs_upload_user_ids.split(",")})

    @property
    def google_oauth_enabled(self) -> bool:
        cid = (self.google_client_id or "").strip()
        sec = self.google_client_secret.get_secret_value().strip() if self.google_client_secret else ""
        return bool(cid and sec)

    @property
    def google_allowed_email_set(self) -> frozenset[str]:
        return frozenset(e.strip().lower() for e in (self.google_allowed_emails or "").split(",") if e.strip())

    @property
    def google_allowed_domain_set(self) -> frozenset[str]:
        return frozenset(
            d.strip().lower().lstrip("@")
            for d in (self.google_allowed_domains or "").split(",")
            if d.strip().lstrip("@")
        )

    def ensure_dirs(self) -> None:
        for d in (
            self.blobs_dir,
            self.blob_cache_dir,
            self.tmp_dir,
            self.resumable_dir,
            self.exports_dir,
            self.derived_dir,
            self.staging_local_dir,
        ):
            d.mkdir(parents=True, exist_ok=True)


@lru_cache
def get_settings() -> Settings:
    return Settings()
