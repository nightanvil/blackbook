"""Local settings of this installation, stored in <repo>/.blackbook/settings.json."""

from __future__ import annotations

import json
import os
import shutil
import threading
from pathlib import Path

REPO_DIR = Path(__file__).resolve().parents[2]
SETTINGS_PATH = REPO_DIR / ".blackbook" / "settings.json"

# Requests and the card watcher change settings from several threads
_lock = threading.RLock()


def load() -> dict:
    with _lock:
        try:
            return json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
        except OSError:
            return {}
        except json.JSONDecodeError:
            # Kept for a look by hand; the next save starts from an empty file
            shutil.copyfile(SETTINGS_PATH, SETTINGS_PATH.with_name(SETTINGS_PATH.name + ".damaged"))
            return {}


def save(settings: dict) -> None:
    """Written to a temporary file and moved over the old one, so a reader never sees half a file."""
    with _lock:
        SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = SETTINGS_PATH.with_name(SETTINGS_PATH.name + ".tmp")
        tmp.write_text(json.dumps(settings, indent=2), encoding="utf-8")
        os.replace(tmp, SETTINGS_PATH)


def get(key: str, default=None):
    return load().get(key, default)


def set_value(key: str, value) -> None:
    with _lock:
        settings = load()
        settings[key] = value
        save(settings)
