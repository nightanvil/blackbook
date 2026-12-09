from __future__ import annotations

import shutil
from pathlib import Path

from fastapi.testclient import TestClient

from blackbook.server import create_app

from .conftest import make_wav


def client_for(card: Path, tmp_path: Path) -> TestClient:
    return TestClient(create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox"))


def user_patch(card: Path) -> Path:
    """UserPatches/Loops/Mine with two samples and an empty pad, loaded into the project Song."""
    patch = card / "UserPatches" / "Loops" / "Mine"
    patch.mkdir(parents=True)
    make_wav(patch / "a.wav", frames=1111)
    make_wav(patch / "b.wav", frames=2222)
    (patch / "patch.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<document><session version="1"><track type="looptrack"><params cellname="Mine"/>'
        '<cell type="samasst"><params filename="a.wav"/></cell><cell type="samasst"><params filename="b.wav"/></cell>'
        '<cell type="samasst"><params filename=""/></cell></track></session></document>\n', encoding="utf-8")
    xml = card / "Projects" / "Song" / "project.xml"
    xml.write_text(xml.read_text(encoding="utf-8-sig").replace(
        "</track>",
        '<cell type="samasst"><params filename="UserPatches\\Loops\\Mine\\a.wav"/></cell>'
        '<cell type="samasst"><params filename="UserPatches\\Loops\\Mine\\a.wav"/></cell>'
        '<cell type="samasst"><params filename="UserPatches\\Loops\\Mine\\b.wav"/></cell>'
        '<cell type="samasst"><params filename="UserPatches\\Loops\\Mine\\"/></cell></track>'), encoding="utf-8")
    return patch


def test_delete_patch_copies_used_samples_into_the_projects(card: Path, tmp_path: Path) -> None:
    patch = user_patch(card)
    song = card / "Projects" / "Song"
    make_wav(song / "a.wav", frames=999)  # another file of the same name
    shutil.copyfile(patch / "b.wav", song / "b.wav")  # the same file already there
    with client_for(card, tmp_path) as client:
        body = {"ref": "UserPatches\\Loops\\Mine", "localize": True}
        plan = client.post("/api/patch/delete", json=body).json()
        assert plan["projects"] == [{"xml": "Projects/Song/project.xml", "project": "Song", "copies": 1, "renamed": ["a.wav as a_2.wav"], "cleared": 1}]
        assert patch.is_dir()
        client.post("/api/patch/delete", json={**body, "apply": True})
    assert not patch.exists()
    text = (song / "project.xml").read_text(encoding="utf-8-sig")
    assert text.count('filename=".\\a_2.wav"') == 2 and 'filename=".\\b.wav"' in text
    assert "Mine" not in text and text.count('filename=""') == 1
    assert (song / "a_2.wav").stat().st_size > (song / "a.wav").stat().st_size


def test_delete_patch_without_copies_leaves_projects_as_they_are(card: Path, tmp_path: Path) -> None:
    user_patch(card)
    with client_for(card, tmp_path) as client:
        client.post("/api/patch/delete", json={"ref": "UserPatches\\Loops\\Mine", "apply": True})
    assert "UserPatches\\Loops\\Mine\\a.wav" in (card / "Projects" / "Song" / "project.xml").read_text(encoding="utf-8-sig")


def test_rename_patch_updates_references_tags_and_info(card: Path, tmp_path: Path) -> None:
    patch = user_patch(card)
    (card / "UserPatches" / "patchindex.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<patchmetadata version="1">\n'
        '    <patch path="UserPatches\\Loops\\Mine">\n        <tag>Pad</tag>\n    </patch>\n</patchmetadata>\n', encoding="utf-8")
    with client_for(card, tmp_path) as client:
        client.put("/api/sample/meta", json={"source": "card:UserPatches/Loops/Mine/a.wav", "fields": {"type": "PAD"}})
        body = {"ref": "UserPatches\\Loops\\Mine", "name": "Yours"}
        plan = client.post("/api/patch/rename", json=body).json()
        assert plan["references"] == [{"xml": "Projects/Song/project.xml", "kind": "project", "count": 4}]
        assert client.post("/api/patch/rename", json={**body, "name": "Mine"}).status_code == 400
        result = client.post("/api/patch/rename", json={**body, "apply": True}).json()
        assert result["ref"] == "UserPatches\\Loops\\Yours"
        assert client.get("/api/sample/info", params={"src": "card:UserPatches/Loops/Yours/a.wav"}).json()["meta"] == {"type": "PAD"}
    assert not patch.exists()
    new = card / "UserPatches" / "Loops" / "Yours"
    own = (new / "patch.xml").read_text(encoding="utf-8-sig")
    assert 'cellname="Yours"' in own and 'filename="a.wav"' in own
    text = (card / "Projects" / "Song" / "project.xml").read_text(encoding="utf-8-sig")
    assert text.count("UserPatches\\Loops\\Yours\\a.wav") == 2 and 'filename="UserPatches\\Loops\\Yours\\"' in text
    assert "Mine" not in text
    assert "UserPatches\\Loops\\Yours" in (card / "UserPatches" / "patchindex.xml").read_text(encoding="utf-8-sig")


def test_rename_project_with_autosave_references_and_last_loaded(card: Path, tmp_path: Path) -> None:
    shutil.copytree(card / "Projects" / "Song", card / "Projects" / "Song - autosave")
    other = card / "Projects" / "Other"
    other.mkdir()
    (other / "project.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<document><session version="2"><track type="samtrack">'
        '<cell type="samasst"><params filename="Projects\\Song\\RC000002.wav"/></cell></track></session></document>\n', encoding="utf-8")
    (card / "bb2-stng.mml").write_text('<settings><preset name="Song"/></settings>', encoding="utf-8")
    with client_for(card, tmp_path) as client:
        body = {"name": "Song", "new_name": "Tune"}
        plan = client.post("/api/project/rename", json=body).json()
        assert [f["new_path"] for f in plan["folders"]] == ["Projects/Tune", "Projects/Tune - autosave"]
        assert plan["references"] == [{"xml": "Projects/Other/project.xml", "kind": "project", "count": 1}] and plan["last_loaded"]
        assert client.post("/api/project/rename", json={**body, "new_name": "Other"}).status_code == 400
        client.post("/api/project/rename", json={**body, "apply": True})
    assert (card / "Projects" / "Tune" / "project.xml").is_file() and (card / "Projects" / "Tune - autosave").is_dir()
    assert not (card / "Projects" / "Song").exists()
    assert 'filename="Projects\\Tune\\RC000002.wav"' in (other / "project.xml").read_text(encoding="utf-8-sig")
    assert '<preset name="Tune"/>' in (card / "bb2-stng.mml").read_text(encoding="utf-8")
    # References inside the project relative to its folder stay
    assert 'filename=".\\RC000001.wav"' in (card / "Projects" / "Tune" / "project.xml").read_text(encoding="utf-8-sig")


def test_delete_project_copies_its_files_into_projects_that_use_them(card: Path, tmp_path: Path) -> None:
    other = card / "Projects" / "Other"
    other.mkdir()
    (other / "project.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<document><session version="2"><track type="samtrack">'
        '<cell type="samasst"><params filename="Projects\\Song\\RC000002.wav"/></cell></track></session></document>\n', encoding="utf-8")
    with client_for(card, tmp_path) as client:
        plan = client.post("/api/project/delete", json={"name": "Song"}).json()
        assert plan["projects"] == [{"xml": "Projects/Other/project.xml", "project": "Other", "copies": 1, "renamed": [], "cleared": 0}]
        client.post("/api/project/delete", json={"name": "Song", "localize": True, "apply": True})
    assert not (card / "Projects" / "Song").exists()
    assert (other / "RC000002.wav").is_file()
    assert 'filename=".\\RC000002.wav"' in (other / "project.xml").read_text(encoding="utf-8-sig")


def test_clear_folder_pads_keeps_samples_and_empty_pads() -> None:
    from blackbook.folderops import clear_folder_pads

    text = (
        '<track type="samtrack"><cell type="samasst"><params filename="UserPatches\\OneShots\\X\\a.wav" samlen="10"/></cell>'
        '<cell type="samasst"><params filename="UserPatches\\OneShots\\X\\" samlen="0"/></cell>'
        '<cell type="samasst"><params filename=""/></cell>'
        '<cell type="samasst"><params filename="UserPatches\\OneShots\\X\\" samlen="0"/></cell></track>'
    )
    new, count = clear_folder_pads(text)
    assert count == 2
    assert new.count('filename=""') == 3 and 'filename="UserPatches\\OneShots\\X\\a.wav" samlen="10"' in new


def test_clear_folder_pads_endpoint(card: Path, tmp_path: Path) -> None:
    user_patch(card)
    song = card / "Projects" / "Song"
    autosave = card / "Projects" / "Song - autosave"
    shutil.copytree(song, autosave)
    with client_for(card, tmp_path) as client:
        listed = {p["name"]: p["folder_pads"] for p in client.get("/api/projects").json()}
        assert listed["Song"] == 1 and listed["Song - autosave"] == 1
        plan = client.post("/api/projects/clear-folder-pads", json={"names": ["Song"]}).json()
        assert plan == {"projects": [{"name": "Song", "count": 1}, {"name": "Song - autosave", "count": 1}], "patches": []}
        assert "Mine\\\"" in (song / "project.xml").read_text(encoding="utf-8-sig")
        client.post("/api/projects/clear-folder-pads", json={"apply": True})
        assert client.post("/api/projects/clear-folder-pads", json={}).json() == {"projects": [], "patches": []}
    for folder in (song, autosave):
        text = (folder / "project.xml").read_text(encoding="utf-8-sig")
        assert 'Mine\\"' not in text and text.count("UserPatches\\Loops\\Mine\\") == 3


ONESHOT_WITH_EMPTY = (
    '<?xml version="1.0" encoding="UTF-8"?>\n<document><session version="1"><track type="samtrack"><params cellname="Kit"/>\n'
    '<cell type="saminst"><params celldisppos="0"/></cell>\n<cell type="samasst"><params filename="a.wav"/></cell>\n'
    '<cell type="saminst"><params celldisppos="4"/></cell>\n<cell type="samasst"><params filename="" samstart="13045"/></cell>\n'
    '<cell type="saminst"><params celldisppos="5"/></cell>\n<cell type="samasst"><params filename="UserPatches\\OneShots\\Kit\\"/></cell>\n'
    '<cell type="noteseq"><params/></cell>\n</track></session></document>\n'
)


def test_drop_empty_pads_keeps_used_pads_and_other_cells() -> None:
    from blackbook.patchedit import drop_empty_pads

    new, count = drop_empty_pads(ONESHOT_WITH_EMPTY)
    assert count == 2
    assert 'celldisppos="0"' in new and 'filename="a.wav"' in new and '<cell type="noteseq">' in new
    assert 'celldisppos="4"' not in new and 'celldisppos="5"' not in new and 'filename=""' not in new
    assert drop_empty_pads(new) == (new, 0)
    # A multisample keeps its zones, whatever their names
    multi = ONESHOT_WITH_EMPTY.replace("samtrack", "multisamtrack")
    assert drop_empty_pads(multi) == (multi, 0)


def test_fix_pack_removes_empty_pad_cells_from_user_patches(card: Path, tmp_path: Path) -> None:
    kit = card / "UserPatches" / "OneShots" / "Kit"
    kit.mkdir(parents=True)
    make_wav(kit / "a.wav", frames=100)
    (kit / "patch.xml").write_bytes(b"\xef\xbb\xbf" + ONESHOT_WITH_EMPTY.encode())
    with client_for(card, tmp_path) as client:
        listed = {p["ref"]: p["empty_pads"] for p in client.get("/api/patches").json()}
        assert listed["UserPatches\\OneShots\\Kit"] == 2
        # One project only: patches stay
        assert client.post("/api/projects/clear-folder-pads", json={"names": ["Song"], "apply": True}).status_code == 200
        assert 'celldisppos="4"' in (kit / "patch.xml").read_text(encoding="utf-8-sig")
        plan = client.post("/api/projects/clear-folder-pads", json={}).json()
        assert plan["patches"] == [{"ref": "UserPatches\\OneShots\\Kit", "count": 2}]
        client.post("/api/projects/clear-folder-pads", json={"apply": True})
        assert client.post("/api/projects/clear-folder-pads", json={}).json()["patches"] == []
    raw = (kit / "patch.xml").read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf")
    assert 'celldisppos="4"' not in raw.decode("utf-8-sig") and 'filename="a.wav"' in raw.decode("utf-8-sig")
