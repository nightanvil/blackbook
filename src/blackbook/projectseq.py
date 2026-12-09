"""Tracks, MIDI channels and sequences of a project.xml, read and targeted writes.

Writes touch only what was changed: the track attributes `midiinchan`, `midioutchan` and the mixer
values, the `<params>` of the edited `noteseq` cells and their `<sequence>` element, the params of the
master `fxdelay` and `fxblkreverb` cells, `globtempo`, pad and zone cells of edited pads, multisample
zones and Slicer slices, the loop groups of loop tracks, and unloaded tracks. Everything else stays
byte-identical.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from . import padparams
from .patchedit import (
    cells,
    drop_empty_pads,
    edit_loop_groups,
    edit_multisample,
    edit_oneshot,
    parse_attrs,
    set_attrs,
    slice_positions,
    zone_cells,
)

# Track types whose pads blackbook edits in a project, with their instrument cell and parameter table
PAD_TRACKS = {
    "samtrack": ("saminst", "oneshot"),
    "looptrack": ("loopinst", "loop"),
    "granslicertrack": ("granslicer", "shredder"),
    "multisamtrack": ("saminst", "multisample"),
    "slicertrack": ("slicer", "slicer"),
}
LOOP_GROUPS = 8

TICKS_PER_STEP = 960
OFFSET_UNIT = 10
MAX_OFFSET = 47
MAX_STEPS = 256

STEP_LENGTHS = [
    "8 bars", "4 bars", "2 bars", "1 bar", "1/2", "1/2T", "1/4", "1/4T",
    "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T", "1/64", "1/64T",
]
# Length of one step in quarter notes, by notesteplen index
STEP_QUARTERS = [32, 16, 8, 4, 2, 4 / 3, 1, 2 / 3, 0.5, 1 / 3, 0.25, 1 / 6, 0.125, 1 / 12, 0.0625, 1 / 24]
# With Snap off the device counts ticks per quarter note and steps of 1/16, whatever the stored step
# length; step is the quarter the note starts in
TICKS_PER_QUARTER = 960
FREE_STEP_QUARTERS = 0.25
QUANT_SIZES = ["2 bars", "1 bar", "1/2", "1/2T", "1/4", "1/4T", "1/8", "1/8T", "1/16", "1/16T", "1/32", "1/32T", "1/64"]

TRACK_RE = re.compile(r'<track type="(?P<type>\w+)">(?P<body>.*?)</track>', re.DOTALL)
PARAMS_RE = re.compile(r"<params\b[^>]*?/>", re.DOTALL)
NOTESEQ_RE = re.compile(r'(?P<indent>[ \t]*)<cell type="noteseq">.*?</cell>', re.DOTALL)
SEQUENCE_RE = re.compile(r"<sequence\s*/>|<sequence>.*?</sequence>", re.DOTALL)
EVENT_RE = re.compile(r"<seqevent\b([^>]*?)/>", re.DOTALL)

EVENT_KNOWN = ("step", "chan", "type", "strtks", "pitch", "lencount", "lentks", "velocity", "cond")
SEQ_DEFAULTS = {
    "notesteplen": "10",
    "notestepcount": "16",
    "notestepcountset": "1",
    "seqstepmode": "1",
    "quantsizeseq": "1",
    "uiseqknobmode": "2",
    "seqslide": "0",
}


class SequenceError(Exception):
    pass


def _int(attrs: dict[str, str], key: str, default: int = 0) -> int:
    try:
        return int(attrs.get(key, default) or default)
    except ValueError:
        return default


@dataclass
class Track:
    index: int
    type: str
    start: int  # offset of the track body in the text
    end: int
    attrs: dict[str, str]
    params_span: tuple[int, int]


def tracks(text: str) -> list[Track]:
    result: list[Track] = []
    for i, m in enumerate(TRACK_RE.finditer(text)):
        body_start = m.start("body")
        p = PARAMS_RE.search(text, body_start, m.end("body"))
        attrs = parse_attrs(p.group()) if p else {}
        span = (p.start(), p.end()) if p else (-1, -1)
        result.append(Track(i, m.group("type"), body_start, m.end("body"), attrs, span))
    return result


def read_event(attrs: dict[str, str]) -> dict:
    step = _int(attrs, "step")
    start = _int(attrs, "strtks", step * TICKS_PER_STEP)
    return {
        "step": step,
        "chan": _int(attrs, "chan"),
        "offset": round((start - step * TICKS_PER_STEP) / OFFSET_UNIT),
        "strtks": start,
        "pitch": _int(attrs, "pitch"),
        "lencount": _int(attrs, "lencount", 1),
        "lentks": _int(attrs, "lentks", TICKS_PER_STEP),
        "velocity": _int(attrs, "velocity") if "velocity" in attrs else None,
        "prob": _int(attrs, "cond", 100) if "cond" in attrs else 100,
        "type": attrs.get("type", "note"),
        "extra": {k: v for k, v in attrs.items() if k not in EVENT_KNOWN},
    }


def from_free_time(event: dict) -> dict:
    """Event of a sequence with Snap off, read in ticks per quarter, to ticks per step of 1/16."""
    q = FREE_STEP_QUARTERS
    start = round(event["strtks"] / q)
    step = max(0, (start + TICKS_PER_STEP // 2) // TICKS_PER_STEP)
    lentks = max(1, round(event["lentks"] / q))
    event.update({
        "step": step,
        "strtks": start,
        "offset": round((start - step * TICKS_PER_STEP) / OFFSET_UNIT),
        "lentks": lentks,
        "lencount": lentks // TICKS_PER_STEP if lentks % TICKS_PER_STEP == 0 else 0,
    })
    return event


def to_free_time(event: dict) -> dict:
    """Event in ticks per step of 1/16 to ticks per quarter for a sequence with Snap off, as the device writes it."""
    q = FREE_STEP_QUARTERS
    start = round(event.get("strtks", event["step"] * TICKS_PER_STEP) * q)
    lentks = event.get("lentks", max(event.get("lencount", 1), 1) * TICKS_PER_STEP)
    return {**event, "strtks": start, "step": start // TICKS_PER_QUARTER, "lencount": 0, "lentks": max(1, round(lentks * q))}


def read_sequence(cell_text: str) -> dict:
    p = PARAMS_RE.search(cell_text)
    attrs = parse_attrs(p.group()) if p else {}
    seq = SEQUENCE_RE.search(cell_text)
    events = [read_event(parse_attrs(e)) for e in EVENT_RE.findall(seq.group())] if seq else []
    if _int(attrs, "seqstepmode", 1) != 1:
        events = [from_free_time(e) for e in events]
    return {
        "slot": _int(attrs, "celldisppos"),
        "name": attrs.get("cellname", ""),
        "steplen": _int(attrs, "notesteplen", 10),
        "stepcount": _int(attrs, "notestepcount", 16),
        "quant": _int(attrs, "quantsizeseq", 1),
        "snap": _int(attrs, "seqstepmode", 1) == 1,
        "automation": "<automation" in cell_text,
        "events": events,
    }


def zones_of(text: str) -> list[dict]:
    """Zones of a multisample track or patch: cell index, file reference, mapping, window and loop points."""
    zones = []
    for index, cell in enumerate(zone_cells(text)):
        a = cell.attrs
        filename = a.get("filename", "")
        if not filename or filename.endswith("\\"):
            continue
        zones.append(
            {
                "cell": index,
                "filename": filename,
                "root": _int(a, "rootnote", 60),
                "key_low": _int(a, "keyrangebottom"),
                "key_high": _int(a, "keyrangetop", 127),
                "vel_low": _int(a, "velrangebottom"),
                # Factory patches store 128 as upper bound of the top layer
                "vel_high": min(_int(a, "velrangetop", 127), 127),
                "vel_root": _int(a, "velroot", 64),
                "start": _int(a, "samstart"),
                "length": _int(a, "samlen"),
                "loop_start": _int(a, "loopstart"),
                "loop_end": _int(a, "loopend"),
            }
        )
    return zones


def pads_of(text: str, track: Track) -> list[dict]:
    """Pads of a one-shot, loop, Shredder or multisample track: position, file reference, window and sound parameters.

    A Shredder track has one pad at position 0 with the slice positions of its WAV. A multisample track has one
    pad at position 0 with its zones.
    """
    if track.type not in PAD_TRACKS:
        return []
    inst_type, kind = PAD_TRACKS[track.type]
    body = text[track.start:track.end]
    if kind == "multisample":
        inst = next((c for c in cells(body) if c.type == inst_type), None)
        params = padparams.read(inst.attrs, kind) if inst else {}
        return [{"slot": 0, "filename": "", "start": 0, "length": 0, "loop_mode": 0, "params": params,
                 "zones": zones_of(body)}]
    all_cells = cells(body)
    pads: list[dict] = []
    for i, cell in enumerate(all_cells):
        if cell.type != inst_type or "celldisppos" not in cell.attrs:
            continue
        nxt = all_cells[i + 1] if i + 1 < len(all_cells) and all_cells[i + 1].type == "samasst" else None
        filename = nxt.attrs.get("filename", "") if nxt else ""
        if not filename or filename.endswith("\\"):
            continue
        pad = {
            "slot": int(cell.attrs["celldisppos"]),
            "filename": filename,
            "start": _int(nxt.attrs, "samstart"),
            "length": _int(nxt.attrs, "samlen"),
            "loop_mode": _int(cell.attrs, "loopmodes"),
            "params": padparams.read(cell.attrs, kind),
        }
        if kind in ("shredder", "slicer"):
            pad["slices"] = slice_positions(body[nxt.start : nxt.end])
        if kind == "loop":
            # Length in ticks the device measured for a loop on Beat # Auto
            pad["cliplength"] = _int(cell.attrs, "cliplength")
        pads.append(pad)
    return pads


def loop_groups_of(text: str, track: Track) -> list[dict] | None:
    """Loop groups of a loop track by lgindex; None when the track has none."""
    groups: dict[int, dict] = {}
    for cell in cells(text[track.start:track.end]):
        if cell.type != "loopgroup":
            continue
        a = cell.attrs
        try:
            index = int(a.get("lgindex", ""))
            group = {"name": a.get("cellname", ""), "mask": int(a.get("lgmask", 0) or 0), "quant": int(a.get("quantsizeseq", 1) or 0)}
        except ValueError:
            continue
        groups.setdefault(index, group)
    if not groups:
        return None
    return [groups.get(i, {"name": "", "mask": 0, "quant": 1}) for i in range(LOOP_GROUPS)]


# Master effects of the mastrack: cell type, attributes read for playback in the browser
FX_CELLS = {
    "delay": ("fxdelay", ("feedback", "filtenable", "cutoffFx", "filtquality", "delaypingpong", "dealybeatsync", "delay", "delaymustime")),
    "reverb": ("fxblkreverb", ("decay", "predelay", "damping")),
}
MIX_KEYS = ("trkgain", "trkpan", "trkmute", "trkfx1send", "trkfx2send")
# Writable values and their ranges. Master FX: encoding measured on the device.
# Mixer: trkgain in thousandths of dB like the pad level, range assumed like the pad level (-96 to +12 dB).
FX_RANGES = {
    "delay": {
        "feedback": (0, 1000), "filtenable": (0, 1), "cutoffFx": (0, 1000), "filtquality": (0, 1000),
        "delaypingpong": (0, 1), "dealybeatsync": (0, 1), "delay": (0, 1000), "delaymustime": (0, 11),
    },
    "reverb": {"decay": (0, 1000), "predelay": (0, 1000), "damping": (0, 1000)},
}
# Project tempo in BPM, the range the device allows
TEMPO_RANGE = (40, 250)
MIX_RANGES = {"trkgain": (-96000, 12000), "trkpan": (-1000, 1000), "trkfx1send": (0, 1000), "trkfx2send": (0, 1000)}


def master_fx(text: str, track: Track) -> dict | None:
    """Delay and reverb settings of the mastrack; None for an effect the file does not hold."""
    found = {c.type: c.attrs for c in cells(text[track.start:track.end])}
    result: dict = {}
    for name, (cell_type, keys) in FX_CELLS.items():
        attrs = found.get(cell_type)
        result[name] = {k: _int(attrs, k) for k in keys if k in attrs} if attrs is not None else None
    return result


def read_project(text: str) -> dict:
    """Tempo, swing, master level, master effects and the instrument tracks with mixer values and sequences."""
    result: dict = {"tempo": 120, "swing": 50, "maingain": 0, "fx": None, "tracks": []}
    for track in tracks(text):
        if track.type == "mastrack":
            result["tempo"] = _int(track.attrs, "globtempo", 120)
            result["swing"] = _int(track.attrs, "swing", 50)
            result["maingain"] = _int(track.attrs, "maingain", 0)
            result["fx"] = master_fx(text, track)
            continue
        body = text[track.start:track.end]
        sequences = sorted((read_sequence(m.group()) for m in NOTESEQ_RE.finditer(body)), key=lambda s: s["slot"])
        samples = sum(
            1
            for c in cells(body)
            if c.type == "samasst" and c.attrs.get("filename") and not c.attrs["filename"].endswith("\\")
        )
        result["tracks"].append(
            {
                "index": track.index,
                "position": _int(track.attrs, "celldisppos", track.index),
                "samples": samples,
                "type": track.type,
                "name": track.attrs.get("cellname", ""),
                "midiinchan": _int(track.attrs, "midiinchan"),
                # Sequence slot selected on the device
                "selected_seq": _int(track.attrs, "selseqpos"),
                "midioutchan": _int(track.attrs, "midioutchan"),
                "mix": {key: _int(track.attrs, key) for key in MIX_KEYS},
                "sequences": sequences,
                "pads": pads_of(text, track),
                "groups": loop_groups_of(text, track) if track.type == "looptrack" else None,
            }
        )
    # The device shows the tracks by their position, not by their order in the file
    result["tracks"].sort(key=lambda t: t["position"])
    return result


# ---------- writing ----------


def _check(value: int, low: int, high: int, what: str) -> int:
    if not isinstance(value, int) or not low <= value <= high:
        raise SequenceError(f"{what} must be between {low} and {high}, got {value}")
    return value


def event_xml(event: dict) -> str:
    """One event. strtks and lentks are written as given; the editor derives them from offset and length."""
    step = _check(event["step"], 0, MAX_STEPS - 1, "step")
    chan = _check(event.get("chan", 0), 0, 127, "pad")
    start = _check(event.get("strtks", step * TICKS_PER_STEP), 0, MAX_STEPS * TICKS_PER_STEP, "start")
    lencount = _check(event.get("lencount", 1), 0, MAX_STEPS, "length")
    lentks = _check(event.get("lentks", max(lencount, 1) * TICKS_PER_STEP), 1, 64 * MAX_STEPS * TICKS_PER_STEP, "length in ticks")
    parts = [f'step="{step}"']
    if chan:
        parts.append(f'chan="{chan}"')
    parts += [
        f'type="{event.get("type", "note")}"',
        f'strtks="{start}"',
        f'pitch="{_check(event.get("pitch", 0), 0, 127, "pitch")}"',
        f'lencount="{lencount}"',
        f'lentks="{lentks}"',
    ]
    if event.get("velocity") is not None:
        parts.append(f'velocity="{_check(event["velocity"], 1, 127, "velocity")}"')
    prob = _check(event.get("prob", 100), 1, 100, "probability")
    if prob < 100:
        parts.append(f'cond="{prob}"')
    for key, value in (event.get("extra") or {}).items():
        if re.fullmatch(r"\w+", key) and key not in EVENT_KNOWN:
            parts.append(f'{key}="{value}"')
    return "<seqevent " + " ".join(parts) + "/>"


def sequence_xml(events: list[dict], indent: str, newline: str) -> str:
    if not events:
        return "<sequence/>"
    lines = ["<sequence>"]
    lines += [f"{indent}    {event_xml(e)}" for e in events]
    lines.append(f"{indent}</sequence>")
    return newline.join(lines)


def seq_values(seq: dict) -> dict[str, object]:
    return {
        "cellname": str(seq.get("name", "")),
        "notesteplen": _check(seq["steplen"], 0, len(STEP_LENGTHS) - 1, "step length"),
        "notestepcount": _check(seq["stepcount"], 0, MAX_STEPS, "step count"),
        "quantsizeseq": _check(seq["quant"], 0, len(QUANT_SIZES) - 1, "quant size"),
        "seqstepmode": 1 if seq.get("snap", True) else 0,
    }


def write_sequence(body: str, seq: dict, newline: str) -> str:
    """Replace or add the noteseq cell for seq["slot"] in a track body."""
    slot = _check(seq["slot"], 0, 7, "sequence slot")
    values = seq_values(seq)
    if not values["seqstepmode"]:
        seq = {**seq, "events": [to_free_time(e) for e in seq["events"]]}
    existing = [m for m in NOTESEQ_RE.finditer(body)]
    for m in existing:
        p = PARAMS_RE.search(m.group())
        if p and _int(parse_attrs(p.group()), "celldisppos") == slot:
            cell = m.group()
            indent = m.group("indent")
            cell = cell[: p.start()] + set_attrs(p.group(), values) + cell[p.end():]
            seq_match = SEQUENCE_RE.search(cell)
            new_seq = sequence_xml(seq["events"], indent + "    ", newline)
            if seq_match:
                cell = cell[: seq_match.start()] + new_seq + cell[seq_match.end():]
            else:
                p2 = PARAMS_RE.search(cell)
                cell = cell[: p2.end()] + newline + indent + "    " + new_seq + cell[p2.end():]
            return body[: m.start()] + cell + body[m.end():]
    # New cell after the last noteseq cell, or after the track params
    if existing:
        indent = existing[-1].group("indent")
        insert_at = existing[-1].end()
    else:
        p = PARAMS_RE.search(body)
        if p is None:
            raise SequenceError("track without params")
        line_start = body.rfind("\n", 0, p.start()) + 1
        indent = body[line_start:p.start()]
        insert_at = p.end()
    attrs = {"cellname": values["cellname"] or f"Seq {slot + 1}", **SEQ_DEFAULTS, "celldisppos": slot}
    attrs.update({k: v for k, v in values.items() if k != "cellname"})
    order = ["cellname", "notesteplen", "notestepcount", "notestepcountset", "seqstepmode", "celldisppos",
             "quantsizeseq", "uiseqknobmode", "seqslide"]
    params = "<params " + " ".join(f'{k}="{attrs[k]}"' for k in order) + "/>"
    cell = newline.join(
        [
            f'{indent}<cell type="noteseq">',
            f"{indent}    {params}",
            f"{indent}    {sequence_xml(seq['events'], indent + '    ', newline)}",
            f"{indent}</cell>",
        ]
    )
    return body[:insert_at] + newline + cell + body[insert_at:]


@dataclass
class TrackChange:
    index: int
    midiinchan: int | None = None
    midioutchan: int | None = None
    sequences: list[dict] = field(default_factory=list)
    # celldisppos to (instrument values, samasst values), as patchedit.edit_oneshot takes them
    pad_updates: dict[int, tuple[dict, dict]] = field(default_factory=dict)
    # Loop tracks: values of the loop groups by lgindex (cellname, lgmask, quantsizeseq); None leaves them
    groups: list[dict] | None = None
    # Mixer values of the track (MIX_RANGES); None leaves them
    mix: dict[str, int] | None = None
    # Multisample tracks: (saminst values, zone cell index to new values, new zone cells), as
    # patchedit.edit_multisample takes them; None leaves the zones
    zones: tuple[dict, dict[int, dict], list[dict]] | None = None


def _checked_values(values: dict, ranges: dict[str, tuple[int, int]], what: str) -> dict[str, int]:
    result = {}
    for key, value in values.items():
        if key not in ranges:
            raise SequenceError(f"{what}: unknown value {key}")
        low, high = ranges[key]
        result[key] = _check(value, low, high, f"{what} {key}")
    return result


def apply_master_fx(text: str, fx: dict) -> str:
    """Set delay and reverb values in the existing fxdelay and fxblkreverb cells of the mastrack."""
    master = next((t for t in tracks(text) if t.type == "mastrack"), None)
    if master is None:
        raise SequenceError("project without master track")
    body = text[master.start:master.end]
    # From the last cell to the first, so earlier offsets stay valid
    targets = []
    for name, values in fx.items():
        if name not in FX_CELLS:
            raise SequenceError(f"unknown effect {name}")
        checked = _checked_values(values or {}, FX_RANGES[name], name)
        cell = next((c for c in cells(body) if c.type == FX_CELLS[name][0]), None)
        if cell is None or cell.params_start < 0:
            raise SequenceError(f"the project has no {FX_CELLS[name][0]} cell")
        targets.append((cell, checked))
    for cell, checked in sorted(targets, key=lambda t: t[0].params_start, reverse=True):
        params = body[cell.params_start:cell.params_end]
        body = body[: cell.params_start] + set_attrs(params, checked) + body[cell.params_end:]
    return text[: master.start] + body + text[master.end:]


def apply_tempo(text: str, tempo: int) -> str:
    """Set globtempo in the params of the mastrack."""
    master = next((t for t in tracks(text) if t.type == "mastrack"), None)
    if master is None:
        raise SequenceError("project without master track")
    value = _check(tempo, *TEMPO_RANGE, "tempo")
    body = text[master.start:master.end]
    p = PARAMS_RE.search(body)
    if p is None:
        raise SequenceError("master track without params")
    body = body[: p.start()] + set_attrs(p.group(), {"globtempo": value}) + body[p.end():]
    return text[: master.start] + body + text[master.end:]


def apply_changes(text: str, changes: list[TrackChange], fx: dict | None = None, tempo: int | None = None) -> str:
    newline = "\r\n" if "\r\n" in text else "\n"
    by_index = {t.index: t for t in tracks(text)}
    # From the last track to the first, so earlier offsets stay valid
    for change in sorted(changes, key=lambda c: c.index, reverse=True):
        track = by_index.get(change.index)
        if track is None or track.type == "mastrack":
            raise SequenceError(f"no instrument track {change.index}")
        body = text[track.start:track.end]
        for seq in change.sequences:
            body = write_sequence(body, seq, newline)
        if change.zones is not None:
            if track.type != "multisamtrack":
                raise SequenceError(f"track {change.index} is not a multisample track")
            body, errors = edit_multisample(body, *change.zones)
            if errors:
                raise SequenceError("; ".join(errors))
            if newline == "\r\n":
                body = re.sub(r"(?<!\r)\n", "\r\n", body)
        if change.pad_updates or change.groups is not None:
            if track.type not in PAD_TRACKS:
                raise SequenceError(f"track {change.index} has no pads blackbook edits: " + ", ".join(sorted(PAD_TRACKS)) + " only")
            if change.groups is not None and track.type != "looptrack":
                raise SequenceError(f"track {change.index} is not a loop track")
            errors: list[str] = []
            if change.pad_updates:
                body, errors = edit_oneshot(body, change.pad_updates, PAD_TRACKS[track.type][0])
            if change.groups is not None and not errors:
                body, errors = edit_loop_groups(body, change.groups)
            if errors:
                raise SequenceError("; ".join(errors))
            if newline == "\r\n":
                # New cells are built with \n; the file uses \r\n
                body = re.sub(r"(?<!\r)\n", "\r\n", body)
        values: dict[str, object] = {}
        if change.midiinchan is not None:
            values["midiinchan"] = _check(change.midiinchan, 0, 16, "MIDI in channel")
        if change.midioutchan is not None:
            values["midioutchan"] = _check(change.midioutchan, 0, 16, "MIDI out channel")
        if change.mix:
            values.update(_checked_values(change.mix, MIX_RANGES, "mixer"))
        if values:
            p = PARAMS_RE.search(body)
            if p is None:
                raise SequenceError("track without params")
            body = body[: p.start()] + set_attrs(p.group(), values) + body[p.end():]
        text = text[: track.start] + body + text[track.end:]
    if fx:
        text = apply_master_fx(text, fx)
    if tempo is not None:
        text = apply_tempo(text, tempo)
    return text


# ---------- loading a patch into a track, as Change Patch on the device ----------

SEQUENCE_CELLS = ("noteseq", "loopgroup")
# Track attributes that belong to the project slot, not to the sound: position, routing, MIDI, recording, UI state
KEEP_TRACK_ATTRS = (
    "celldisppos", "selseqpos", "seqplayenable", "trkmute", "trksolo", "outputbus", "padrowoffset",
    "midiinport", "midiinchan", "midioutport", "midioutchan", "cc1inport", "cc1inchan", "cc2inport", "cc2ininchan",
    "padrec", "recactive", "recinput", "recgain", "recautoplay", "recpresetlen", "recquant", "recmonmode",
    "recusethres", "recthresh", "trkinput", "uiSequencerType",
    "duckattack", "duckhold", "duckrelease", "duckdepth", "ducktrig", "duckclkdiv", "ducktrkin", "duckthresh",
    "duckmidinote", "duckmidich", "duckextin", "duckbypass", "duckpadtrk", "duckpad",
)
CELL_BLOCK_RE = re.compile(r'(?P<indent>[ \t]*)<cell type="(?P<type>\w+)">.*?</cell>', re.DOTALL)


def _cell_blocks(body: str) -> list[tuple[str, str, str]]:
    """Top level cells of a track body as (type, indent, text without the leading indent)."""
    return [(m.group("type"), m.group("indent"), m.group()[len(m.group("indent")):]) for m in CELL_BLOCK_RE.finditer(body)]


def _reindent(block: str, old: str, new: str, newline: str) -> str:
    lines = block.replace("\r\n", "\n").split("\n")
    out = [lines[0]]
    for line in lines[1:]:
        out.append(new + line[len(old):] if line.startswith(old) else line)
    return newline.join(out)


@dataclass
class PatchLoad:
    text: str
    old_type: str
    new_type: str
    sequences_kept: bool
    samples: int


def unload_track(project_text: str, index: int) -> str:
    """Remove an instrument track from the project; its slot is empty afterwards, as in projects with fewer tracks."""
    for i, m in enumerate(TRACK_RE.finditer(project_text)):
        if i != index:
            continue
        if m.group("type") == "mastrack":
            raise SequenceError("the master track cannot be removed")
        start = project_text.rfind("\n", 0, m.start()) + 1
        if project_text[start:m.start()].strip():
            start = m.start()
        end = m.end()
        if project_text[end:end + 2] == "\r\n":
            end += 2
        elif project_text[end:end + 1] == "\n":
            end += 1
        return project_text[:start] + project_text[end:]
    raise SequenceError("no such track")


def load_patch(project_text: str, index: int | None, position: int, patch_text: str, reference) -> PatchLoad:
    """Put the instrument of a patch into the track with the given index, or a new track at position.

    reference(filename) turns a sample reference of the patch into one for the project. The project keeps
    the slot settings of the track (KEEP_TRACK_ATTRS) and, for the same track type, its sequences.
    """
    newline = "\r\n" if "\r\n" in project_text else "\n"
    patch_track = TRACK_RE.search(patch_text)
    if patch_track is None:
        raise SequenceError("the patch has no track")
    new_type = patch_track.group("type")
    patch_body = patch_track.group("body")
    patch_params = PARAMS_RE.search(patch_body)
    if patch_params is None:
        raise SequenceError("the patch has no track settings")
    tracks_ = tracks(project_text)
    old = next((t for t in tracks_ if t.index == index), None) if index is not None else None
    if index is not None and (old is None or old.type == "mastrack"):
        raise SequenceError(f"no instrument track {index}")
    if old is None and any(_int(t.attrs, "celldisppos", -1) == position for t in tracks_ if t.type != "mastrack"):
        raise SequenceError(f"track position {position + 1} is not empty")

    # Indentation of the project: track line and cells
    master = next((t for t in tracks_ if t.type == "mastrack"), None)
    ref_track = old or master or (tracks_[0] if tracks_ else None)
    if ref_track is None:
        raise SequenceError("the project has no tracks")
    line_start = project_text.rfind("\n", 0, ref_track.start - 1) + 1
    track_indent = re.match(r"[ \t]*", project_text[line_start:]).group()
    body_cells = _cell_blocks(project_text[ref_track.start:ref_track.end])
    cell_indent = body_cells[0][1] if body_cells else track_indent + "    "

    # Track settings: the patch's sound, the slot's routing
    params = patch_params.group()
    keep: dict[str, object] = {}
    if old is not None:
        keep = {k: v for k, v in old.attrs.items() if k in KEEP_TRACK_ATTRS}
    else:
        keep = {"celldisppos": position, "midiinchan": position + 1, "midioutchan": 0}
    params = set_attrs(params, keep)

    patch_cells = _cell_blocks(patch_body)
    patch_indent = patch_cells[0][1] if patch_cells else cell_indent
    samples = 0
    instrument: list[str] = []
    for ctype, _indent, block in patch_cells:
        if ctype in SEQUENCE_CELLS:
            continue

        def fix(m: re.Match[str]) -> str:
            nonlocal samples
            attrs = parse_attrs(m.group())
            filename = attrs.get("filename", "")
            if not filename or filename.endswith("\\"):
                return m.group()
            samples += 1
            return set_attrs(m.group(), {"filename": reference(filename)})

        block = PARAMS_RE.sub(fix, block) if ctype == "samasst" else block
        instrument.append(cell_indent + _reindent(block, patch_indent, cell_indent, newline))

    same_type = old is not None and old.type == new_type
    if same_type:
        sequences = [indent + block for ctype, indent, block in _cell_blocks(project_text[old.start:old.end]) if ctype in SEQUENCE_CELLS]
        sequences = [s.replace("\r\n", "\n").replace("\n", newline) for s in sequences]
    else:
        sequences = [cell_indent + _reindent(block, patch_indent, cell_indent, newline) for ctype, _i, block in patch_cells if ctype in SEQUENCE_CELLS]

    lines = [f"{cell_indent}{params}", *sequences, *instrument]
    body = newline + newline.join(lines) + newline + track_indent
    if old is not None:
        # The opening tag carries the type; replace from the tag to the end of the body
        tag_start = project_text.rfind("<track", 0, old.start)
        new_text = project_text[:tag_start] + f'<track type="{new_type}">' + body + project_text[old.end:]
    else:
        insert_at = project_text.rfind("<track", 0, master.start) if master else project_text.rfind("</session>")
        if insert_at < 0:
            raise SequenceError("the project has no session to add a track to")
        insert_line = project_text.rfind("\n", 0, insert_at) + 1
        if project_text[insert_line:insert_at].strip():
            # No line of its own (a file on one line): insert right before the tag
            block = f'<track type="{new_type}">{body}</track>'
            new_text = project_text[:insert_at] + block + project_text[insert_at:]
        else:
            block = f'{track_indent}<track type="{new_type}">{body}</track>{newline}'
            new_text = project_text[:insert_line] + block + project_text[insert_line:]
    return PatchLoad(new_text, old.type if old else "", new_type, same_type, samples)


PATCH_TRACK_INDENT = "        "


def track_as_patch(project_text: str, index: int, name: str, reference) -> str:
    """patch.xml for a project track, as Save Patch on the device writes it.

    The track element is taken over as it is, with sequences; reference(filename) gives the name of each
    sample in the patch folder ("" for empty pads), the track is named after the patch. Empty pads of one-shot
    and loop tracks get no cells, as the device saves a patch. UTF-8 with LF; the caller adds the BOM.
    """
    track = next((t for t in tracks(project_text) if t.index == index), None)
    if track is None or track.type == "mastrack":
        raise SequenceError(f"no instrument track {index}")
    tag_start = project_text.rfind("<track", 0, track.start)
    end = project_text.find("</track>", track.end) + len("</track>")
    line_start = project_text.rfind("\n", 0, tag_start) + 1
    indent = project_text[line_start:tag_start]
    if indent.strip():
        indent = ""
    block = _reindent(project_text[tag_start:end], indent, PATCH_TRACK_INDENT, "\n")

    def fix(m: re.Match[str]) -> str:
        attrs = parse_attrs(m.group())
        if "filename" not in attrs:
            return m.group()
        return set_attrs(m.group(), {"filename": reference(attrs["filename"])})

    block = PARAMS_RE.sub(fix, block)
    first = PARAMS_RE.search(block)
    if first is not None:
        block = block[: first.start()] + set_attrs(first.group(), {"cellname": name}) + block[first.end() :]
    text = (
        '<?xml version="1.0" encoding="UTF-8"?>\n<document>\n    <session version="2">\n'
        f"{PATCH_TRACK_INDENT}{block}\n    </session>\n</document>\n"
    )
    return drop_empty_pads(text)[0]
