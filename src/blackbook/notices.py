"""Important notices shipped with blackbook: problems that earlier versions caused on the card, and their repair.

The bell in the top bar lights up while a notice has not been opened. The ids of opened notices are stored in
settings.json under "notices_read", so a notice lights the bell once per installation, whatever version it
arrives with. Bodies are Markdown, shown like the release notes.
"""

from __future__ import annotations

from . import settings

READ_KEY = "notices_read"

# Newest first. "action" names a repair the dialog offers: "fix_pack" runs Fix Pack of the Projects view.
NOTICES: list[dict] = [
    {
        "id": "2026-12-empty-pads-stop-pack",
        "date": "2026-12-09",
        "title": "Pack on the device can stop at patches saved by blackbook",
        "body": (
            "**What happened:** blackbook before 0.6.0 wrote the empty pads of one-shot and loop patches into "
            "the patch. When the blackbox loads such a patch into a project, it stores these empty pads as the "
            "patch folder. **Pack** on the device then stops with \"a file couldn't be copied\". Nothing is lost: "
            "samples, sequences and settings are intact.\n"
            "\n"
            "**Fixed in 0.6.0:** patches saved by blackbook contain only pads with a sample, as the device "
            "saves them. Patches and projects from older versions stay affected until they are cleaned up.\n"
            "\n"
            "**Repair:** click **Fix Pack** here or above the project list. It sets the affected pads in "
            "projects to empty and removes the empty pads from your user patches; samples and settings stay as "
            "they are. A snapshot is taken before and after, if the backup is set up. Projects with such pads "
            "are marked with a yellow **Pack** in the project list."
        ),
        "action": "fix_pack",
    },
]


def read_ids() -> set[str]:
    stored = settings.get(READ_KEY, [])
    return {str(i) for i in stored} if isinstance(stored, list) else set()


def listing() -> dict:
    done = read_ids()
    items = [{**n, "read": n["id"] in done} for n in NOTICES]
    return {"notices": items, "unread": sum(1 for n in items if not n["read"])}


def mark_read(ids: list[str]) -> dict:
    known = {n["id"] for n in NOTICES}
    done = read_ids() | {i for i in ids if i in known}
    # Ids of notices that no longer ship are dropped, so the list does not grow forever
    settings.set_value(READ_KEY, sorted(done & known))
    return listing()
