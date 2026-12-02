"""Local cache of what blackbook reads from WAV files: format, length, audio hash and a small waveform.

Opening every WAV over USB is slow; with the cache a file is read again only when its size or
modification time changed. The cache lives in .blackbook/cache/ of the installation, never on the card.
"""

from __future__ import annotations

import base64
import json
import threading
from pathlib import Path

import numpy as np

from .wav import WavError, read_audio, read_info

# Points of the small waveform in the Samples tab
PEAK_POINTS = 96
# Entries are dropped beyond this many, oldest first
MAX_ENTRIES = 50000


class WavCache:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.lock = threading.Lock()
        self.entries: dict[str, dict] | None = None
        self.dirty = False

    def _load(self) -> dict[str, dict]:
        if self.entries is None:
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                self.entries = data if isinstance(data, dict) else {}
            except (OSError, json.JSONDecodeError):
                self.entries = {}
        return self.entries

    def _entry(self, path: Path) -> dict:
        """The entry of path, emptied when the file changed since it was cached."""
        stat = path.stat()
        stamp = [stat.st_size, stat.st_mtime_ns]
        with self.lock:
            entries = self._load()
            key = str(path)
            entry = entries.get(key)
            if not entry or entry.get("stamp") != stamp:
                entry = {"stamp": stamp}
                entries[key] = entry
                self.dirty = True
            return entry

    def info(self, path: Path) -> dict:
        """frames, channels, rate, bits, duration and format of a WAV; raises WavError or OSError."""
        entry = self._entry(path)
        if "info" not in entry:
            info = read_info(path)
            entry["info"] = {
                "frames": info.frames,
                "channels": info.channels,
                "rate": info.sample_rate,
                "bits": info.bits,
                "duration": round(info.duration, 3),
                "format": info.describe(),
            }
            self.dirty = True
        return entry["info"]

    def peaks(self, path: Path) -> str:
        """Loudest level per slice of the file, PEAK_POINTS bytes 0..255 as base64."""
        entry = self._entry(path)
        if "peaks" not in entry:
            data, _rate = read_audio(path)
            level = np.max(np.abs(data), axis=1) if data.size else np.zeros(0, np.float32)
            points = np.zeros(PEAK_POINTS, np.float32)
            if level.size:
                edges = np.linspace(0, level.size, PEAK_POINTS + 1).astype(int)
                for i in range(PEAK_POINTS):
                    part = level[edges[i] : max(edges[i + 1], edges[i] + 1)]
                    points[i] = part.max() if part.size else 0.0
            entry["peaks"] = base64.b64encode(np.clip(points * 255, 0, 255).astype(np.uint8).tobytes()).decode()
            self.dirty = True
        return entry["peaks"]

    def get_hash(self, path: Path) -> str | None:
        return self._entry(path).get("hash")

    def put_hash(self, path: Path, value: str) -> None:
        entry = self._entry(path)
        if entry.get("hash") != value:
            entry["hash"] = value
            self.dirty = True

    def save(self) -> None:
        with self.lock:
            if not self.dirty or self.entries is None:
                return
            if len(self.entries) > MAX_ENTRIES:
                for key in list(self.entries)[: len(self.entries) - MAX_ENTRIES]:
                    del self.entries[key]
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_name(self.path.name + ".tmp")
                tmp.write_text(json.dumps(self.entries, separators=(",", ":")), encoding="utf-8")
                tmp.replace(self.path)
                self.dirty = False
            except OSError:
                pass


def peaks_for(cache: WavCache, paths: list[Path]) -> dict[str, str | None]:
    result: dict[str, str | None] = {}
    for path in paths:
        try:
            result[str(path)] = cache.peaks(path)
        except (WavError, OSError, ValueError):
            result[str(path)] = None
    cache.save()
    return result
