"""Targeted edits of an existing patch.xml.

Only the attributes and cells handled by the builder change. Everything else,
such as sequences, modulation sources and parameters the builder does not know,
stays byte-identical.
"""

from __future__ import annotations

import difflib
import re
from dataclasses import dataclass
from xml.sax.saxutils import escape, unescape

from . import templates

CELL_RE = re.compile(r'(?P<indent>[ \t]*)<cell type="(?P<type>\w+)">.*?</cell>[ \t]*\r?\n?', re.DOTALL)
PARAMS_RE = re.compile(r"<params\b[^>]*?/>", re.DOTALL)
SLICES_RE = re.compile(r"(?P<indent>[ \t]*)(?:<slices\s*/>|<slices>.*?</slices>)", re.DOTALL)
ATTR_RE = re.compile(r'(\w+)="([^"]*)"')


@dataclass
class Cell:
    type: str
    start: int
    end: int
    indent: str
    params_start: int
    params_end: int
    attrs: dict[str, str]


def parse_attrs(params_text: str) -> dict[str, str]:
    return {k: unescape(v, {"&quot;": '"'}) for k, v in ATTR_RE.findall(params_text)}


def cells(text: str) -> list[Cell]:
    result: list[Cell] = []
    for m in CELL_RE.finditer(text):
        p = PARAMS_RE.search(text, m.start(), m.end())
        if p is None:
            result.append(Cell(m.group("type"), m.start(), m.end(), m.group("indent"), -1, -1, {}))
        else:
            result.append(
                Cell(m.group("type"), m.start(), m.end(), m.group("indent"), p.start(), p.end(), parse_attrs(p.group()))
            )
    return result


SLICE_POS_RE = re.compile(r'<slice\b[^>]*?\bpos="(\d+)"')


def slice_positions(cell_text: str) -> list[int]:
    """Slice positions in frames from the <slices> element of a samasst cell, in file order."""
    m = SLICES_RE.search(cell_text)
    return [int(v) for v in SLICE_POS_RE.findall(m.group())] if m else []


def set_attrs(params_text: str, values: dict[str, object]) -> str:
    """Replace attribute values in a <params .../> element, appending missing ones; None removes one."""
    for key, value in values.items():
        if value is None:
            params_text = re.sub(r"\s+" + re.escape(key) + r'="[^"]*"', "", params_text, count=1)
            continue
        encoded = escape(str(value), {'"': "&quot;"})
        pattern = re.compile(r"(\b" + re.escape(key) + r'=")[^"]*(")')
        if pattern.search(params_text):
            params_text = pattern.sub(lambda m, v=encoded: m.group(1) + v + m.group(2), params_text, count=1)
        else:
            params_text = re.sub(r"\s*/>$", f' {key}="{encoded}"/>', params_text)
    return params_text


class Editor:
    def __init__(self, text: str):
        self.text = text
        self.cells = cells(text)
        self._replacements: list[tuple[int, int, str]] = []

    def update_params(self, cell: Cell, values: dict[str, object]) -> None:
        if not values or cell.params_start < 0:
            return
        old = self.text[cell.params_start : cell.params_end]
        new = set_attrs(old, values)
        if new != old:
            self._replacements.append((cell.params_start, cell.params_end, new))

    def remove(self, cell: Cell) -> None:
        self._replacements.append((cell.start, cell.end, ""))

    def insert(self, position: int, text: str) -> None:
        self._replacements.append((position, position, text))

    def set_slices(self, cell: Cell, positions: list[int]) -> None:
        """Replace the <slices> element of a samasst cell, or add one after its params."""
        m = SLICES_RE.search(self.text, cell.params_end, cell.end)
        if m is not None:
            indent = m.group("indent")
            new = "\n".join(templates.slices_lines(positions, indent))
            if new != m.group():
                self._replacements.append((m.start(), m.end(), new))
            return
        line_start = self.text.rfind("\n", 0, cell.params_start) + 1
        indent = self.text[line_start : cell.params_start]
        self.insert(cell.params_end, "\n" + "\n".join(templates.slices_lines(positions, indent)))

    def result(self) -> str:
        text = self.text
        # Apply from the end so earlier offsets stay valid; inserts at equal positions keep their order
        ordered = sorted(enumerate(self._replacements), key=lambda r: (r[1][0], r[1][1], r[0]), reverse=True)
        for _, (start, end, new) in ordered:
            text = text[:start] + new + text[end:]
        return text


def edit_oneshot(
    text: str, updates: dict[int, tuple[dict, dict]], inst_type: str = "saminst", drop_empty: bool = False
) -> tuple[str, list[str]]:
    """updates maps celldisppos to (instrument values, samasst values).

    drop_empty: a pad whose filename becomes "" loses its cells, as the device saves a patch. For patches;
    in a project the device itself stores an emptied pad as filename="".

    inst_type is saminst for one-shot tracks, loopinst for loop tracks, granslicer for Shredder tracks and slicer
    for Slicer tracks.
    The samasst values may hold "slices", a list of slice positions in frames that replaces the <slices> element.
    """
    editor = Editor(text)
    errors: list[str] = []
    new_inst = {
        "loopinst": templates.loopinst_cell,
        "granslicer": templates.granslicer_cell,
        "slicer": templates.slicer_cell,
    }.get(inst_type, templates.saminst_cell)
    slots = {}
    for i, cell in enumerate(editor.cells):
        if cell.type == inst_type and "celldisppos" in cell.attrs:
            nxt = editor.cells[i + 1] if i + 1 < len(editor.cells) and editor.cells[i + 1].type == "samasst" else None
            slots[int(cell.attrs["celldisppos"])] = (cell, nxt)

    # Pads the device never used have no cells; new ones go after the last sample cell
    sample_cells = [c for c in editor.cells if c.type in (inst_type, "samasst")]
    anchor = sample_cells[-1] if sample_cells else None
    new_cells: list[str] = []

    for slot, (inst_values, asst_values) in sorted(updates.items()):
        asst_values = dict(asst_values)
        slices = asst_values.pop("slices", None)
        if slot not in slots:
            if not asst_values.get("filename"):
                continue
            if anchor is None:
                errors.append(f"pad {slot + 1}: base patch has no sample cells to place it next to")
                continue
            new_cells += new_inst(
                {k: v for k, v in inst_values.items() if v is not None} | {"celldisppos": slot}, anchor.indent
            )
            new_cells += templates.samasst_cell(asst_values, anchor.indent, slices)
            continue
        inst, asst = slots[slot]
        if drop_empty and "filename" in asst_values and not asst_values["filename"]:
            editor.remove(inst)
            if asst is not None:
                editor.remove(asst)
            continue
        editor.update_params(inst, inst_values)
        if asst_values or slices is not None:
            if asst is None:
                lines = templates.samasst_cell(asst_values, inst.indent, slices)
                editor.insert(inst.end, "\n".join(lines) + "\n")
            else:
                editor.update_params(asst, asst_values)
                if slices is not None:
                    editor.set_slices(asst, slices)
    if new_cells:
        editor.insert(anchor.end, "\n".join(new_cells) + "\n")
    return editor.result(), errors


PAD_PATCH_TRACKS = {"samtrack": "saminst", "looptrack": "loopinst"}
TRACK_TYPE_RE = re.compile(r'<track type="(\w+)"')


def empty_pad_cells(text: str) -> list[Cell]:
    """Cells of empty pads in a one-shot or loop patch: the instrument cell and its samasst with an empty
    filename or a bare folder. The device saves only pads with a sample; it turns an empty cell into the bare
    patch folder when it loads the patch into a project, and Pack on the device stops there."""
    track = TRACK_TYPE_RE.search(text)
    inst_type = PAD_PATCH_TRACKS.get(track.group(1)) if track else None
    if inst_type is None:
        return []
    all_cells = cells(text)
    found: list[Cell] = []
    for i, cell in enumerate(all_cells):
        if cell.type != inst_type or "celldisppos" not in cell.attrs or i + 1 >= len(all_cells):
            continue
        asst = all_cells[i + 1]
        filename = asst.attrs.get("filename", "")
        if asst.type == "samasst" and (not filename or filename.endswith("\\")):
            found += [cell, asst]
    return found


def drop_empty_pads(text: str) -> tuple[str, int]:
    """Remove the cells of empty pads from a one-shot or loop patch; returns the text and the number of pads."""
    found = empty_pad_cells(text)
    if not found:
        return text, 0
    editor = Editor(text)
    for cell in found:
        editor.remove(cell)
    return editor.result(), len(found) // 2


def zone_cells(text: str) -> list[Cell]:
    """The samasst cells of a multisample track in file order; the index in this list identifies a zone."""
    return [c for c in cells(text) if c.type == "samasst"]


def edit_multisample(
    text: str, inst_values: dict, keep: dict[int, dict], add: list[dict]
) -> tuple[str, list[str]]:
    """Update, remove and add samasst cells of a multisample track.

    keep maps the index of a zone cell (zone_cells) to its new values. Zone cells not
    in keep are removed, add creates new cells after the last one.
    """
    editor = Editor(text)
    errors: list[str] = []
    inst = next((c for c in editor.cells if c.type == "saminst"), None)
    assts = [c for c in editor.cells if c.type == "samasst"]
    if inst is not None:
        editor.update_params(inst, inst_values)

    for index in keep:
        if not 0 <= index < len(assts):
            errors.append(f"zone {index + 1} not found in the base patch")
    for index, cell in enumerate(assts):
        if index in keep:
            editor.update_params(cell, keep[index])
        else:
            editor.remove(cell)

    if add:
        anchor = assts[-1] if assts else inst
        if anchor is None:
            errors.append("base patch has no instrument cell")
        else:
            indent = anchor.indent
            block = "".join("\n".join(templates.samasst_cell(values, indent)) + "\n" for values in add)
            editor.insert(anchor.end, block)
    return editor.result(), errors


def edit_loop_groups(text: str, groups: list[dict]) -> tuple[str, list[str]]:
    """Set name, mask and quantization of the loop groups; groups[i] belongs to lgindex i.

    Existing loopgroup cells keep all other attributes, missing ones are added after the last cell of the track.
    """
    editor = Editor(text)
    errors: list[str] = []
    existing = {}
    for cell in editor.cells:
        if cell.type == "loopgroup":
            try:
                existing.setdefault(int(cell.attrs.get("lgindex", "")), cell)
            except ValueError:
                continue
    missing: list[str] = []
    anchor = editor.cells[-1] if editor.cells else None
    for index, values in enumerate(groups):
        if index in existing:
            editor.update_params(existing[index], values)
        elif anchor is None:
            errors.append("base patch has no cells to place the loop groups next to")
            break
        else:
            missing += templates.loopgroup_cell({**values, "lgindex": index}, anchor.indent)
    if missing and anchor is not None:
        editor.insert(anchor.end, "\n".join(missing) + "\n")
    return editor.result(), errors


def set_track_params(text: str, values: dict[str, object]) -> str:
    """Update attributes of the track's own <params/> element."""
    track = re.search(r"<track\b[^>]*>", text)
    if not track:
        return text
    params = PARAMS_RE.search(text, track.end())
    if not params:
        return text
    return text[: params.start()] + set_attrs(params.group(), values) + text[params.end() :]


CELL_TYPE_RE = re.compile(r'<cell type="(\w+)">')
LABELS = {"noteseq": "sequence", "loopgroup": "loop group", "samasst": "sample", "granslicer": "shredder", "slicer": "slicer"}
# Names of the patch's own settings (the track params of patch.xml) as the user knows them
PATCH_ATTR_NAMES = {"cellname": "name"}


def _pad_label(slot: int) -> str:
    return f"pad {slot + 1}"


def _line_labels(text: str) -> list[str]:
    """For every line of a patch.xml, the part of the patch it belongs to, as the user sees it."""
    labels = []
    current = "patch"
    cell = None
    multisample = '<track type="multisamtrack">' in text
    for line in text.splitlines():
        m = CELL_TYPE_RE.search(line)
        if m:
            cell = m.group(1)
        if "<params" in line:
            attrs = parse_attrs(line)
            if cell is None:
                current = "patch"
            elif multisample and cell == "saminst":
                current = "instrument"
            elif multisample and cell == "samasst":
                current = f"zone {attrs.get('filename', '')}"
            elif cell in ("saminst", "loopinst") and "celldisppos" in attrs:
                current = _pad_label(int(attrs["celldisppos"]))
            elif cell == "loopgroup" and "lgindex" in attrs:
                current = f"loop group {int(attrs['lgindex']) + 1}"
            elif cell == "noteseq":
                current = f"sequence {int(attrs.get('celldisppos', '0') or 0) + 1}"
            elif cell == "samasst":
                current = current if current.startswith("pad") else "sample"
            else:
                current = LABELS.get(cell, cell)
        elif cell == "samasst" and "<slice" in line:
            current = "slices"
        labels.append(current)
        if "</cell>" in line:
            cell = None
    return labels


def describe_changes(old: str, new: str, limit: int = 200) -> list[str]:
    """Readable list of what changes between two versions of a patch.xml, attribute by attribute."""
    old_lines, new_lines = old.splitlines(), new.splitlines()
    new_labels = _line_labels(new)
    old_labels = _line_labels(old)
    result: list[str] = []
    matcher = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    for op, i1, i2, j1, j2 in matcher.get_opcodes():
        if op == "equal":
            continue
        if op == "replace" and i2 - i1 == j2 - j1:
            pairs = list(zip(range(i1, i2), range(j1, j2), strict=True))
        elif op == "replace":
            # Unequal blocks: params lines of the same part of the patch are compared, the rest is removed or added
            olds = {old_labels[i]: i for i in range(i1, i2) if "<params" in old_lines[i]}
            pairs = [(olds[new_labels[j]], j) for j in range(j1, j2) if "<params" in new_lines[j] and new_labels[j] in olds]
        else:
            pairs = []
        paired_old, paired_new = {i for i, _ in pairs}, {j for _, j in pairs}
        for i in range(i1, i2):
            if i not in paired_old and old_lines[i].strip():
                result.append(f"{old_labels[i]}: removed {old_lines[i].strip()[:100]}")
        for i, j in pairs:
            a, b, label = old_lines[i], new_lines[j], new_labels[j]
            before, after = parse_attrs(a), parse_attrs(b)
            keys = [k for k in after if before.get(k) != after[k]] + [k for k in before if k not in after]
            if not keys or "<params" not in b:
                if a != b:
                    result.append(f"{label}: {a.strip()[:80]} -> {b.strip()[:80]}")
                continue
            for k in keys:
                name = PATCH_ATTR_NAMES.get(k, k) if label == "patch" else k
                result.append(f"{label}: {name} {before.get(k, '(none)')!r} -> {after.get(k, '(removed)')!r}")
        for j in range(j1, j2):
            if j not in paired_new and new_lines[j].strip():
                result.append(f"{new_labels[j]}: added {new_lines[j].strip()[:100]}")
    if len(result) > limit:
        result = result[:limit] + [f"... and {len(result) - limit} more changes"]
    return result
