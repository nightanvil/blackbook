"""Log file of blackbook: requests, writes to the card, timings and errors."""

from __future__ import annotations

import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path

from . import settings

LOG_PATH = settings.REPO_DIR / ".blackbook" / "blackbook.log"
MAX_BYTES = 1_000_000
BACKUPS = 3

logger = logging.getLogger("blackbook")


def setup(path: Path | None = None) -> Path:
    """Write the blackbook logger to a rotating file; repeated calls keep a single handler."""
    path = path or LOG_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    if not any(isinstance(h, RotatingFileHandler) for h in logger.handlers):
        handler = RotatingFileHandler(path, maxBytes=MAX_BYTES, backupCount=BACKUPS, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-7s %(name)s: %(message)s"))
        logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    return path


def tail(lines: int = 300, path: Path | None = None) -> list[str]:
    """Last lines of the log file, empty when there is none yet."""
    path = path or LOG_PATH
    try:
        with open(path, "rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - 256 * 1024))
            text = fh.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    return text.splitlines()[-lines:]
