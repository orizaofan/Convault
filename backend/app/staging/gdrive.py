"""Google Drive staging adapter (Drive API v3 over google-auth's AuthorizedSession).

Credential model
  * STAGING_GDRIVE_CREDENTIALS_FILE points to either
      - an OAuth "authorized_user" JSON (client id/secret + refresh token), or
      - a service-account JSON (use with a Shared Drive: service accounts have
        no My Drive storage quota).
  * Default scope `drive.file`: the app can only see/modify files it created
    (or that were explicitly opened with it). That is the main guard against
    touching unrelated Drive files.

Storage location
  * A dedicated folder. If STAGING_GDRIVE_FOLDER_ID is unset the adapter finds
    or creates an app-tagged folder named STAGING_GDRIVE_FOLDER_NAME.
  * Every uploaded file carries appProperties
      convault_app=convault, convault_instance=<id>, convault_staged_id=<id>.
    Deletion refuses any file without matching appProperties.

Access & deletion
  * Files are private; no permissions are ever created ("anyone with the link"
    sharing is never enabled). Agents download through the application, which
    streams `files.get?alt=media` with its own credentials.
  * Expiry deletion uses `files.delete`, which PERMANENTLY deletes (bypasses
    trash) for files the app owns (or, on Shared Drives, with organizer/content
    manager rights). Moving to trash is not considered deletion. A 404 after
    delete is treated as confirmed deletion.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Any

from ..config import Settings
from .base import (
    PermanentStagingError,
    ProviderCapabilities,
    ProviderNotConfigured,
    RemoteObject,
    RemoteRef,
    StagingProvider,
    TransientStagingError,
)

API = "https://www.googleapis.com/drive/v3"
UPLOAD_API = "https://www.googleapis.com/upload/drive/v3"
FOLDER_MIME = "application/vnd.google-apps.folder"
CHUNK = 8 * 1024 * 1024  # multiple of 256 KiB as required by resumable uploads
FILE_FIELDS = "id,name,size,sha256Checksum,md5Checksum,trashed,appProperties,parents,createdTime"
_SAFE_Q = re.compile(r"['\\]")


def _q(v: str) -> str:
    return _SAFE_Q.sub(lambda m: "\\" + m.group(0), v)


class GoogleDriveProvider(StagingProvider):
    name = "gdrive"
    label = "Google Drive"
    live_verification = "unverified (no Google credentials in the development environment)"

    def __init__(self, settings: Settings, session: Any | None = None):
        self.settings = settings
        self.instance = settings.staging_instance_id
        self._folder_id: str | None = settings.staging_gdrive_folder_id
        if session is not None:
            self.session = session
            return
        path = settings.staging_gdrive_credentials_file
        if not path or not Path(path).is_file():
            raise ProviderNotConfigured("Google Drive requires STAGING_GDRIVE_CREDENTIALS_FILE (OAuth authorized_user or service account JSON)")
        from google.auth.transport.requests import AuthorizedSession

        info = json.loads(Path(path).read_text())
        scopes = [settings.staging_gdrive_scope]
        if info.get("type") == "service_account":
            from google.oauth2 import service_account

            creds = service_account.Credentials.from_service_account_info(info, scopes=scopes)
        elif info.get("type") == "authorized_user":
            from google.oauth2.credentials import Credentials

            creds = Credentials.from_authorized_user_info(info, scopes=scopes)
        else:
            raise ProviderNotConfigured("unsupported Google credentials file type (expected service_account or authorized_user)")
        self.session = AuthorizedSession(creds)

    # ------------------------------------------------------------ helpers
    def _req(self, method: str, url: str, *, ok=(200,), **kw) -> Any:
        try:
            r = self.session.request(method, url, timeout=kw.pop("timeout", 60), **kw)
        except Exception as e:  # noqa: BLE001 — transport errors
            raise TransientStagingError(f"Drive transport error: {type(e).__name__}: {e}") from e
        if r.status_code in ok:
            return r
        detail = (r.text or "")[:500]
        if r.status_code in (429, 500, 502, 503, 504) or (r.status_code == 403 and "rateLimit" in detail):
            raise TransientStagingError(f"Drive {r.status_code}: {detail}")
        raise PermanentStagingError(f"Drive {r.status_code}: {detail}")

    def _app_props(self, staged_id: str | None = None) -> dict[str, str]:
        p = {"convault_app": "convault", "convault_instance": self.instance}
        if staged_id:
            p["convault_staged_id"] = staged_id
        return p

    def _is_owned(self, f: dict[str, Any]) -> bool:
        ap = f.get("appProperties") or {}
        return ap.get("convault_app") == "convault" and ap.get("convault_instance") == self.instance

    def folder_id(self) -> str:
        if self._folder_id:
            return self._folder_id
        q = (
            f"mimeType='{FOLDER_MIME}' and trashed=false and name='{_q(self.settings.staging_gdrive_folder_name)}' "
            f"and appProperties has {{ key='convault_app' and value='convault' }}"
        )
        r = self._req("GET", f"{API}/files", params={"q": q, "fields": "files(id,name)", "supportsAllDrives": "true",
                                                      "includeItemsFromAllDrives": "true", "pageSize": 10})
        files = r.json().get("files", [])
        if files:
            self._folder_id = files[0]["id"]
        else:
            r = self._req("POST", f"{API}/files", params={"supportsAllDrives": "true", "fields": "id"},
                          json={"name": self.settings.staging_gdrive_folder_name, "mimeType": FOLDER_MIME,
                                "appProperties": {"convault_app": "convault"}})
            self._folder_id = r.json()["id"]
        return self._folder_id

    def _obj(self, f: dict[str, Any]) -> RemoteObject:
        return RemoteObject(
            remote_id=f["id"],
            location=f"gdrive://{f['id']}",
            size_bytes=int(f["size"]) if f.get("size") is not None else None,
            sha256=f.get("sha256Checksum"),
            staged_id=(f.get("appProperties") or {}).get("convault_staged_id"),
            created_at=datetime.fromisoformat(f["createdTime"].replace("Z", "+00:00")) if f.get("createdTime") else None,
            extra={"trashed": f.get("trashed", False), "name": f.get("name"), "object_name": f.get("name")},
        )

    def _find_by_staged_id(self, staged_id: str) -> list[dict[str, Any]]:
        q = (
            f"'{_q(self.folder_id())}' in parents and "
            f"appProperties has {{ key='convault_staged_id' and value='{_q(staged_id)}' }} and "
            f"appProperties has {{ key='convault_instance' and value='{_q(self.instance)}' }}"
        )
        r = self._req("GET", f"{API}/files", params={"q": q, "fields": f"files({FILE_FIELDS})", "supportsAllDrives": "true",
                                                      "includeItemsFromAllDrives": "true", "pageSize": 100})
        return r.json().get("files", [])

    # --------------------------------------------------------------- API
    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            download_methods=["proxy"],
            max_signed_url_ttl_seconds=None,
            permanent_delete=True,
            listing=True,
            expiry_mechanism="application cleanup worker (files.delete = permanent deletion, not trash)",
            notes="Files stay private; agents download via authenticated application streaming.",
        )

    def test_access(self) -> dict[str, Any]:
        about = self._req("GET", f"{API}/about", params={"fields": "user(emailAddress,displayName)"}).json()
        fid = self.folder_id()
        return {"ok": True, "detail": f"authenticated as {about.get('user', {}).get('emailAddress', '?')}; folder {fid}"}

    def upload(self, local_path: Path, ref: RemoteRef, size: int, sha256: str, content_type: str) -> RemoteObject:
        meta = {"name": ref.object_name, "parents": [self.folder_id()], "appProperties": {**self._app_props(ref.staged_id), "convault_sha256": sha256}}
        r = self._req(
            "POST", f"{UPLOAD_API}/files",
            params={"uploadType": "resumable", "supportsAllDrives": "true", "fields": FILE_FIELDS},
            headers={"X-Upload-Content-Type": content_type, "X-Upload-Content-Length": str(size),
                     "Content-Type": "application/json; charset=UTF-8"},
            data=json.dumps(meta),
        )
        session_url = r.headers["Location"]
        result: dict[str, Any] | None = None
        with open(local_path, "rb") as f:
            offset = 0
            while True:
                chunk = f.read(CHUNK)
                end = offset + len(chunk) - 1
                headers = {"Content-Length": str(len(chunk))}
                headers["Content-Range"] = f"bytes {offset}-{end}/{size}" if chunk else f"bytes */{size}"
                resp = self._req("PUT", session_url, ok=(200, 201, 308), headers=headers, data=chunk, timeout=300)
                if resp.status_code in (200, 201):
                    result = resp.json()
                    break
                offset += len(chunk)
                if not chunk:
                    raise TransientStagingError("Drive resumable upload did not finalize")
        assert result is not None
        if int(result.get("size", -1)) != size:
            raise TransientStagingError(f"Drive size mismatch after upload: {result.get('size')} != {size}")
        if result.get("sha256Checksum") and result["sha256Checksum"] != sha256:
            raise TransientStagingError("Drive sha256Checksum mismatch after upload")
        return self._obj(result)

    def stat(self, ref: RemoteRef) -> RemoteObject | None:
        if not ref.remote_id:
            files = self._find_by_staged_id(ref.staged_id)
            return self._obj(files[0]) if files else None
        r = self._req("GET", f"{API}/files/{ref.remote_id}", ok=(200, 404),
                      params={"fields": FILE_FIELDS, "supportsAllDrives": "true"})
        if r.status_code == 404:
            return None
        return self._obj(r.json())

    def delete(self, ref: RemoteRef) -> None:
        targets: list[dict[str, Any]]
        if ref.remote_id:
            r = self._req("GET", f"{API}/files/{ref.remote_id}", ok=(200, 404),
                          params={"fields": FILE_FIELDS, "supportsAllDrives": "true"})
            targets = [] if r.status_code == 404 else [r.json()]
        else:
            targets = self._find_by_staged_id(ref.staged_id)
        for f in targets:
            if not self._is_owned(f):
                raise PermanentStagingError(f"refusing to delete Drive file {f['id']}: not tagged as created by this instance")
            # files.delete permanently deletes (skips trash). 404 => already gone.
            self._req("DELETE", f"{API}/files/{f['id']}", ok=(200, 204, 404), params={"supportsAllDrives": "true"})

    def open_stream(self, ref: RemoteRef) -> Iterator[bytes]:
        if not ref.remote_id:
            raise PermanentStagingError("no remote id")
        try:
            r = self.session.request("GET", f"{API}/files/{ref.remote_id}", params={"alt": "media", "supportsAllDrives": "true"},
                                     stream=True, timeout=300)
        except Exception as e:  # noqa: BLE001
            raise TransientStagingError(f"Drive transport error: {e}") from e
        if r.status_code != 200:
            raise PermanentStagingError(f"Drive download failed: {r.status_code}")
        yield from r.iter_content(1024 * 1024)

    def list_owned(self) -> Iterator[RemoteObject]:
        # Includes trashed files on purpose: trashed app files still need permanent deletion.
        q = (f"'{_q(self.folder_id())}' in parents and "
             f"appProperties has {{ key='convault_instance' and value='{_q(self.instance)}' }}")
        token = None
        while True:
            params = {"q": q, "fields": f"nextPageToken,files({FILE_FIELDS})", "pageSize": 1000,
                      "supportsAllDrives": "true", "includeItemsFromAllDrives": "true"}
            if token:
                params["pageToken"] = token
            data = self._req("GET", f"{API}/files", params=params).json()
            for f in data.get("files", []):
                if self._is_owned(f):
                    yield self._obj(f)
            token = data.get("nextPageToken")
            if not token:
                break
