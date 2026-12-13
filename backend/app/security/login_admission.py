"""Bound password login and registration before hashing or provisioning.

No waiting queue, one in-flight login per client address, a small process-wide
concurrency budget, and a bounded token-bucket cache. Persistent failure locks
remain in LoginThrottle; deployments with multiple workers also need edge limits.
"""

from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager

from fastapi import HTTPException

from ..config import Settings


class LoginAdmission:
    def __init__(self, settings: Settings, *, monotonic=time.monotonic, registration: bool = False):
        self.limit = settings.registration_max_concurrent if registration else settings.login_max_concurrent
        self.burst = settings.registration_attempt_burst if registration else settings.login_attempt_burst
        self.window = settings.registration_attempt_window_seconds if registration else settings.login_attempt_window_seconds
        self.detail = ("注册尝试过于频繁，请稍后重试 / too many registration attempts" if registration
                       else "登录尝试过于频繁，请稍后重试 / too many login attempts")
        self.max_clients = settings.login_admission_max_clients
        self.now = monotonic
        self._lock = threading.Lock()
        self._active: set[str] = set()
        self._clients: OrderedDict[str, tuple[float, float]] = OrderedDict()

    def _reject(self, wait: int = 2):
        raise HTTPException(429, self.detail,
                            headers={"Retry-After": str(max(1, wait))})

    @contextmanager
    def admit(self, address: str):
        with self._lock:
            if address in self._active or len(self._active) >= self.limit:
                self._reject()
            now = self.now()
            # Only fully refilled idle buckets may be removed: evicting depleted
            # buckets would let address churn bypass the rate limit.
            while self._clients:
                oldest, (_, used_at) = next(iter(self._clients.items()))
                if now - used_at < self.window or oldest in self._active:
                    break
                self._clients.popitem(last=False)
            previous = self._clients.get(address)
            if previous is None:
                if len(self._clients) >= self.max_clients:
                    self._reject(self.window)
                tokens = float(self.burst)
            else:
                tokens, used_at = previous
                tokens = min(self.burst, tokens + max(0, now - used_at) * self.burst / self.window)
            if tokens < 1:
                self._reject(math.ceil((1 - tokens) * self.window / self.burst))
            self._clients[address] = (tokens - 1, now)
            self._clients.move_to_end(address)
            self._active.add(address)
        try:
            yield
        finally:
            with self._lock:
                self._active.remove(address)
