import json
import os
import subprocess
import sys

import pytest

from app.child_process import ChildLimits, ChildMemoryExceeded, limited_child


def test_decoder_inherits_resource_limits(tmp_path):
    script = tmp_path / "report.py"
    script.write_text(
        "import json, resource, sys\n"
        "print(json.dumps([sys.argv[1], [resource.getrlimit(getattr(resource, 'RLIMIT_' + k)) "
        "for k in ['CPU', 'FSIZE', 'CORE', 'NOFILE', 'AS']]]))\n"
    )
    limits = ChildLimits(memory=160 << 20, cpu_soft=4, cpu_hard=6, open_files=32)
    with limited_child(script, ["ordinary input"], limits, cwd=tmp_path, env={}) as proc:
        stdout, stderr = proc.communicate(timeout=5)
    assert proc.returncode == 0, stderr
    arg, effective = json.loads(stdout)
    assert arg == "ordinary input"
    assert effective[:4] == [[4, 6], [0, 0], [0, 0], [32, 32]]
    if sys.platform != "darwin":
        assert effective[4] == [limits.memory, limits.memory]


def test_decoder_memory_budget_is_enforced(tmp_path):
    script = tmp_path / "allocate.py"
    script.write_text(
        "import time\n"
        "try:\n"
        "    sample = bytearray(80 << 20)\n"
        "    for i in range(0, len(sample), 4096):\n"
        "        sample[i] = 1\n"
        "except MemoryError:\n"
        "    print('allocation refused')\n"
        "else:\n"
        "    time.sleep(5)\n"
    )
    limits = ChildLimits(memory=48 << 20, cpu_soft=4, cpu_hard=6, open_files=32)
    if sys.platform == "darwin":
        with pytest.raises(ChildMemoryExceeded):
            with limited_child(script, [], limits, cwd=tmp_path, env={}) as proc:
                proc.communicate(timeout=3)
    else:
        with limited_child(script, [], limits, cwd=tmp_path, env={}) as proc:
            stdout, stderr = proc.communicate(timeout=3)
        assert proc.returncode == 0, stderr
        assert stdout.strip() == b"allocation refused"


def test_abandoned_decoder_is_reaped(tmp_path):
    script = tmp_path / "long.py"
    script.write_text("import time\ntime.sleep(10)\n")
    limits = ChildLimits(memory=160 << 20, cpu_soft=4, cpu_hard=6, open_files=32)
    with pytest.raises(subprocess.TimeoutExpired):
        with limited_child(script, [], limits, cwd=tmp_path, env={}) as proc:
            proc.communicate(timeout=0.1)
    assert proc.returncode < 0
    with pytest.raises(ChildProcessError):
        os.waitpid(proc.pid, os.WNOHANG)
