from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from blackbook import audioedit, settings
from blackbook.server import create_app
from blackbook.wav import read_audio, read_info

from .conftest import make_wav


@pytest.mark.parametrize("bits,channels", [(16, 1), (24, 2)])
def test_untouched_samples_stay_bit_identical(tmp_path: Path, bits: int, channels: int) -> None:
    src = make_wav(tmp_path / "in.wav", frames=1000, channels=channels, bits=bits)
    data, rate = read_audio(src)
    out = tmp_path / "out.wav"
    audioedit.write_wav(out, data, rate, bits, False)
    info_in, info_out = read_info(src), read_info(out)
    raw_in = src.read_bytes()[info_in.data_offset:info_in.data_offset + info_in.data_size]
    raw_out = out.read_bytes()[info_out.data_offset:info_out.data_offset + info_out.data_size]
    assert raw_in == raw_out


def test_operations() -> None:
    data = np.linspace(-1, 1, 100, dtype=np.float32).reshape(-1, 1)
    assert len(audioedit.apply_op(data, "crop", 10, 30)) == 20
    assert len(audioedit.apply_op(data, "delete", 10, 30)) == 80
    assert not audioedit.apply_op(data, "silence", 0, 50)[:50].any()
    faded = audioedit.apply_op(np.ones((100, 1), np.float32), "fade_in", 0, 100)
    assert faded[0, 0] == 0 and faded[-1, 0] == pytest.approx(1)
    normalized = audioedit.apply_op(data * 0.25, "normalize", 0, 100, 0.0)
    assert np.max(np.abs(normalized)) == pytest.approx(1)
    assert audioedit.apply_op(data, "reverse", 0, 100)[0, 0] == pytest.approx(1)
    louder = audioedit.apply_op(data * 0.1, "gain", 0, 100, 6.0)
    assert np.max(np.abs(louder)) == pytest.approx(0.1 * 10 ** 0.3, rel=1e-4)
    with pytest.raises(audioedit.EditError):
        audioedit.apply_op(data, "delete", 0, 100)
    with pytest.raises(audioedit.EditError):
        audioedit.apply_op(data, "crop", 50, 200)


def test_nearest_zero_crossing() -> None:
    t = np.arange(1000)
    data = np.sin(2 * np.pi * t / 100).astype(np.float32).reshape(-1, 1)
    # Zero crossings of this sine are every 50 frames
    assert audioedit.nearest_zero_crossing(data, 140) in (150, 151)
    assert audioedit.nearest_zero_crossing(data, 230) in (250, 251, 200, 201)


def test_edit_api_flow(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        state = client.post("/api/audio-edit/open", json={"source": "card:Samples/Pack/BD.wav"}).json()
        frames = state["frames"]
        pcm = client.get(f"/api/audio-edit/{state['id']}/pcm").content
        assert len(pcm) == frames * state["channels"] * 4
        sid = state["id"]
        state = client.post(f"/api/audio-edit/{sid}/op", json={"op": "crop", "start": 0, "end": 1000}).json()
        assert state["frames"] == 1000 and state["can_undo"]
        state = client.post(f"/api/audio-edit/{sid}/undo").json()
        assert state["frames"] == frames and state["can_redo"]
        state = client.post(f"/api/audio-edit/{sid}/redo").json()
        assert state["frames"] == 1000
        assert client.post(f"/api/audio-edit/{sid}/op", json={"op": "nope", "start": 0, "end": 10}).status_code == 400
        saved = client.post(f"/api/audio-edit/{sid}/save").json()
        assert saved["source"] == "inbox:edits/BD_edit.wav"
        assert read_info(tmp_path / "inbox" / "edits" / "BD_edit.wav").frames == 1000
        # The original on the card is untouched
        assert read_info(card / "Samples" / "Pack" / "BD.wav").frames == frames
        assert client.get(f"/api/audio-edit/{sid}/pcm").status_code == 404


def test_map_position() -> None:
    ops = [("delete", 100, 200), ("crop", 50, 500)]
    assert audioedit.map_position(ops, 0) == 0
    assert audioedit.map_position(ops, 150) == 50
    assert audioedit.map_position(ops, 300) == 150
    assert audioedit.map_position(ops, 5000) == 450


def test_adjust_text_changes_only_positions() -> None:
    from blackbook import sampleupdate

    text = (
        '<document>\r\n<cell type="samasst">\r\n    <params filename="Kick.wav" samstart="0" samlen="1000" '
        'loopstart="0" loopend="1000" extra="x"/>\r\n    <slices>\r\n        <slice pos="600"/>\r\n    </slices>\r\n'
        '</cell>\r\n<cell type="samasst"><params filename="Other.wav" samlen="1000"/></cell>\r\n</document>\r\n'
    )
    ops = [("delete", 100, 300)]
    new, changes = sampleupdate.adjust_text(
        text, "UserPatches/OneShots/K/patch.xml", "UserPatches/OneShots/K/Kick.wav", 800,
        lambda f: audioedit.map_position(ops, f),
    )
    assert 'samlen="800"' in new and 'loopend="800"' in new and 'pos="400"' in new
    assert 'extra="x"' in new and '<params filename="Other.wav" samlen="1000"/>' in new
    assert new.count("\r\n") == text.count("\r\n")
    assert len(changes) == 1 and changes[0].slices == 1


def test_overwrite_adjusts_references(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    user = card / "UserPatches" / "OneShots" / "Mine"
    make_wav(user / "Hit.wav", frames=2000, cues=[1500])
    (user / "Hit.wav.pk").write_bytes(b"cache")
    xml = (
        '﻿<document><session version="1"><track type="samtrack">'
        '<cell type="samasst"><params filename="Hit.wav" samstart="0" samlen="2000" foo="1"/></cell>'
        "</track></session></document>\n"
    )
    (user / "patch.xml").write_text(xml, encoding="utf-8")
    project_xml = card / "Projects" / "Song" / "project.xml"
    project_xml.write_text(
        project_xml.read_text(encoding="utf-8").replace(
            "</track>",
            '<cell type="samasst"><params filename="UserPatches\\OneShots\\Mine\\Hit.wav" samstart="1200" samlen="800"/></cell></track>',
        ),
        encoding="utf-8",
    )
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        state = client.post("/api/audio-edit/open", json={"source": "card:UserPatches/OneShots/Mine/Hit.wav"}).json()
        client.post(f"/api/audio-edit/{state['id']}/op", json={"op": "delete", "start": 0, "end": 500})
        impact = client.get(f"/api/audio-edit/{state['id']}/impact").json()
        assert impact["can_overwrite"] and impact["frames_after"] == 1500 and impact["cache"]
        assert {r["xml"] for r in impact["references"]} == {"UserPatches/OneShots/Mine/patch.xml", "Projects/Song/project.xml"}
        result = client.post(f"/api/audio-edit/{state['id']}/write", json={"mode": "overwrite"}).json()
        assert len(result["adjusted"]) == 2
    info = read_info(user / "Hit.wav")
    assert info.frames == 1500 and info.cues == [1000]
    assert not (user / "Hit.wav.pk").exists()
    patch = (user / "patch.xml").read_bytes()
    assert patch.startswith(b"\xef\xbb\xbf") and b'samlen="1500"' in patch and b'foo="1"' in patch
    project = project_xml.read_text(encoding="utf-8")
    assert 'samstart="700" samlen="800"' in project


def test_factory_sample_saves_as_new_file(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    original = (card / "Patches" / "OneShots" / "Kit A" / "Kick.wav").read_bytes()
    with TestClient(app) as client:
        state = client.post("/api/audio-edit/open", json={"source": "card:Patches/OneShots/Kit A/Kick.wav"}).json()
        client.post(f"/api/audio-edit/{state['id']}/op", json={"op": "gain", "start": 0, "end": 100, "value": -6})
        impact = client.get(f"/api/audio-edit/{state['id']}/impact").json()
        assert not impact["can_overwrite"] and impact["new_file"] == "Samples/Edited/Kick_edit.wav"
        assert client.post(f"/api/audio-edit/{state['id']}/write", json={"mode": "overwrite"}).status_code == 403
        result = client.post(f"/api/audio-edit/{state['id']}/write", json={"mode": "new"}).json()
        assert result["source"] == "card:Samples/Edited/Kick_edit.wav"
        samples = client.get("/api/project/samples", params={"name": "Song"}).json()
        assert [s["uses"] for s in samples if s["path"] == "Samples/Pack/BD.wav"] == [1]
    assert (card / "Samples" / "Edited" / "Kick_edit.wav").is_file()
    assert (card / "Patches" / "OneShots" / "Kit A" / "Kick.wav").read_bytes() == original


def test_rename_sample_updates_references(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    user = card / "UserPatches" / "OneShots" / "Mine"
    make_wav(user / "Hit.wav")
    make_wav(user / "Other.wav")
    (user / "Hit.wav.pk").write_bytes(b"cache")
    (user / "patch.xml").write_text(
        '﻿<document><session version="1"><track type="samtrack">'
        '<cell type="samasst"><params filename="Hit.wav" samlen="4410"/></cell></track></session></document>\n',
        encoding="utf-8",
    )
    project_xml = card / "Projects" / "Song" / "project.xml"
    project_xml.write_text(
        project_xml.read_text(encoding="utf-8").replace(
            "</track>", '<cell type="samasst"><params filename="UserPatches\\OneShots\\Mine\\Hit.wav"/></cell></track>'
        ),
        encoding="utf-8",
    )
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        body = {"source": "card:UserPatches/OneShots/Mine/Hit.wav", "name": "Snap Hard"}
        preview = client.post("/api/sample/rename", json=body).json()
        assert preview["new_path"] == "UserPatches/OneShots/Mine/Snap Hard.wav"
        assert {r["xml"] for r in preview["references"]} == {"UserPatches/OneShots/Mine/patch.xml", "Projects/Song/project.xml"}
        assert (user / "Hit.wav").is_file()
        result = client.post("/api/sample/rename", json={**body, "apply": True}).json()
        assert result["source"] == "card:UserPatches/OneShots/Mine/Snap Hard.wav"
        assert client.post("/api/sample/rename", json={"source": "card:Patches/OneShots/Kit A/Kick.wav", "name": "x"}).status_code == 403
        clash = client.post("/api/sample/rename", json={"source": result["source"], "name": "other"})
        assert clash.status_code == 400
    assert (user / "Snap Hard.wav").is_file() and not (user / "Hit.wav").exists() and not (user / "Hit.wav.pk").exists()
    assert 'filename="Snap Hard.wav"' in (user / "patch.xml").read_text(encoding="utf-8-sig")
    assert 'filename="UserPatches\\OneShots\\Mine\\Snap Hard.wav"' in project_xml.read_text(encoding="utf-8")
    assert (user / "patch.xml").read_bytes().startswith(b"\xef\xbb\xbf")


def test_relink_to_edited_file(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    user = card / "UserPatches" / "OneShots" / "Mine"
    make_wav(user / "Hit.wav")
    make_wav(user / "Hit_edit.wav")
    (user / "patch.xml").write_text(
        '<document><session version="1"><track type="samtrack">'
        '<cell type="samasst"><params filename="Hit.wav" samlen="4410"/></cell></track></session></document>\n',
        encoding="utf-8",
    )
    project_xml = card / "Projects" / "Song" / "project.xml"
    project_xml.write_text(
        project_xml.read_text(encoding="utf-8").replace(
            "</track>", '<cell type="samasst"><params filename="Patches\\OneShots\\Kit A\\Kick.wav"/></cell>'
            '<cell type="samasst"><params filename="UserPatches\\OneShots\\Mine\\Hit.wav"/></cell></track>'
        ),
        encoding="utf-8",
    )
    make_wav(card / "Samples" / "Edited" / "Kick_edit.wav")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        same = {"source": "card:UserPatches/OneShots/Mine/Hit.wav", "target": "card:UserPatches/OneShots/Mine/Hit_edit.wav"}
        plan = client.post("/api/sample/relink", json=same).json()
        assert len(plan["references"]) == 2 and (user / "patch.xml").read_text().count("Hit_edit") == 0
        client.post("/api/sample/relink", json={**same, "apply": True})
        factory = {"source": "card:Patches/OneShots/Kit A/Kick.wav", "target": "card:Samples/Edited/Kick_edit.wav", "apply": True}
        result = client.post("/api/sample/relink", json=factory).json()
        assert result["skipped"] == ["Patches/OneShots/Kit A/patch.xml"]
    assert 'filename="Hit_edit.wav"' in (user / "patch.xml").read_text()
    project = project_xml.read_text(encoding="utf-8")
    assert 'filename="UserPatches\\OneShots\\Mine\\Hit_edit.wav"' in project
    assert 'filename="Samples\\Edited\\Kick_edit.wav"' in project
    assert 'filename="Kick.wav"' in (card / "Patches" / "OneShots" / "Kit A" / "patch.xml").read_text()


def test_sample_index_and_delete(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        index = {s["path"]: s for s in client.get("/api/samples").json()}
        assert "Patches/OneShots/Kit A/Kick.wav" not in index
        assert index["Projects/Song/RC000001.wav"]["recording"] is True
        assert [u["name"] for u in index["Projects/Song/RC000001.wav"]["uses"]] == ["Song"]
        assert index["Projects/Song/RC000002.wav"]["uses"] == [] and index["Samples/Pack/SD.wav"]["duration"] > 0
        assert "Patches/OneShots/Kit A/Kick.wav" in {s["path"] for s in client.get("/api/samples", params={"factory": True}).json()}
        assert client.post("/api/sample/delete", json={"source": "card:Projects/Song/RC000001.wav"}).status_code == 409
        assert client.post("/api/sample/delete", json={"source": "card:Patches/OneShots/Kit A/Kick.wav"}).status_code == 403
        assert client.post("/api/sample/delete", json={"source": "card:Projects/Song/RC000002.wav"}).json() == {"deleted": "Projects/Song/RC000002.wav"}
    assert not (card / "Projects" / "Song" / "RC000002.wav").exists()
    assert list((tmp_path / "copies").rglob("RC000002.wav"))


def test_auto_trim_keeps_the_attack_and_fades_the_cut_end() -> None:
    rate = 1000
    tone = 0.5 * np.sin(np.arange(400) * 2 * np.pi / 50).astype(np.float32)
    data = np.concatenate([np.zeros(100, np.float32), tone, np.zeros(300, np.float32)]).reshape(-1, 1)
    data[50:100] = 1e-5  # noise below the threshold before the attack
    start, end = audioedit.trim_range(data, rate)
    assert 95 <= start <= 101
    assert end == 100 + 400 - np.argmax(np.abs(tone[::-1]) > 10 ** (-60 / 20))
    out = audioedit.trimmed(data, rate, start, end)
    assert len(out) == end - start
    assert out[-1, 0] == pytest.approx(0, abs=1e-6)
    with pytest.raises(audioedit.EditError):
        audioedit.trim_range(np.zeros((100, 1), np.float32), rate)


def test_auto_trim_and_gain_are_single_undo_steps(tmp_path: Path) -> None:
    rate = 8000
    tone = 0.1 * np.sin(np.arange(4000) * 2 * np.pi / 80)
    data = np.concatenate([np.zeros(800), tone, np.zeros(1600)])
    src = tmp_path / "quiet.wav"
    audioedit.write_wav(src, data.astype(np.float32).reshape(-1, 1), rate, 24, False)
    editor = audioedit.Editor()
    session = editor.open(src, "card:quiet.wav")
    assert session.state()["peak_db"] == pytest.approx(-20, abs=0.1)
    start, end = editor.auto_trim(session)
    assert len(session.data) == end - start < len(data)
    assert session.map_position(900) == 900 - start
    editor.auto_gain(session)
    assert session.state()["peak_db"] == pytest.approx(audioedit.AUTO_GAIN_DB, abs=0.01)
    editor.undo(session)
    editor.undo(session)
    assert len(session.data) == len(data)


def test_auto_and_tempo_api(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        sid = client.post("/api/audio-edit/open", json={"source": "card:Samples/Pack/BD.wav"}).json()["id"]
        state = client.post(f"/api/audio-edit/{sid}/auto", json={"kind": "gain", "value": -1}).json()
        assert state["peak_db"] == pytest.approx(-1, abs=0.01) and state["can_undo"]
        assert client.post(f"/api/audio-edit/{sid}/auto", json={"kind": "nope"}).status_code == 400
        tempo = client.get(f"/api/audio-edit/{sid}/bpm").json()
        assert "uncertain" in tempo and "alternatives" in tempo


def smpl_loops(path: Path) -> list[tuple[int, int]]:
    import struct

    raw = path.read_bytes()
    i = raw.find(b"smpl")
    if i < 0:
        return []
    count = struct.unpack_from("<I", raw, i + 8 + 28)[0]
    return [struct.unpack_from("<II", raw, i + 8 + 36 + k * 24 + 8) for k in range(count)]


def test_markers_and_loop_are_undo_steps_and_follow_edits(tmp_path: Path) -> None:
    src = make_wav(tmp_path / "a.wav", frames=4000, cues=[1000, 3000])
    editor = audioedit.Editor()
    session = editor.open(src, "card:a.wav")
    assert session.markers == [1000, 3000] and session.loop is None
    editor.set_markers(session, [3000, 500, 1000], (2000, 3500))
    assert session.markers == [500, 1000, 3000] and session.loop == (2000, 3500)
    editor.apply(session, "delete", 0, 800)
    assert session.markers == [0, 200, 2200] and session.loop == (1200, 2700)
    editor.undo(session)
    assert session.markers == [500, 1000, 3000]
    editor.undo(session)
    assert session.markers == [1000, 3000] and session.loop is None
    with pytest.raises(audioedit.EditError):
        editor.set_markers(session, [4000], None)


def test_loop_crossfade_blends_the_end_into_the_audio_before_the_start(tmp_path: Path) -> None:
    src = make_wav(tmp_path / "a.wav", frames=4410)
    editor = audioedit.Editor()
    session = editor.open(src, "card:a.wav")
    with pytest.raises(audioedit.EditError, match="set a loop"):
        editor.apply(session, "loop_crossfade", 0, 1, 10)
    editor.set_markers(session, [], (0, 3000))
    with pytest.raises(audioedit.EditError, match="before the loop start"):
        editor.apply(session, "loop_crossfade", 0, 1, 10)
    editor.set_markers(session, [], (1000, 3000))
    before = session.data.copy()
    editor.apply(session, "loop_crossfade", 0, 1, 10)  # 441 frames
    after = session.data
    assert np.array_equal(after[:3000 - 441], before[:3000 - 441]) and np.array_equal(after[3000:], before[3000:])
    assert after[3000 - 441, 0] == pytest.approx(before[3000 - 441, 0])
    # The last frame of the loop is nearly the frame before the loop start, so the jump back is smooth
    assert after[2999, 0] == pytest.approx(before[999, 0], abs=0.01)


def test_markers_and_loop_are_written_into_the_wav(card: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "SETTINGS_PATH", tmp_path / "settings.json")
    user = card / "UserPatches" / "OneShots" / "Mine"
    make_wav(user / "Hit.wav", frames=2000, cues=[1500])
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        sid = client.post("/api/audio-edit/open", json={"source": "card:UserPatches/OneShots/Mine/Hit.wav"}).json()["id"]
        state = client.post(f"/api/audio-edit/{sid}/markers", json={"markers": [100, 900], "loop": [400, 1800]}).json()
        assert state["markers"] == [100, 900] and state["loop"] == [400, 1800] and state["changed"]
        assert client.post(f"/api/audio-edit/{sid}/markers", json={"markers": [], "loop": [5]}).status_code == 400
        new = client.post(f"/api/audio-edit/{sid}/write", json={"mode": "new"}).json()
        sid = client.post("/api/audio-edit/open", json={"source": "card:UserPatches/OneShots/Mine/Hit.wav"}).json()["id"]
        client.post(f"/api/audio-edit/{sid}/markers", json={"markers": [], "loop": None})
        client.post(f"/api/audio-edit/{sid}/write", json={"mode": "overwrite"})
    edited = card / new["path"]
    info = read_info(edited)
    assert info.cues == [100, 900] and info.loop == (400, 1800)
    assert smpl_loops(edited) == [(400, 1800)]
    raw = edited.read_bytes()
    assert raw[raw.find(b"cue ") + 20:raw.find(b"cue ") + 24] == b"data"
    original = read_info(user / "Hit.wav")
    assert original.cues == [] and original.loop is None and b"cue " not in (user / "Hit.wav").read_bytes()


def test_existing_smpl_keeps_its_header_and_gets_the_loop(tmp_path: Path) -> None:
    import struct

    src = make_wav(tmp_path / "a.wav", frames=3000)
    raw = src.read_bytes()
    smpl = struct.pack("<9I", 0, 0, 22675, 48, 0, 0, 0, 0, 0)
    raw += b"smpl" + struct.pack("<I", len(smpl)) + smpl
    src.write_bytes(raw[:4] + struct.pack("<I", len(raw) - 8) + raw[8:])
    editor = audioedit.Editor()
    session = editor.open(src, "x")
    editor.set_markers(session, [], (100, 2000))
    audioedit.rewrite_wav(src, session)
    out = src.read_bytes()
    i = out.find(b"smpl")
    assert struct.unpack_from("<I", out, i + 8 + 12)[0] == 48
    assert smpl_loops(src) == [(100, 2000)] and out.count(b"smpl") == 1


def test_32_bit_pcm_stays_bit_identical_and_64_bit_float_is_refused_at_open(tmp_path: Path) -> None:
    import struct

    values = np.array([123456789, -987654321, 2147483647, -2147483648, 1, 0], dtype="<i4")
    payload = values.tobytes()
    fmt = struct.pack("<HHIIHH", 1, 1, 48000, 48000 * 4, 4, 32)
    body = b"WAVE" + b"fmt " + struct.pack("<I", 16) + fmt + b"data" + struct.pack("<I", len(payload)) + payload
    path = tmp_path / "p32.wav"
    path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)
    editor = audioedit.Editor()
    session = editor.open(path, "test")
    editor.set_markers(session, [2], None)
    audioedit.rewrite_wav(path, session)
    data = path.read_bytes()
    assert data[data.index(b"data") + 8:][: len(payload)] == payload

    f64 = np.zeros(4, dtype="<f8").tobytes()
    fmt = struct.pack("<HHIIHH", 3, 1, 48000, 48000 * 8, 8, 64)
    body = b"WAVE" + b"fmt " + struct.pack("<I", 16) + fmt + b"data" + struct.pack("<I", len(f64)) + f64
    (tmp_path / "f64.wav").write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)
    with pytest.raises(audioedit.EditError, match="cannot be edited"):
        editor.open(tmp_path / "f64.wav", "test")
