from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from blackbook import builder, padparams, patchedit
from blackbook.backup import Backup
from blackbook.card import Card
from blackbook.server import create_app

from .conftest import make_wav


def loop_cells(patch_dir: Path) -> tuple[dict[int, tuple[dict, dict]], list[dict], str]:
    text = (patch_dir / "patch.xml").read_bytes().decode("utf-8-sig")
    all_cells = patchedit.cells(text)
    pads = {
        int(c.attrs["celldisppos"]): (c.attrs, all_cells[i + 1].attrs)
        for i, c in enumerate(all_cells)
        if c.type == "loopinst"
    }
    groups = [c.attrs for c in all_cells if c.type == "loopgroup"]
    return pads, groups, text


def build_loops(card: Path, tmp_path: Path, groups: list[builder.LoopGroup] | None = None) -> Path:
    c = Card(card)
    loops = card / "Samples" / "Loops"
    make_wav(loops / "Drums_120BPM.wav", frames=88200)
    make_wav(loops / "Bass_120BPM.wav", frames=44100, channels=2, bits=24)
    spec = builder.LoopSpec(
        name="Grooves",
        tags=["Drum"],
        pads={
            0: builder.Pad(loops / "Drums_120BPM.wav", params={"beatcount": 4, "synctype": 3}),
            8: builder.Pad(loops / "Bass_120BPM.wav", params={"gaindb": -3000, "loopmode": 0}),
        },
        groups=groups,
    )
    plan = builder.plan_loop(c, spec)
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b", c.root))
    return card / "UserPatches" / "Loops" / "Grooves"


def test_new_loop_patch_structure(card: Path, tmp_path: Path) -> None:
    patch = build_loops(card, tmp_path)
    pads, groups, text = loop_cells(patch)

    assert '<track type="looptrack">' in text
    # Only pads with a sample get cells, as the device saves a patch
    assert text.count('<cell type="loopinst">') == 2 and 'filename=""' not in text
    assert text.count('<cell type="noteseq">') == 1
    assert sorted(p.name for p in patch.iterdir()) == ["Bass_120BPM.wav", "Drums_120BPM.wav", "patch.xml", "preview.wav"]

    drums, drums_wav = pads[0]
    assert drums["beatcount"] == "4" and drums["cliplength"] == "3840" and drums["synctype"] == "3"
    assert drums["samtrigtype"] == "2" and drums["quantsize"] == "3" and drums["cellmode"] == "1"
    assert drums_wav["filename"] == "Drums_120BPM.wav" and drums_wav["samlen"] == "88200"
    bass, _ = pads[8]
    assert bass["gaindb"] == "-3000" and bass["loopmode"] == "0"
    # Auto beat count leaves the length to the device
    assert "cliplength" not in bass and bass["beatcount"] == "0"
    assert sorted(pads) == [0, 8]

    # Default groups: group n plays the top-row pad with celldisppos n
    assert len(groups) == 8
    assert groups[0] == {"cellname": "Drums_120BPM", "lgindex": "0", "lgmask": "1", "quantsizeseq": "1"}
    assert all(g["lgmask"] == "0" and g["cellname"] == "" for g in groups[1:])
    # Groups follow the sequence cell as in patches saved by the device
    assert text.index('<cell type="noteseq">') < text.index('<cell type="loopgroup">')


def test_loop_groups_custom(card: Path, tmp_path: Path) -> None:
    groups = [builder.LoopGroup("Both", 1 | 1 << 8, 4)] + [builder.LoopGroup() for _ in range(7)]
    _, written, _ = loop_cells(build_loops(card, tmp_path, groups))
    assert written[0] == {"cellname": "Both", "lgindex": "0", "lgmask": "257", "quantsizeseq": "4"}


def test_loop_group_checks(card: Path, tmp_path: Path) -> None:
    c = Card(card)
    pad = builder.Pad(card / "Samples" / "Pack" / "BD.wav")
    spec = builder.LoopSpec("L", [], {0: pad}, [builder.LoopGroup("x", 1 << 3)] * 9)
    plan = builder.plan_loop(c, spec)
    assert any("at most 8" in e for e in plan.errors)
    assert any("empty pads: 4" in w for w in plan.warnings)

    bad = builder.LoopSpec("L", [], {0: builder.Pad(pad.source, params={"chokegrp": 1})})
    assert any("unknown parameter chokegrp" in e for e in builder.plan_loop(c, bad).errors)
    slice_sync = builder.LoopSpec("L", [], {0: builder.Pad(pad.source, params={"synctype": 0})})
    assert any("slice markers" in w for w in builder.plan_loop(c, slice_sync).warnings)


def test_edit_loop_preserves_device_content(card: Path, tmp_path: Path) -> None:
    patch = build_loops(card, tmp_path)
    xml = patch / "patch.xml"
    text = xml.read_bytes().decode("utf-8-sig")
    text = text.replace('lgindex="1" lgmask="0"', 'lgindex="1" lgmask="0" lgcustom="0"')
    text = text.replace('celldisppos="8" quantsize', 'celldisppos="8" duckpad="3" quantsize')
    xml.write_bytes(("﻿" + text).encode())

    c = Card(card)
    spec = builder.LoopSpec(
        name="Grooves",
        tags=["Drum"],
        pads={
            0: builder.Pad(patch / "Drums_120BPM.wav", params={"beatcount": 0}),
            8: builder.Pad(patch / "Bass_120BPM.wav", params={"beatcount": 8, "fx2send": 250}),
            3: builder.Pad(card / "Samples" / "Pack" / "BD.wav", params={"beatcount": 0}),
        },
        groups=[builder.LoopGroup("G1", 1), builder.LoopGroup("Pair", 1 << 3 | 1 << 8, 2)],
    )
    plan = builder.plan_loop(c, spec, builder.Base.load(patch, "edit"))
    assert plan.ok, plan.errors
    builder.apply(c, plan, Backup(tmp_path / "b2", c.root))

    pads, groups, text = loop_cells(patch)
    assert pads[8][0]["duckpad"] == "3"
    assert pads[8][0]["cliplength"] == "7680" and pads[8][0]["fx2send"] == "250"
    # Auto on the same file keeps the length the device measured
    assert pads[0][0]["cliplength"] == "3840" and pads[0][0]["beatcount"] == "0"
    assert pads[3][1]["filename"] == "BD.wav"
    assert "cliplength" not in pads[3][0]
    assert groups[1] == {"cellname": "Pair", "lgindex": "1", "lgmask": "264", "quantsizeseq": "2", "lgcustom": "0"}
    assert len(groups) == 8
    assert (patch / "BD.wav").is_file()


def test_edit_loop_adds_groups_to_patch_without_groups(card: Path, tmp_path: Path) -> None:
    patch = build_loops(card, tmp_path)
    xml = patch / "patch.xml"
    text = xml.read_text(encoding="utf-8-sig")
    start = text.index('            <cell type="loopgroup">')
    end = text.index("        </track>")
    xml.write_text(text[:start] + text[end:], encoding="utf-8")

    c = Card(card)
    pads = {0: builder.Pad(patch / "Drums_120BPM.wav")}
    spec = builder.LoopSpec("Grooves", [], pads, [builder.LoopGroup("A", 1)] + [builder.LoopGroup()] * 7)
    plan = builder.plan_loop(c, spec, builder.Base.load(patch, "edit"))
    assert plan.ok, plan.errors
    groups = [c.attrs for c in patchedit.cells(plan.xml) if c.type == "loopgroup"]
    assert [g["lgindex"] for g in groups] == [str(i) for i in range(8)]
    assert groups[0]["cellname"] == "A"
    # The removed pad loses its cells
    assert 'filename=""' not in plan.xml and plan.xml.count('<cell type="loopinst">') == 1


def test_loop_params_table() -> None:
    keys = {p["key"] for p in padparams.describe("loop")}
    assert {"loopmode", "quantsize", "synctype", "beatcount"} <= keys
    assert not {"chokegrp", "interpqual", "reverse", "polymode"} & keys
    defaults = {p["key"]: p["default"] for p in padparams.describe("loop")}
    assert defaults["samtrigtype"] == 2 and defaults["loopmode"] == 1 and defaults["quantsize"] == 3


def test_loop_api_roundtrip(card: Path, tmp_path: Path) -> None:
    patch = build_loops(card, tmp_path)
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        assert client.get("/api/padparams?kind=loop").status_code == 200
        data = client.get("/api/patch/load", params={"ref": "UserPatches\\Loops\\Grooves"}).json()
        assert data["type"] == "loop"
        assert {p["slot"] for p in data["pads"]} == {0, 8}
        assert data["groups"][0] == {"name": "Drums_120BPM", "mask": 1, "quant": 1}
        drums = next(p for p in data["pads"] if p["slot"] == 0)
        assert drums["params"]["beatcount"] == 4

        body = {
            "type": "loop",
            "name": "Grooves",
            "base_ref": "UserPatches\\Loops\\Grooves",
            "mode": "edit",
            "pads": [{"slot": p["slot"], "source": p["source"], "params": p["params"]} for p in data["pads"]],
            "groups": [{"name": "Only bass", "mask": 256, "quant": 1}] + [{}] * 7,
        }
        plan = client.post("/api/build/plan", json=body).json()
        assert plan["ok"], plan["errors"]
        client.post("/api/build/apply", json=body).raise_for_status()
        _, groups, _ = loop_cells(patch)
        assert groups[0]["cellname"] == "Only bass" and groups[0]["lgmask"] == "256"

        detail = client.get("/api/patch", params={"ref": "UserPatches\\Loops\\Grooves"}).json()
        assert {s["slot"] for s in detail["samples"] if s["filename"]} == {0, 8}


def test_second_save_waits_for_the_first(card: Path, tmp_path: Path, monkeypatch) -> None:
    import threading

    from blackbook import log

    started, release = threading.Event(), threading.Event()
    real_apply = builder.apply

    def slow_apply(*args, **kwargs):
        started.set()
        release.wait(5)
        return real_apply(*args, **kwargs)

    monkeypatch.setattr(builder, "apply", slow_apply)
    log.setup()
    pad = {"slot": 0, "source": "card:Samples/Pack/BD.wav", "params": {}}
    body = {"type": "loop", "name": "Slow", "pads": [pad]}
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        first: dict = {}
        worker = threading.Thread(target=lambda: first.update(r=client.post("/api/build/apply", json=body)))
        worker.start()
        assert started.wait(5)
        assert client.get("/api/progress").json()["active"]
        second = client.post("/api/build/apply", json=body)
        assert second.status_code == 409
        assert "still running" in second.json()["detail"]
        release.set()
        worker.join(10)
        assert first["r"].status_code == 200
        assert not client.get("/api/progress").json()["active"]
        lines = client.get("/api/log").json()["lines"]
        assert any("written UserPatches\\Loops\\Slow" in line for line in lines)
        assert any("409" in line for line in lines)


def test_preview_reads_only_the_start(card: Path) -> None:
    long_loop = make_wav(card / "Samples" / "Long.wav", frames=44100 * 30)
    c = Card(card)
    plan = builder.plan_loop(c, builder.LoopSpec("Long", [], {0: builder.Pad(long_loop)}))
    assert plan.ok and plan.preview_seconds == 2.05
    assert abs(len(plan.preview) / builder.PREVIEW_RATE - 2.05) < 0.01


def test_describe_changes_names_pads_and_attributes(card: Path, tmp_path: Path) -> None:
    patch = build_loops(card, tmp_path)
    old = (patch / "patch.xml").read_text(encoding="utf-8-sig")
    new = old.replace('gaindb="-3000"', 'gaindb="-6000"').replace('lgindex="0" lgmask="1"', 'lgindex="0" lgmask="3"')
    changes = patchedit.describe_changes(old, new)
    assert "pad 9: gaindb '-3000' -> '-6000'" in changes
    assert "loop group 1: lgmask '1' -> '3'" in changes
    assert patchedit.describe_changes(old, old) == []

    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        data = client.get("/api/patch/load", params={"ref": "UserPatches\\Loops\\Grooves"}).json()
        pads = [{"slot": p["slot"], "source": p["source"], "params": {**p["params"], "fx1send": 500}} for p in data["pads"]]
        body = {"type": "loop", "name": "Grooves", "base_ref": "UserPatches\\Loops\\Grooves", "mode": "edit", "pads": pads}
        plan = client.post("/api/build/plan", json=body).json()
        assert sorted(plan["changes"]) == ["pad 1: fx1send '0' -> '500'", "pad 9: fx1send '0' -> '500'"]
        new_plan = client.post("/api/build/plan", json={**body, "base_ref": None, "mode": "new", "name": "X"}).json()
        assert new_plan["changes"] is None


def loop_project(card: Path) -> Path:
    project = card / "Projects" / "Loops"
    make_wav(project / "RC000001.wav", frames=88200)
    text = (
        '﻿<?xml version="1.0" encoding="UTF-8"?>\n<document>\n    <session version="2">\n'
        '        <track type="looptrack">\n'
        '            <params selcellpos="8" celldisppos="1" cellname="Loops" midiinchan="2" duckpad="8"/>\n'
        '            <cell type="loopinst">\n'
        '                <params gaindb="0" celldisppos="8" quantsize="3" synctype="5" beatcount="0" cliplength="7680" lfx="1"/>\n'
        "            </cell>\n"
        '            <cell type="samasst">\n'
        '                <params filename=".\\RC000001.wav" samstart="0" samlen="88200" loopstart="0" loopend="88200"/>\n'
        "                <slices/>\n"
        "            </cell>\n"
        '            <cell type="noteseq">\n'
        '                <params cellname="" celldisppos="0"/>\n'
        "                <sequence/>\n"
        "            </cell>\n"
        '            <cell type="loopgroup">\n'
        '                <params cellname="RC000001" lgindex="0" lgmask="256" lgcustom="0" quantsizeseq="1"/>\n'
        "            </cell>\n"
        "        </track>\n    </session>\n</document>\n"
    )
    project.joinpath("project.xml").write_bytes(text.encode())
    return project


def test_project_loop_track_pads_and_groups(card: Path, tmp_path: Path) -> None:
    project = loop_project(card)
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        detail = client.get("/api/project/detail", params={"name": "Loops"}).json()
        track = detail["tracks"][0]
        assert track["type"] == "looptrack"
        assert [p["slot"] for p in track["pads"]] == [8]
        assert track["pads"][0]["params"]["beatcount"] == 0
        assert track["groups"][0] == {"name": "RC000001", "mask": 256, "quant": 1}

        pads = [
            {"slot": 8, "source": track["pads"][0]["source"], "params": {"gaindb": -2000, "beatcount": 0}},
            {"slot": 0, "source": "card:Samples/Pack/BD.wav", "params": {"beatcount": 4}},
        ]
        groups = [{"name": "Both", "mask": 257, "quant": 2}] + [{"name": "", "mask": 0, "quant": 1}] * 7
        body = {"name": "Loops", "tracks": [{"index": 0, "pads": pads, "groups": groups}]}
        client.put("/api/project/sequences", json=body).raise_for_status()

    text = (project / "project.xml").read_text(encoding="utf-8-sig")
    all_cells = patchedit.cells(text)
    insts = {int(c.attrs["celldisppos"]): (c.attrs, all_cells[i + 1].attrs) for i, c in enumerate(all_cells) if c.type == "loopinst"}
    assert insts[8][0]["gaindb"] == "-2000" and insts[8][0]["cliplength"] == "7680" and insts[8][0]["lfx"] == "1"
    assert insts[0][0]["cliplength"] == "3840"
    assert insts[0][1]["filename"] == "Samples\\Pack\\BD.wav" and insts[0][1]["samlen"] == "2000"
    groups_xml = [c.attrs for c in all_cells if c.type == "loopgroup"]
    assert groups_xml[0] == {"cellname": "Both", "lgindex": "0", "lgmask": "257", "lgcustom": "0", "quantsizeseq": "2"}
    assert len(groups_xml) == 8
    assert 'duckpad="8"' in text


def test_delete_patch_and_project(card: Path, tmp_path: Path) -> None:
    patch = build_loops(card, tmp_path)
    project = loop_project(card)
    xml = project / "project.xml"
    xml.write_text(
        xml.read_text(encoding="utf-8-sig").replace(".\\RC000001.wav", "UserPatches\\Loops\\Grooves\\Drums_120BPM.wav"),
        encoding="utf-8",
    )
    (card / "Projects" / "Loops - autosave").mkdir()
    (card / "Projects" / "Loops - autosave" / "project.xml").write_text("<document/>")
    (card / "bb2-stng.mml").write_text('<settings><preset name="Loops"/></settings>')
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        assert client.post("/api/patch/delete", json={"ref": "Patches\\OneShots\\Kit A"}).status_code == 403
        info = client.post("/api/patch/delete", json={"ref": "UserPatches\\Loops\\Grooves"}).json()
        assert info["wavs"] == 2 and info["used_by"] == ["Projects/Loops"] and info["tags"] == ["Drum"]
        assert patch.is_dir()
        client.post("/api/patch/delete", json={"ref": "UserPatches\\Loops\\Grooves", "apply": True}).raise_for_status()
        assert not patch.exists()
        assert "Grooves" not in (card / "UserPatches" / "patchindex.xml").read_text(encoding="utf-8-sig")

        info = client.post("/api/project/delete", json={"name": "Loops"}).json()
        assert [f["folder"] for f in info["folders"]] == ["Projects/Loops", "Projects/Loops - autosave"]
        assert info["last_loaded"] is True
        client.post("/api/project/delete", json={"name": "Loops", "apply": True}).raise_for_status()
        assert not project.exists() and not (card / "Projects" / "Loops - autosave").exists()
        assert client.post("/api/project/delete", json={"name": "../UserPatches"}).status_code == 400
    copies = list((tmp_path / "copies").rglob("Drums_120BPM.wav"))
    assert copies, "deleted files are kept in the local backup folder"
