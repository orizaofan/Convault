"""Temporary staging provider contract.

Staging holds *copies* of export archives / transfer artifacts with a TTL.
Primary conversation attachments are never stored or deleted through it.

Provider rules:
  * `delete()` must be idempotent: an already-missing object is success.
  * `delete()` returns only after the provider's API confirmed the deletion;
    the service additionally re-checks with `stat()` before marking deleted.
  * Errors raise TransientStagingError (retry with backoff) or
    PermanentStagingError (still retried, but surfaced as needing attention).
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any


class StagingError(Exception):
    transient = True


class TransientStagingError(StagingError):
    transient = True


class PermanentStagingError(StagingError):
    transient = False


class ProviderNotConfigured(StagingError):
    transient = False


@dataclass
class RemoteRef:
    staged_id: str
    object_name: str
    remote_id: str | None = None
    version: str | None = None


@dataclass
class RemoteObject:
    remote_id: str
    location: str
    size_bytes: int | None = None
    sha256: str | None = None
    version: str | None = None
    staged_id: str | None = None
    created_at: datetime | None = None
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class ProviderCapabilities:
    download_methods: list[str]  # "signed_url" and/or "proxy"
    max_signed_url_ttl_seconds: int | None
    permanent_delete: bool
    listing: bool
    expiry_mechanism: str
    notes: str = ""

    def as_dict(self) -> dict[str, Any]:
        return self.__dict__.copy()


class StagingProvider(ABC):
    name: str = "abstract"
    label: str = ""
    connection: str = "default"
    # Whether this adapter's code path was exercised against the real provider
    # in this repository's test runs. Reported honestly in the UI/status API.
    live_verification: str = "unverified"

    @abstractmethod
    def capabilities(self) -> ProviderCapabilities: ...

    @abstractmethod
    def test_access(self) -> dict[str, Any]:
        """Perform a real, minimal round-trip against the provider and report the result."""

    @abstractmethod
    def upload(self, local_path: Path, ref: RemoteRef, size: int, sha256: str, content_type: str) -> RemoteObject: ...

    @abstractmethod
    def stat(self, ref: RemoteRef) -> RemoteObject | None:
        """Return the object, or None if it does not exist."""

    @abstractmethod
    def delete(self, ref: RemoteRef) -> None: ...

    def signed_url(self, ref: RemoteRef, ttl_seconds: int, filename: str) -> str | None:
        return None

    def open_stream(self, ref: RemoteRef) -> Iterator[bytes]:
        raise PermanentStagingError(f"{self.name} does not support proxied downloads")

    def list_owned(self) -> Iterator[RemoteObject]:
        """Objects this app instance created (for orphan reconciliation)."""
        return iter(())

    def cleanup_partial(self, ref: RemoteRef) -> None:
        """Abort incomplete multipart/resumable uploads for this ref, if applicable."""
        return None

    def describe(self) -> dict[str, Any]:
        return {
            "provider": self.name,
            "connection": self.connection,
            "label": self.label,
            "capabilities": self.capabilities().as_dict(),
            "live_verification": self.live_verification,
        }
