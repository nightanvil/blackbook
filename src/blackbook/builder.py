"""Patch builder: turns a patch specification into a change plan and applies it."""

from __future__ import annotations

import logging
import os
import shutil
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import padparams, patchedit, templates
from .backup import Backup
from .card import Card
from .cardpath import join_reference, validate_name
from .mapping import Zone
from .patchindex import PatchIndex
from .wav import WavError, WavInfo, read_audio, read_info, resample, to_stereo, write_pcm24

log = logging.getLogger("blackbook.builder")

# Called with a step text, files done and files in total while a patch is written
Progress = Callable[[str, int, int], None]

PREVIEW_RATE = 48000
PREVIEW_GAP = 0.05
SUPPORTED_RATES = {44100, 48000}
SUPPORTED_BITS = {16, 24}


@dataclass
class Pad:
    # None keeps the pad of the base patch untouched (for example when its file is missing)
    source: Path | None
    gain: float = 0.0
    pitch: float = 0.0
    pan: int = 0
    choke_group: int = 0
    reverse: bool = False
    loop_mode: int = 0
    # Further saminst attributes as XML values, see padparams; they override the fields above
    params: dict[str, int] = field(default_factory=dict)
    # Playback window in frames; None keeps the window of the base patch or plays the whole file
    start: int | None = None
    length: int | None = None
    # Shredder: slice positions in frames; None keeps the slices of the base patch
    slices: list[int] | None = None


@dataclass
class OneShotSpec:
    name: str
    tags: list[str]
    pads: dict[int, Pad]
    track_gain: float = 0.0


@dataclass
class LoopGroup:
    name: str = ""
    # Bit n is the pad with celldisppos n
    mask: int = 0
    # Launch quantization of the group, index as quantsizeseq of a sequence (1 = 1 bar)
    quant: int = 1


@dataclass
class LoopSpec:
    name: str
    tags: list[str]
    pads: dict[int, Pad]
    # None seeds the groups as the device does: group n plays the pad with celldisppos n (top row)
    groups: list[LoopGroup] | None = None
    track_gain: float = 0.0


@dataclass
class ShredderSpec:
    name: str
    tags: list[str]
    # The one WAV of the track with the granslicer values in params; None when the patch has no sample yet
    pad: Pad | None
    track_gain: float = 0.0
    # A Slicer: the same track without grains, a slicer cell instead of the granslicer cell
    slicer: bool = False


@dataclass
class MultisampleZone:
    # None: the file is missing; the zone cell of the base patch keeps its sample and window
    source: Path | None
    zone: Zone
    # Playback window and loop points in frames of the file; None keeps the values of the base patch or plays
    # and loops the whole file
    start: int | None = None
    length: int | None = None
    loop_start: int | None = None
    loop_end: int | None = None
    # Index of the zone cell in the base patch (patchedit.zone_cells); None for a new zone
    cell: int | None = None


@dataclass
class MultisampleSpec:
    name: str
    tags: list[str]
    zones: list[MultisampleZone]
    track_gain: float = 0.0
    gain: float = 0.0
    # saminst values of the instrument (padparams, kind multisample); gain above is used when gaindb is missing
    params: dict[str, int] = field(default_factory=dict)


@dataclass
class Base:
    """Existing patch used as starting point. mode 'edit' changes it in place, 'copy' saves a new patch."""

    patch_dir: Path
    mode: str
    text: str
    has_bom: bool

    @classmethod
    def load(cls, patch_dir: Path, mode: str) -> Base:
        raw = (patch_dir / "patch.xml").read_bytes().decode("utf-8")
        has_bom = raw.startswith("﻿")
        return cls(patch_dir, mode, raw[1:] if has_bom else raw, has_bom)


@dataclass
class FileCopy:
    source: Path
    target_name: str
    info: str


@dataclass
class Plan:
    patch_type: str
    mode: str
    target_dir: Path
    target_ref: str
    xml: str
    xml_bom: bool
    copies: list[FileCopy]
    tags: list[str]
    # Parts of preview.wav as (file, info, seconds, first frame); None leaves the preview of the patch as it is
    preview_parts: list[tuple[Path, WavInfo | None, float, int]] | None
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    _preview: np.ndarray | None = field(default=None, repr=False)

    @property
    def ok(self) -> bool:
        return not self.errors

    @property
    def preview_seconds(self) -> float:
        """Length of preview.wav without reading any audio."""
        if self.preview_parts is None:
            return 0.0
        total = 0.0
        for path, info, seconds, first in self.preview_parts:
            try:
                info = info or read_info(path)
                total += min(max(0.0, info.duration - first / info.sample_rate), seconds) + PREVIEW_GAP
            except (WavError, OSError):
                continue
        return round(total, 2)

    @property
    def preview(self) -> np.ndarray | None:
        """preview.wav audio, rendered on first use; reading only the start of each file."""
        if self.preview_parts is None:
            return None
        if self._preview is None:
            self._preview = build_preview([infos_audio(p, i, s, f) for p, i, s, f in self.preview_parts])
        return self._preview


def pad_number(slot: int) -> int:
    """Pad number as shown on the device: pad 1 is top left (celldisppos 0), pad 16 bottom right (celldisppos 15)."""
    return slot + 1


def milli(value: float) -> int:
    """Device values for gain and pitch are stored in thousandths (dB, semitones)."""
    return round(value * 1000)


def check_wav(path: Path, label: str, errors: list[str], warnings: list[str]) -> WavInfo | None:
    if not path.is_file():
        errors.append(f"{label}: file not found ({path})")
        return None
    try:
        info = read_info(path)
    except (WavError, OSError) as exc:
        errors.append(f"{label}: {exc}")
        return None
    if info.is_float:
        warnings.append(f"{label}: 32 bit float is not used in factory content, support is unverified")
    elif info.bits not in SUPPORTED_BITS:
        warnings.append(f"{label}: {info.bits} bit is not used in factory content, support is unverified")
    if info.sample_rate not in SUPPORTED_RATES:
        warnings.append(f"{label}: {info.sample_rate} Hz is not used in factory content, support is unverified")
    if info.channels not in (1, 2):
        errors.append(f"{label}: {info.channels} channels are not supported")
    if info.frames == 0:
        errors.append(f"{label}: file contains no audio")
    return info


def assign_names(sources: list[Path], base_dir: Path | None = None) -> dict[Path, str]:
    """Assign a unique target file name to every distinct source file.

    Files inside base_dir keep their name, all other names avoid the files of base_dir.
    """
    names: dict[Path, str] = {}
    used: set[str] = {"preview.wav"}
    if base_dir is not None:
        used |= {p.name.casefold() for p in base_dir.iterdir()}
        for source in sources:
            if source.parent == base_dir:
                names[source] = source.name
    for source in sources:
        if source in names:
            continue
        stem, suffix = source.stem, source.suffix or ".wav"
        candidate = stem + suffix
        n = 2
        while candidate.casefold() in used:
            candidate = f"{stem}_{n}{suffix}"
            n += 1
        used.add(candidate.casefold())
        names[source] = candidate
    return names


def target_for(card: Card, type_dir: str, name: str, errors: list[str], warnings: list[str]) -> tuple[Path, str]:
    name_errors, name_warnings = validate_name(name)
    errors += name_errors
    warnings += name_warnings
    target = card.root / "UserPatches" / type_dir / name
    if name and target.exists():
        errors.append(f"patch already exists: UserPatches/{type_dir}/{name}")
    else:
        parent = card.root / "UserPatches" / type_dir
        if parent.is_dir() and any(p.name.casefold() == name.casefold() for p in parent.iterdir()):
            errors.append(f"patch already exists with different case: UserPatches/{type_dir}/{name}")
    return target, join_reference("UserPatches", type_dir, name)


def resolve_target(card: Card, type_dir: str, spec_name: str, base: Base | None, errors, warnings):
    if base is not None and base.mode == "edit":
        user_root = card.root / "UserPatches"
        if not base.patch_dir.is_relative_to(user_root):
            errors.append("only user patches can be edited in place, use the patch as template instead")
        return base.patch_dir, join_reference(*base.patch_dir.relative_to(card.root).parts)
    return target_for(card, type_dir, spec_name, errors, warnings)


def copies_for(names: dict[Path, str], infos: dict[Path, WavInfo], base: Base | None) -> list[FileCopy]:
    """Files to copy into the target folder. Editing in place only copies files from outside."""
    result = []
    for src, name in names.items():
        if base is not None and base.mode == "edit" and src.parent == base.patch_dir:
            continue
        result.append(FileCopy(src, name, infos[src].describe() if src in infos else ""))
    return result


PAD_KINDS = {
    # kind: (patch folder, instrument cell type)
    "oneshot": ("OneShots", "saminst"),
    "loop": ("Loops", "loopinst"),
    "shredder": ("Shredder", "granslicer"),
    "slicer": ("Slicer", "slicer"),
}
# MIDI notes 36 to 127 reach the first 92 slices of a Shredder track
MIDI_SLICES = 92

LOOP_GROUP_NAME_MAX = 64
SEQ_QUANT_SIZES = 13


def plan_oneshot(card: Card, spec: OneShotSpec, base: Base | None = None) -> Plan:
    return plan_pads(card, "oneshot", spec, base)


def plan_loop(card: Card, spec: LoopSpec, base: Base | None = None) -> Plan:
    return plan_pads(card, "loop", spec, base)


def loop_inst_values(params: dict[str, int], same_file: bool) -> dict:
    """loopinst values of a pad; cliplength follows Beat #, with Auto the device measures a new file itself."""
    values: dict = dict(params)
    beats = values.get("beatcount")
    if beats:
        values["cliplength"] = beats * templates.TICKS_PER_BEAT
    elif beats == 0 and not same_file:
        values["cliplength"] = None
    return values


def default_loop_groups(pads: dict[int, Pad]) -> list[LoopGroup]:
    """Groups as the device seeds them: group n plays the loop on the top-row pad with celldisppos n."""
    groups = []
    for slot in range(templates.LOOP_GROUPS):
        pad = pads.get(slot)
        if pad is not None and pad.source is not None:
            groups.append(LoopGroup(pad.source.stem, 1 << slot))
        else:
            groups.append(LoopGroup())
    return groups


def check_loop_groups(groups: list[LoopGroup], pads: dict[int, Pad], errors: list[str], warnings: list[str]) -> None:
    if len(groups) > templates.LOOP_GROUPS:
        errors.append(f"a loop track holds at most {templates.LOOP_GROUPS} loop groups")
    for index, group in enumerate(groups[: templates.LOOP_GROUPS]):
        label = f"loop group {index + 1}"
        if not 0 <= group.mask <= 0xFFFF:
            errors.append(f"{label}: invalid pad selection")
            continue
        if not 0 <= group.quant < SEQ_QUANT_SIZES:
            errors.append(f"{label}: invalid quant size {group.quant}")
        if len(group.name) > LOOP_GROUP_NAME_MAX:
            errors.append(f"{label}: name longer than {LOOP_GROUP_NAME_MAX} characters")
        empty = [s for s in range(16) if group.mask >> s & 1 and s not in pads]
        if empty:
            warnings.append(
                f"{label} contains empty pads: " + ", ".join(str(pad_number(s)) for s in sorted(empty, key=pad_number))
            )


def plan_pads(card: Card, kind: str, spec: OneShotSpec | LoopSpec, base: Base | None = None) -> Plan:
    type_dir, inst_type = PAD_KINDS[kind]
    is_loop = kind == "loop"
    errors: list[str] = []
    warnings: list[str] = []
    target, ref = resolve_target(card, type_dir, spec.name, base, errors, warnings)
    mode = base.mode if base else "new"

    if base is not None and is_loop and 'type="looptrack"' not in base.text:
        errors.append("the base patch is not a loop patch")

    active = {slot: pad for slot, pad in spec.pads.items() if pad.source is not None}
    if not spec.pads:
        errors.append("no pad has a sample")

    infos: dict[Path, WavInfo] = {}
    for slot, pad in sorted(active.items()):
        if not 0 <= slot <= 15:
            errors.append(f"invalid pad {slot}")
            continue
        label = f"pad {pad_number(slot)}"
        errors += padparams.validate(pad.params, label, kind)
        info = check_wav(pad.source, label, errors, warnings)
        if info:
            infos[pad.source] = info
            if pad.start is not None or pad.length is not None:
                start = pad.start or 0
                length = info.frames - start if pad.length is None else pad.length
                if start < 0 or length < 0 or start + length > info.frames:
                    errors.append(f"{label}: start {start} and length {length} exceed the {info.frames} frames of the file")
            if is_loop and pad.params.get("synctype") == 0 and not info.cues:
                warnings.append(f"{label}: Sync Slice needs slice markers in the WAV, this file has none")

    groups: list[LoopGroup] | None = None
    if is_loop:
        groups = spec.groups
        if groups is None and base is None:
            groups = default_loop_groups(spec.pads)
        if groups is not None:
            check_loop_groups(groups, spec.pads, errors, warnings)

    names = assign_names([pad.source for _, pad in sorted(active.items())], base.patch_dir if base else None)

    def inst_values(pad: Pad, same_file: bool) -> dict:
        if not is_loop:
            return {
                "gaindb": milli(pad.gain),
                "pitch": milli(pad.pitch),
                "panpos": pad.pan,
                "chokegrp": pad.choke_group,
                "reverse": int(pad.reverse),
                "loopmodes": pad.loop_mode,
                **pad.params,
            }
        return loop_inst_values(pad.params, same_file)

    def window(pad: Pad) -> dict:
        if pad.start is None and pad.length is None:
            return {}
        frames = infos[pad.source].frames if pad.source in infos else 0
        start = pad.start or 0
        return {"samstart": start, "samlen": frames - start if pad.length is None else pad.length}

    def new_sample(pad: Pad) -> dict:
        frames = infos[pad.source].frames if pad.source in infos else 0
        return {
            "filename": names[pad.source],
            "samstart": 0,
            "samlen": frames,
            "loopstart": 0,
            "loopend": frames,
        } | window(pad)

    def group_values(group: LoopGroup) -> dict:
        return {"cellname": group.name, "lgmask": group.mask, "quantsizeseq": group.quant}

    samples_changed = base is None
    if base is None:
        pads_xml = {slot: (inst_values(pad, False), new_sample(pad)) for slot, pad in active.items()}
        track = {"cellname": spec.name, "trkgain": milli(spec.track_gain)}
        if is_loop:
            group_xml = [group_values(g) | {"lgindex": i} for i, g in enumerate(groups[: templates.LOOP_GROUPS])]
            xml = templates.loop_patch(track, pads_xml, group_xml)
        else:
            xml = templates.oneshot_patch(track, pads_xml)
        xml_bom = True
    else:
        existing = {
            int(c.attrs["celldisppos"]): (
                cells_[i + 1].attrs.get("filename", "")
                if i + 1 < len(cells_) and cells_[i + 1].type == "samasst"
                else ""
            )
            for cells_ in [patchedit.cells(base.text)]
            for i, c in enumerate(cells_)
            if c.type == inst_type and "celldisppos" in c.attrs
        }
        updates: dict[int, tuple[dict, dict]] = {}
        for slot, pad in active.items():
            same_file = (
                pad.source.parent == base.patch_dir and existing.get(slot, "").casefold() == pad.source.name.casefold()
            )
            sample = window(pad) if same_file else new_sample(pad)
            samples_changed |= bool(sample)
            updates[slot] = (inst_values(pad, same_file), sample)
        # Pads no longer in the builder lose their cells, also cells of pads that were empty already
        for slot, filename in existing.items():
            if slot not in spec.pads:
                updates[slot] = ({}, {"filename": ""})
                samples_changed |= bool(filename) and not filename.endswith("\\")
        xml, edit_errors = patchedit.edit_oneshot(base.text, updates, inst_type, drop_empty=True)
        errors += edit_errors
        if groups is not None:
            xml, group_errors = patchedit.edit_loop_groups(
                xml, [group_values(g) for g in groups[: templates.LOOP_GROUPS]]
            )
            errors += group_errors
        if mode == "copy":
            xml = patchedit.set_track_params(xml, {"cellname": spec.name})
        xml_bom = base.has_bom
        kept = [slot for slot, pad in spec.pads.items() if pad.source is None]
        if kept and mode == "copy":
            warnings.append(
                "pads with missing files are copied as references without file: "
                + ", ".join(str(pad_number(s)) for s in sorted(kept, key=pad_number))
            )

    copies = copies_for(names, infos, base)

    preview = None
    if not errors and samples_changed and active:
        ordered = sorted(active.items(), key=lambda item: pad_number(item[0]))
        if is_loop:
            # Two seconds of each of the first four loops in pad order
            preview = [(pad.source, infos[pad.source], 2.0, 0) for _, pad in ordered[:4]]
        else:
            preview = [(pad.source, infos[pad.source], 0.5, 0) for _, pad in sorted(active.items())]

    return Plan(type_dir, mode, target, ref, xml, xml_bom, copies, spec.tags, preview, errors, warnings)


def check_slices(slices: list[int], frames: int | None, errors: list[str], warnings: list[str]) -> list[int]:
    """Slice positions sorted and without duplicates; an empty list is one slice over the whole file."""
    ordered = sorted(set(slices)) or [0]
    if len(ordered) > templates.MAX_SLICES:
        errors.append(f"{len(ordered)} slices, a Shredder track holds at most {templates.MAX_SLICES}")
    elif len(ordered) > MIDI_SLICES:
        warnings.append(
            f"{len(ordered)} slices: MIDI notes reach only the first {MIDI_SLICES}, the rest play from the grid only"
        )
    outside = [pos for pos in ordered if pos < 0 or (frames is not None and pos >= frames)]
    if outside:
        errors.append(f"slice positions outside the file: {', '.join(str(p) for p in outside[:5])}")
    return ordered


def plan_shredder(card: Card, spec: ShredderSpec, base: Base | None = None) -> Plan:
    """A Shredder track: one granslicer cell with the sound and grain settings, one WAV with its slices.
    A Slicer track (spec.slicer) is the same with a slicer cell and without grains."""
    errors: list[str] = []
    warnings: list[str] = []
    label, kind, cell_type, track_type = (
        ("Slicer", "slicer", "slicer", "slicertrack") if spec.slicer
        else ("Shredder", "shredder", "granslicer", "granslicertrack")
    )
    target, ref = resolve_target(card, label, spec.name, base, errors, warnings)
    mode = base.mode if base else "new"
    if base is not None and f'type="{track_type}"' not in base.text:
        errors.append(f"the base patch is not a {label} patch")

    pad = spec.pad
    if pad is None or (pad.source is None and base is None):
        errors.append(f"the {label} has no sample")
    info: WavInfo | None = None
    if pad is not None:
        errors += padparams.validate(pad.params, label, kind)
        if pad.source is not None:
            info = check_wav(pad.source, label, errors, warnings)
    slices = None
    if pad is not None and pad.slices is not None and (pad.source is not None or base is None):
        slices = check_slices(pad.slices, info.frames if info else None, errors, warnings)

    active = pad is not None and pad.source is not None
    names = assign_names([pad.source] if active else [], base.patch_dir if base else None)
    infos = {pad.source: info} if active and info else {}

    def new_sample() -> dict:
        frames = info.frames if info else 0
        return {"filename": names[pad.source], "samstart": 0, "samlen": frames, "loopstart": 0, "loopend": frames}

    samples_changed = base is None
    if base is None:
        inst = dict(pad.params) if pad is not None else {}
        asset = new_sample() if active else {}
        track = {"cellname": spec.name, "trkgain": milli(spec.track_gain)}
        xml = templates.shredder_patch(track, inst, asset, slices or [0], slicer=spec.slicer)
        xml_bom = True
    else:
        all_cells = patchedit.cells(base.text)
        existing = ""
        for i, cell in enumerate(all_cells):
            if cell.type == cell_type and i + 1 < len(all_cells) and all_cells[i + 1].type == "samasst":
                existing = all_cells[i + 1].attrs.get("filename", "")
        update: tuple[dict, dict] = ({}, {})
        if pad is not None:
            same_file = (
                active and pad.source.parent == base.patch_dir and existing.casefold() == pad.source.name.casefold()
            )
            sample = new_sample() if active and not same_file else {}
            samples_changed = bool(sample)
            if slices is not None:
                sample["slices"] = slices
            update = (dict(pad.params), sample)
        xml, edit_errors = patchedit.edit_oneshot(base.text, {0: update}, cell_type)
        errors += edit_errors
        if mode == "copy":
            xml = patchedit.set_track_params(xml, {"cellname": spec.name})
        xml_bom = base.has_bom
        if pad is not None and pad.source is None and mode == "copy":
            warnings.append(f"the sample of the {label} is missing; the copy keeps the reference without the file")

    copies = copies_for(names, infos, base)
    preview = None
    if not errors and samples_changed and active and info:
        preview = slicer_preview(pad.source, info, slices or [0]) if spec.slicer else [(pad.source, info, 3.0, 0)]
    return Plan(label, mode, target, ref, xml, xml_bom, copies, spec.tags, preview, errors, warnings)


def zone_window(item: MultisampleZone, frames: int, label: str, errors: list[str]) -> dict:
    """samstart, samlen, loopstart and loopend of a zone; values left as None are not part of the result."""
    values: dict = {}
    if item.start is not None or item.length is not None:
        start = item.start or 0
        length = frames - start if item.length is None else item.length
        if start < 0 or length < 1 or start + length > frames:
            errors.append(f"{label}: start {start} and length {length} exceed the {frames} frames of the file")
        values.update(samstart=start, samlen=length)
    if item.loop_start is not None or item.loop_end is not None:
        loop_start = item.loop_start or 0
        loop_end = frames if item.loop_end is None else item.loop_end
        if not 0 <= loop_start < loop_end <= frames:
            errors.append(f"{label}: loop {loop_start} to {loop_end} lies outside the {frames} frames of the file")
        values.update(loopstart=loop_start, loopend=loop_end)
    return values


def plan_multisample(card: Card, spec: MultisampleSpec, base: Base | None = None) -> Plan:
    errors: list[str] = []
    warnings: list[str] = []
    target, ref = resolve_target(card, "SampInst", spec.name, base, errors, warnings)
    mode = base.mode if base else "new"

    if not spec.zones:
        errors.append("no zones defined")
    inst_values = {"gaindb": milli(spec.gain), **spec.params}
    errors += padparams.validate(spec.params, "Multisample", "multisample")

    base_cells = patchedit.zone_cells(base.text) if base else []
    infos: dict[Path, WavInfo] = {}
    for item in spec.zones:
        z = item.zone
        label = item.source.name if item.source else base_cells[item.cell].attrs.get("filename", "?") if (
            item.cell is not None and 0 <= item.cell < len(base_cells)) else "zone"
        if item.source is None:
            if item.cell is None or not 0 <= item.cell < len(base_cells):
                errors.append(f"{label}: zone without a sample")
        else:
            info = check_wav(item.source, label, errors, warnings)
            if info:
                infos[item.source] = info
        if not (0 <= z.key_low <= z.root <= z.key_high <= 127):
            if 0 <= z.key_low <= z.key_high <= 127:
                warnings.append(f"{label}: root note {z.root} lies outside its key range")
            else:
                errors.append(f"{label}: invalid key range {z.key_low}-{z.key_high}")
        if not (0 <= z.vel_low <= z.vel_high <= 127):
            errors.append(f"{label}: invalid velocity range {z.vel_low}-{z.vel_high}")

    covered = np.zeros((128, 128), dtype=bool)
    for item in spec.zones:
        z = item.zone
        if 0 <= z.key_low <= z.key_high <= 127 and 0 <= z.vel_low <= z.vel_high <= 127:
            covered[z.key_low : z.key_high + 1, z.vel_low : z.vel_high + 1] = True
    if spec.zones and not covered.all():
        missing_keys = int((~covered).any(axis=1).sum())
        warnings.append(f"{missing_keys} keys have velocities without a sample")

    ordered = sorted(spec.zones, key=lambda i: (i.zone.root, i.zone.vel_low))
    present = [i for i in ordered if i.source is not None]
    names = assign_names(list(dict.fromkeys(i.source for i in present)), base.patch_dir if base else None)

    def mapping_values(z: Zone) -> dict:
        return {
            "rootnote": z.root,
            "keyrangebottom": z.key_low,
            "keyrangetop": z.key_high,
            "velroot": z.vel_root,
            "velrangebottom": z.vel_low,
            # Factory patches store 128 as upper bound of the top layer
            "velrangetop": 128 if z.vel_high == 127 else z.vel_high,
        }

    def full_values(item: MultisampleZone) -> dict:
        frames = infos[item.source].frames if item.source in infos else 0
        window = {"samstart": 0, "samlen": frames, "loopstart": 0, "loopend": frames}
        if frames:
            window |= zone_window(item, frames, item.source.name, errors)
        return {"filename": names[item.source], **mapping_values(item.zone), **window}

    samples_changed = base is None
    if base is None:
        zones_xml = [full_values(item) for item in present]
        xml = templates.multisample_patch(
            {"cellname": spec.name, "trkgain": milli(spec.track_gain)}, inst_values, zones_xml
        )
        xml_bom = True
    else:
        available = list(range(len(base_cells)))
        keep: dict[int, dict] = {}
        add: list[dict] = []
        # Zones from the base patch without a cell index are found by their file name
        for item in ordered:
            if item.cell is None and item.source is not None and item.source.parent == base.patch_dir:
                match = next((i for i in available if i not in keep and base_cells[i].attrs.get(
                    "filename", "").casefold() == item.source.name.casefold()), None)
                item.cell = match
        for item in ordered:
            if item.cell is not None and not 0 <= item.cell < len(base_cells):
                errors.append(f"a zone points to cell {item.cell}, the patch has {len(base_cells)} zones")
                continue
            if item.cell is None or item.cell in keep:
                if item.source is None:
                    errors.append("a zone without a sample cannot be added")
                    continue
                add.append(full_values(item))
                continue
            old = base_cells[item.cell].attrs.get("filename", "")
            values = mapping_values(item.zone)
            # The top layer stays as the file writes it, 127 or 128
            if item.zone.vel_high == 127 and base_cells[item.cell].attrs.get("velrangetop") in ("127", "128"):
                values.pop("velrangetop")
            if item.source is not None:
                same = item.source.parent == base.patch_dir and item.source.name.casefold() == old.casefold()
                frames = infos[item.source].frames if item.source in infos else 0
                if same:
                    values |= zone_window(item, frames, item.source.name, errors) if frames else {}
                else:
                    values = full_values(item)
            keep[item.cell] = values
        samples_changed = bool(add) or len(keep) != len(base_cells) or any(
            "filename" in v for v in keep.values())
        xml, edit_errors = patchedit.edit_multisample(base.text, inst_values, keep, add)
        errors += edit_errors
        if mode == "copy":
            xml = patchedit.set_track_params(xml, {"cellname": spec.name})
            # A copy needs the files of the zones that stay in the template folder
            for item in ordered:
                if item.source is None and item.cell is not None and 0 <= item.cell < len(base_cells):
                    errors.append(f"{base_cells[item.cell].attrs.get('filename', '?')}: the sample is missing, a copy cannot be complete")
        xml_bom = base.has_bom

    copies = copies_for(names, infos, base)

    preview = None
    if not errors and samples_changed and present:
        preview = [(pick_preview_zone(present).source, None, 2.0, 0)]

    return Plan("SampInst", mode, target, ref, xml, xml_bom, copies, spec.tags, preview, errors, warnings)


def pick_preview_zone(zones: list[MultisampleZone]) -> MultisampleZone:
    """Zone closest to C3 (48) with the loudest layer at or below velocity 100."""
    best_root = min({z.zone.root for z in zones}, key=lambda r: abs(r - 48))
    layer = [z for z in zones if z.zone.root == best_root]
    soft = [z for z in layer if z.zone.vel_low <= 100]
    return max(soft or layer, key=lambda z: z.zone.vel_high)


def slicer_preview(path: Path, info: WavInfo, slices: list[int]) -> list[tuple[Path, WavInfo | None, float, int]]:
    """The first four slices, each up to 0.75 s, so the preview lets one hear how the file is cut."""
    ordered = sorted(slices)
    ends = [*ordered[1:], info.frames]
    return [(path, info, min(0.75, (end - first) / info.sample_rate), first) for first, end in list(zip(ordered, ends, strict=True))[:4]
            if end - first > 0 and first < info.frames] or [(path, info, 3.0, 0)]


def infos_audio(path: Path, info: WavInfo | None, max_seconds: float, first: int = 0) -> np.ndarray:
    info = info or read_info(path)
    # Only the part that ends up in the preview is read and resampled
    data, rate = read_audio(path, info, first + int(max_seconds * info.sample_rate) + 2)
    data = data[first:]
    data = to_stereo(resample(data, rate, PREVIEW_RATE))
    limit = int(max_seconds * PREVIEW_RATE)
    if len(data) > limit:
        data = data[:limit].copy()
        fade = min(len(data), int(0.02 * PREVIEW_RATE))
        data[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)[:, None]
    return data


def build_preview(segments: list[np.ndarray]) -> np.ndarray:
    """Concatenate segments with short gaps and normalize to -1 dBFS."""
    gap = np.zeros((int(PREVIEW_GAP * PREVIEW_RATE), 2), dtype=np.float32)
    parts: list[np.ndarray] = []
    for segment in segments:
        parts += [segment, gap]
    audio = np.concatenate(parts) if parts else np.zeros((PREVIEW_RATE // 10, 2), dtype=np.float32)
    peak = float(np.abs(audio).max()) if len(audio) else 0.0
    if peak > 0:
        audio = audio * (10 ** (-1 / 20) / peak)
    return audio.astype(np.float32)


def apply(card: Card, plan: Plan, backup: Backup, progress: Progress | None = None) -> list[str]:
    """Write the patch and update UserPatches/patchindex.xml. Returns written paths."""
    if not plan.ok:
        raise ValueError("plan contains errors")
    progress = progress or (lambda _step, _done, _total: None)
    xml_bytes = (("﻿" if plan.xml_bom else "") + plan.xml).encode("utf-8")
    started = time.monotonic()
    size = sum(c.source.stat().st_size for c in plan.copies if c.source.is_file())
    log.info("writing %s (%s): %d samples, %.1f MB", plan.target_ref, plan.mode, len(plan.copies), size / 1e6)

    if plan.mode == "edit":
        written = write_in_place(card, plan, backup, xml_bytes, progress)
    else:
        written = write_new(card, plan, backup, xml_bytes, progress)

    index_path = card.index_path("UserPatches")
    index = PatchIndex(index_path)
    if index.tags_for(plan.target_ref) != plan.tags:
        backup.save(index_path)
        index.set_tags(plan.target_ref, plan.tags)
        index.save()
        written.append(card.relative(index_path))
    log.info("written %s in %.1f s", plan.target_ref, time.monotonic() - started)
    return written


def copy_samples(plan: Plan, folder: Path, progress: Progress, on_copied=None) -> None:
    total = len(plan.copies)
    for done, copy in enumerate(plan.copies):
        progress(f"Copying {copy.target_name}", done, total)
        started = time.monotonic()
        target = folder / copy.target_name
        if on_copied is not None and target.exists():
            raise FileExistsError(target)
        shutil.copyfile(copy.source, target)
        log.info("copied %s (%.1f MB) in %.1f s", copy.target_name, target.stat().st_size / 1e6, time.monotonic() - started)
        if on_copied is not None:
            on_copied(target)
    progress("Writing patch.xml and preview.wav", total, total)


def write_new(card: Card, plan: Plan, backup: Backup, xml_bytes: bytes, progress: Progress) -> list[str]:
    if plan.target_dir.exists():
        raise FileExistsError(plan.target_dir)
    tmp_dir = plan.target_dir.with_name(plan.target_dir.name + ".blackbook-tmp")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True)
    try:
        copy_samples(plan, tmp_dir, progress)
        (tmp_dir / "patch.xml").write_bytes(xml_bytes)
        if plan.preview is not None:
            write_pcm24(tmp_dir / "preview.wav", plan.preview, PREVIEW_RATE)
        tmp_dir.rename(plan.target_dir)
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    backup.record_created(plan.target_dir)
    return [card.relative(p) for p in sorted(plan.target_dir.iterdir())]


def write_in_place(card: Card, plan: Plan, backup: Backup, xml_bytes: bytes, progress: Progress) -> list[str]:
    written: list[str] = []

    def copied(target: Path) -> None:
        backup.record_created(target)
        written.append(card.relative(target))

    copy_samples(plan, plan.target_dir, progress, copied)

    xml_path = plan.target_dir / "patch.xml"
    backup.save(xml_path)
    tmp = xml_path.with_name("patch.xml.blackbook-tmp")
    tmp.write_bytes(xml_bytes)
    os.replace(tmp, xml_path)
    written.append(card.relative(xml_path))

    if plan.preview is not None:
        preview_path = plan.target_dir / "preview.wav"
        backup.save(preview_path)
        write_pcm24(preview_path, plan.preview, PREVIEW_RATE)
        written.append(card.relative(preview_path))
    return written
