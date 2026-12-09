from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blackbook import projectseq, settings
from blackbook.server import create_app

from .conftest import make_wav

PROJECT = (
    "﻿<document>\r\n"
    '    <session version="2">\r\n'
    '        <track type="samtrack">\r\n'
    '            <params cellname="Drums" midiinchan="1" midioutchan="0" other="x" trkgain="-6300" trkfx2send="617"/>\r\n'
    '            <cell type="noteseq">\r\n'
    '                <params cellname="Seq 1" notesteplen="10" notestepcount="16" notestepcountset="1" seqstepmode="1" celldisppos="0" quantsizeseq="1" uiseqknobmode="2" seqslide="0"/>\r\n'
    "                <sequence>\r\n"
    '                    <seqevent step="1" chan="9" type="note" strtks="960" pitch="0" lencount="1" lentks="960" velocity="100"/>\r\n'
    '                    <seqevent step="0" type="note" strtks="0" pitch="0" lencount="1" lentks="960" velocity="100"/>\r\n'
    '                    <seqevent step="2" chan="8" type="note" strtks="1910" pitch="0" lencount="1" lentks="960" velocity="64" cond="50"/>\r\n'
    "                </sequence>\r\n"
    "            </cell>\r\n"
    '            <cell type="noteseq">\r\n'
    '                <params cellname="Seq 6" notesteplen="10" notestepcount="0" notestepcountset="1" seqstepmode="0" celldisppos="5" quantsizeseq="0" uiseqknobmode="2" seqslide="0"/>\r\n'
    "                <sequence>\r\n"
    '                    <seqevent step="0" chan="8" type="note" strtks="0" pitch="0" lencount="0" lentks="240"/>\r\n'
    "                </sequence>\r\n"
    "            </cell>\r\n"
    '            <cell type="saminst">\r\n'
    '                <params gaindb="0" celldisppos="8"/>\r\n'
    "            </cell>\r\n"
    '            <cell type="samasst">\r\n'
    '                <params filename="Samples\\Pack\\BD.wav" samstart="0" samlen="2000"/>\r\n'
    "            </cell>\r\n"
    "        </track>\r\n"
    '        <track type="mastrack">\r\n'
    '            <params globtempo="123" swing="55" maingain="-6000"/>\r\n'
    '            <cell type="fxdelay">\r\n'
    '                <params feedback="590" filtenable="1" cutoffFx="900" filtquality="1000" delaypingpong="0" dealybeatsync="1" delay="400" delaymustime="8"/>\r\n'
    "            </cell>\r\n"
    "        </track>\r\n"
    "    </session>\r\n"
    "</document>\r\n"
)


def test_read_project() -> None:
    data = projectseq.read_project(PROJECT.lstrip("﻿"))
    assert data["tempo"] == 123 and data["swing"] == 55
    track = data["tracks"][0]
    assert track["midiinchan"] == 1 and [s["slot"] for s in track["sequences"]] == [0, 5]
    events = track["sequences"][0]["events"]
    assert [(e["step"], e["chan"], e["offset"], e["prob"]) for e in events] == [(1, 9, 0, 100), (0, 0, 0, 100), (2, 8, -1, 50)]
    assert track["sequences"][1]["stepcount"] == 0 and not track["sequences"][1]["snap"]
    assert track["pads"][0]["slot"] == 8 and track["pads"][0]["length"] == 2000
    assert track["samples"] == 1 and track["position"] == 0
    assert track["mix"] == {"trkgain": -6300, "trkpan": 0, "trkmute": 0, "trkfx1send": 0, "trkfx2send": 617}
    assert data["fx"]["delay"]["delaymustime"] == 8 and data["fx"]["delay"]["cutoffFx"] == 900
    assert data["fx"]["reverb"] is None


def test_tracks_sorted_by_device_position() -> None:
    text = (
        '<document><session version="2">'
        '<track type="slicertrack"><params cellname="B" celldisppos="1"/></track>'
        '<track type="samtrack"><params cellname="A" celldisppos="0"/></track>'
        '<track type="mastrack"><params globtempo="90"/></track></session></document>'
    )
    tracks = projectseq.read_project(text)["tracks"]
    assert [(t["name"], t["index"], t["position"]) for t in tracks] == [("A", 1, 0), ("B", 0, 1)]


def test_unchanged_write_is_byte_identical() -> None:
    text = PROJECT.lstrip("﻿")
    track = projectseq.read_project(text)["tracks"][0]
    change = projectseq.TrackChange(track["index"], track["midiinchan"], track["midioutchan"], track["sequences"])
    assert projectseq.apply_changes(text, [change]) == text


def test_edit_and_new_sequence() -> None:
    text = PROJECT.lstrip("﻿")
    seq = {"slot": 2, "name": "", "steplen": 8, "stepcount": 7, "quant": 4, "snap": True,
           "events": [{"step": 3, "chan": 15, "strtks": 3350, "velocity": 90, "prob": 100, "lencount": 2, "lentks": 1920}]}
    new = projectseq.apply_changes(text, [projectseq.TrackChange(0, midiinchan=5, midioutchan=16, sequences=[seq])])
    assert 'midiinchan="5" midioutchan="16" other="x"' in new
    assert 'cellname="Seq 3" notesteplen="8" notestepcount="7"' in new
    assert '<seqevent step="3" chan="15" type="note" strtks="3350" pitch="0" lencount="2" lentks="1920" velocity="90"/>' in new
    assert "\n" not in new.replace("\r\n", "")
    again = projectseq.read_project(new)["tracks"][0]["sequences"]
    assert [s["slot"] for s in again] == [0, 2, 5]
    with pytest.raises(projectseq.SequenceError):
        projectseq.apply_changes(text, [projectseq.TrackChange(0, sequences=[{**seq, "steplen": 16}])])


FREE_SEQ = (
    '<document><session version="2"><track type="samtrack"><params cellname="A" celldisppos="0"/>'
    '<cell type="noteseq"><params cellname="Seq 1" notesteplen="14" notestepcount="16" notestepcountset="1" seqstepmode="0"'
    ' celldisppos="0" quantsizeseq="1" uiseqknobmode="2" seqslide="0"/><sequence>'
    '<seqevent step="0" chan="13" type="note" strtks="480" pitch="0" lencount="0" lentks="240" velocity="100"/>'
    '<seqevent step="3" chan="13" type="note" strtks="3360" pitch="0" lencount="0" lentks="353"/>'
    "</sequence></cell></track></session></document>"
)


def test_snap_off_counts_ticks_per_quarter() -> None:
    """With Snap off the device writes ticks per quarter note and plays steps of 1/16, whatever Step Len says."""
    seq = projectseq.read_project(FREE_SEQ)["tracks"][0]["sequences"][0]
    assert not seq["snap"]
    assert [(e["step"], e["strtks"], e["offset"], e["lencount"], e["lentks"]) for e in seq["events"]] == [
        (2, 1920, 0, 1, 960),
        (14, 13440, 0, 0, 1412),
    ]
    # Written back in ticks per quarter, step is the quarter, as the device writes it
    again = projectseq.apply_changes(FREE_SEQ, [projectseq.TrackChange(0, sequences=[seq])])
    assert projectseq.EVENT_RE.findall(again) == projectseq.EVENT_RE.findall(FREE_SEQ)
    seq["events"].append({"step": 15, "chan": 8, "strtks": 14400, "lencount": 1, "lentks": 960, "prob": 100})
    new = projectseq.apply_changes(FREE_SEQ, [projectseq.TrackChange(0, sequences=[seq])])
    assert '<seqevent step="3" chan="8" type="note" strtks="3600" pitch="0" lencount="0" lentks="240"/>' in new


def test_unload_track() -> None:
    text = PROJECT.lstrip("\ufeff")
    new = projectseq.unload_track(text, 0)
    assert "samtrack" not in new and new.count("<track") == 1
    assert new.startswith('<document>\r\n    <session version="2">\r\n        <track type="mastrack">')
    with pytest.raises(projectseq.SequenceError):
        projectseq.unload_track(text, 1)


def test_master_fx_and_mixer() -> None:
    text = PROJECT.lstrip("﻿")
    change = projectseq.TrackChange(0, mix={"trkgain": -3000, "trkfx1send": 250})
    new = projectseq.apply_changes(text, [change], {"delay": {"feedback": 450, "delaypingpong": 1}})
    assert 'trkgain="-3000" trkfx2send="617" trkfx1send="250"/>' in new
    assert 'feedback="450" filtenable="1" cutoffFx="900" filtquality="1000" delaypingpong="1"' in new
    data = projectseq.read_project(new)
    assert data["fx"]["delay"]["feedback"] == 450 and data["tracks"][0]["mix"]["trkfx1send"] == 250
    assert data["maingain"] == -6000
    assert projectseq.read_project(text.replace(' maingain="-6000"', ""))["maingain"] == 0
    # Only the changed attributes differ
    assert len(new) - len(text) == len(' trkfx1send="250"') and "\n" not in new.replace("\r\n", "")
    with pytest.raises(projectseq.SequenceError):
        projectseq.apply_changes(text, [], {"reverb": {"decay": 500}})  # no fxblkreverb cell
    with pytest.raises(projectseq.SequenceError):
        projectseq.apply_changes(text, [], {"delay": {"feedback": 1001}})
    with pytest.raises(projectseq.SequenceError):
        projectseq.apply_changes(text, [projectseq.TrackChange(0, mix={"trkmute": 1})])


def test_project_api(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    project = card / "Projects" / "Beat"
    project.mkdir()
    make_wav(project / "x.wav")
    (project / "project.xml").write_text(PROJECT, encoding="utf-8", newline="")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        data = client.get("/api/project/detail", params={"name": "Beat"}).json()
        assert data["tracks"][0]["pads"][0]["source"] == "card:Samples/Pack/BD.wav"
        seq = data["tracks"][0]["sequences"][0]
        seq["events"] = seq["events"][:1]
        result = client.put("/api/project/sequences", json={"name": "Beat", "tracks": [{"index": 0, "sequences": [seq]}]})
        assert result.json() == {"changed": True}
        result = client.put("/api/project/sequences", json={"name": "Beat", "fx": {"delay": {"delaymustime": 5}}})
        assert result.json() == {"changed": True}
        assert client.get("/api/project/detail", params={"name": "Beat"}).json()["fx"]["delay"]["delaymustime"] == 5
        bad = client.put("/api/project/sequences", json={"name": "Beat", "fx": {"delay": {"delaymustime": 12}}})
        assert bad.status_code == 400
        assert client.get("/api/project/detail", params={"name": "../Beat"}).status_code in (403, 404)
    raw = (project / "project.xml").read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf") and raw.count(b"<seqevent") == 2


def test_project_track_pads(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    project = card / "Projects" / "Beat"
    project.mkdir()
    (project / "project.xml").write_text(PROJECT, encoding="utf-8", newline="")
    make_wav(tmp_path / "inbox" / "Clap.wav", frames=1500)
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        pad = client.get("/api/project/detail", params={"name": "Beat"}).json()["tracks"][0]["pads"][0]
        assert pad["frames"] == 2000 and pad["loop_mode"] == 0
        pads = [
            {"slot": 8, "source": pad["source"], "params": {**pad["params"], "gaindb": -3000}, "start": 100, "length": 500},
            {"slot": 9, "source": "inbox:Clap.wav", "params": {}},
            {"slot": 0, "source": "card:Samples/Pack/SD.wav", "params": {}},
        ]
        result = client.put("/api/project/sequences", json={"name": "Beat", "tracks": [{"index": 0, "pads": pads}]})
        assert result.status_code == 200, result.text
    text = (project / "project.xml").read_bytes().decode("utf-8-sig")
    assert '<params gaindb="-3000" celldisppos="8"' in text
    assert 'filename="Samples\\Pack\\BD.wav" samstart="100" samlen="500"' in text
    assert 'filename=".\\Clap.wav"' in text and (project / "Clap.wav").is_file()
    assert 'filename="Samples\\Pack\\SD.wav"' in text
    assert "\n" not in text.replace("\r\n", "")


def test_load_patch_into_track_and_empty_slot(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    project = card / "Projects" / "Beat"
    project.mkdir()
    (project / "project.xml").write_text(PROJECT, encoding="utf-8", newline="")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        body = {"name": "Beat", "index": 0, "ref": "Patches\\OneShots\\Kit A"}
        plan = client.post("/api/project/change-patch", json=body).json()
        assert plan == {"patch": "Patches/OneShots/Kit A", "old_type": "samtrack", "new_type": "samtrack", "sequences_kept": True, "samples": 1}
        assert client.post("/api/project/change-patch", json={**body, "apply": True}).status_code == 200
        added = client.post("/api/project/change-patch", json={"name": "Beat", "position": 1, "ref": "Patches\\OneShots\\Kit A", "apply": True})
        assert added.status_code == 200
        taken = client.post("/api/project/change-patch", json={"name": "Beat", "position": 1, "ref": "Patches\\OneShots\\Kit A"})
        assert taken.status_code == 400
        data = client.get("/api/project/detail", params={"name": "Beat"}).json()
    raw = (project / "project.xml").read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf") and b"\n" not in raw.replace(b"\r\n", b"")
    text = raw.decode("utf-8-sig")
    tracks = data["tracks"]
    first = next(t for t in tracks if t["position"] == 0)
    assert first["name"] == "Kit A" and first["midiinchan"] == 1 and len(first["sequences"]) == 2
    assert first["pads"][0]["filename"] == "Patches\\OneShots\\Kit A\\Kick.wav"
    second = next(t for t in tracks if t["position"] == 1)
    assert second["midiinchan"] == 2 and second["name"] == "Kit A"
    assert 'other="x"' not in text  # the slot's own extra attribute is not routing, the patch replaces it
    assert text.count('<track type="mastrack">') == 1
    assert projectseq.read_project(text)["tempo"] == 123


def test_project_samples_name_deleted_patch(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    project = card / "Projects" / "Gone"
    project.mkdir()
    (project / "project.xml").write_text(
        '<document><session version="2"><track type="samtrack">'
        '<cell type="samasst"><params filename="UserPatches\\OneShots\\Old Kit\\Clap.wav"/></cell>'
        '<cell type="samasst"><params filename="Samples\\Pack\\Gone.wav"/></cell>'
        '<cell type="samasst"><params filename="Samples\\Lost\\Hat.wav"/></cell>'
        '<cell type="samasst"><params filename="Samples\\Pack\\BD.wav"/></cell>'
        "</track></session></document>\n",
        encoding="utf-8",
    )
    app = create_app(card, [], tmp_path / "copies")
    with TestClient(app) as client:
        samples = {s["filename"]: s for s in client.get("/api/project/samples", params={"name": "Gone"}).json()}
        detail = client.get("/api/project/detail", params={"name": "Gone"}).json()
    assert detail["tracks"][0]["deleted_patches"] == ["Old Kit"]
    kit = samples["UserPatches\\OneShots\\Old Kit\\Clap.wav"]
    assert kit["missing_patch"] == "Old Kit" and kit["patch_folder"] == "UserPatches/OneShots/Old Kit"
    assert kit["missing_folder"] == "UserPatches/OneShots/Old Kit"
    assert samples["Samples\\Pack\\Gone.wav"]["missing_folder"] == ""
    assert samples["Samples\\Lost\\Hat.wav"]["missing_folder"] == "Samples/Lost"
    assert samples["Samples\\Lost\\Hat.wav"]["missing_patch"] == ""
    assert "missing_patch" not in samples["Samples\\Pack\\BD.wav"]


def test_save_track_as_patch(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    project = card / "Projects" / "Beat"
    project.mkdir()
    (project / "project.xml").write_text(PROJECT, encoding="utf-8", newline="")
    app = create_app(card, [], tmp_path / "copies")
    body = {"name": "Beat", "index": 0, "patch_name": "My Drums"}
    with TestClient(app) as client:
        summary = client.post("/api/project/save-patch", json=body).json()
        assert summary["patch"] == "UserPatches/OneShots/My Drums" and not summary["exists"]
        assert summary["samples"] == 1 and summary["copies"] == 1 and summary["missing"] == []
        assert client.post("/api/project/save-patch", json={**body, "apply": True}).status_code == 200
        again = client.post("/api/project/save-patch", json={**body, "apply": True})
        assert again.status_code == 409
        assert client.post("/api/project/save-patch", json={**body, "apply": True, "overwrite": True}).status_code == 200
    patch = card / "UserPatches" / "OneShots" / "My Drums"
    raw = (patch / "patch.xml").read_bytes()
    text = raw.decode("utf-8")
    assert raw.startswith(b"\xef\xbb\xbf") and b"\r\n" not in raw
    assert text.startswith('﻿<?xml version="1.0" encoding="UTF-8"?>\n<document>\n    <session version="2">\n        <track type="samtrack">')
    assert 'cellname="My Drums"' in text and 'filename="BD.wav" samstart="0" samlen="2000"' in text
    assert text.count('<cell type="noteseq">') == 2 and 'midiinchan="1"' in text
    assert (patch / "BD.wav").is_file() and (patch / "preview.wav").is_file()
    # Overwriting keeps the files of the folder and copies nothing twice
    assert sorted(p.name for p in patch.iterdir()) == ["BD.wav", "patch.xml", "preview.wav"]
    # The project stays as it was
    assert (project / "project.xml").read_bytes().decode("utf-8") == PROJECT


def test_track_as_patch_leaves_out_empty_pads() -> None:
    # The device stores an emptied pad in a project as filename=""; a patch has cells only for pads with a sample
    empty = (
        '            <cell type="saminst">\r\n                <params gaindb="0" celldisppos="3"/>\r\n            </cell>\r\n'
        '            <cell type="samasst">\r\n                <params filename="" samstart="0" samlen="0"/>\r\n            </cell>\r\n'
    )
    text = PROJECT.lstrip("\ufeff").replace("        </track>\r\n", empty + "        </track>\r\n", 1)
    patch = projectseq.track_as_patch(text, 0, "Kit", lambda f: f.rsplit("\\", 1)[-1] if f else "")
    assert 'celldisppos="8"' in patch and 'filename="BD.wav"' in patch
    assert 'celldisppos="3"' not in patch and 'filename=""' not in patch


def test_save_patch_needs_every_sample(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    project = card / "Projects" / "Beat"
    project.mkdir()
    (project / "project.xml").write_text(PROJECT.replace("Pack\\BD.wav", "Gone\\BD.wav"), encoding="utf-8", newline="")
    app = create_app(card, [], tmp_path / "copies")
    body = {"name": "Beat", "index": 0, "patch_name": "Broken"}
    with TestClient(app) as client:
        assert client.post("/api/project/save-patch", json=body).json()["missing"] == ["Samples/Gone/BD.wav"]
        assert client.post("/api/project/save-patch", json={**body, "apply": True}).status_code == 409
        assert client.post("/api/project/save-patch", json={**body, "patch_name": "a/b"}).status_code == 400
    assert not (card / "UserPatches" / "OneShots" / "Broken").exists()


def test_apply_tempo() -> None:
    text = PROJECT.lstrip("﻿")
    new = projectseq.apply_changes(text, [], None, 150)
    assert projectseq.read_project(new)["tempo"] == 150
    assert 'globtempo="150" swing="55" maingain="-6000"' in new
    assert new.replace('globtempo="150"', 'globtempo="123"') == text
    for wrong in (39, 251):
        with pytest.raises(projectseq.SequenceError):
            projectseq.apply_changes(text, [], None, wrong)
