from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from blackbook import builder, padparams, patchedit, projectseq, templates
from blackbook.backup import Backup
from blackbook.card import Card
from blackbook.server import create_app

from .conftest import make_wav

REF = "UserPatches\\Shredder\\Grains"


def shredder_cells(patch_dir: Path) -> tuple[dict, dict, list[int], str]:
    text = (patch_dir / "patch.xml").read_bytes().decode("utf-8-sig")
    all_cells = patchedit.cells(text)
    i = next(i for i, c in enumerate(all_cells) if c.type == "granslicer")
    asst = all_cells[i + 1]
    return all_cells[i].attrs, asst.attrs, patchedit.slice_positions(text[asst.start : asst.end]), text


def build_shredder(card: Path, tmp_path: Path, slices: list[int] | None = None) -> Path:
    c = Card(card)
    wav = make_wav(card / "Samples" / "Texture" / "Pad.wav", frames=48000, channels=2, rate=48000, bits=24)
    pad = builder.Pad(wav, params={"gransgrainsize": 250, "gransspeed": 500, "samtrigtype": 2}, slices=slices)
    plan = builder.plan_shredder(c, builder.ShredderSpec("Grains", ["Texture"], pad))
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b", c.root))
    return card / "UserPatches" / "Shredder" / "Grains"


def test_new_shredder_patch_structure(card: Path, tmp_path: Path) -> None:
    patch = build_shredder(card, tmp_path, [24000, 0, 12000, 12000])
    inst, asst, slices, text = shredder_cells(patch)

    assert '<track type="granslicertrack">' in text
    assert 'uiPlayMode="1"' in text
    # Device order: sequence, granslicer cell, the WAV with its slices
    assert text.index('<cell type="noteseq">') < text.index('<cell type="granslicer">') < text.index('<cell type="samasst">')
    assert inst["gransplaymode"] == "1" and inst["cellmode"] == "2"
    assert inst["gransgrainsize"] == "250" and inst["gransspeed"] == "500" and inst["samtrigtype"] == "2"
    assert inst["gransgraindensity"] == "500" and inst["celldisppos"] == "0"
    assert asst["filename"] == "Pad.wav" and asst["samlen"] == "48000"
    assert slices == [0, 12000, 24000]
    assert sorted(p.name for p in patch.iterdir()) == ["Pad.wav", "patch.xml", "preview.wav"]


def test_shredder_without_slices_is_one_slice(card: Path, tmp_path: Path) -> None:
    _, _, slices, _ = shredder_cells(build_shredder(card, tmp_path, []))
    assert slices == [0]


def test_shredder_checks(card: Path) -> None:
    c = Card(card)
    wav = card / "Samples" / "Pack" / "BD.wav"
    too_many = builder.Pad(wav, slices=list(range(129)))
    plan = builder.plan_shredder(c, builder.ShredderSpec("X", [], too_many))
    assert any("at most 128" in e for e in plan.errors)

    beyond_midi = builder.Pad(wav, slices=list(range(100)))
    plan = builder.plan_shredder(c, builder.ShredderSpec("X", [], beyond_midi))
    assert plan.ok and any("first 92" in w for w in plan.warnings)

    outside = builder.Pad(wav, slices=[0, 2000])
    plan = builder.plan_shredder(c, builder.ShredderSpec("X", [], outside))
    assert any("outside the file" in e for e in plan.errors)

    bad = builder.Pad(wav, params={"gransspeed": 2001})
    plan = builder.plan_shredder(c, builder.ShredderSpec("X", [], bad))
    assert any("Speed" in e for e in plan.errors)

    plan = builder.plan_shredder(c, builder.ShredderSpec("X", [], None))
    assert any("no sample" in e for e in plan.errors)


def test_edit_shredder_preserves_device_content(card: Path, tmp_path: Path) -> None:
    patch = build_shredder(card, tmp_path, [0, 24000])
    xml = patch / "patch.xml"
    text = xml.read_bytes().decode("utf-8-sig")
    text = text.replace(
        'gransspeed="500"/>',
        'gransspeed="500"/>\n                <modsource dest="envrel" src="seq1" slot="0" amount="659"/>',
    )
    xml.write_bytes(("﻿" + text).encode())

    c = Card(card)
    pad = builder.Pad(patch / "Pad.wav", params={"gransgraindetune": 1000, "playthru": 1}, slices=[0, 6000, 30000])
    plan = builder.plan_shredder(c, builder.ShredderSpec("Grains", ["Texture"], pad), builder.Base.load(patch, "edit"))
    assert plan.ok, plan.errors
    assert plan.preview_parts is None
    builder.apply(c, plan, Backup(tmp_path / "b2", c.root))

    inst, asst, slices, text = shredder_cells(patch)
    assert inst["gransgraindetune"] == "1000" and inst["playthru"] == "1"
    assert inst["gransspeed"] == "500"
    assert '<modsource dest="envrel" src="seq1" slot="0" amount="659"/>' in text
    assert asst["filename"] == "Pad.wav"
    assert slices == [0, 6000, 30000]
    changes = patchedit.describe_changes(xml.read_text(encoding="utf-8-sig"), text)
    assert changes == []


def test_edit_shredder_new_sample(card: Path, tmp_path: Path) -> None:
    patch = build_shredder(card, tmp_path, [0, 24000])
    c = Card(card)
    pad = builder.Pad(card / "Samples" / "Pack" / "BD.wav", params={}, slices=[0, 1000])
    plan = builder.plan_shredder(c, builder.ShredderSpec("Grains", [], pad), builder.Base.load(patch, "edit"))
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b2", c.root))
    _, asst, slices, _ = shredder_cells(patch)
    assert asst["filename"] == "BD.wav" and asst["samlen"] == "2000"
    assert slices == [0, 1000]
    assert (patch / "BD.wav").is_file()


def test_shredder_params_table() -> None:
    keys = [p["key"] for p in padparams.describe("shredder")]
    assert {"gransgrainsize", "gransgraindensity", "gransspeed", "granssyncrate", "polymodeslice", "playthru"} <= set(keys)
    assert "polymode" not in keys and "reverse" not in keys
    # No pad sends on a Shredder, only the track sends of the mixer
    assert "fx1send" not in keys and "fx2send" not in keys
    defaults = {p["key"]: p["default"] for p in padparams.describe("shredder")}
    assert defaults["gransspeed"] == 1000 and defaults["samtrigtype"] == 0
    assert padparams.validate({"gransspeed": 2000, "granssyncrate": 14}, "Shredder", "shredder") == []
    assert padparams.validate({"granssyncrate": 15}, "Shredder", "shredder")


def test_shredder_api_roundtrip(card: Path, tmp_path: Path) -> None:
    patch = build_shredder(card, tmp_path, [0, 24000])
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        assert client.get("/api/padparams?kind=shredder").status_code == 200
        data = client.get("/api/patch/load", params={"ref": REF}).json()
        assert data["type"] == "shredder"
        (pad,) = data["pads"]
        assert pad["slot"] == 0 and pad["slices"] == [0, 24000] and pad["frames"] == 48000
        assert pad["params"]["gransgrainsize"] == 250

        params = {**pad["params"], "gransgrainwindow": 300}
        body = {
            "type": "shredder",
            "name": "Grains",
            "base_ref": REF,
            "mode": "edit",
            "pads": [{"slot": 0, "source": pad["source"], "params": params, "slices": [0, 8000, 24000]}],
        }
        plan = client.post("/api/build/plan", json=body).json()
        assert plan["ok"], plan["errors"]
        assert "shredder: gransgrainwindow '0' -> '300'" in plan["changes"]
        client.post("/api/build/apply", json=body).raise_for_status()
        inst, _, slices, _ = shredder_cells(patch)
        assert inst["gransgrainwindow"] == "300" and slices == [0, 8000, 24000]

        new = {
            "type": "shredder",
            "name": "Fresh",
            "pads": [{"slot": 0, "source": "card:Samples/Pack/SD.wav", "params": {}, "slices": [0, 1500]}],
        }
        plan = client.post("/api/build/plan", json=new).json()
        assert plan["ok"], plan["errors"]
        assert "<slice pos=\"1500\"/>" in plan["xml"]


SHREDDER_PROJECT = """﻿<?xml version="1.0" encoding="UTF-8"?>
<document>
    <session version="2">
        <track type="granslicertrack">
            <params selcellpos="0" celldisppos="0" cellname="GRAIN" trkgain="0" midiinchan="1" duckpad="8" uiPlayMode="1" uiKeyOffset="36"/>
            <cell type="noteseq">
                <params cellname="Seq 1" notesteplen="10" notestepcount="16" celldisppos="0" quantsizeseq="1"/>
                <sequence/>
                <automation>
                    <lane idx="0" slide="0">0100670300000101B90300000101E20100000103A3050000</lane>
                </automation>
            </cell>
            <cell type="granslicer">
                <params gaindb="0" pitch="0" samtrigtype="2" celldisppos="0" playthru="1" gransplaymode="1" gransgrainsize="500" gransspeed="1000"/>
                <modsource dest="pitch" src="seq1" slot="0" amount="313"/>
            </cell>
            <cell type="samasst">
                <params filename=".\\RC000001.wav" samstart="0" samlen="4410" loopstart="0" loopend="4410"/>
                <slices>
                    <slice pos="0"/>
                    <slice pos="2205"/>
                </slices>
            </cell>
        </track>
    </session>
</document>
"""


def test_project_shredder_track(card: Path, tmp_path: Path) -> None:
    project = card / "Projects" / "Grain"
    project.mkdir(parents=True)
    make_wav(project / "RC000001.wav")
    (project / "project.xml").write_bytes(SHREDDER_PROJECT.encode("utf-8"))
    original = (project / "project.xml").read_text(encoding="utf-8-sig")

    data = projectseq.read_project(original)
    (track,) = data["tracks"]
    assert track["pads"][0]["slices"] == [0, 2205]
    assert track["pads"][0]["params"]["gransgrainsize"] == 500
    assert track["selected_seq"] == 0

    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        detail = client.get("/api/project/detail", params={"name": "Grain"}).json()
        pad = detail["tracks"][0]["pads"][0]
        assert pad["source"] == "card:Projects/Grain/RC000001.wav"
        pads = [{"slot": 0, "source": pad["source"], "params": {"gransgrainjitter": 700}, "slices": [0, 1000, 3000]}]
        body = {"name": "Grain", "tracks": [{"index": 0, "pads": pads}]}
        client.put("/api/project/sequences", json=body).raise_for_status()

        text = (project / "project.xml").read_text(encoding="utf-8-sig")
        assert 'gransgrainjitter="700"' in text
        assert '<modsource dest="pitch" src="seq1" slot="0" amount="313"/>' in text
        assert "<lane idx=\"0\" slide=\"0\">0100670300000101B90300000101E20100000103A3050000</lane>" in text
        assert projectseq.read_project(text)["tracks"][0]["pads"][0]["slices"] == [0, 1000, 3000]
        assert '.\\RC000001.wav' in text

        # Another sample from the card replaces the WAV, its slices start over unless given
        pads = [{"slot": 0, "source": "card:Samples/Pack/BD.wav", "params": {}}]
        client.put("/api/project/sequences", json={"name": "Grain", "tracks": [{"index": 0, "pads": pads}]}).raise_for_status()
        text = (project / "project.xml").read_text(encoding="utf-8-sig")
        assert 'filename="Samples\\Pack\\BD.wav"' in text
        assert projectseq.read_project(text)["tracks"][0]["pads"][0]["slices"] == [0]

        bad = [{"slot": 1, "source": "card:Samples/Pack/BD.wav", "params": {}}]
        response = client.put("/api/project/sequences", json={"name": "Grain", "tracks": [{"index": 0, "pads": bad}]})
        assert response.status_code == 400


def test_slices_lines_and_positions() -> None:
    assert templates.slices_lines([], "  ") == ["  <slices/>"]
    cell = "\n".join(templates.samasst_cell({"filename": "a.wav"}, "", [0, 10]))
    assert patchedit.slice_positions(cell) == [0, 10]
    assert patchedit.slice_positions("<cell><params/><slices/></cell>") == []


def test_pitched_note_written_without_pad() -> None:
    xml = projectseq.event_xml({"step": 4, "pitch": 40, "lencount": 3, "lentks": 2880, "velocity": 90})
    assert xml == '<seqevent step="4" type="note" strtks="3840" pitch="40" lencount="3" lentks="2880" velocity="90"/>'
    text = SHREDDER_PROJECT.replace("<sequence/>", "<sequence>" + xml + "</sequence>")
    (track,) = projectseq.read_project(text)["tracks"]
    (event,) = track["sequences"][0]["events"]
    assert event["pitch"] == 40 and event["chan"] == 0 and event["lencount"] == 3
