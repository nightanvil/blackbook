from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from blackbook import builder, padparams, patchedit, projectseq
from blackbook.backup import Backup
from blackbook.card import Card
from blackbook.mapping import Zone, automap
from blackbook.server import create_app

from .conftest import make_wav

REF = "UserPatches\\SampInst\\Piano"


def zone_attrs(patch_dir: Path) -> tuple[dict, list[dict], str]:
    text = (patch_dir / "patch.xml").read_bytes().decode("utf-8-sig")
    inst = next(c for c in patchedit.cells(text) if c.type == "saminst")
    return inst.attrs, [c.attrs for c in patchedit.zone_cells(text)], text


def build_piano(card: Path, tmp_path: Path, **extra) -> Path:
    c = Card(card)
    files = sorted((card / "Samples" / "Piano").glob("*.wav"))
    zones = [builder.MultisampleZone(Path(z.source), z) for z in automap([(str(f), f.stem) for f in files])]
    for key, value in extra.pop("zone0", {}).items():
        setattr(zones[0], key, value)
    plan = builder.plan_multisample(c, builder.MultisampleSpec("Piano", [], zones, **extra))
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b", c.root))
    return card / "UserPatches" / "SampInst" / "Piano"


def test_multisample_params_table() -> None:
    keys = [p["key"] for p in padparams.describe("multisample")]
    # The Effects page of the device holds Poly instead of the sends
    assert "fx1send" not in keys and "fx2send" not in keys and "polymode" in keys
    assert {"loopmodes", "loopfadeamt", "samtrigtype", "reverse", "interpqual"} <= set(keys)
    loop = next(p for p in padparams.describe("multisample") if p["key"] == "loopmodes")
    assert loop["options"] == ["None", "Forward", "Bidirect"]
    assert padparams.DEFAULTS_BY_TYPE["multisample"]["samtrigtype"] == 1
    assert padparams.validate({"loopmodes": 3}, "x", "multisample")


def test_new_multisample_with_window_loop_and_params(card: Path, tmp_path: Path) -> None:
    patch = build_piano(
        card, tmp_path,
        params={"loopmodes": 2, "loopfadeamt": 250, "polymode": 4},
        zone0={"start": 100, "length": 7000, "loop_start": 2000, "loop_end": 6000},
    )
    inst, zones, _ = zone_attrs(patch)
    assert (inst["loopmodes"], inst["loopfadeamt"], inst["polymode"], inst["multisammode"]) == ("2", "250", "4", "1")
    first = zones[0]
    assert (first["samstart"], first["samlen"], first["loopstart"], first["loopend"]) == ("100", "7000", "2000", "6000")
    # Zones without values play and loop the whole file
    assert (zones[1]["samstart"], zones[1]["samlen"], zones[1]["loopstart"], zones[1]["loopend"]) == ("0", "8000", "0", "8000")


def test_multisample_window_checks(card: Path) -> None:
    c = Card(card)
    files = sorted((card / "Samples" / "Piano").glob("*.wav"))
    zones = [builder.MultisampleZone(Path(z.source), z) for z in automap([(str(f), f.stem) for f in files])]
    zones[0].start, zones[0].length = 1000, 8000
    zones[1].loop_start, zones[1].loop_end = 5000, 4000
    plan = builder.plan_multisample(c, builder.MultisampleSpec("Bad", [], zones, params={"loopmodes": 5}))
    assert not plan.ok
    text = "; ".join(plan.errors)
    assert "exceed the 8000 frames" in text and "loop 5000 to 4000" in text and "Loop out of range" in text


def test_edit_keeps_missing_zone_and_device_content(card: Path, tmp_path: Path) -> None:
    patch = build_piano(card, tmp_path)
    text = (patch / "patch.xml").read_bytes().decode("utf-8-sig")
    text = text.replace('<cell type="saminst">', '<cell type="saminst">\n                <modsource dest="pitch" src="lfo" amount="5"/>', 1)
    (patch / "patch.xml").write_bytes(("﻿" + text).encode("utf-8"))
    (patch / "Piano-060-100.wav").unlink()

    c = Card(card)
    base = builder.Base.load(patch, "edit")
    cells = patchedit.zone_cells(base.text)
    assert [c.attrs["filename"] for c in cells] == ["Piano-048-100.wav", "Piano-060-100.wav", "Piano-072-100.wav"]
    loaded = projectseq.zones_of(base.text)
    z48, z60, _ = (automap([(z["filename"], z["filename"][:-4])])[0] for z in loaded)
    z60.key_low, z60.key_high = 50, 70
    spec = builder.MultisampleSpec("Piano", [], [
        builder.MultisampleZone(patch / "Piano-048-100.wav", z48, cell=0, loop_start=10, loop_end=20),
        # The file is missing: the zone stays, only its mapping changes
        builder.MultisampleZone(None, z60, cell=1),
    ], params={"envrel": 500})
    plan = builder.plan_multisample(c, spec, base)
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b2", c.root))

    inst, zones, text = zone_attrs(patch)
    assert [z["filename"] for z in zones] == ["Piano-048-100.wav", "Piano-060-100.wav"]
    assert (zones[0]["loopstart"], zones[0]["loopend"], zones[0]["samlen"]) == ("10", "20", "8000")
    assert (zones[1]["keyrangebottom"], zones[1]["keyrangetop"], zones[1]["samlen"]) == ("50", "70", "8000")
    # Unchanged top layer stays as written
    assert zones[0]["velrangetop"] == "128"
    assert inst["envrel"] == "500"
    assert '<modsource dest="pitch" src="lfo" amount="5"/>' in text


def test_missing_zone_cannot_be_copied(card: Path, tmp_path: Path) -> None:
    patch = build_piano(card, tmp_path)
    (patch / "Piano-060-100.wav").unlink()
    base = builder.Base.load(patch, "copy")
    zones = projectseq.zones_of(base.text)
    items = [
        builder.MultisampleZone(patch / z["filename"] if z["cell"] != 1 else None,
                                automap([(z["filename"], z["filename"][:-4])])[0], cell=z["cell"])
        for z in zones
    ]
    plan = builder.plan_multisample(Card(card), builder.MultisampleSpec("Piano 2", [], items), base)
    assert not plan.ok and "a copy cannot be complete" in "; ".join(plan.errors)


def test_multisample_api_roundtrip(card: Path, tmp_path: Path) -> None:
    build_piano(card, tmp_path)
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        assert client.get("/api/padparams?kind=multisample").status_code == 200
        data = client.get("/api/patch/load", params={"ref": REF}).json()
        assert data["type"] == "multisample"
        (pad,) = data["pads"]
        assert [z["cell"] for z in pad["zones"]] == [0, 1, 2]
        assert pad["zones"][0]["frames"] == 8000 and pad["zones"][0]["vel_high"] == 127
        zones = [{**z, "loop_start": 100} if z["cell"] == 2 else z for z in pad["zones"]][1:]
        body = {"type": "multisample", "name": "Piano", "base_ref": REF, "mode": "edit",
                "params": {**pad["params"], "loopmodes": 1}, "zones": zones}
        plan = client.post("/api/build/plan", json=body).json()
        assert plan["ok"], plan["errors"]
        assert "instrument: loopmodes '0' -> '1'" in plan["changes"]
        assert "zone Piano-072-100.wav: loopstart '0' -> '100'" in plan["changes"]
        assert any(c.startswith("zone Piano-048-100.wav: removed") for c in plan["changes"])
        assert not any("velrangetop" in c for c in plan["changes"])
        client.post("/api/build/apply", json=body).raise_for_status()
        _, cells, _ = zone_attrs(card / "UserPatches" / "SampInst" / "Piano")
        assert [c["filename"] for c in cells] == ["Piano-060-100.wav", "Piano-072-100.wav"]

        remap = client.post("/api/multisample/remap", json={"zones": zones, "gap_rule": "split"})
        assert remap.status_code == 200 and remap.json()[0]["key_low"] == 0


MULTI_PROJECT = """﻿<?xml version="1.0" encoding="UTF-8"?>
<document>
    <session version="2">
        <track type="multisamtrack">
            <params selcellpos="0" celldisppos="0" cellname="KEYS" trkgain="0" midiinchan="1"/>
            <cell type="noteseq">
                <params cellname="Seq 1" notesteplen="10" notestepcount="16" celldisppos="0" quantsizeseq="1"/>
                <sequence>
                    <seqevent step="0" chan="0" type="1" strtks="0" pitch="60" lencount="2" lentks="1920" velocity="100"/>
                </sequence>
            </cell>
            <cell type="saminst">
                <params gaindb="0" samtrigtype="1" loopmodes="0" polymode="2" multisammode="1" celldisppos="0"/>
            </cell>
            <cell type="samasst">
                <params filename="Samples\\Piano\\Piano-048-100.wav" rootnote="48" keyrangebottom="0" keyrangetop="54" velroot="64" velrangebottom="0" velrangetop="128" samstart="0" samlen="8000" loopstart="0" loopend="8000"/>
                <slices/>
            </cell>
            <cell type="samasst">
                <params filename="Samples\\Gone\\Missing-060.wav" rootnote="60" keyrangebottom="55" keyrangetop="127" velroot="64" velrangebottom="0" velrangetop="128" samstart="0" samlen="9000" loopstart="0" loopend="9000"/>
                <slices/>
            </cell>
        </track>
    </session>
</document>
"""


def test_project_multisample_track(card: Path, tmp_path: Path) -> None:
    project = card / "Projects" / "Keys"
    project.mkdir(parents=True)
    (project / "project.xml").write_bytes(MULTI_PROJECT.encode("utf-8"))
    data = projectseq.read_project((project / "project.xml").read_text(encoding="utf-8-sig"))
    (pad,) = data["tracks"][0]["pads"]
    assert pad["params"]["polymode"] == 2 and [z["root"] for z in pad["zones"]] == [48, 60]
    make_wav(tmp_path / "lib" / "Lead-072.wav", frames=3000)

    app = create_app(card, [tmp_path / "lib"], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        detail = client.get("/api/project/detail", params={"name": "Keys"}).json()
        zones = detail["tracks"][0]["pads"][0]["zones"]
        assert zones[0]["source"] == "card:Samples/Piano/Piano-048-100.wav" and zones[0]["frames"] == 8000
        assert zones[1]["source"] is None
        zones[0] = {**zones[0], "loop_start": 500}
        zones[1] = {**zones[1], "key_high": 70}
        new = {"source": "lib1:Lead-072.wav", "root": 72, "key_low": 71, "key_high": 127}
        pads = [{"slot": 0, "source": None, "params": {"loopmodes": 1}, "zones": [*zones, new]}]
        body = {"name": "Keys", "tracks": [{"index": 0, "pads": pads}]}
        response = client.put("/api/project/sequences", json=body)
        assert response.status_code == 200, response.text

        text = (project / "project.xml").read_text(encoding="utf-8-sig")
        cells = [c.attrs for c in patchedit.zone_cells(text)]
        assert [c["filename"] for c in cells] == ["Samples\\Piano\\Piano-048-100.wav", "Samples\\Gone\\Missing-060.wav", ".\\Lead-072.wav"]
        assert cells[0]["loopstart"] == "500" and cells[0]["velrangetop"] == "128"
        assert cells[1]["keyrangetop"] == "70" and cells[1]["samlen"] == "9000"
        assert (cells[2]["samlen"], cells[2]["loopend"]) == ("3000", "3000")
        assert (project / "Lead-072.wav").is_file()
        assert 'loopmodes="1"' in text and 'pitch="60"' in text

        # Leaving a zone out removes it
        pads = [{"slot": 0, "source": None, "params": {}, "zones": [zones[0]]}]
        client.put("/api/project/sequences", json={"name": "Keys", "tracks": [{"index": 0, "pads": pads}]}).raise_for_status()
        text = (project / "project.xml").read_text(encoding="utf-8-sig")
        assert len(patchedit.zone_cells(text)) == 1


def test_zones_without_a_file_and_bad_cells_give_errors_not_crashes(tmp_path: Path) -> None:
    from blackbook import templates

    folder = tmp_path / "UserPatches" / "SampInst" / "M"
    folder.mkdir(parents=True)
    zone = {"filename": "gone.wav", "rootnote": 60, "keyrangebottom": 0, "keyrangetop": 127, "velrangetop": 128}
    (folder / "patch.xml").write_text(templates.multisample_patch({"cellname": "M"}, {}, [zone]))
    base = builder.Base.load(folder, "edit")
    twice = [builder.MultisampleZone(None, Zone("", 60, 0, 127), cell=0), builder.MultisampleZone(None, Zone("", 60, 0, 127), cell=0)]
    outside = [builder.MultisampleZone(None, Zone("", 60, 0, 127), cell=5)]
    for zones in (twice, outside):
        plan = builder.plan_multisample(Card(tmp_path), builder.MultisampleSpec("M", [], zones), base)
        assert plan.errors
