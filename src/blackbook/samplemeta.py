"""Sample metadata of blackbook, kept in one JSON file at the root of the card.

The blackbox knows no tags for samples. Device, type, tags, tempo, key and free notes live in
`blackbook-meta.json`, keyed by the card relative path. Each entry also holds the audio hash and the
frame count, so an entry whose file was renamed outside blackbook finds its file again, and identical
audio is found whatever the file is called.
"""

from __future__ import annotations

import hashlib
import json
from datetime import date
from pathlib import Path

from .wav import WavError, read_info

META_NAME = "blackbook-meta.json"
FIELDS = ("device", "type", "tags", "bpm", "key", "notes", "origin")
# The fields that describe the sound; origin only says where a copy came from
INFO_FIELDS = tuple(f for f in FIELDS if f != "origin")
# Bytes read at a time while hashing
CHUNK = 1 << 20

_hash_cache: dict[tuple[str, int, int], str] = {}
# Persistent cache (wavcache.WavCache) set by the server; hashes survive a restart there
store = None
# Called with the path of the metadata file before it is written (the server copies it to the local backup)
before_save = None


def audio_hash(path: Path) -> str:
    """SHA-1 over the format and the sample data; chunks such as cue markers or tempo do not count."""
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    cached = _hash_cache.get(key) or (store.get_hash(path) if store is not None else None)
    if cached:
        _hash_cache[key] = cached
        return cached
    info = read_info(path)
    digest = hashlib.sha1(f"{info.format_tag}:{info.channels}:{info.sample_rate}:{info.bits}:".encode())
    with path.open("rb") as handle:
        handle.seek(info.data_offset)
        left = info.data_size
        while left > 0:
            block = handle.read(min(CHUNK, left))
            if not block:
                break
            digest.update(block)
            left -= len(block)
    value = digest.hexdigest()
    if len(_hash_cache) > 20000:
        _hash_cache.clear()
    _hash_cache[key] = value
    if store is not None:
        store.put_hash(path, value)
    return value


def signature(entry: dict) -> tuple | None:
    """Format and length of an index entry; only files with the same signature can be identical."""
    if entry.get("frames") is None:
        return None
    return (entry["frames"], entry["channels"], entry["rate"], entry["bits"])


def duplicate_groups(card_root: Path, items: list[dict]) -> list[list[str]]:
    """Paths of files with identical audio, one list per group, from sample_index entries."""
    by_signature: dict[tuple, list[dict]] = {}
    for item in items:
        sig = signature(item)
        if sig is not None:
            by_signature.setdefault(sig, []).append(item)
    groups: list[list[str]] = []
    for same in by_signature.values():
        if len(same) < 2:
            continue
        by_hash: dict[str, list[str]] = {}
        for item in same:
            try:
                by_hash.setdefault(audio_hash(card_root / item["path"]), []).append(item["path"])
            except (WavError, OSError):
                continue
        groups.extend(sorted(paths) for paths in by_hash.values() if len(paths) > 1)
    return sorted(groups)


def on_card(card_root: Path, base: Path, entries: list[dict], card_items: list[dict]) -> dict[str, list[str]]:
    """Card relative paths with the same audio, per library entry (keyed by source).

    Only files with the same format and length are hashed. base is the library folder; the
    relative path of an entry is the part of its source after the colon."""
    by_sig: dict[tuple, list[str]] = {}
    for item in card_items:
        sig = signature(item)
        if sig is not None:
            by_sig.setdefault(sig, []).append(item["path"])
    found: dict[str, list[str]] = {}
    for entry in entries:
        candidates = by_sig.get(signature(entry) or ())
        if not candidates:
            continue
        try:
            own = audio_hash(base / entry["source"].partition(":")[2])
        except (WavError, OSError):
            continue
        same = []
        for rel in candidates:
            try:
                if audio_hash(card_root / rel) == own:
                    same.append(rel)
            except (WavError, OSError):
                continue
        if same:
            found[entry["source"]] = same
    return found


def identical_to(card_root: Path, path: Path, items: list[dict]) -> list[str]:
    """Card relative paths of other files whose audio equals the file at path."""
    try:
        info = read_info(path)
        own = audio_hash(path)
    except (WavError, OSError):
        return []
    sig = (info.frames, info.channels, info.sample_rate, info.bits)
    result: list[str] = []
    for item in items:
        other = card_root / item["path"]
        if signature(item) != sig or other == path:
            continue
        try:
            if audio_hash(other) == own:
                result.append(item["path"])
        except (WavError, OSError):
            continue
    return result


class SampleMeta:
    """The metadata file of one card. Paths are card relative with forward slashes."""

    def __init__(self, card_root: Path) -> None:
        self.path = card_root / META_NAME
        self.card_root = card_root

    def load(self) -> dict[str, dict]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        samples = data.get("samples") if isinstance(data, dict) else None
        return samples if isinstance(samples, dict) else {}

    def save(self, samples: dict[str, dict]) -> None:
        if before_save is not None and self.path.is_file():
            before_save(self.path)
        body = json.dumps({"version": 1, "samples": dict(sorted(samples.items()))}, indent=1, ensure_ascii=False)
        tmp = self.path.with_name(self.path.name + ".blackbook-tmp")
        tmp.write_text(body + "\n", encoding="utf-8")
        tmp.replace(self.path)

    @staticmethod
    def find(samples: dict[str, dict], rel: str) -> str | None:
        """Key of the entry for rel, case-insensitive like FAT32 and exFAT."""
        if rel in samples:
            return rel
        folded = rel.casefold()
        return next((k for k in samples if k.casefold() == folded), None)

    def get(self, rel: str) -> dict:
        samples = self.load()
        key = self.find(samples, rel)
        return dict(samples[key]) if key else {}

    def update(self, rel: str, fields: dict) -> dict:
        """Set the given fields of rel; empty values remove a field. Returns the stored entry."""
        samples = self.load()
        key = self.find(samples, rel) or rel
        entry = dict(samples.get(key, {}))
        for name, value in fields.items():
            if name not in FIELDS:
                continue
            if value in (None, "", []):
                entry.pop(name, None)
            else:
                entry[name] = clean(name, value)
        file = self.card_root / rel
        try:
            entry["hash"] = audio_hash(file)
            entry["frames"] = read_info(file).frames
        except (WavError, OSError):
            pass
        entry.setdefault("added", date.today().isoformat())
        if key != rel:
            samples.pop(key)
        samples[rel] = entry
        self.save(samples)
        return entry

    def move(self, old: str, new: str) -> None:
        samples = self.load()
        key = self.find(samples, old)
        if key:
            samples[new] = samples.pop(key)
            self.save(samples)

    def copy(self, old: str, new: str, fields: dict | None = None) -> dict:
        samples = self.load()
        key = self.find(samples, old)
        entry = {k: v for k, v in samples.get(key, {}).items() if k not in ("added",)} if key else {}
        samples[new] = entry
        self.save(samples)
        return self.update(new, {"origin": old, **(fields or {})})

    def move_prefix(self, old: str, new: str) -> None:
        """Entries below the folder old move below the folder new (a renamed patch or project)."""
        samples = self.load()
        head = old.strip("/").casefold() + "/"
        moved = {(new.strip("/") + "/" + k[len(head):] if k.casefold().startswith(head) else k): v for k, v in samples.items()}
        if moved != samples:
            self.save(moved)

    def remove_prefix(self, folder: str) -> None:
        samples = self.load()
        head = folder.strip("/").casefold() + "/"
        kept = {k: v for k, v in samples.items() if not k.casefold().startswith(head)}
        if len(kept) != len(samples):
            self.save(kept)

    def remove(self, rel: str) -> None:
        samples = self.load()
        key = self.find(samples, rel)
        if key:
            samples.pop(key)
            self.save(samples)

    def refresh_hash(self, rel: str) -> None:
        """After the audio of rel changed, store its new hash and length."""
        samples = self.load()
        key = self.find(samples, rel)
        if key:
            self.update(key, {})

    def attach(self, items: list[dict]) -> list[dict]:
        """Add the metadata to sample_index entries. Entries whose file is gone and whose audio is found
        in a file without an entry move to that file."""
        samples = self.load()
        if not samples:
            return items
        by_path = {k.casefold(): k for k in samples}
        present = {item["path"].casefold() for item in items}
        orphans = [k for k in samples if k.casefold() not in present and not (self.card_root / k).is_file()]
        moved = False
        for key in orphans:
            entry = samples[key]
            if not entry.get("hash") or entry.get("frames") is None:
                continue
            for item in items:
                if item["path"].casefold() in by_path or item.get("frames") != entry["frames"]:
                    continue
                try:
                    if audio_hash(self.card_root / item["path"]) == entry["hash"]:
                        samples[item["path"]] = samples.pop(key)
                        by_path[item["path"].casefold()] = item["path"]
                        moved = True
                        break
                except (WavError, OSError):
                    continue
        if moved:
            self.save(samples)
        for item in items:
            key = by_path.get(item["path"].casefold())
            item["meta"] = {k: v for k, v in samples[key].items() if k in FIELDS} if key else {}
        return items


def clean(name: str, value):
    """Normalize a metadata value from the browser."""
    if name == "tags":
        items = value if isinstance(value, list) else str(value).split(",")
        seen: list[str] = []
        for tag in items:
            tag = str(tag).strip().upper()
            if tag and tag not in seen:
                seen.append(tag)
        return seen
    if name == "bpm":
        return round(float(value), 2)
    return str(value).strip()
