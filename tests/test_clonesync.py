from __future__ import annotations

import os
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blackbook.clonesync import CloneSync, SyncError
from blackbook.server import create_app
from blackbook.snapshot import SnapshotRepo

from .conftest import make_wav


def touch_later(path: Path, seconds: float = 10) -> None:
    stamp = time.time() + seconds
    os.utime(path, (stamp, stamp))


@pytest.fixture
def sync(tmp_path: Path) -> CloneSync:
    repo = SnapshotRepo(tmp_path / "bk")
    repo.init()
    return CloneSync(repo.target)


def test_first_sync_copies_the_whole_card(card: Path, sync: CloneSync) -> None:
    (card / "Projects" / "Song" / "RC000001.wav.pk").write_bytes(b"cache")
    (card / "Samples" / "Empty").mkdir()
    plan = sync.plan(card)
    assert plan.first and plan.to_clone and not plan.to_card
    sync.run(card)
    assert (sync.clone / "Projects" / "Song" / "project.xml").read_bytes() == (
        card / "Projects" / "Song" / "project.xml"
    ).read_bytes()
    assert (sync.clone / "Samples" / "Empty").is_dir()
    assert not (sync.clone / "Projects" / "Song" / "RC000001.wav.pk").exists()
    assert sync.plan(card).changes == 0
    exclude = (sync.target / ".git" / "info" / "exclude").read_text()
    assert "/clone/" in exclude and "/clone-state.json" in exclude


def test_changes_flow_in_both_directions(card: Path, sync: CloneSync) -> None:
    sync.run(card)
    xml = sync.clone / "Projects" / "Song" / "project.xml"
    xml.write_text(xml.read_text(encoding="utf-8-sig") + "<!-- clone -->", encoding="utf-8")
    touch_later(xml)
    make_wav(card / "Samples" / "New" / "x.wav")
    (sync.clone / "Samples" / "Pack" / "BD.wav").unlink()

    plan = sync.plan(card)
    assert plan.to_card == ["Projects/Song/project.xml"]
    assert plan.to_clone == ["Samples/New/x.wav"]
    assert plan.delete_card == ["Samples/Pack/BD.wav"]
    assert not plan.conflicts

    sync.run(card)
    assert "<!-- clone -->" in (card / "Projects" / "Song" / "project.xml").read_text(encoding="utf-8-sig")
    assert (sync.clone / "Samples" / "New" / "x.wav").is_file()
    assert not (card / "Samples" / "Pack" / "BD.wav").exists()
    assert sync.plan(card).changes == 0


def test_deleted_folder_is_removed_on_the_other_side(card: Path, sync: CloneSync) -> None:
    make_wav(card / "Samples" / "Gone" / "a.wav")
    sync.run(card)
    (sync.clone / "Samples" / "Gone" / "a.wav").unlink()
    (sync.clone / "Samples" / "Gone").rmdir()
    sync.run(card)
    assert not (card / "Samples" / "Gone").exists()


def test_change_on_both_sides_is_a_conflict(card: Path, sync: CloneSync) -> None:
    sync.run(card)
    on_card = card / "Projects" / "Song" / "project.xml"
    on_clone = sync.clone / "Projects" / "Song" / "project.xml"
    on_card.write_text("card version", encoding="utf-8")
    touch_later(on_card, 10)
    on_clone.write_text("clone version, newer", encoding="utf-8")
    touch_later(on_clone, 20)

    plan = sync.plan(card)
    assert [c.path for c in plan.conflicts] == ["Projects/Song/project.xml"]
    assert plan.conflicts[0].default == "clone"

    sync.run(card, {"Projects/Song/project.xml": "card"})
    assert on_clone.read_text(encoding="utf-8") == "card version"
    assert sync.plan(card).changes == 0


def test_same_content_on_both_sides_is_no_conflict(card: Path, sync: CloneSync) -> None:
    sync.run(card)
    for root in (card, sync.clone):
        path = root / "Projects" / "Song" / "project.xml"
        path.write_text("same", encoding="utf-8")
    touch_later(card / "Projects" / "Song" / "project.xml", 30)
    plan = sync.plan(card)
    assert not plan.conflicts and plan.changes == 0


def test_mass_delete_needs_confirmation(card: Path, sync: CloneSync) -> None:
    for i in range(60):
        make_wav(card / "Samples" / "Many" / f"{i}.wav", frames=10)
    sync.run(card)
    for path in (card / "Samples" / "Many").iterdir():
        path.unlink()
    plan = sync.plan(card)
    assert plan.mass_delete
    with pytest.raises(SyncError):
        sync.run(card)
    sync.run(card, allow_mass_delete=True)
    assert not any((sync.clone / "Samples" / "Many").iterdir())


def test_removed_clone_folder_starts_over(card: Path, sync: CloneSync) -> None:
    import shutil

    sync.run(card)
    shutil.rmtree(sync.clone)
    plan = sync.plan(card)
    assert plan.first and not plan.delete_card


def test_api_source_switch_and_auto_sync(card: Path, tmp_path: Path) -> None:
    (card / "bb2-stng.mml").write_text("settings")
    app = create_app(card, [], tmp_path / "copies", snapshot_target=tmp_path / "bk")
    with TestClient(app) as client:
        assert client.put("/api/sync/source", json={"source": "clone"}).status_code == 409
        client.put("/api/backup/target", json={"path": str(tmp_path / "bk")})
        assert client.put("/api/sync/enabled", json={"enabled": True}).json()["enabled"] is True
        assert client.get("/api/sync/plan").json()["first"] is True
        result = client.post("/api/sync/run", json={}).json()
        assert result["to_clone"] > 0 and result["state"]["exists"]

        state = client.put("/api/sync/source", json={"source": "clone"}).json()
        assert state["source"] == "clone"
        status = client.get("/api/card/status").json()
        assert status["source"] == "clone" and status["available"]
        assert client.get("/api/info").json()["card"] == str((tmp_path / "bk" / "clone").resolve())

        # A write in clone mode changes the clone, not the card
        names = [p["name"] for p in client.get("/api/projects").json()]
        assert "Song" in names
        client.post("/api/project/delete", json={"name": "Song", "apply": True})
        assert (card / "Projects" / "Song").is_dir()
        assert not (tmp_path / "bk" / "clone" / "Projects" / "Song").exists()

        plan = client.get("/api/sync/plan").json()
        assert "Projects/Song/project.xml" in plan["delete_card"]
        client.post("/api/sync/run", json={})
        assert not (card / "Projects" / "Song").exists()

        assert client.put("/api/sync/source", json={"source": "card"}).json()["source"] == "card"
        assert client.get("/api/info").json()["card"] == str(card.resolve())
