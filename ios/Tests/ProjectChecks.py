"""Verify the hand-authored Xcode project on Macs without the iOS SDK."""
import json
import plistlib
import subprocess
from pathlib import Path
from xml.etree import ElementTree

root = Path(__file__).resolve().parents[1]
project = root / "Convault.xcodeproj"
pbx = json.loads(subprocess.check_output(
    ["plutil", "-convert", "json", "-o", "-", str(project / "project.pbxproj")]
))
objects = pbx["objects"]
config = objects[pbx["rootObject"]]
targets = {objects[t]["name"]: t for t in config["targets"]}
assert set(targets) == {"Convault", "ConvaultShare"}
files = {}


def visit(ref, base):
    item = objects[ref]
    path = base / item.get("path", "")
    if item["isa"] == "PBXGroup":
        for child in item["children"]:
            visit(child, path)
    elif item["sourceTree"] != "BUILT_PRODUCTS_DIR":
        assert path.exists(), path
        files[ref] = path.resolve()


visit(config["mainGroup"], root)
scheme = ElementTree.parse(project / "xcshareddata/xcschemes/Convault.xcscheme")
refs = scheme.findall(".//BuildableReference")
assert refs and all(r.get("BlueprintIdentifier") == targets["Convault"] for r in refs)
entitlements = plistlib.loads((root / "Shared/Capture.entitlements").read_bytes())
for product, ref in targets.items():
    target = objects[ref]
    phases = {objects[p]["isa"]: objects[p]["files"] for p in target["buildPhases"]}
    source_refs = phases["PBXSourcesBuildPhase"]
    actual = {files[objects[b]["fileRef"]] for b in source_refs}
    extension = product == "ConvaultShare"
    resources = {files[objects[b]["fileRef"]] for b in phases.get("PBXResourcesBuildPhase", [])}
    navigation = {root / "App" / ("PhoneNavigation." + suffix) for suffix in ("js", "css")}
    assert (resources.isdisjoint(navigation) if extension else navigation <= resources), resources
    subdir = "Share" if extension else "App"
    expected = set((root / subdir).glob("*.swift")) | set((root / "Shared").glob("*.swift"))
    expected.update(root.parent / "macos" / "Sources" / (n + ".swift")
                    for n in ("ServerLocation", "DesktopSession", "BatchCaptureAPI"))
    if not extension:
        expected.add(root.parent / "macos/Sources/ClientUpdates.swift")
    assert len(actual) == len(source_refs) and actual == expected, actual ^ expected
    for config_id in objects[target["buildConfigurationList"]]["buildConfigurations"]:
        settings = objects[config_id]["buildSettings"]
        info = plistlib.loads((root / settings["INFOPLIST_FILE"]).read_bytes())
        assert info["CaptureAccessGroup"] in entitlements["keychain-access-groups"]
        assert info["TransferGroup"] in entitlements["com.apple.security.application-groups"]
        expected_tasks = [info["TransferGroup"] + ".process"]
        if not extension:
            expected_tasks.append(info["TransferGroup"] + ".notices")
            assert "fetch" in info["UIBackgroundModes"]
            push = plistlib.loads((root / "App/Push.entitlements").read_bytes())
            assert push.pop("aps-environment") == "$(CV_APNS_ENV)" and push == entitlements
        assert info["BGTaskSchedulerPermittedIdentifiers"] == expected_tasks
        if not extension:
            assert "processing" in info["UIBackgroundModes"]
        if extension:
            assert "CONVAULT_SHARE" in settings["SWIFT_ACTIVE_COMPILATION_CONDITIONS"]
            assert settings["APPLICATION_EXTENSION_API_ONLY"] == "YES"
            assert info["NSExtension"]["NSExtensionPointIdentifier"] == "com.apple.share-services"
    if not extension:
        embedded = {objects[b]["fileRef"] for b in phases["PBXCopyFilesBuildPhase"]}
        assert embedded == {objects[targets["ConvaultShare"]]["productReference"]}
        assert any(objects[d]["target"] == targets["ConvaultShare"] for d in target["dependencies"])
for item in (root / "App/Assets.xcassets").rglob("Contents.json"):
    for entry in json.loads(item.read_text()).get("images", []):
        assert (item.parent / entry["filename"]).is_file()
print("PASS  scheme, targets, source membership, embedded share extension, keychain groups and assets")
