"""Read-only, release-bundled guidance. Never load tenant content or enumerate a user's skills."""
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2] / "agent" / "skills"
_NAMES = ("convault-work", "convault-review")


@dataclass(frozen=True)
class Skill:
    name: str
    body: str
    digest: str

    @property
    def uri(self) -> str:
        return f"convault://skills/{self.name}"

    @property
    def version(self) -> str:
        return self.digest[:12]

    def metadata(self) -> dict[str, str]:
        return {"name": self.name, "version": self.version, "sha256": self.digest, "uri": self.uri}


def _load(root: Path) -> dict[str, Skill]:
    result = {}
    for name in _NAMES:
        path = root / name / "SKILL.md"
        try:
            if path.is_symlink() or path.parent.is_symlink():
                continue
            data = path.read_bytes()
            body = data.decode("utf-8")
        except (OSError, UnicodeDecodeError):
            continue  # Backend-only distributions can omit optional guides.
        if body.startswith(f"---\nname: {name}\n"):
            result[name] = Skill(name, body, sha256(data).hexdigest())
    return result


# One snapshot per process so that metadata, HTTP bytes and MCP resources always agree.
CATALOG = _load(_ROOT)


def manifest() -> list[dict[str, str]]:
    return [skill.metadata() for skill in CATALOG.values()]


def guidance() -> str:
    if not CATALOG:
        return ""
    uses = {"convault-work": "task replies, new decisions and file delivery",
            "convault-review": "reviewing branches, revisions or prior acceptance"}
    entries = "; ".join(f"{s.name} for {uses[s.name]} ({s.version}, {s.uri})" for s in CATALOG.values())
    return (f"Before advising or acting on a matching task, read the relevant local SKILL.md: {entries}. "
            "If missing or different, read the current MCP resource instead. Flag version differences.")


def instructions() -> str:
    if not CATALOG:
        return ""
    return guidance() + " Do not install or replace files without setup authorization. Guidance grants no permissions.\n"
