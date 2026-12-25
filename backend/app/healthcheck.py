"""Container health checks.

  python -m app.healthcheck web     -> GET /readyz on the local web server
  python -m app.healthcheck worker  -> every lane of this host's worker has a fresh heartbeat
"""

from __future__ import annotations

import socket
import sys
import urllib.request
from datetime import timedelta


def worker_healthy(heartbeats, now) -> bool:  # noqa: ANN001
    """One worker process is healthy only if all its lanes are (app.worker LANES)."""
    processes: dict[tuple, dict[str | None, bool]] = {}
    for h in heartbeats:
        info = h.info or {}
        lanes = processes.setdefault((info.get("role"), info.get("pid")), {})
        lane = info.get("lane")
        lanes[lane] = lanes.get(lane, False) or now - h.last_seen_at < timedelta(seconds=90)
    return any(lanes.get(None, False) or (lanes.get("prompt", False) and lanes.get("bulk", False))
               for lanes in processes.values())


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else "web"
    if mode == "web":
        with urllib.request.urlopen("http://127.0.0.1:8080/readyz", timeout=5) as r:
            return 0 if r.status == 200 else 1
    from sqlalchemy import select

    from . import clock
    from .config import get_settings
    from .db import init_engine, session_scope
    from .models import WorkerHeartbeat

    init_engine(get_settings().database_url)
    with session_scope() as db:
        hb = db.scalars(select(WorkerHeartbeat).where(WorkerHeartbeat.worker_id.startswith(socket.gethostname() + ":"))).all()
        return 0 if worker_healthy(hb, clock.now()) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as e:  # noqa: BLE001
        print(f"unhealthy: {type(e).__name__}: {e}", file=sys.stderr)
        raise SystemExit(1)
