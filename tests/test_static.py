from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

STATIC = Path(__file__).resolve().parents[1] / "src" / "blackbook" / "static"


def test_scripts_share_no_top_level_names() -> None:
    """All scripts run in one global scope; a second declaration silently replaces the first."""
    names: Counter[str] = Counter()
    where: dict[str, list[str]] = {}
    pattern = re.compile(r"^(?:async\s+)?(?:function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:const|let|var|class)\s+([A-Za-z_$][\w$]*))", re.MULTILINE)
    for script in sorted(STATIC.glob("*.js")):
        for match in pattern.finditer(script.read_text(encoding="utf-8")):
            name = match.group(1) or match.group(2)
            names[name] += 1
            where.setdefault(name, []).append(script.name)
    clashes = {n: where[n] for n, count in names.items() if count > 1}
    assert not clashes, clashes
