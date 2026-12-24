"""Render a user service for the --tasks runner. Does not start or install it."""
import argparse
from pathlib import Path
import plistlib
import re
import shutil
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("format", choices=("launchd", "systemd"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("name", help="short unique name for this client")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,48}", args.name):
        parser.error("use lowercase letters, digits and hyphens")
    directory = args.directory.resolve(strict=True)
    if not directory.is_dir() or directory.stat().st_mode & 0o077:
        parser.error("use a private directory (0700)")
    node = shutil.which("node")
    if not node:
        parser.error("Node.js is required")
    script = Path(__file__).resolve().with_name("main.mjs")
    command = [str(Path(node).absolute()), str(script), "--tasks", str(directory)]
    label = "org.convault.tasks." + args.name
    env = {"CONVAULT_TASK_SERVICE": "1", "PATH": str(Path(node).absolute().parent)
           + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"}
    if args.format == "launchd":
        plistlib.dump({
            "Label": label, "ProgramArguments": command, "EnvironmentVariables": env,
            "WorkingDirectory": str(directory), "KeepAlive": True, "ThrottleInterval": 2,
            "ProcessType": "Background", "ExitTimeOut": 30, "Umask": 0o077,
            "StandardOutPath": str(directory / "runner.log"),
            "StandardErrorPath": str(directory / "runner.log"),
        }, sys.stdout.buffer)
        return

    def quote(value):
        if any(ord(ch) < 32 for ch in value):
            parser.error("service paths cannot contain control characters")
        return '"' + value.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%') + '"'

    print("[Unit]\nDescription=Convault task runner " + args.name)
    print("StartLimitIntervalSec=60\nStartLimitBurst=8\n\n[Service]")
    print("UMask=0077\nKillMode=control-group\nTimeoutStopSec=30")
    for key, value in env.items():
        print("Environment=" + quote(key + "=" + value))
    print("ExecStart=" + " ".join(quote(x).replace("$", "$$") for x in command))
    print("Restart=always\nRestartSec=2\n\n[Install]\nWantedBy=default.target")


if __name__ == "__main__":
    main()
