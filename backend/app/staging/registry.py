"""Builds the set of configured staging providers. Cloud providers are opt-in."""

from __future__ import annotations

import logging
from typing import Any

from ..config import Settings
from .base import StagingError, StagingProvider

log = logging.getLogger(__name__)

KNOWN = {
    "local": "本地临时目录",
    "gdrive": "Google Drive",
    "oss": "阿里云 OSS",
    "s3": "S3 兼容对象存储",
}


class StagingRegistry:
    def __init__(self, providers: dict[str, StagingProvider] | None = None, errors: dict[str, str] | None = None,
                 enabled: dict[str, bool] | None = None):
        self.providers: dict[str, StagingProvider] = providers or {}
        self.errors: dict[str, str] = errors or {}
        self.enabled: dict[str, bool] = enabled or {k: k in self.providers for k in KNOWN}

    def get(self, name: str) -> StagingProvider:
        if name not in self.providers:
            reason = self.errors.get(name) or ("not enabled" if not self.enabled.get(name) else "unavailable")
            raise StagingError(f"staging provider '{name}' is not available: {reason}")
        return self.providers[name]

    def describe(self) -> list[dict[str, Any]]:
        out = []
        for name, label in KNOWN.items():
            p = self.providers.get(name)
            if p is not None:
                out.append({**p.describe(), "enabled": True, "configured": True, "error": None})
            else:
                out.append({"provider": name, "label": label, "enabled": self.enabled.get(name, False),
                            "configured": False, "error": self.errors.get(name)})
        return out


def build_registry(settings: Settings) -> StagingRegistry:
    providers: dict[str, StagingProvider] = {}
    errors: dict[str, str] = {}
    enabled = {
        "local": settings.staging_local_enabled,
        "gdrive": settings.staging_gdrive_enabled,
        "oss": settings.staging_oss_enabled,
        "s3": settings.staging_s3_enabled,
    }
    if enabled["local"]:
        from .local import LocalStagingProvider

        providers["local"] = LocalStagingProvider(settings.staging_local_dir, settings.staging_instance_id)
    factories = {}
    if enabled["gdrive"]:
        from .gdrive import GoogleDriveProvider

        factories["gdrive"] = GoogleDriveProvider
    if enabled["oss"]:
        from .oss import AliyunOSSProvider

        factories["oss"] = AliyunOSSProvider
    if enabled["s3"]:
        from .s3 import S3CompatibleProvider

        factories["s3"] = S3CompatibleProvider
    for name, factory in factories.items():
        try:
            providers[name] = factory(settings)
        except Exception as e:  # noqa: BLE001 — misconfiguration should not stop the app
            errors[name] = f"{type(e).__name__}: {e}"
            log.warning("staging provider %s unavailable: %s", name, errors[name])
    return StagingRegistry(providers, errors, enabled)
