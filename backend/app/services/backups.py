"""When the last full backup finished, and when to remind administrators (Settings › System status).

`scripts/backup.sh` runs on the host and reports here once its files are complete. Convault cannot see
other ways of backing up, such as volume snapshots, so the reminder can be turned off.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .. import clock
from ..models import SystemSetting, User
from .conversations import Invalid, iso

KEY_LAST = "last_backup"
KEY_REMINDER = "backup_reminder"
DEFAULT_REMINDER_DAYS = 7
REMINDER_DAYS = (0, 1, 7, 14, 30)  # 0 = off


def _save(db: Session, key: str, value: dict[str, Any]) -> None:
    now = clock.now()
    db.execute(
        pg_insert(SystemSetting).values(key=key, value=value, updated_at=now)
        .on_conflict_do_update(index_elements=[SystemSetting.key], set_={"value": value, "updated_at": now})
    )


def record_backup(db: Session, size_bytes: int) -> None:
    if size_bytes <= 0:
        raise Invalid("backup size must be positive")
    _save(db, KEY_LAST, {"finished_at": clock.now().isoformat(), "bytes": size_bytes})


def set_reminder(db: Session, days: int) -> None:
    if days not in REMINDER_DAYS:
        raise Invalid(f"reminder_days must be one of {REMINDER_DAYS}")
    _save(db, KEY_REMINDER, {"days": days})


def status(db: Session) -> dict[str, Any]:
    last = db.get(SystemSetting, KEY_LAST)
    reminder = db.get(SystemSetting, KEY_REMINDER)
    days = int(reminder.value["days"]) if reminder else DEFAULT_REMINDER_DAYS
    finished = datetime.fromisoformat(last.value["finished_at"]) if last else None
    # A new installation gets the same grace as a finished backup.
    since = finished or db.scalar(select(func.min(User.created_at)))
    return {
        "last_at": iso(finished),
        "bytes": last.value["bytes"] if last else None,
        "reminder_days": days,
        "overdue": bool(days and since and clock.now() - since > timedelta(days=days)),
    }
