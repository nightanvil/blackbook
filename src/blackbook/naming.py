"""Name scheme for samples: devices, types and tags, stored in settings.json under "naming".

A name is built as TYPE_DEVICE[_TAG][_NOTE][_TEMPO BPM][_KEY]_NNN.wav and the file goes into the folder
of its device, Samples/<DEVICE>/ by default. The browser builds the name; the server checks it.
"""

from __future__ import annotations

import re

from . import settings

DEFAULT_TYPES = [
    {"code": "BD", "name": "Bass drum, kick", "group": "Drums"},
    {"code": "SD", "name": "Snare", "group": "Drums"},
    {"code": "CP", "name": "Clap", "group": "Drums"},
    {"code": "RIM", "name": "Rimshot", "group": "Drums"},
    {"code": "HHC", "name": "Hi-hat closed", "group": "Drums"},
    {"code": "HHO", "name": "Hi-hat open", "group": "Drums"},
    {"code": "CYM", "name": "Cymbal, ride, crash", "group": "Drums"},
    {"code": "TOM", "name": "Tom", "group": "Drums"},
    {"code": "PERC", "name": "Percussion", "group": "Drums"},
    {"code": "BASS", "name": "Bass", "group": "Tonal"},
    {"code": "LEAD", "name": "Lead", "group": "Tonal"},
    {"code": "PAD", "name": "Pad", "group": "Tonal"},
    {"code": "PLCK", "name": "Pluck", "group": "Tonal"},
    {"code": "KEYS", "name": "Keys", "group": "Tonal"},
    {"code": "CHRD", "name": "Chord", "group": "Tonal"},
    {"code": "ARP", "name": "Arpeggio", "group": "Tonal"},
    {"code": "DRONE", "name": "Drone", "group": "Tonal"},
    {"code": "SEQ", "name": "Sequence", "group": "Tonal"},
    {"code": "FX", "name": "Effect", "group": "Other"},
    {"code": "NOISE", "name": "Noise", "group": "Other"},
    {"code": "HIT", "name": "Hit, stab", "group": "Other"},
    {"code": "TEXT", "name": "Texture", "group": "Other"},
    {"code": "LOOP", "name": "Loop", "group": "Other"},
    {"code": "FILL", "name": "Fill", "group": "Other"},
    {"code": "VOX", "name": "Voice", "group": "Other"},
]

DEFAULT_TAGS = ["CLEAN", "DIRT", "DIST", "SOFT", "HARD", "SHORT", "LONG", "DARK", "BRIGHT", "WET", "DRY", "ACID", "METAL", "GLITCH", "LOFI"]

DEFAULTS = {"devices": [], "types": DEFAULT_TYPES, "tags": DEFAULT_TAGS, "folder": "Samples/{device}"}

# Codes are short upper-case words; they end up in file names
CODE = re.compile(r"^[A-Z0-9]{1,8}$")
# Names longer than this are cut on the display of the device
DISPLAY_LENGTH = 31


def load() -> dict:
    stored = settings.get("naming") or {}
    return {key: stored.get(key, default) for key, default in DEFAULTS.items()}


def save(scheme: dict) -> dict:
    errors = check(scheme)
    if errors:
        raise ValueError("; ".join(errors))
    clean = {
        "devices": [{"code": d["code"].strip().upper(), "name": d.get("name", "").strip()} for d in scheme.get("devices", [])],
        "types": [
            {"code": t["code"].strip().upper(), "name": t.get("name", "").strip(), "group": t.get("group", "Other").strip() or "Other"}
            for t in scheme.get("types", [])
        ],
        "tags": [str(t).strip().upper() for t in scheme.get("tags", []) if str(t).strip()],
        "folder": (scheme.get("folder") or DEFAULTS["folder"]).strip().strip("/"),
    }
    settings.set_value("naming", clean)
    return clean


def check(scheme: dict) -> list[str]:
    errors: list[str] = []
    for kind in ("devices", "types"):
        codes = [str(item.get("code", "")).strip().upper() for item in scheme.get(kind, [])]
        bad = [c or "(empty)" for c in codes if not CODE.match(c)]
        if bad:
            errors.append(f"{kind}: codes must be 1 to 8 letters or digits: {', '.join(bad)}")
        dupes = sorted({c for c in codes if codes.count(c) > 1})
        if dupes:
            errors.append(f"{kind}: {', '.join(dupes)} more than once")
    bad_tags = [str(t) for t in scheme.get("tags", []) if not CODE.match(str(t).strip().upper())]
    if bad_tags:
        errors.append("tags must be 1 to 8 letters or digits: " + ", ".join(bad_tags))
    folder = str(scheme.get("folder") or DEFAULTS["folder"])
    if folder.strip("/").split("/")[0] != "Samples" or ".." in folder:
        errors.append("the folder must lie under Samples/")
    return errors


def folder_for(scheme: dict, device: str) -> str:
    return scheme["folder"].replace("{device}", device).strip("/")


def next_number(names: list[str], prefix: str) -> int:
    """Next free number for prefix_NNN.wav among the names of a folder."""
    pattern = re.compile(re.escape(prefix) + r"_(\d{3,})\.wav$", re.IGNORECASE)
    used = [int(m.group(1)) for m in map(pattern.match, names) if m]
    return max(used, default=0) + 1
