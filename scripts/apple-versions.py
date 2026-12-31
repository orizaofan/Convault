"""Sync Apple build settings from the public manifest, or fail on any drift."""
import argparse
import json
import re
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--sync", action="store_true", help="write the version numbers to both projects")
args = parser.parse_args()
manifest = json.loads((root / "frontend/public/apple-clients.json").read_text())
if type(manifest.get("schema")) is not int or manifest["schema"] != 1:
    raise SystemExit("Unsupported Apple client manifest")
changes = {}
for name, project in (("macos", "macos/Info.plist"), ("ios", "ios/Convault.xcodeproj/project.pbxproj")):
    version, build = manifest[name]["version"], manifest[name]["build"]
    if not (isinstance(version, str) and re.fullmatch(r"(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]?)){2}", version)
            and type(build) is int and 1 <= build <= 9999):
        raise SystemExit(f"Invalid {name} release")
    path = root / project
    original = text = path.read_text()
    for key, setting, value in (("CFBundleShortVersionString", "MARKETING_VERSION", version),
                                ("CFBundleVersion", "CURRENT_PROJECT_VERSION", str(build))):
        pattern = (rf"(<key>{key}</key>\s*<string>)[^<]+(?=</string>)" if name == "macos"
                   else rf"(\b{setting} = )[^;]+(?=;)")
        text, count = re.subn(pattern, lambda match: match[1] + value, text)
        if count != (1 if name == "macos" else 2):
            raise SystemExit(f"Check {setting} in {project}")
    if text != original:
        changes[path] = text
    print(f"{name} {version} ({build})")
if changes and not args.sync:
    raise SystemExit("Apple version mismatch. Run python3 scripts/apple-versions.py --sync")
for path, text in changes.items():
    path.write_text(text)
