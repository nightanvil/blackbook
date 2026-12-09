from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from blackbook import notices, settings
from blackbook.server import create_app


def test_notices_have_unique_ids_and_known_actions() -> None:
    ids = [n["id"] for n in notices.NOTICES]
    assert len(ids) == len(set(ids))
    for n in notices.NOTICES:
        assert n["title"] and n["body"] and n["date"]
        assert n.get("action") in (None, "fix_pack")


def test_notices_are_unread_until_marked(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    first = notices.NOTICES[0]["id"]
    assert notices.listing()["unread"] == len(notices.NOTICES)
    after = notices.mark_read([first, "unknown-id"])
    assert after["unread"] == len(notices.NOTICES) - 1
    assert json.loads((tmp_path / "settings.json").read_text())["notices_read"] == [first]


def test_notices_endpoints(card: Path, tmp_path: Path) -> None:
    with TestClient(create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")) as client:
        data = client.get("/api/notices").json()
        assert data["unread"] == len(notices.NOTICES)
        ids = [n["id"] for n in data["notices"]]
        data = client.post("/api/notices/read", json={"ids": ids}).json()
        assert data["unread"] == 0 and all(n["read"] for n in data["notices"])
        assert client.get("/api/info").json()["system"]
