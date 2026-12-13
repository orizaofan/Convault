"""Run trusted decoder entry points with a clean environment and per-file resource limits."""

from __future__ import annotations

import os
import resource
import runpy
import signal
import subprocess
import sys
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class ChildLimits:
    memory: int
    cpu_soft: int
    cpu_hard: int
    open_files: int
    nice: int = 0


def _run_child() -> None:
    limits = ChildLimits(*map(int, sys.argv[1:6]))
    if sys.platform != "darwin":
        resource.setrlimit(resource.RLIMIT_AS, (limits.memory, limits.memory))
    resource.setrlimit(resource.RLIMIT_CPU, (limits.cpu_soft, limits.cpu_hard))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (limits.open_files, limits.open_files))
    if limits.nice:
        os.nice(limits.nice)
    sys.argv = sys.argv[6:]
    runpy.run_path(sys.argv[0], run_name="__main__")


class ChildMemoryExceeded(Exception):
    pass


def kill_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


@contextmanager
def limited_child(script: Path, args: Sequence[str], limits: ChildLimits, *,
                  cwd: Path | str, env: dict[str, str]) -> Iterator[subprocess.Popen]:
    """Apply rlimits in a fresh interpreter before loading the decoder, never after a threaded fork.

    Darwin rejects RLIMIT_AS. Its decoder (including native OCR threads) runs in one process,
    so supervise its resident memory from the parent independently of the decoder's Python GIL.
    """
    if sys.platform == "darwin":
        import psutil

    command = [sys.executable, "-E", "-s", "-B", str(Path(__file__).resolve()),
               str(limits.memory), str(limits.cpu_soft), str(limits.cpu_hard),
               str(limits.open_files), str(limits.nice), str(script), *args]
    with subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        stop = threading.Event()
        failures: list[Exception] = []

        def monitor_memory() -> None:
            try:
                child = psutil.Process(proc.pid)
                while not stop.is_set():
                    if child.memory_info().rss > limits.memory:
                        raise ChildMemoryExceeded("decoder exceeded its memory limit")
                    stop.wait(0.025)
            except psutil.NoSuchProcess:
                return
            except Exception as exc:
                failures.append(exc)
                proc.kill()  # fail closed even if the OS refuses to report usage

        monitor = None
        try:
            if sys.platform == "darwin":
                monitor = threading.Thread(target=monitor_memory, daemon=True)
                monitor.start()
            yield proc
        finally:
            if proc.poll() is None:
                kill_group(proc)
            stop.set()
            if monitor is not None:
                monitor.join()
            if failures:
                raise failures[0]


if __name__ == "__main__":
    _run_child()
