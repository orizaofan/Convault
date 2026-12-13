"""Short, transactionally reserved windows for explicit user actions only."""
import math
from datetime import datetime, timedelta

from .. import clock


class RecentAction(Exception):
    def __init__(self, seconds: int):
        self.seconds = seconds
        super().__init__(f"刚刚已提交，请在 {seconds} 秒后重试 / Already submitted. Try again in {seconds}s.")


def reserve(until: datetime | None, seconds: int = 10) -> datetime:
    """Caller holds the resource row lock and stores the returned deadline before releasing it."""
    now = clock.now()
    if until and until > now:
        raise RecentAction(math.ceil((until - now).total_seconds()))
    return now + timedelta(seconds=seconds)


def remaining(until: datetime) -> int:
    return max(0, math.ceil((until - clock.now()).total_seconds()))
