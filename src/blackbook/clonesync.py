"""Two-way synchronization between the card and a local clone of the card.

The clone lives in <backup folder>/clone/ and holds the whole card, factory
patches included. A state file records each file as it was on both sides after
the last sync; a change on one side since then is copied to the other side,
changes on both sides are conflicts that need a decision.

    <backup folder>/
    ├── clone/               complete copy of the card
    └── clone-state.json     state of the last sync, never part of a snapshot
"""

from __future__ import annotations

import fnmatch
import json
import os
import shutil
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path

from .snapshot import MTIME_TOLERANCE, file_hash

CLONE_DIR = "clone"
STATE_FILE = "clone-state.json"
# Lines in .git/info/exclude of the backup repository: the clone is never part of a snapshot
GIT_EXCLUDES = ("/" + CLONE_DIR + "/", "/" + STATE_FILE)

EXCLUDE = [
    "*.pk",
    "*.blackbook-tmp",
    ".Trash-*",
    "System Volume Information",
    "$RECYCLE.BIN",
    ".DS_Store",
    "._*",
    "Thumbs.db",
    ".Spotlight-V100",
    ".fseventsd",
]

# Deleting more files than this in one sync needs an explicit confirmation
MASS_DELETE_MIN = 50
MASS_DELETE_SHARE = 0.25


class SyncError(Exception):
    pass


@dataclass
class Stat:
    size: int
    mtime: float

    @classmethod
    def of(cls, path: Path) -> Stat:
        st = path.stat()
        return cls(st.st_size, st.st_mtime)


def changed(now: Stat | None, before: Stat | None) -> bool:
    if now is None or before is None:
        return (now is None) != (before is None)
    return now.size != before.size or abs(now.mtime - before.mtime) > MTIME_TOLERANCE


@dataclass
class Tree:
    files: dict[str, Stat] = field(default_factory=dict)
    dirs: set[str] = field(default_factory=set)


def excluded(name: str) -> bool:
    return any(fnmatch.fnmatch(name, pattern) for pattern in EXCLUDE)


def scan(root: Path) -> Tree:
    """All files and folders below root as card relative posix paths."""
    tree = Tree()
    if not root.is_dir():
        return tree
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if not excluded(d))
        base = Path(dirpath)
        rel_base = base.relative_to(root).as_posix()
        prefix = "" if rel_base == "." else rel_base + "/"
        for d in dirnames:
            tree.dirs.add(prefix + d)
        for name in filenames:
            if excluded(name):
                continue
            try:
                tree.files[prefix + name] = Stat.of(base / name)
            except OSError:
                continue
    return tree


@dataclass
class Conflict:
    path: str
    card: Stat | None
    clone: Stat | None
    # Side whose version is kept unless the user decides otherwise
    default: str


@dataclass
class Plan:
    to_clone: list[str] = field(default_factory=list)
    to_card: list[str] = field(default_factory=list)
    delete_clone: list[str] = field(default_factory=list)
    delete_card: list[str] = field(default_factory=list)
    conflicts: list[Conflict] = field(default_factory=list)
    mkdir_clone: list[str] = field(default_factory=list)
    mkdir_card: list[str] = field(default_factory=list)
    rmdir_clone: list[str] = field(default_factory=list)
    rmdir_card: list[str] = field(default_factory=list)
    # Files that are equal on both sides but not yet in the state, for example after the first sync
    in_sync: list[str] = field(default_factory=list)
    known: int = 0
    first: bool = False

    @property
    def changes(self) -> int:
        return len(self.to_clone) + len(self.to_card) + len(self.delete_clone) + len(self.delete_card) + len(self.conflicts)

    @property
    def mass_delete(self) -> bool:
        deletions = len(self.delete_clone) + len(self.delete_card)
        return deletions >= MASS_DELETE_MIN and deletions >= self.known * MASS_DELETE_SHARE

    def summary(self) -> dict:
        return {
            "to_clone": sorted(self.to_clone),
            "to_card": sorted(self.to_card),
            "delete_clone": sorted(self.delete_clone),
            "delete_card": sorted(self.delete_card),
            "conflicts": [asdict(c) for c in sorted(self.conflicts, key=lambda c: c.path)],
            "changes": self.changes,
            "mass_delete": self.mass_delete,
            "first": self.first,
        }


def same_content(a: Path, sa: Stat, b: Path, sb: Stat) -> bool:
    if sa.size != sb.size:
        return False
    if abs(sa.mtime - sb.mtime) <= MTIME_TOLERANCE:
        return True
    try:
        return file_hash(a) == file_hash(b)
    except OSError:
        return False


class CloneSync:
    def __init__(self, backup_target: Path):
        self.target = backup_target
        self.clone = backup_target / CLONE_DIR
        self.state_path = backup_target / STATE_FILE

    @property
    def exists(self) -> bool:
        return self.clone.is_dir() and self.state_path.is_file()

    # ---------- state ----------

    def load_state(self) -> dict:
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {"files": {}, "dirs": [], "last_sync": None}
        data.setdefault("files", {})
        data.setdefault("dirs", [])
        data.setdefault("last_sync", None)
        return data

    def save_state(self, files: dict[str, tuple[Stat, Stat]], dirs: set[str], summary: str) -> None:
        data = {
            "last_sync": time.time(),
            "last_result": summary,
            "files": {rel: [c.size, c.mtime, l.size, l.mtime] for rel, (c, l) in sorted(files.items())},
            "dirs": sorted(dirs),
        }
        tmp = self.state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=0), encoding="utf-8")
        os.replace(tmp, self.state_path)

    def info(self) -> dict:
        state = self.load_state()
        return {
            "path": str(self.clone),
            "exists": self.exists,
            "last_sync": state["last_sync"],
            "last_result": state.get("last_result", ""),
        }

    def exclude_from_backup(self) -> None:
        """Keep the clone and the state file out of the git snapshots of the backup folder."""
        info = self.target / ".git" / "info"
        if not (self.target / ".git").is_dir():
            return
        info.mkdir(exist_ok=True)
        exclude = info / "exclude"
        text = exclude.read_text(encoding="utf-8") if exclude.is_file() else ""
        missing = [line for line in GIT_EXCLUDES if line not in text.splitlines()]
        if missing:
            if text and not text.endswith("\n"):
                text += "\n"
            exclude.write_text(text + "\n".join(missing) + "\n", encoding="utf-8")

    # ---------- plan ----------

    def plan(self, card_root: Path) -> Plan:
        # Without the clone folder the state is meaningless: start over with a first sync
        state = self.load_state() if self.clone.is_dir() else {"files": {}, "dirs": []}
        before: dict[str, tuple[Stat, Stat]] = {
            rel: (Stat(v[0], v[1]), Stat(v[2], v[3])) for rel, v in state["files"].items()
        }
        dirs_before = set(state["dirs"])
        card = scan(card_root)
        clone = scan(self.clone)
        plan = Plan(known=len(before), first=not before)

        for rel in sorted(set(card.files) | set(clone.files) | set(before)):
            c = card.files.get(rel)
            lc = clone.files.get(rel)
            old = before.get(rel)
            if old is None:
                if c and lc:
                    if same_content(card_root / rel, c, self.clone / rel, lc):
                        plan.in_sync.append(rel)
                    else:
                        plan.conflicts.append(Conflict(rel, c, lc, "card" if c.mtime >= lc.mtime else "clone"))
                elif c:
                    plan.to_clone.append(rel)
                elif lc:
                    plan.to_card.append(rel)
                continue
            card_changed = changed(c, old[0])
            clone_changed = changed(lc, old[1])
            if not card_changed and not clone_changed:
                continue
            if card_changed and not clone_changed:
                (plan.to_clone if c else plan.delete_clone).append(rel)
            elif clone_changed and not card_changed:
                (plan.to_card if lc else plan.delete_card).append(rel)
            elif c is None and lc is None:
                continue
            elif c and lc and same_content(card_root / rel, c, self.clone / rel, lc):
                plan.in_sync.append(rel)
            else:
                # Changed on both sides; a deletion against a change keeps the changed file
                if c is None:
                    default = "clone"
                elif lc is None:
                    default = "card"
                else:
                    default = "card" if c.mtime >= lc.mtime else "clone"
                plan.conflicts.append(Conflict(rel, c, lc, default))

        for rel in sorted(card.dirs | clone.dirs | dirs_before):
            on_card, on_clone = rel in card.dirs, rel in clone.dirs
            if on_card and on_clone:
                continue
            if rel in dirs_before:
                if on_card:
                    plan.rmdir_card.append(rel)
                elif on_clone:
                    plan.rmdir_clone.append(rel)
            elif on_card:
                plan.mkdir_clone.append(rel)
            elif on_clone:
                plan.mkdir_card.append(rel)
        return plan

    # ---------- run ----------

    def run(
        self,
        card_root: Path,
        resolutions: dict[str, str] | None = None,
        allow_mass_delete: bool = False,
        report=None,
    ) -> dict:
        """Apply a fresh plan. resolutions maps conflict paths to 'card' or 'clone'."""
        plan = self.plan(card_root)
        self.exclude_from_backup()
        self.clone.mkdir(parents=True, exist_ok=True)
        if plan.mass_delete and not allow_mass_delete:
            raise SyncError(
                f"this sync would delete {len(plan.delete_card) + len(plan.delete_clone)} files. "
                "Check that the right card is connected and confirm the deletion."
            )
        resolutions = resolutions or {}
        to_clone, to_card = list(plan.to_clone), list(plan.to_card)
        delete_clone, delete_card = list(plan.delete_clone), list(plan.delete_card)
        for conflict in plan.conflicts:
            side = resolutions.get(conflict.path, conflict.default)
            if side == "card":
                (to_clone if conflict.card else delete_clone).append(conflict.path)
            else:
                (to_card if conflict.clone else delete_card).append(conflict.path)

        total = len(to_clone) + len(to_card) + len(delete_clone) + len(delete_card)
        done = 0
        failed: list[str] = []

        def step(text: str) -> None:
            nonlocal done
            done += 1
            if report:
                report(text, done, total)

        # Deletions first: on the case-insensitive card a rename that only changes case
        # arrives as delete plus copy of the same file
        for rel in delete_card:
            step(f"Deleting {rel} on the card")
            self._delete(card_root / rel, rel, failed)
        for rel in delete_clone:
            step(f"Deleting {rel} in the clone")
            self._delete(self.clone / rel, rel, failed)
        for rel in to_card:
            step(f"Copying {rel} to the card")
            self._copy(self.clone / rel, card_root / rel, rel, failed)
        for rel in to_clone:
            step(f"Copying {rel} to the clone")
            self._copy(card_root / rel, self.clone / rel, rel, failed)

        for rel in plan.mkdir_card:
            (card_root / rel).mkdir(parents=True, exist_ok=True)
        for rel in plan.mkdir_clone:
            (self.clone / rel).mkdir(parents=True, exist_ok=True)
        for base, rels in ((card_root, plan.rmdir_card), (self.clone, plan.rmdir_clone)):
            for rel in sorted(rels, key=lambda r: -r.count("/")):
                try:
                    (base / rel).rmdir()
                except OSError:
                    # Not empty: new files arrived in a folder deleted on the other side
                    pass

        # The new state lists every file that is now present on both sides
        card = scan(card_root)
        clone = scan(self.clone)
        state = self.load_state()
        old_files = state["files"]
        files: dict[str, tuple[Stat, Stat]] = {}
        for rel in set(card.files) & set(clone.files):
            if rel in failed:
                if rel in old_files:
                    v = old_files[rel]
                    files[rel] = (Stat(v[0], v[1]), Stat(v[2], v[3]))
                continue
            files[rel] = (card.files[rel], clone.files[rel])
        result = {
            "to_card": len(to_card),
            "to_clone": len(to_clone),
            "deleted_card": len(delete_card),
            "deleted_clone": len(delete_clone),
            "conflicts": len(plan.conflicts),
            "failed": sorted(failed),
        }
        self.save_state(files, card.dirs & clone.dirs, describe(result))
        return result

    @staticmethod
    def _copy(src: Path, dst: Path, rel: str, failed: list[str]) -> None:
        try:
            dst.parent.mkdir(parents=True, exist_ok=True)
            tmp = dst.with_name(dst.name + ".blackbook-tmp")
            shutil.copy2(src, tmp)
            os.replace(tmp, dst)
        except OSError:
            failed.append(rel)

    @staticmethod
    def _delete(path: Path, rel: str, failed: list[str]) -> None:
        try:
            if path.is_file():
                path.unlink()
        except OSError:
            failed.append(rel)


def describe(result: dict) -> str:
    parts = []
    if result["to_card"]:
        parts.append(f"{result['to_card']} to the card")
    if result["to_clone"]:
        parts.append(f"{result['to_clone']} to the clone")
    deleted = result["deleted_card"] + result["deleted_clone"]
    if deleted:
        parts.append(f"{deleted} deleted")
    if result["failed"]:
        parts.append(f"{len(result['failed'])} failed")
    return ", ".join(parts) if parts else "no changes"
