from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from blackbook import builder, padparams, patchedit, projectseq, templates
from blackbook.backup import Backup
from blackbook.card import Card
from blackbook.server import create_app

from .conftest import make_wav

REF = "UserPatches\\Slicer\\Chops"


def slicer_cells(patch_dir: Path) -> tuple[dict, dict, list[int], str]:
    text = (patch_dir / "patch.xml").read_bytes().decode("utf-8-sig")
    all_cells = patchedit.cells(text)
    i = next(i for i, c in enumerate(all_cells) if c.type == "slicer")
    asst = all_cells[i + 1]
    return all_cells[i].attrs, asst.attrs, patchedit.slice_positions(text[asst.start : asst.end]), text


def build_slicer(card: Path, tmp_path: Path, slices: list[int] | None = None) -> Path:
    c = Card(card)
    wav = make_wav(card / "Samples" / "Breaks" / "Break.wav", frames=48000, channels=2, rate=48000, bits=24)
    params = {"slicestepmode": 1, "slicerquantsize": 8, "loopmode": 1, "beatcount": 4, "samtrigtype": 1}
    pad = builder.Pad(wav, params=params, slices=slices)
    plan = builder.plan_shredder(c, builder.ShredderSpec("Chops", ["Drum"], pad, slicer=True))
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b", c.root))
    return card / "UserPatches" / "Slicer" / "Chops"


def test_slicer_params_table() -> None:
    keys = [p["key"] for p in padparams.describe("slicer")]
    assert not any(k.startswith("grans") for k in keys)
    assert "fx1send" not in keys and {"polymodeslice", "beatcount"} <= set(keys)
    assert {"slicerquantsize", "slicestepmode", "actslice", "samtrigtype", "loopmode", "slicersync"} <= set(keys)
    assert {"playthru", "slicescroll"} <= set(keys)
    assert padparams.DEFAULTS_BY_TYPE["slicer"]["slicerquantsize"] == 13
    # Older factory patches store Act Slice 0
    assert not padparams.validate({"actslice": 0}, "x", "slicer")
    assert padparams.validate({"slicestepmode": 5}, "x", "slicer")


def test_new_slicer_patch_structure(card: Path, tmp_path: Path) -> None:
    patch = build_slicer(card, tmp_path, [24000, 0, 12000])
    inst, asst, slices, text = slicer_cells(patch)
    assert '<track type="slicertrack">' in text and "granslicer" not in text and "grans" not in text
    assert text.index('<cell type="noteseq">') < text.index('<cell type="slicer">') < text.index('<cell type="samasst">')
    assert inst["cellmode"] == "2" and inst["slicestepmode"] == "1" and inst["loopmode"] == "1"
    assert inst["slicerquantsize"] == "8" and inst["beatcount"] == "4" and inst["samtrigtype"] == "1"
    assert inst["slicescroll"] == "0" and inst["actslice"] == "1"
    assert asst["filename"] == "Break.wav" and asst["samlen"] == "48000"
    assert slices == [0, 12000, 24000]
    assert 'uiPlayMode="1"' in text


def test_slicer_api_roundtrip_and_base_check(card: Path, tmp_path: Path) -> None:
    patch = build_slicer(card, tmp_path, [0, 24000])
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        assert client.get("/api/padparams?kind=slicer").status_code == 200
        data = client.get("/api/patch/load", params={"ref": REF}).json()
        assert data["type"] == "slicer"
        (pad,) = data["pads"]
        assert pad["slices"] == [0, 24000] and pad["params"]["slicestepmode"] == 1
        body = {
            "type": "slicer", "name": "Chops", "base_ref": REF, "mode": "edit",
            "pads": [{"slot": 0, "source": pad["source"], "params": {**pad["params"], "slicersync": 1}, "slices": [0, 6000, 24000]}],
        }
        plan = client.post("/api/build/plan", json=body).json()
        assert plan["ok"], plan["errors"]
        assert "slicer: slicersync '0' -> '1'" in plan["changes"]
        client.post("/api/build/apply", json=body).raise_for_status()
        inst, _, slices, _ = slicer_cells(patch)
        assert inst["slicersync"] == "1" and slices == [0, 6000, 24000]

        # A Shredder patch is no base for a Slicer
        wrong = {**body, "type": "shredder"}
        plan = client.post("/api/build/plan", json=wrong).json()
        assert not plan["ok"] and "not a Shredder patch" in "; ".join(plan["errors"])


SLICER_PROJECT = """﻿<?xml version="1.0" encoding="UTF-8"?>
<document>
    <session version="2">
        <track type="slicertrack">
            <params selcellpos="0" celldisppos="0" cellname="CHOP" trkgain="0" midiinchan="1" uiPlayMode="1" uiKeyOffset="36"/>
            <cell type="noteseq">
                <params cellname="Seq 1" notesteplen="10" notestepcount="16" celldisppos="0" quantsizeseq="1"/>
                <sequence>
                    <seqevent step="0" chan="0" type="1" strtks="0" pitch="37" lencount="1" lentks="960" velocity="100"/>
                </sequence>
            </cell>
            <cell type="slicer">
                <params gaindb="0" samtrigtype="0" loopmode="0" polymodeslice="0" celldisppos="0" actslice="1" slicestepmode="0" slicerquantsize="13" beatcount="0" playthru="0" synctype="6" slicepadstart="1" slicersync="0" slicescroll="0"/>
                <modsource dest="pitch" src="lfo" slot="0" amount="100"/>
            </cell>
            <cell type="samasst">
                <params filename=".\\\\RC000002.wav" samstart="0" samlen="4410" loopstart="0" loopend="4410"/>
                <slices>
                    <slice pos="0"/>
                    <slice pos="2205"/>
                </slices>
            </cell>
        </track>
    </session>
</document>
"""


def test_project_slicer_track(card: Path, tmp_path: Path) -> None:
    project = card / "Projects" / "Chop"
    project.mkdir(parents=True)
    make_wav(project / "RC000002.wav")
    (project / "project.xml").write_bytes(SLICER_PROJECT.encode("utf-8"))
    data = projectseq.read_project((project / "project.xml").read_text(encoding="utf-8-sig"))
    (pad,) = data["tracks"][0]["pads"]
    assert pad["slices"] == [0, 2205] and pad["params"]["slicerquantsize"] == 13

    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        detail = client.get("/api/project/detail", params={"name": "Chop"}).json()
        pad = detail["tracks"][0]["pads"][0]
        assert pad["source"] == "card:Projects/Chop/RC000002.wav"
        pads = [{"slot": 0, "source": pad["source"], "params": {"slicestepmode": 3, "loopmode": 1}, "slices": [0, 1000, 3000]}]
        client.put("/api/project/sequences", json={"name": "Chop", "tracks": [{"index": 0, "pads": pads}]}).raise_for_status()
        text = (project / "project.xml").read_text(encoding="utf-8-sig")
        assert 'slicestepmode="3"' in text and 'loopmode="1"' in text
        assert '<modsource dest="pitch" src="lfo" slot="0" amount="100"/>' in text
        assert projectseq.read_project(text)["tracks"][0]["pads"][0]["slices"] == [0, 1000, 3000]
        assert 'pitch="37"' in text
        client.put("/api/project/sequences", json={"name": "Chop", "tracks": [], "unload": [0]}).raise_for_status()
        assert "slicertrack" not in (project / "project.xml").read_text(encoding="utf-8-sig")


def test_slicer_templates() -> None:
    keys = [k for k, _ in templates.SLICER_PARAMS]
    assert keys[:3] == ["gaindb", "pitch", "panpos"] and keys[-1] == "slicescroll"
    assert templates.TRACK_PARAMS["slicertrack"] == templates.TRACK_PARAMS["granslicertrack"]
    cell = "\n".join(templates.slicer_cell({"actslice": 3}))
    assert '<cell type="slicer">' in cell and 'actslice="3"' in cell


def test_slicer_preview_plays_the_first_slices(card: Path) -> None:
    c = Card(card)
    wav = make_wav(card / "Samples" / "Breaks" / "Break.wav", frames=48000, channels=2, rate=48000, bits=24)
    pad = builder.Pad(wav, slices=[0, 6000, 24000, 30000, 36000])
    plan = builder.plan_shredder(c, builder.ShredderSpec("Chops", [], pad, slicer=True))
    assert plan.ok, plan.errors
    # Four slices, each as long as the slice lasts, at most 0.75 s
    assert [(first, round(seconds, 3)) for _, _, seconds, first in plan.preview_parts] == [
        (0, 0.125), (6000, 0.375), (24000, 0.125), (30000, 0.125),
    ]
    assert plan.preview is not None and plan.preview.shape[1] == 2
    # The Shredder keeps the start of the file
    shredder = builder.plan_shredder(c, builder.ShredderSpec("Grains", [], pad))
    assert shredder.preview_parts == [(wav, shredder.preview_parts[0][1], 3.0, 0)]
