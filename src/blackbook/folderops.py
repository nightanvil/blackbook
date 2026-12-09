"""Operations on a patch or project folder that patches and projects point into.

A project that loaded a patch on the device references the samples where they lie, for example
`UserPatches\\Loops\\X\\a.wav`, and its empty pads as the bare folder `UserPatches\\Loops\\X\\`.
Renaming or deleting such a folder therefore has to rewrite those references.
"""

from __future__ import annotations

import filecmp
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .cardpath import join_reference, resolve_sample_reference, split_reference
from .patchedit import parse_attrs, set_attrs
from .references import reference_target, xml_files
from .sampleupdate import PARAMS, SAMASST_CELL

TRACK_NAME = re.compile(r'(<track\b[^>]*>\s*<params\b[^>]*?\bcellname=")([^"]*)(")')


def is_relative(ref: str) -> bool:
    """Bare names and names starting with . are relative to the folder of their XML file."""
    normalized = ref.replace("/", "\\")
    return normalized.startswith(".\\") or "\\" not in normalized.rstrip("\\")


def rewrite(
    text: str,
    xml_rel: str,
    folder_rel: str,
    file_ref: Callable[[str, str], str | None],
    empty_ref: Callable[[str], str] | None = None,
) -> tuple[str, int]:
    """Rewrite every samasst filename that points into folder_rel.

    file_ref(filename, target) gets the reference and its card relative target (casefolded) and returns
    the new reference or None to keep it. empty_ref(filename) handles empty pads stored as the bare folder
    (`...\\`). Returns the new text and the number of changed cells.
    """
    prefix = folder_rel.strip("/").casefold()
    pieces: list[str] = []
    last = 0
    count = 0
    for cell in SAMASST_CELL.finditer(text):
        params = PARAMS.search(cell.group())
        if params is None:
            continue
        filename = parse_attrs(params.group()).get("filename", "")
        if not filename:
            continue
        new = None
        if filename.endswith("\\"):
            if empty_ref is not None and reference_target(filename.rstrip("\\"), xml_rel) == prefix:
                new = empty_ref(filename)
        else:
            target = reference_target(filename, xml_rel)
            if target.startswith(prefix + "/"):
                new = file_ref(filename, target)
        if new is None or new == filename:
            continue
        cell_text = cell.group()[: params.start()] + set_attrs(params.group(), {"filename": new}) + cell.group()[params.end():]
        pieces.append(text[last:cell.start()])
        pieces.append(cell_text)
        last = cell.end()
        count += 1
    pieces.append(text[last:])
    return "".join(pieces), count


def clear_folder_pads(text: str) -> tuple[str, int]:
    """Set every empty pad stored as a bare folder (`...\\`) to filename="".

    The device stores the empty pads of a patch it loads into a project as the patch folder, and Pack on
    the device stops at the first of them. With an empty filename Pack runs through.
    """
    pieces: list[str] = []
    last = 0
    count = 0
    for cell in SAMASST_CELL.finditer(text):
        params = PARAMS.search(cell.group())
        if params is None or not parse_attrs(params.group()).get("filename", "").endswith("\\"):
            continue
        cell_text = cell.group()[: params.start()] + set_attrs(params.group(), {"filename": ""}) + cell.group()[params.end():]
        pieces.append(text[last:cell.start()])
        pieces.append(cell_text)
        last = cell.end()
        count += 1
    pieces.append(text[last:])
    return "".join(pieces), count


def moved_reference(filename: str, target: str, old_folder: str, new_folder: str) -> str:
    """The reference after the folder old_folder became new_folder; the part below the folder keeps its case."""
    below = len(target.split("/")) - len(old_folder.strip("/").split("/"))
    rest = split_reference(filename)[-below:] if below > 0 else []
    return join_reference(*new_folder.strip("/").split("/"), *rest)


@dataclass
class XmlChange:
    xml: str
    kind: str
    text: str
    count: int


def rename_plan(card_root: Path, old_folder: str, new_folder: str, skip: tuple[str, ...] = ()) -> list[XmlChange]:
    """Every patch and project whose references into old_folder change when it is renamed to new_folder.

    References relative to their own XML (a patch pointing to its own files) move with the folder and stay.
    The XML files themselves are named by their path before the rename.
    """
    changes: list[XmlChange] = []
    for xml_rel, kind in xml_files(card_root):
        if xml_rel.startswith(skip):
            continue
        text = (card_root / xml_rel).read_bytes().decode("utf-8-sig")

        def file_ref(filename: str, target: str) -> str | None:
            if is_relative(filename):
                return None
            return moved_reference(filename, target, old_folder, new_folder)

        def empty_ref(filename: str) -> str:
            return join_reference(*new_folder.strip("/").split("/")) + "\\"

        new_text, count = rewrite(text, xml_rel, old_folder, file_ref, empty_ref)
        if count:
            changes.append(XmlChange(xml_rel, kind, new_text, count))
    return changes


@dataclass
class ProjectCopy:
    xml: str
    text: str
    copies: list[tuple[Path, Path]] = field(default_factory=list)  # source, target; target may exist already
    renamed: list[str] = field(default_factory=list)  # names that got a number because the name was taken
    cleared: int = 0  # empty pads that pointed to the folder


def free_target(folder: Path, name: str, source: Path, planned: dict[str, Path]) -> tuple[Path, bool]:
    """Target in folder for a copy of source: the same name, an identical file already there, or a numbered name."""
    stem, suffix = Path(name).stem, Path(name).suffix
    n = 1
    candidate = name
    while True:
        key = candidate.casefold()
        existing = next((p for p in folder.iterdir() if p.name.casefold() == key), None) if folder.is_dir() else None
        if key in planned:
            if planned[key] == source:
                return folder / candidate, candidate != name
        elif existing is None or filecmp.cmp(existing, source, shallow=False):
            return existing or folder / candidate, candidate != name
        n += 1
        candidate = f"{stem}_{n}{suffix}"


def copy_into_projects(card_root: Path, folder_rel: str) -> tuple[list[ProjectCopy], list[str]]:
    """What Pack would do for one folder: every project that uses samples from folder_rel gets its own copy
    in its project folder and references it as .\\name. Empty pads stored as the folder become empty.

    Returns the plan per project and the patches outside the folder that also point into it (they keep
    their references and lose the samples).
    """
    plans: list[ProjectCopy] = []
    patches: list[str] = []
    prefix = folder_rel.strip("/").casefold()
    for xml_rel, kind in xml_files(card_root):
        if xml_rel.casefold().startswith(prefix + "/"):
            continue
        text = (card_root / xml_rel).read_bytes().decode("utf-8-sig")
        if kind != "project":
            _probe, count = rewrite(text, xml_rel, folder_rel, lambda f, t: "x")
            if count:
                patches.append(xml_rel.rsplit("/", 1)[0])
            continue
        plan = project_copy(card_root, xml_rel, text, folder_rel)
        if plan is not None:
            plans.append(plan)
    return plans, sorted(patches, key=str.casefold)


def project_copy(card_root: Path, xml_rel: str, text: str, folder_rel: str) -> ProjectCopy | None:
    """Plan of one project for copy_into_projects, None when it does not use the folder."""
    project_dir = (card_root / xml_rel).parent
    plan = ProjectCopy(xml_rel, text)
    planned: dict[str, Path] = {}

    def file_ref(filename: str, target: str) -> str | None:
        source = resolve_sample_reference(card_root, filename, project_dir)
        if source is None or not source.is_file():
            return None
        dst, renamed = free_target(project_dir, source.name, source, planned)
        if dst.name.casefold() not in planned:
            planned[dst.name.casefold()] = source
            if not dst.exists():
                plan.copies.append((source, dst))
            if renamed:
                plan.renamed.append(f"{source.name} as {dst.name}")
        return ".\\" + dst.name

    def empty_ref(filename: str) -> str:
        plan.cleared += 1
        return ""

    plan.text, count = rewrite(text, xml_rel, folder_rel, file_ref, empty_ref)
    return plan if count else None


def set_track_name(text: str, name: str) -> str:
    """Set the cellname of the first track (the patch name in a patch.xml)."""
    return TRACK_NAME.sub(lambda m: m.group(1) + name + m.group(3), text, count=1)
