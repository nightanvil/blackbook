from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from blackbook import audioedit, naming, samplemeta
from blackbook.server import create_app
from blackbook.wav import read_audio

from .conftest import make_wav


def client_for(card: Path, tmp_path: Path) -> TestClient:
    return TestClient(create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox"))


def test_audio_hash_ignores_chunks_and_name(tmp_path: Path) -> None:
    a = make_wav(tmp_path / "a.wav")
    b = make_wav(tmp_path / "b.wav", cues=[100, 200])
    c = make_wav(tmp_path / "c.wav", frames=4000)
    assert samplemeta.audio_hash(a) == samplemeta.audio_hash(b)
    assert samplemeta.audio_hash(a) != samplemeta.audio_hash(c)


def test_meta_follows_rename_copy_and_delete(card: Path, tmp_path: Path) -> None:
    with client_for(card, tmp_path) as client:
        src = "card:Projects/Song/RC000002.wav"
        stored = client.put("/api/sample/meta", json={"source": src, "fields": {"device": "LXR", "type": "BD", "tags": "dirt, clean,dirt", "bpm": "124"}}).json()
        assert stored == {"device": "LXR", "type": "BD", "tags": ["DIRT", "CLEAN"], "bpm": 124.0}
        raw = json.loads((card / samplemeta.META_NAME).read_text())
        assert raw["samples"]["Projects/Song/RC000002.wav"]["hash"]

        plan = client.post("/api/sample/copy", json={"source": src, "folder": "Samples/LXR", "name": "BD_LXR_DIRT_001"}).json()
        assert plan["new_path"] == "Samples/LXR/BD_LXR_DIRT_001.wav"
        # The test card holds several files with the same audio
        assert "Projects/Song/RC000001.wav" in plan["identical"]
        assert not (card / "Samples" / "LXR").exists()
        done = client.post("/api/sample/copy", json={"source": src, "folder": "Samples/LXR", "name": "BD_LXR_DIRT_001", "fields": {"notes": "first\nsecond line"}, "apply": True}).json()
        assert done["source"] == "card:Samples/LXR/BD_LXR_DIRT_001.wav"
        assert (card / "Samples" / "LXR" / "BD_LXR_DIRT_001.wav").read_bytes() == (card / "Projects" / "Song" / "RC000002.wav").read_bytes()
        assert client.post("/api/sample/copy", json={"source": src, "folder": "Samples/LXR", "name": "BD_LXR_DIRT_001"}).status_code == 400
        assert client.post("/api/sample/copy", json={"source": src, "folder": "Projects/X", "name": "A"}).status_code == 400

        index = {s["path"]: s for s in client.get("/api/samples").json()}
        copy = index["Samples/LXR/BD_LXR_DIRT_001.wav"]["meta"]
        assert copy["device"] == "LXR" and copy["notes"] == "first\nsecond line" and copy["origin"] == "Projects/Song/RC000002.wav"
        assert index["Projects/Song/RC000002.wav"]["meta"]["type"] == "BD"

        client.post("/api/sample/rename", json={"source": "card:Samples/LXR/BD_LXR_DIRT_001.wav", "name": "BD_LXR_DIRT_002", "apply": True})
        info = client.get("/api/sample/info", params={"src": "card:Samples/LXR/BD_LXR_DIRT_002.wav"}).json()
        assert info["meta"]["notes"] == "first\nsecond line"
        same = {i["path"]: i for i in info["identical"]}
        assert same["Projects/Song/RC000002.wav"]["same_name"] is False
        # The copy got notes the original does not have
        assert same["Projects/Song/RC000002.wav"]["same_info"] is False

        client.post("/api/sample/delete", json={"source": "card:Projects/Song/RC000002.wav"})
        assert "Projects/Song/RC000002.wav" not in json.loads((card / samplemeta.META_NAME).read_text())["samples"]


def test_meta_finds_a_file_renamed_outside(card: Path, tmp_path: Path) -> None:
    make_wav(card / "Samples" / "Own" / "odd.wav", frames=3333)
    with client_for(card, tmp_path) as client:
        client.put("/api/sample/meta", json={"source": "card:Samples/Own/odd.wav", "fields": {"type": "FX"}})
        (card / "Samples" / "Own" / "odd.wav").rename(card / "Samples" / "Own" / "renamed.wav")
        index = {s["path"]: s for s in client.get("/api/samples").json()}
        assert index["Samples/Own/renamed.wav"]["meta"] == {"type": "FX"}


def test_duplicate_groups(card: Path, tmp_path: Path) -> None:
    make_wav(card / "Samples" / "Own" / "unique.wav", frames=1234)
    with client_for(card, tmp_path) as client:
        groups = client.get("/api/samples/duplicates").json()
        flat = [p for g in groups for p in g]
        assert "Projects/Song/RC000001.wav" in flat
        assert "Samples/Own/unique.wav" not in flat
        assert all(len(g) > 1 for g in groups)


def test_naming_scheme_in_settings(card: Path, tmp_path: Path) -> None:
    with client_for(card, tmp_path) as client:
        scheme = client.get("/api/naming").json()
        assert scheme["devices"] == [] and any(t["code"] == "BD" for t in scheme["types"])
        scheme["devices"] = [{"code": "dfam", "name": "DFAM"}]
        assert client.put("/api/naming", json=scheme).json()["devices"] == [{"code": "DFAM", "name": "DFAM"}]
        assert client.get("/api/naming").json()["devices"][0]["code"] == "DFAM"
        scheme["devices"] = [{"code": "TOO LONG CODE", "name": "x"}]
        assert client.put("/api/naming", json=scheme).status_code == 400
    assert naming.next_number(["BD_LXR_001.wav", "bd_lxr_007.wav", "BD_LXR_DIRT_009.wav"], "BD_LXR") == 8
    assert naming.next_number([], "BD_LXR") == 1


def test_batch_trims_and_raises_and_adjusts_references(card: Path, tmp_path: Path) -> None:
    rate = 44100
    tone = 0.05 * np.sin(np.arange(rate // 2) * 2 * np.pi / 100)
    data = np.concatenate([np.zeros(rate // 10), tone, np.zeros(rate // 5)]).astype(np.float32).reshape(-1, 1)
    (card / "Samples" / "Own").mkdir(parents=True, exist_ok=True)
    for name in ("a.wav", "b.wav"):
        audioedit.write_wav(card / "Samples" / "Own" / name, data, rate, 24, False)
    with client_for(card, tmp_path) as client:
        result = client.post("/api/samples/batch", json={"sources": ["card:Samples/Own/a.wav", "card:Samples/Own/b.wav"], "trim": True, "gain": True}).json()
        assert [d["path"] for d in result["done"]] == ["Samples/Own/a.wav", "Samples/Own/b.wav"]
        out, _ = read_audio(card / "Samples" / "Own" / "a.wav")
        assert len(out) < len(data)
        assert 20 * np.log10(np.max(np.abs(out))) == pytest.approx(audioedit.AUTO_GAIN_DB, abs=0.05)
        assert client.post("/api/samples/batch", json={"sources": ["card:Samples/Own/a.wav"]}).status_code == 400
        assert client.post("/api/samples/batch", json={"sources": ["card:Patches/OneShots/Kit A/Kick.wav"], "gain": True}).status_code == 403


def test_wav_cache_reads_a_file_once_and_again_after_a_change(tmp_path: Path, monkeypatch) -> None:
    import base64
    import os

    from blackbook import wavcache

    wav = make_wav(tmp_path / "a.wav", frames=2000)
    cache = wavcache.WavCache(tmp_path / "cache" / "c.json")
    assert cache.info(wav)["frames"] == 2000
    assert len(base64.b64decode(cache.peaks(wav))) == wavcache.PEAK_POINTS
    cache.save()
    calls = []
    monkeypatch.setattr(wavcache, "read_info", lambda p: calls.append(p) or (_ for _ in ()).throw(AssertionError("read")))
    again = wavcache.WavCache(tmp_path / "cache" / "c.json")
    assert again.info(wav)["frames"] == 2000 and not calls
    make_wav(wav, frames=3000)
    os.utime(wav, ns=(1, 1))
    monkeypatch.undo()
    assert again.info(wav)["frames"] == 3000


def test_peaks_endpoint(card: Path, tmp_path: Path) -> None:
    with client_for(card, tmp_path) as client:
        client.get("/api/samples")
        peaks = client.get("/api/samples/peaks", params=[("src", "card:Samples/Pack/BD.wav"), ("src", "inbox:x.wav")]).json()
        assert peaks["card:Samples/Pack/BD.wav"] and peaks["inbox:x.wav"] is None
        listing = client.get("/api/browse", params={"root": "card", "path": "Samples/Pack"}).json()["entries"]
        assert all("meta" in e for e in listing if e["kind"] == "wav")
        assert client.get("/api/browse", params={"root": "card", "path": "Samples", "dirs": True}).json()["entries"] == [
            {"name": "Pack", "kind": "dir", "path": "Samples/Pack", "info": "", "duration": 0.0, "frames": 0},
            {"name": "Piano", "kind": "dir", "path": "Samples/Piano", "info": "", "duration": 0.0, "frames": 0},
        ]
    assert (tmp_path / "settings" / "cache" / "wavcache.json").is_file()


def test_merge_duplicates_relinks_projects_and_deletes_unused_copies(card: Path, tmp_path: Path) -> None:
    import shutil

    keep = card / "Samples" / "Lib" / "BD_KEEP_001.wav"
    keep.parent.mkdir(parents=True)
    shutil.copyfile(card / "Projects" / "Song" / "RC000001.wav", keep)
    with client_for(card, tmp_path) as client:
        client.put("/api/sample/meta", json={"source": "card:Projects/Song/RC000001.wav", "fields": {"notes": "from the song"}})
        body = {"groups": [{"keep": "card:Samples/Lib/BD_KEEP_001.wav", "replace": ["card:Projects/Song/RC000001.wav", "card:Projects/Song/RC000002.wav"]}]}
        plan = client.post("/api/samples/merge", json=body).json()["plan"]
        assert [p["path"] for p in plan] == ["Projects/Song/RC000001.wav", "Projects/Song/RC000002.wav"]
        assert plan[0]["references"][0]["xml"] == "Projects/Song/project.xml" and plan[0]["delete"] and plan[1]["delete"]
        assert (card / "Projects" / "Song" / "RC000001.wav").exists()
        client.post("/api/samples/merge", json={**body, "apply": True})
        text = (card / "Projects" / "Song" / "project.xml").read_text(encoding="utf-8-sig")
        assert 'filename="Samples\\Lib\\BD_KEEP_001.wav"' in text and "RC000001" not in text
        assert not (card / "Projects" / "Song" / "RC000001.wav").exists()
        assert not (card / "Projects" / "Song" / "RC000002.wav").exists()
        assert client.get("/api/sample/info", params={"src": "card:Samples/Lib/BD_KEEP_001.wav"}).json()["meta"]["notes"] == "from the song"
        # Different audio is refused
        bad = {"groups": [{"keep": "card:Samples/Lib/BD_KEEP_001.wav", "replace": ["card:Samples/Pack/SD.wav"]}]}
        assert client.post("/api/samples/merge", json=bad).status_code == 400


def test_merge_keeps_a_copy_that_a_patch_needs(card: Path, tmp_path: Path) -> None:
    import shutil

    patch = card / "UserPatches" / "OneShots" / "Mine"
    patch.mkdir(parents=True)
    shutil.copyfile(card / "Samples" / "Pack" / "BD.wav", patch / "Kick.wav")
    (patch / "patch.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<document><session version="1"><track type="samtrack">'
        '<cell type="samasst"><params filename="Kick.wav"/></cell></track></session></document>\n', encoding="utf-8")
    with client_for(card, tmp_path) as client:
        client.put("/api/sample/meta", json={"source": "card:Samples/Pack/BD.wav", "fields": {"device": "DFAM", "type": "BD", "tags": ["DIRT"]}})
        body = {"groups": [{"keep": "card:Samples/Pack/BD.wav", "replace": ["card:UserPatches/OneShots/Mine/Kick.wav"]}], "apply": True}
        plan = client.post("/api/samples/merge", json=body).json()["plan"]
        assert plan[0]["skipped"] == ["UserPatches/OneShots/Mine/patch.xml"] and not plan[0]["delete"]
        assert plan[0]["rename"] == "BD.wav"
        # The copy the patch needs stays, under the name and with the info of the kept file
        assert not (patch / "Kick.wav").exists() and (patch / "BD.wav").exists()
        assert 'filename="BD.wav"' in (patch / "patch.xml").read_text(encoding="utf-8")
        info = client.get("/api/sample/info", params={"src": "card:UserPatches/OneShots/Mine/BD.wav"}).json()
        assert info["meta"] == {"device": "DFAM", "type": "BD", "tags": ["DIRT"]}
        # Without align the copy stays as it is
        shutil.copyfile(card / "Samples" / "Pack" / "BD.wav", patch / "Other.wav")
        plan = client.post("/api/samples/merge", json={**body, "groups": [{"keep": "card:Samples/Pack/BD.wav", "replace": ["card:UserPatches/OneShots/Mine/Other.wav"]}], "align": False, "delete_unused": False}).json()["plan"]
        assert plan[0]["rename"] is None and (patch / "Other.wav").exists()


def test_relink_missing_sample_to_a_file_of_the_same_name(card: Path, tmp_path: Path) -> None:
    make_wav(card / "Samples" / "Other" / "Missing.wav")
    with client_for(card, tmp_path) as client:
        found = client.get("/api/sample/candidates", params={"name": "\\Samples\\Pack\\Missing.wav"}).json()
        assert [f["path"] for f in found] == ["Samples/Other/Missing.wav"]
        body = {"project": "Song", "filename": "\\Samples\\Pack\\Missing.wav", "target": "card:Samples/Other/Missing.wav"}
        plan = client.post("/api/project/relink-missing", json=body).json()
        assert plan["references"] == [{"xml": "Projects/Song/project.xml", "kind": "project", "count": 1}]
        client.post("/api/project/relink-missing", json={**body, "apply": True})
        text = (card / "Projects" / "Song" / "project.xml").read_text(encoding="utf-8-sig")
        assert 'filename="Samples\\Other\\Missing.wav"' in text and "Pack\\Missing" not in text
        assert client.post("/api/project/relink-missing", json={**body, "filename": "Samples\\Pack\\BD.wav"}).status_code == 409


def test_patch_lists_the_projects_that_use_it(card: Path, tmp_path: Path) -> None:
    import shutil

    patch = card / "UserPatches" / "OneShots" / "Mine"
    patch.mkdir(parents=True)
    shutil.copyfile(card / "Samples" / "Pack" / "BD.wav", patch / "Kick.wav")
    (patch / "patch.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<document><session version="1"><track type="samtrack">'
        '<cell type="samasst"><params filename="Kick.wav"/></cell></track></session></document>\n', encoding="utf-8")
    xml = card / "Projects" / "Song" / "project.xml"
    xml.write_text(xml.read_text(encoding="utf-8-sig").replace(
        "</track>", '<cell type="samasst"><params filename="UserPatches\\OneShots\\Mine\\Kick.wav"/></cell></track>'), encoding="utf-8")
    with client_for(card, tmp_path) as client:
        assert client.get("/api/patch", params={"ref": "UserPatches\\OneShots\\Mine"}).json()["projects"] == ["Song"]
        assert client.get("/api/patch", params={"ref": "Patches\\OneShots\\Kit A"}).json()["projects"] == []


def test_batch_names_count_up_per_folder_and_keep_good_names() -> None:
    items = [
        {"path": "Samples/A/zz.wav", "fields": {"device": "LXR", "type": "BD", "tags": ["DIRT", "CLEAN"]}},
        {"path": "Samples/A/aa.wav", "fields": {"device": "LXR", "type": "BD", "tags": ["DIRT"], "bpm": 123.6, "key": "Am"}},
        {"path": "Samples/A/BD_LXR_DIRT_004.wav", "fields": {"device": "LXR", "type": "BD", "tags": ["DIRT"]}},
        {"path": "Samples/A/none.wav", "fields": {"type": "BD"}},
        {"path": "Samples/A/key.wav", "fields": {"device": "LXR", "type": "BD", "key": "H2"}},
    ]
    names = {"Samples/A": ["zz.wav", "aa.wav", "BD_LXR_DIRT_004.wav", "BD_LXR_DIRT_001.wav", "none.wav", "key.wav"]}
    plans = {p["path"]: p for p in naming.batch_names(items, True, names)}
    assert plans["Samples/A/aa.wav"]["new_name"] == "BD_LXR_DIRT_124BPM_Am_001.wav"
    assert plans["Samples/A/zz.wav"]["new_name"] == "BD_LXR_DIRT_005.wav"
    assert plans["Samples/A/BD_LXR_DIRT_004.wav"]["reason"] == "already named"
    assert plans["Samples/A/none.wav"]["reason"] == "no device or type"
    assert "looks wrong" in plans["Samples/A/key.wav"]["reason"]


def test_batch_rename_endpoint_uses_common_fields_and_moves_info(card: Path, tmp_path: Path) -> None:
    with client_for(card, tmp_path) as client:
        client.put("/api/sample/meta", json={"source": "card:Samples/Pack/BD.wav", "fields": {"device": "LXR", "type": "BD", "notes": "keep me"}})
        sources = ["card:Samples/Pack/BD.wav", "card:Samples/Pack/SD.wav"]
        plan = client.post("/api/samples/rename", json={"sources": sources}).json()
        assert [(i["name"], i["new_name"], i["reason"]) for i in plan["items"]] == [
            ("BD.wav", "BD_LXR_001.wav", ""), ("SD.wav", "", "no device or type")]
        plan = client.post("/api/samples/rename", json={"sources": sources, "common": {"device": "TR8", "tags": ["DIRT"]}}).json()
        assert [i["new_name"] for i in plan["items"]] == ["BD_TR8_DIRT_001.wav", ""]
        assert client.post("/api/samples/rename", json={"sources": ["card:Patches/OneShots/Kit A/Kick.wav"]}).status_code == 403
        done = client.post("/api/samples/rename", json={"sources": sources, "common": {"device": "TR8", "type": "SD"}, "apply": True}).json()
        assert {r["new_path"] for r in done["renamed"]} == {"Samples/Pack/SD_TR8_001.wav", "Samples/Pack/SD_TR8_002.wav"}
        index = {s["path"]: s for s in client.get("/api/samples").json()}
        first = index["Samples/Pack/SD_TR8_001.wav"]["meta"]
        assert first["device"] == "TR8" and first["type"] == "SD" and first["notes"] == "keep me"
        # The project that used BD.wav points to the new name
        assert "SD_TR8_001.wav" in (card / "Projects" / "Song" / "project.xml").read_text(encoding="utf-8-sig")


def test_library_folders_are_read_compared_and_copied(card: Path, tmp_path: Path, monkeypatch) -> None:
    from blackbook import settings

    store: dict = {}
    monkeypatch.setattr(settings, "get", lambda key, default=None: store.get(key, default))
    monkeypatch.setattr(settings, "set_value", lambda key, value: store.__setitem__(key, value))
    collection = tmp_path / "Collection"
    (collection / "Drums").mkdir(parents=True)
    (collection / "Drums" / "kick.wav").write_bytes((card / "Samples" / "Pack" / "BD.wav").read_bytes())
    make_wav(collection / "other.wav", frames=1234)
    (collection / "Drums" / "._kick.wav").write_bytes(b"resource fork")
    before = {p: p.read_bytes() for p in collection.rglob("*") if p.is_file()}
    with client_for(card, tmp_path) as client:
        assert client.get("/api/libraries").json() == []
        assert client.put("/api/libraries", json={"paths": ["relative/path"]}).status_code == 400
        assert client.put("/api/libraries", json={"paths": [str(tmp_path / "missing")]}).status_code == 400
        assert client.put("/api/libraries", json={"paths": [str(card / "Samples")]}).status_code == 400
        libs = client.put("/api/libraries", json={"paths": [str(collection), str(collection), ""]}).json()
        assert [(lb["id"], lb["name"], lb["exists"]) for lb in libs] == [("lib1", "Collection", True)]
        assert store["libraries"] == [str(collection.resolve())]

        found = client.get("/api/library/lib1/samples").json()
        items = {i["path"]: i for i in found["items"]}
        assert set(items) == {"Collection/Drums/kick.wav", "Collection/other.wav"}
        assert items["Collection/Drums/kick.wav"]["on_card"] == ["Samples/Pack/BD.wav"]
        assert items["Collection/other.wav"]["on_card"] == []
        assert client.get("/api/library/lib9/samples").status_code == 404

        source = items["Collection/other.wav"]["source"]
        done = client.post("/api/sample/copy", json={"source": source, "folder": "Samples/TR8", "name": "BD_TR8_001", "fields": {"device": "TR8", "type": "BD"}, "apply": True}).json()
        assert done["source"] == "card:Samples/TR8/BD_TR8_001.wav"
        meta = {s["path"]: s for s in client.get("/api/samples").json()}["Samples/TR8/BD_TR8_001.wav"]["meta"]
        assert meta["device"] == "TR8" and meta["origin"] == str((collection / "other.wav").resolve())
        assert client.get("/api/library/lib1/samples").json()["items"][1]["on_card"] == ["Samples/TR8/BD_TR8_001.wav"]
    # The library itself is never changed
    assert {p: p.read_bytes() for p in collection.rglob("*") if p.is_file()} == before


def test_tempo_in_names_rounds_half_up_like_the_browser() -> None:
    assert naming.prefix({"type": "LOOP", "device": "TR8", "bpm": 92.5}, True) == "LOOP_TR8_93BPM"
    assert naming.prefix({"type": "LOOP", "device": "TR8", "bpm": 93.5}, True) == "LOOP_TR8_94BPM"


def test_requests_from_other_sites_and_paths_with_dots_are_refused(card: Path, tmp_path: Path) -> None:
    with client_for(card, tmp_path) as client:
        assert client.get("/api/info").status_code == 200
        assert client.get("/api/info", headers={"sec-fetch-site": "same-origin"}).status_code == 200
        assert client.get("/api/info", headers={"origin": "http://127.0.0.1:8765"}).status_code == 200
        assert client.get("/api/info", headers={"sec-fetch-site": "cross-site"}).status_code == 403
        assert client.post("/api/shutdown", headers={"origin": "https://evil.example"}).status_code == 403
        assert client.post("/api/shutdown", headers={"origin": "null"}).status_code == 403
        assert client.get("/api/info", headers={"host": "evil.example:8765"}).status_code == 403
        # .. cannot lead from an allowed folder into the factory patches
        sneaky = client.post("/api/import/prepare", json={"root": "card", "path": "Samples/../Patches/OneShots/Kit A"})
        assert sneaky.status_code == 403
        kit = card / "Patches" / "OneShots" / "Kit A"
        before = sorted(p.name for p in kit.iterdir())
        assert client.post("/api/patch/delete", json={"ref": "UserPatches\\..\\Patches\\OneShots\\Kit A", "apply": True}).status_code == 403
        assert sorted(p.name for p in kit.iterdir()) == before


def test_relink_missing_in_the_same_folder_keeps_the_reference_relative(card: Path, tmp_path: Path) -> None:
    xml = card / "Projects" / "Song" / "project.xml"
    xml.write_text(xml.read_text(encoding="utf-8-sig").replace(".\\RC000001.wav", ".\\Gone.wav"), encoding="utf-8")
    make_wav(card / "Projects" / "Song" / "New.wav")
    with client_for(card, tmp_path) as client:
        body = {"project": "Song", "filename": ".\\Gone.wav", "target": "card:Projects/Song/New.wav", "apply": True}
        done = client.post("/api/project/relink-missing", json=body).json()
        assert done["path"] == "Projects/Song/Gone.wav"
        assert 'filename=".\\New.wav"' in xml.read_text(encoding="utf-8-sig")


def test_merge_never_gives_two_copies_the_same_name(card: Path, tmp_path: Path) -> None:
    import shutil

    folder = card / "UserPatches" / "OneShots" / "Mine"
    folder.mkdir(parents=True)
    for name in ("A.wav", "A2.wav"):
        shutil.copyfile(card / "Samples" / "Pack" / "BD.wav", folder / name)
    with client_for(card, tmp_path) as client:
        group = {"keep": "card:Samples/Pack/BD.wav", "replace": ["card:UserPatches/OneShots/Mine/A.wav", "card:UserPatches/OneShots/Mine/A2.wav"]}
        body = {"groups": [group], "delete_unused": False, "align": True}
        plan = client.post("/api/samples/merge", json=body).json()["plan"]
        assert sorted(str(p["rename"]) for p in plan) == ["BD.wav", "None"]
        client.post("/api/samples/merge", json={**body, "apply": True})
        assert sorted(p.name for p in folder.iterdir()) == ["A2.wav", "BD.wav"]
