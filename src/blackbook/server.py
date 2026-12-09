"""FastAPI application serving the API and the browser UI."""

from __future__ import annotations

import filecmp
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import xml.etree.ElementTree as ET
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import asdict
from pathlib import Path
from typing import Annotated

import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import (
    audioedit,
    bpm,
    builder,
    folderops,
    naming,
    notices,
    padparams,
    patchedit,
    projectseq,
    samplelib,
    samplemeta,
    sampleupdate,
    settings,
    stretch,
    templates,
    updater,
    wavcache,
)
from . import (
    log as applog,
)
from .backup import Backup
from .card import PATCH_TYPES, Card, browse
from .carddetect import find_cards
from .cardpath import (
    INVALID_NAME_CHARS,
    join_reference,
    resolve_case_insensitive,
    resolve_sample_reference,
    split_reference,
    validate_name,
)
from .clonesync import CloneSync, SyncError
from .eject import EjectError, eject
from .mapping import Zone, assign_key_ranges, automap, note_name
from .patchindex import FACTORY_TAGS, PatchIndex
from .references import find_references, reference_target, xml_files
from .snapshot import CONFIG_NAME, MIRROR, SnapshotError, SnapshotRepo, commit_id, default_target, git_executable
from .wav import WavError, read_audio, read_info

log = logging.getLogger("blackbook.server")

STATIC_DIR = Path(__file__).parent / "static"
# Requests that run all the time while the page is open; logged only when slow or failing
QUIET_PATHS = ("/static/", "/api/audio", "/api/pcm", "/api/card/status", "/api/progress", "/api/log", "/api/wavinfo", "/api/bpm", "/api/samples/peaks")

WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
# Host names the page of blackbook is opened under; testserver is the host of the test client
LOCAL_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1", "testserver"}


def host_name(netloc: str) -> str:
    """Host name of host[:port], also for [v6]:port."""
    if netloc.startswith("["):
        return netloc.split("]", 1)[0] + "]"
    return netloc.rsplit(":", 1)[0].lower()


def foreign_request(headers) -> str | None:
    """Why a request comes from another site or host name, None for requests of the own page.

    Any web page open in the browser can send requests to 127.0.0.1; the browser marks them with
    Sec-Fetch-Site and Origin. A foreign Host header means a DNS name that points to 127.0.0.1."""
    host = host_name(headers.get("host", ""))
    if host not in LOCAL_HOSTS:
        return f"host {host}"
    site = headers.get("sec-fetch-site", "")
    if site in ("cross-site", "same-site"):
        return f"sec-fetch-site {site}"
    origin = headers.get("origin")
    if origin is not None and host_name(origin.split("://", 1)[-1]) not in LOCAL_HOSTS:
        return f"origin {origin}"
    return None
# Requests that change files on the card; they run one after the other
CARD_WRITES = {
    "/api/build/apply": "saving a patch",
    "/api/project/change-patch": "changing a patch in a project",
    "/api/project/save-patch": "saving a track as a patch",
    "/api/project/sequences": "saving a project",
    "/api/import/prepare": "importing samples",
    "/api/import": "importing a sample",
    "/api/import/done": "importing samples",
    "/api/sample/rename": "renaming a sample",
    "/api/sample/delete": "deleting a sample",
    "/api/sample/relink": "replacing a sample",
    "/api/sample/meta": "saving sample info",
    "/api/sample/copy": "copying a sample",
    "/api/samples/batch": "editing samples",
    "/api/samples/rename": "renaming samples",
    "/api/samples/merge": "merging duplicate samples",
    "/api/patch/rename": "renaming a patch",
    "/api/project/rename": "renaming a project",
    "/api/projects/clear-folder-pads": "cleaning up empty pads",
    "/api/project/relink-missing": "pointing a missing sample to another file",
    "/api/backup/prune": "cleaning up the backup history",
    "/api/patch/tags": "saving tags",
    "/api/patch/delete": "deleting a patch",
    "/api/project/delete": "deleting a project",
    "/api/backup/restore": "restoring from the backup",
    "/api/sync/run": "synchronizing the card and the clone",
}


def card_write(path: str) -> str | None:
    """What a request that changes files on the card does, None for other requests."""
    if path.startswith("/api/audio-edit/") and path.endswith("/write"):
        return "writing an edited sample"
    return CARD_WRITES.get(path)

BACKUP_UNREACHABLE = (
    "the backup folder {target} cannot be reached, for example because its drive is not connected."
    " Connect it, or choose another backup folder in the Backup view"
)

DAMAGED_XML = (
    "{name} is empty or damaged. This happens when the card is removed before a save has reached it."
    " An older version can be restored from the backup."
)


def flush_to_disk() -> None:
    """Write cached data to all drives so the card can be removed safely."""
    if hasattr(os, "sync"):
        os.sync()


class Sources:
    """Named roots for sample browsing: the card, the local inbox and optional libraries."""

    def __init__(self, card: Card, libraries: list[Path], inbox: Path):
        inbox.mkdir(parents=True, exist_ok=True)
        self.roots: dict[str, Path] = {"card": card.root, "inbox": inbox.resolve()}
        self.fixed = [lib.resolve() for lib in libraries]
        self.set_libraries([])

    def set_libraries(self, stored: list[Path]) -> None:
        """Libraries from the command line first, then those from the settings, as lib1, lib2 ..."""
        for key in [k for k in self.roots if k.startswith("lib")]:
            del self.roots[key]
        seen: list[Path] = []
        for lib in [*self.fixed, *(p.resolve() for p in stored)]:
            if lib not in seen:
                seen.append(lib)
        for i, lib in enumerate(seen, start=1):
            self.roots[f"lib{i}"] = lib

    def libraries(self) -> list[tuple[str, Path]]:
        return [(k, v) for k, v in self.roots.items() if k.startswith("lib")]

    def resolve(self, source_id: str) -> Path:
        root_id, _, rel = source_id.partition(":")
        base = self.roots.get(root_id)
        if base is None:
            raise HTTPException(404, f"unknown source root: {root_id}")
        # Checks on the first folder of rel (no import into Patches) must see where it ends
        if ".." in rel.replace("\\", "/").split("/"):
            raise HTTPException(403, "paths with .. are not allowed")
        path = (base / rel.strip("/")).resolve()
        if path != base and not path.is_relative_to(base):
            raise HTTPException(403, "path outside of source root")
        return path


class NoticesReadIn(BaseModel):
    ids: list[str] = Field(default_factory=list, max_length=200)


class ImportPrepareIn(BaseModel):
    root: str
    path: str = ""


def import_name(name: str) -> str:
    """File name that is valid on FAT32/exFAT and ends with .wav."""
    base = Path(name.replace("\\", "/")).name
    stem = Path(base).stem if base.lower().endswith(".wav") else base
    stem = "".join("_" if c in INVALID_NAME_CHARS or ord(c) < 32 else c for c in stem).rstrip(" .") or "sample"
    return stem + ".wav"


class PadIn(BaseModel):
    slot: int
    # None keeps the pad of the base patch untouched
    source: str | None
    gain: float = 0.0
    pitch: float = 0.0
    pan: int = 0
    choke_group: int = 0
    reverse: bool = False
    loop_mode: int = 0
    params: dict[str, int] = Field(default_factory=dict)
    start: int | None = None
    length: int | None = None
    # Shredder: slice positions in frames; None keeps the slices as they are
    slices: list[int] | None = None
    # Multisample: the complete zone set of the track
    zones: list[ZoneIn] | None = None


class EditOpenIn(BaseModel):
    source: str


class LoopGroupIn(BaseModel):
    name: str = ""
    mask: int = 0
    quant: int = 1


class TrackChangeIn(BaseModel):
    index: int
    midiinchan: int | None = None
    midioutchan: int | None = None
    sequences: list[dict] = Field(default_factory=list)
    # None leaves the pads untouched; a list is the complete new pad set of a one-shot, loop or Shredder track
    pads: list[PadIn] | None = None
    # Loop tracks: the eight loop groups; None leaves them untouched
    groups: list[LoopGroupIn] | None = None
    # Mixer values (trkgain, trkpan, trkfx1send, trkfx2send); None leaves them untouched
    mix: dict[str, int] | None = None


class ChangePatchIn(BaseModel):
    name: str  # project
    index: int | None = None  # track in the file; None adds a track at position
    position: int = 0
    ref: str  # patch, as in the patch list
    apply: bool = False


class SavePatchIn(BaseModel):
    name: str  # project
    index: int  # track in the file
    patch_name: str
    overwrite: bool = False  # replace a user patch of that name
    apply: bool = False


class ProjectChangeIn(BaseModel):
    name: str
    tracks: list[TrackChangeIn] = Field(default_factory=list)
    # Master effects {"delay": {...}, "reverb": {...}}; None leaves them untouched
    fx: dict[str, dict[str, int]] | None = None
    # Project tempo in BPM; None leaves it untouched
    tempo: int | None = None
    # Tracks (file index) to remove, written together with the other changes
    unload: list[int] = Field(default_factory=list)


class RelinkIn(BaseModel):
    source: str  # the original
    target: str  # the new file that takes its place
    apply: bool = False


class PruneIn(BaseModel):
    keep_from: str | None = None
    apply: bool = False


class RelinkMissingIn(BaseModel):
    project: str
    filename: str  # the reference as it stands in project.xml
    target: str  # card source of the file to use instead
    apply: bool = False


class MergeGroupIn(BaseModel):
    keep: str
    replace: list[str]


class MergeIn(BaseModel):
    groups: list[MergeGroupIn]
    delete_unused: bool = True
    align: bool = True
    apply: bool = False


class SampleIn(BaseModel):
    source: str


class DeletePatchIn(BaseModel):
    ref: str
    apply: bool = False
    # Copy the samples projects use into their project folders first, as Pack does
    localize: bool = False


class RenamePatchIn(BaseModel):
    ref: str
    name: str
    apply: bool = False


class RenameProjectIn(BaseModel):
    name: str
    new_name: str
    apply: bool = False


class ClearFolderPadsIn(BaseModel):
    names: list[str] | None = None  # None: every project on the card
    apply: bool = False


class DeleteProjectIn(BaseModel):
    name: str
    # Also delete "<name> - autosave"
    autosave: bool = True
    apply: bool = False
    # Copy the samples other projects use from this folder into their own folders first
    localize: bool = False


class SampleMetaIn(BaseModel):
    source: str
    fields: dict


class SampleCopyIn(BaseModel):
    source: str
    folder: str
    name: str
    fields: dict = Field(default_factory=dict)
    apply: bool = False


class SampleBatchIn(BaseModel):
    sources: list[str]
    trim: bool = False
    gain: bool = False
    threshold: float = audioedit.TRIM_THRESHOLD_DB
    target: float = audioedit.AUTO_GAIN_DB


class LibrariesIn(BaseModel):
    paths: list[str]


class BatchRenameIn(BaseModel):
    sources: list[str]
    common: dict = {}  # device, type, tags, key for every file; empty values keep the info of each file
    use_bpm: bool = False
    apply: bool = False


class RenameIn(BaseModel):
    source: str
    name: str
    apply: bool = False


class EditWriteIn(BaseModel):
    mode: str  # new or overwrite


class EditOpIn(BaseModel):
    op: str
    start: int
    end: int
    value: float = 0.0


class EditMarkersIn(BaseModel):
    markers: list[int] = []
    loop: list[int] | None = None


class EditAutoIn(BaseModel):
    kind: str
    value: float | None = None


class ZoneIn(BaseModel):
    # None: the file is missing on the card; the zone keeps its sample and only its mapping changes
    source: str | None
    root: int
    key_low: int
    key_high: int
    vel_low: int = 0
    vel_high: int = 127
    vel_root: int = 64
    # Playback window and loop points in frames; None keeps them or plays and loops the whole file
    start: int | None = None
    length: int | None = None
    loop_start: int | None = None
    loop_end: int | None = None
    # Index of the zone cell in the patch or track it was loaded from; None for a new zone
    cell: int | None = None


class BuildIn(BaseModel):
    type: str
    name: str
    tags: list[str] = Field(default_factory=list)
    track_gain: float = 0.0
    gain: float = 0.0
    pads: list[PadIn] = Field(default_factory=list)
    zones: list[ZoneIn] = Field(default_factory=list)
    # Multisample: saminst values of the instrument
    params: dict[str, int] = Field(default_factory=dict)
    # Loop patches: None leaves the groups of the base patch as they are, or seeds them as the device does
    groups: list[LoopGroupIn] | None = None
    # Existing patch as starting point: mode 'edit' changes it in place, 'copy' saves a new patch
    base_ref: str | None = None
    mode: str = "new"


class AutomapIn(BaseModel):
    sources: list[str]
    gap_rule: str = "split"


class RemapIn(BaseModel):
    zones: list[ZoneIn]
    gap_rule: str = "split"


class BackupTargetIn(BaseModel):
    path: str


class MkdirIn(BaseModel):
    path: str
    name: str


class SnapshotIn(BaseModel):
    message: str = ""


class RestoreIn(BaseModel):
    commit: str
    path: str = ""


class ConfigIn(BaseModel):
    text: str


class SyncEnabledIn(BaseModel):
    enabled: bool


class SyncSourceIn(BaseModel):
    source: str


class SyncRunIn(BaseModel):
    # Conflict path -> "card" or "clone"; conflicts without an entry keep the newer file
    resolutions: dict[str, str] = {}
    allow_mass_delete: bool = False


class TagsIn(BaseModel):
    ref: str
    tags: list[str]


def zone_out(zone: Zone) -> dict:
    data = asdict(zone)
    data["root_name"] = note_name(zone.root)
    return data


class SnapshotService:
    """Holds the configured backup repository and watches for card connection."""

    def __init__(self, card: Card, target: Path | None, on_card_found=None):
        self.card = card
        self.repo = SnapshotRepo(target) if target else None
        # Called with the path of a card found by detection; None keeps the configured path
        self.on_card_found = on_card_found
        self.events: deque[dict] = deque(maxlen=20)
        self._stop = threading.Event()
        # True while the views write to the clone: the card itself does not change then
        self.on_clone = False
        # Called after a card was connected and its snapshot was taken
        self.on_connect = None

    def require(self) -> SnapshotRepo:
        if self.repo is None:
            raise HTTPException(409, "no backup folder configured")
        return self.repo

    def card_present(self) -> bool:
        # While the card is being unmounted or remounted the mount point can refuse access
        try:
            return (self.card.root / "bb2-stng.mml").is_file() or (self.card.root / "Projects").is_dir()
        except OSError:
            return False

    def auto_snapshot(self, reason: str, setting: str) -> None:
        repo = self.repo
        if repo is None or not repo.initialized or not self.card_present():
            return
        if not getattr(repo.config(), setting):
            return
        try:
            commit = repo.snapshot(self.card.root, reason, automatic=True)
            self.record(reason, commit)
        except (SnapshotError, OSError) as exc:
            self.event(f"{reason} failed: {exc}")

    def event(self, text: str) -> None:
        self.events.appendleft({"time": time.strftime("%H:%M:%S"), "text": text})

    def record(self, reason: str, commit) -> None:
        if commit:
            self.event(f"Snapshot created ({commit.subject})")
        else:
            self.event(f"{reason}: no changes since the last snapshot, no snapshot created")

    def unreachable(self) -> bool:
        """A backup folder is set but cannot be used, for example a drive that is not connected."""
        return self.repo is not None and not self.repo.initialized

    def before_write(self, what: str, force: bool = False) -> None:
        repo = self.repo
        if repo is None or (self.on_clone and not force):
            return
        if not repo.initialized:
            # Without the snapshot the write would not be undoable; the drive may just be unplugged
            raise SnapshotError(BACKUP_UNREACHABLE.format(target=repo.target))
        if repo.config().snapshot_before_write:
            # A failing snapshot blocks the write
            reason = f"Before {what}"
            self.record(reason, repo.snapshot(self.card.root, reason, automatic=True))

    def after_write(self, what: str, force: bool = False) -> None:
        repo = self.repo
        if repo is None or not repo.initialized or not repo.config().snapshot_after_write:
            return
        if self.on_clone and not force:
            return
        try:
            reason = f"After {what}"
            self.record(reason, repo.snapshot(self.card.root, reason, automatic=True))
        except (SnapshotError, OSError) as exc:
            # The card is already written, a failing snapshot only gets reported
            self.event(f"After {what} failed: {exc}")

    def watch(self) -> None:
        present = False
        last_claim = 0.0
        while not self._stop.is_set():
            try:
                repo = self.repo
                if repo is not None and repo.initialized and time.time() - last_claim > 60:
                    repo.claim()
                    last_claim = time.time()
                now = self.card_present()
                if not now and self.on_card_found is not None:
                    cards = find_cards()
                    if cards:
                        self.on_card_found(cards[0])
                        self.event(f"Card found at {cards[0]}")
                        now = self.card_present()
                if now and not present:
                    self.auto_snapshot("Card connected", "snapshot_on_connect")
                    if self.on_connect is not None:
                        self.on_connect()
                present = now
            except Exception as exc:  # noqa: BLE001 - the watcher must survive any error
                self.event(f"Card watcher error: {exc}")
            self._stop.wait(5)

    def stop(self) -> None:
        self._stop.set()
        if self.repo is not None:
            self.repo.release()


PROGRAM_FOLDER_MESSAGE = (
    "the backup folder must not be inside the blackbook folder: an update or a new installation "
    "could delete it. Choose a folder outside, for example in your documents folder."
)


def inside_program(path: Path) -> bool:
    """True when path is the blackbook installation folder or inside it."""
    resolved = path.expanduser().resolve()
    program = settings.REPO_DIR.resolve()
    return resolved == program or resolved.is_relative_to(program)


def code_commit() -> str:
    """Short commit id of the blackbook checkout, empty outside a git checkout."""
    try:
        result = subprocess.run(
            [git_executable() or "git", "-C", str(settings.REPO_DIR), "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, timeout=5, check=True,
        )
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def create_app(
    card_root: Path,
    libraries: list[Path],
    backup_dir: Path,
    snapshot_target: Path | None = None,
    inbox_dir: Path | None = None,
    detect_card: bool = False,
) -> FastAPI:
    started_commit = code_commit()
    started_at = time.time()
    # The physical card; snapshots, eject and the card watcher always work on it
    phys = Card(card_root)
    # The source all views read and write: the card, or the local clone of the card
    card = Card(card_root)
    source = {"name": "card"}
    sources = Sources(card, libraries, inbox_dir or settings.REPO_DIR / ".blackbook" / "inbox")
    sources.set_libraries([Path(p) for p in settings.get("libraries", []) or []])
    backup = Backup(backup_dir, card.root)
    target = snapshot_target or (Path(settings.get("backup_target")) if settings.get("backup_target") else None)

    def point_at(root: Path) -> None:
        card.root = root.resolve()
        sources.roots["card"] = card.root
        backup.card_root = card.root

    def use_card(path: Path) -> None:
        """Point everything at a card that was found after the start."""
        phys.root = path.resolve()
        settings.set_value("card_path", str(phys.root))
        if source["name"] == "card":
            point_at(phys.root)

    snapshots = SnapshotService(phys, target, use_card if detect_card else None)

    def clone_sync() -> CloneSync | None:
        repo = snapshots.repo
        return CloneSync(repo.target) if repo is not None and repo.initialized else None

    def active_present() -> bool:
        """Whether the current source can be read and written."""
        if source["name"] == "clone":
            return card.root.is_dir()
        return snapshots.card_present()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        watcher = threading.Thread(target=snapshots.watch, name="card-watcher", daemon=True)
        watcher.start()
        yield
        snapshots.stop()

    app = FastAPI(title="blackbook", lifespan=lifespan)
    app.state.restart_requested = False
    # One write to the card at a time; a second click while a save runs gets a clear answer instead of a race
    write_lock = threading.Lock()
    # Format, hash and small waveform per WAV, next to the settings, so tests stay in their own folder
    wav_cache = wavcache.WavCache(settings.SETTINGS_PATH.parent / "cache" / "wavcache.json")
    samplemeta.store = wav_cache

    def backup_meta(path: Path) -> None:
        # The first version of this session goes to the local backup folder, like every changed card file
        if path.resolve().is_relative_to(backup.card_root.resolve()):
            backup.save(path)

    samplemeta.before_save = backup_meta
    progress: dict = {"active": False, "what": "", "step": "", "done": 0, "total": 0}

    @app.middleware("http")
    async def own_page_only(request: Request, call_next):
        reason = foreign_request(request.headers)
        if reason:
            log.warning("refused %s %s from another site (%s)", request.method, request.url.path, reason)
            return JSONResponse({"detail": "Requests from other web sites are refused."}, status_code=403)
        return await call_next(request)

    @app.middleware("http")
    async def one_write_at_a_time(request: Request, call_next):
        path = request.url.path
        if request.method not in WRITE_METHODS or not card_write(path):
            return await call_next(request)
        if not write_lock.acquire(blocking=False):
            log.warning("refused %s %s: another write is running (%s)", request.method, path, progress["what"])
            detail = f"Another save is still running ({progress['what']}). Wait until it has finished."
            return JSONResponse({"detail": detail}, status_code=409)
        progress.update(active=True, what=card_write(path), step="Starting", done=0, total=0)
        try:
            return await call_next(request)
        finally:
            progress.update(active=False, step="", done=0, total=0)
            write_lock.release()

    def report(step: str, done: int, total: int) -> None:
        progress.update(step=step, done=done, total=total)

    @app.middleware("http")
    async def log_requests(request: Request, call_next):
        started = time.monotonic()
        path = request.url.path
        try:
            response = await call_next(request)
        except Exception:
            log.exception("%s %s failed", request.method, path)
            raise
        seconds = time.monotonic() - started
        if path == "/favicon.ico":
            return response
        quiet = request.method == "GET" and (path == "/" or path.startswith(QUIET_PATHS))
        if response.status_code >= 400 or seconds > 2 or (request.method != "GET" and not quiet):
            level = logging.WARNING if response.status_code >= 400 else logging.INFO
            log.log(level, "%s %s -> %d in %.2f s", request.method, path, response.status_code, seconds)
        elif not quiet and seconds > 0.5:
            log.info("%s %s -> %d in %.2f s", request.method, path, response.status_code, seconds)
        return response

    @app.get("/api/progress")
    def write_progress() -> dict:
        return dict(progress)

    @app.get("/api/log")
    def log_lines(lines: int = 300) -> dict:
        return {"path": str(applog.LOG_PATH), "lines": applog.tail(max(1, min(lines, 2000)))}

    @app.middleware("http")
    async def revalidate_ui(request: Request, call_next):
        response = await call_next(request)
        # The browser asks again for the page and its scripts each time (cheap with the ETag), so an
        # update or a new version on disk is never hidden behind a cached copy
        path = request.url.path
        # Audio too: a WAV can be overwritten or renamed while the page is open
        if path == "/" or path.startswith("/static/") or path in ("/api/audio", "/api/pcm"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.middleware("http")
    async def flush_after_write(request: Request, call_next):
        response = await call_next(request)
        # Audio edit sessions live in memory until saved to the local inbox or written to the card
        path = request.url.path
        in_memory = path.startswith("/api/audio-edit/") and not path.endswith("/write")
        if request.method in WRITE_METHODS and not in_memory:
            await run_in_threadpool(flush_to_disk)
        return response

    @app.exception_handler(ET.ParseError)
    async def damaged_xml(_request: Request, _exc: ET.ParseError) -> JSONResponse:
        return JSONResponse({"detail": DAMAGED_XML.format(name="The XML file")}, status_code=422)

    @app.exception_handler(SnapshotError)
    async def snapshot_failed(request: Request, exc: SnapshotError) -> JSONResponse:
        # A snapshot before a write failed (instance lock, git missing): the write did not happen
        log.warning("%s %s: snapshot failed: %s", request.method, request.url.path, exc)
        return JSONResponse({"detail": f"Nothing was written, the snapshot before failed: {exc}"}, status_code=409)

    @app.exception_handler(PermissionError)
    async def outside_allowed(_request: Request, exc: PermissionError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=403)

    def make_base(body: BuildIn) -> builder.Base | None:
        if not body.base_ref or body.mode == "new":
            return None
        if body.mode not in ("edit", "copy"):
            raise HTTPException(400, f"unknown mode: {body.mode}")
        try:
            base = builder.Base.load(card.patch_dir(body.base_ref), body.mode)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        if not base.text.strip():
            raise HTTPException(422, DAMAGED_XML.format(name="patch.xml"))
        return base

    def multisample_zone(z: ZoneIn) -> builder.MultisampleZone:
        return builder.MultisampleZone(
            source=sources.resolve(z.source) if z.source else None,
            zone=Zone(
                source=z.source or "",
                root=z.root,
                key_low=z.key_low,
                key_high=z.key_high,
                vel_low=z.vel_low,
                vel_high=z.vel_high,
                vel_root=z.vel_root,
            ),
            start=z.start,
            length=z.length,
            loop_start=z.loop_start,
            loop_end=z.loop_end,
            cell=z.cell,
        )

    def make_plan(body: BuildIn) -> builder.Plan:
        base = make_base(body)
        if body.type in ("oneshot", "loop"):
            pads = {
                p.slot: builder.Pad(
                    source=sources.resolve(p.source) if p.source else None,
                    gain=p.gain,
                    pitch=p.pitch,
                    pan=p.pan,
                    choke_group=p.choke_group,
                    reverse=p.reverse,
                    loop_mode=p.loop_mode,
                    params=p.params,
                    start=p.start,
                    length=p.length,
                )
                for p in body.pads
            }
            if body.type == "loop":
                groups = (
                    None
                    if body.groups is None
                    else [builder.LoopGroup(g.name.strip(), g.mask, g.quant) for g in body.groups]
                )
                return builder.plan_loop(card, builder.LoopSpec(body.name.strip(), body.tags, pads, groups), base)
            spec = builder.OneShotSpec(body.name.strip(), body.tags, pads, body.track_gain)
            return builder.plan_oneshot(card, spec, base)
        if body.type in ("shredder", "slicer"):
            pad = next((p for p in body.pads if p.slot == 0), None)
            shredder_pad = (
                None
                if pad is None
                else builder.Pad(
                    source=sources.resolve(pad.source) if pad.source else None, params=pad.params, slices=pad.slices
                )
            )
            spec = builder.ShredderSpec(
                body.name.strip(), body.tags, shredder_pad, body.track_gain, slicer=body.type == "slicer"
            )
            return builder.plan_shredder(card, spec, base)
        if body.type == "multisample":
            zones = [multisample_zone(z) for z in body.zones]
            spec = builder.MultisampleSpec(
                body.name.strip(), body.tags, zones, body.track_gain, body.gain, params=body.params
            )
            return builder.plan_multisample(card, spec, base)
        raise HTTPException(400, f"unknown patch type: {body.type}")

    # ---------- import of files dropped from outside the browser ----------

    def import_folder(root: str, path: str) -> Path:
        if root not in ("card", "inbox"):
            raise HTTPException(403, "files can only be imported into the card or the inbox")
        if root == "card":
            if not active_present():
                raise HTTPException(409, "card not connected")
            first = path.strip("/").split("/")[0].casefold()
            if first in ("patches", ""):
                raise HTTPException(403, "choose a folder on the card first, factory patches are read only")
        folder = sources.resolve(f"{root}:{path}")
        return folder

    @app.post("/api/import/prepare")
    def import_prepare(body: ImportPrepareIn) -> dict:
        folder = import_folder(body.root, body.path)
        if body.root == "card":
            snapshots.before_write(f"importing into {body.path.strip('/')}")
        return {"folder": str(folder)}

    @app.post("/api/import/done")
    def import_done(body: ImportPrepareIn) -> dict:
        """End of an import of several files: the snapshot after the write."""
        if body.root == "card":
            snapshots.after_write(f"importing into {body.path.strip('/')}")
        return {"ok": True}

    @app.post("/api/import")
    async def import_file(request: Request, root: str, name: str, path: str = "") -> dict:
        folder = import_folder(root, path)
        data = await request.body()
        if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
            raise HTTPException(400, f"{name} is not a WAV file")
        folder.mkdir(parents=True, exist_ok=True)

        filename = import_name(name)
        target = folder / filename
        n = 2
        while target.exists():
            if target.read_bytes() == data:
                break
            target = folder / f"{Path(filename).stem}_{n}.wav"
            n += 1
        if not target.exists():
            target.write_bytes(data)
            try:
                read_info(target)
            except (WavError, OSError) as exc:
                target.unlink()
                raise HTTPException(400, f"{name}: {exc}") from exc
            if root == "card":
                backup.record_created(target)

        rel = target.relative_to(sources.roots[root]).as_posix()
        return {"source": f"{root}:{rel}", "name": target.name}

    @app.get("/api/card/status")
    def card_status() -> dict:
        return {
            "present": snapshots.card_present(),
            "source": source["name"],
            "available": active_present(),
            "sync": sync_state(),
        }

    @app.post("/api/card/eject")
    def card_eject() -> dict:
        if not snapshots.card_present():
            raise HTTPException(409, "no card connected")
        try:
            eject(phys.root)
        except EjectError as exc:
            raise HTTPException(409, str(exc)) from exc
        except (OSError, subprocess.SubprocessError) as exc:
            raise HTTPException(500, f"eject failed: {exc}") from exc
        snapshots.event("Card ejected")
        return {"ejected": str(phys.root)}

    @app.get("/api/info")
    def info() -> dict:
        return {
            "card": str(card.root),
            "roots": [{"id": k, "path": str(v)} for k, v in sources.roots.items()],
            "backup": str(backup.dir),
            "commit": started_commit,
            "backup_ready": bool(snapshots.repo and snapshots.repo.initialized),
            "backup_unreachable": str(snapshots.repo.target) if snapshots.unreachable() else None,
            "first_start": not settings.get("welcome_done", False),
            "version": updater.__version__,
            "system": f"{platform.system()} {platform.release()}".strip(),
            "dev_checkout": updater.is_git_checkout(),
            "git_available": git_executable() is not None,
            "suggested_backup": str(default_target()),
            "current_commit": code_commit(),
            "pid": os.getpid(),
            "started_at": started_at,
        }

    @app.get("/api/patches")
    def patches() -> list[dict]:
        return [asdict(p) | {"is_user": p.is_user} for p in card.patches()]

    @app.get("/api/tags")
    def tags() -> list[str]:
        used = card.load_index("Patches").all_tags() | card.load_index("UserPatches").all_tags()
        return sorted(set(FACTORY_TAGS) | used, key=str.casefold)

    @app.get("/api/patch")
    def patch(ref: str) -> dict:
        try:
            track_type, samples = card.patch_samples(ref)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ET.ParseError as exc:
            raise HTTPException(422, DAMAGED_XML.format(name="patch.xml")) from exc
        patch_dir = card.patch_dir(ref)
        preview = patch_dir / "preview.wav"
        root = ref.replace("/", "\\").split("\\")[0]
        return {
            "ref": ref,
            "track_type": track_type,
            "tags": card.load_index(root).tags_for(ref),
            "preview": "card:" + card.relative(preview) if preview.is_file() else None,
            "samples": [
                {
                    "filename": s.filename,
                    "source": "card:" + s.resolved if s.resolved else None,
                    "samlen": s.samlen,
                    "slot": s.slot,
                    "root": int(s.attrs.get("rootnote", 0)),
                    "root_name": note_name(int(s.attrs.get("rootnote", 0))),
                    "key_low": int(s.attrs.get("keyrangebottom", 0)),
                    "key_high": int(s.attrs.get("keyrangetop", 0)),
                    "vel_low": int(s.attrs.get("velrangebottom", 0)),
                    "vel_high": int(s.attrs.get("velrangetop", 0)),
                }
                for s in samples
            ],
            "projects": projects_using(card.relative(patch_dir)),
        }

    def projects_using(folder_rel: str) -> list[str]:
        """Projects with a sample reference into the card folder folder_rel (only project files are read)."""
        prefix = folder_rel.strip("/").casefold() + "/"
        names = []
        for xml_rel, kind in xml_files(card.root):
            if kind != "project":
                continue
            try:
                text = (card.root / xml_rel).read_bytes().decode("utf-8-sig", errors="replace")
            except OSError:
                continue
            for filename in re.findall(r'<cell type="samasst">\s*<params[^>]*?filename="([^"]+)"', text):
                if not filename.endswith("\\") and reference_target(filename, xml_rel).startswith(prefix):
                    names.append(xml_rel.split("/")[1])
                    break
        return sorted(names, key=str.casefold)

    editor = audioedit.Editor()

    def edit_session(session_id: str) -> audioedit.Session:
        try:
            return editor.get(session_id)
        except audioedit.EditError as exc:
            raise HTTPException(404, str(exc)) from exc

    @app.get("/api/pcm")
    def pcm(src: str) -> Response:
        """Audio of a WAV as interleaved float32 for the waveform view."""
        path = sources.resolve(src)
        try:
            info = read_info(path)
            data, rate = read_audio(path, info)
        except (WavError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        headers = {"X-Sample-Rate": str(rate), "X-Channels": str(data.shape[1])}
        return Response(audioedit.pcm_bytes(data), media_type="application/octet-stream", headers=headers)

    stretched: dict[tuple, tuple[np.ndarray, int]] = {}

    @app.get("/api/pcm/stretch")
    def pcm_stretch(src: str, length: int) -> Response:
        """Audio of a WAV stretched to `length` frames without a change of pitch, as /api/pcm."""
        path = sources.resolve(src)
        try:
            key = (str(path), path.stat().st_mtime_ns, length)
            if key not in stretched:
                info = read_info(path)
                data, rate = read_audio(path, info)
                stretched[key] = (stretch.stretch(data, length), rate)
                while len(stretched) > 12:
                    stretched.pop(next(iter(stretched)))
            data, rate = stretched[key]
        except (WavError, OSError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc
        headers = {"X-Sample-Rate": str(rate), "X-Channels": str(data.shape[1])}
        return Response(audioedit.pcm_bytes(data), media_type="application/octet-stream", headers=headers)

    @app.post("/api/audio-edit/open")
    def audio_edit_open(body: EditOpenIn) -> dict:
        try:
            return editor.open(sources.resolve(body.source), body.source).state()
        except audioedit.EditError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/api/audio-edit/{session_id}/pcm")
    def audio_edit_pcm(session_id: str) -> Response:
        session = edit_session(session_id)
        return Response(audioedit.pcm_bytes(session.data), media_type="application/octet-stream")

    @app.post("/api/audio-edit/{session_id}/op")
    def audio_edit_op(session_id: str, body: EditOpIn) -> dict:
        session = edit_session(session_id)
        try:
            editor.apply(session, body.op, body.start, body.end, body.value)
        except audioedit.EditError as exc:
            raise HTTPException(400, str(exc)) from exc
        return session.state()

    @app.post("/api/audio-edit/{session_id}/markers")
    def audio_edit_markers(session_id: str, body: EditMarkersIn) -> dict:
        """Cue markers and loop of the edit as one undo step, written into the WAV on save."""
        session = edit_session(session_id)
        if body.loop is not None and len(body.loop) != 2:
            raise HTTPException(400, "loop needs a start and an end")
        try:
            editor.set_markers(session, body.markers, tuple(body.loop) if body.loop else None)
        except audioedit.EditError as exc:
            raise HTTPException(400, str(exc)) from exc
        return session.state()

    @app.post("/api/audio-edit/{session_id}/auto")
    def audio_edit_auto(session_id: str, body: EditAutoIn) -> dict:
        """Auto trim (silence at both ends) or auto gain (loudest peak to a level) as one undo step."""
        session = edit_session(session_id)
        try:
            if body.kind == "trim":
                editor.auto_trim(session, audioedit.TRIM_THRESHOLD_DB if body.value is None else body.value)
            elif body.kind == "gain":
                editor.auto_gain(session, audioedit.AUTO_GAIN_DB if body.value is None else min(0.0, body.value))
            else:
                raise HTTPException(400, f"unknown kind: {body.kind}")
        except audioedit.EditError as exc:
            raise HTTPException(400, str(exc)) from exc
        return session.state()

    @app.get("/api/audio-edit/{session_id}/bpm")
    def audio_edit_bpm(session_id: str) -> dict:
        """Tempo estimate of the audio as it is in the editor, edits included."""
        session = edit_session(session_id)
        data = session.data
        return bpm.estimate(data.mean(axis=1).astype(np.float32), session.sample_rate, len(data) / session.sample_rate)

    @app.post("/api/audio-edit/{session_id}/undo")
    def audio_edit_undo(session_id: str) -> dict:
        session = edit_session(session_id)
        editor.undo(session)
        return session.state()

    @app.post("/api/audio-edit/{session_id}/redo")
    def audio_edit_redo(session_id: str) -> dict:
        session = edit_session(session_id)
        editor.redo(session)
        return session.state()

    @app.post("/api/audio-edit/{session_id}/save")
    def audio_edit_save(session_id: str) -> dict:
        """Store the edited audio in the inbox; a patch save copies it into the patch folder."""
        session = edit_session(session_id)
        folder = sources.roots["inbox"] / "edits"
        folder.mkdir(parents=True, exist_ok=True)
        stem = Path(session.name).stem
        if not stem.endswith("_edit"):
            stem += "_edit"
        target = audioedit.free_name(folder, stem)
        try:
            original = sources.resolve(session.source)
        except HTTPException:
            original = None
        try:
            audioedit.save_session(target, session, original)
        except (audioedit.EditError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        editor.close(session_id)
        rel = target.relative_to(sources.roots["inbox"]).as_posix()
        return {"source": f"inbox:{rel}", "name": target.name, "frames": len(session.data)}

    def card_target(session: audioedit.Session) -> tuple[Path, str]:
        """Path on the card and card relative path of the WAV a session was opened from."""
        root_id = session.source.partition(":")[0]
        if root_id != "card":
            raise HTTPException(400, "only samples on the card can be written back to the card")
        if not active_present():
            raise HTTPException(409, "card not connected")
        path = sources.resolve(session.source)
        return path, card.relative(path)

    def overwrite_block(rel: str) -> str:
        if rel.split("/")[0].casefold() == "patches":
            return "Factory samples are never changed. Save the edit as a new file instead."
        return ""

    def reference_changes(rel: str, session: audioedit.Session) -> list[dict]:
        result: list[dict] = []
        frames = len(session.data)
        for ref in find_references(card.root, rel):
            raw = (card.root / ref.xml).read_bytes()
            text = raw.decode("utf-8-sig", errors="replace")
            _new, changes = sampleupdate.adjust_text(text, ref.xml, rel, frames, session.map_position)
            if any(r["xml"] == ref.xml for r in result):
                continue
            result.append({
                "xml": ref.xml,
                "kind": ref.kind,
                "changes": [sampleupdate.describe(c) for c in changes],
            })
        return result

    def edited_name_target(path: Path, rel: str) -> Path:
        folder = path.parent
        if overwrite_block(rel):
            folder = card.root / "Samples" / "Edited"
        stem = path.stem if path.stem.endswith("_edit") else path.stem + "_edit"
        return audioedit.free_name(folder, stem)

    @app.get("/api/audio-edit/{session_id}/impact")
    def audio_edit_impact(session_id: str) -> dict:
        """What saving to the card would do: target of a new file, or the files an overwrite adjusts."""
        session = edit_session(session_id)
        path, rel = card_target(session)
        block = overwrite_block(rel)
        try:
            frames_before = read_info(path).frames
        except (WavError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {
            "path": rel,
            "new_file": card.relative(edited_name_target(path, rel)),
            "can_overwrite": not block,
            "reason": block,
            "frames_before": frames_before,
            "frames_after": len(session.data),
            "references": [] if block else reference_changes(rel, session),
            "cache": path.with_name(path.name + ".pk").is_file(),
        }

    @app.post("/api/audio-edit/{session_id}/write")
    def audio_edit_write(session_id: str, body: EditWriteIn) -> dict:
        """Write the edit to the card, as a new file next to the original or over the original."""
        session = edit_session(session_id)
        path, rel = card_target(session)
        if body.mode == "new":
            target = edited_name_target(path, rel)
            what = f"saving edited sample {card.relative(target.parent)}/{target.name}"
            snapshots.before_write(what)
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                audioedit.save_session(target, session, path)
            except (audioedit.EditError, OSError) as exc:
                raise HTTPException(400, str(exc)) from exc
            backup.record_created(target)
            snapshots.after_write(what)
            editor.close(session_id)
            new_rel = card.relative(target)
            return {"source": f"card:{new_rel}", "path": new_rel, "name": target.name, "adjusted": []}
        if body.mode != "overwrite":
            raise HTTPException(400, f"unknown mode: {body.mode}")
        block = overwrite_block(rel)
        if block:
            raise HTTPException(403, block)
        what = f"overwriting {rel}"
        snapshots.before_write(what)
        try:
            adjusted = overwrite_original(path, rel, session)
        except (audioedit.EditError, OSError, UnicodeDecodeError) as exc:
            raise HTTPException(400, str(exc)) from exc
        snapshots.after_write(what)
        editor.close(session_id)
        return {"source": session.source, "path": rel, "name": path.name, "adjusted": adjusted}

    def overwrite_original(path: Path, rel: str, session: audioedit.Session) -> list[str]:
        """Write the session over its file and adjust positions in every patch and project using it."""
        frames = len(session.data)
        adjusted: list[str] = []
        updates: list[tuple[Path, bytes]] = []
        for ref in find_references(card.root, rel):
            xml_path = card.root / ref.xml
            if any(p == xml_path for p, _ in updates):
                continue
            raw = xml_path.read_bytes()
            bom = raw.startswith(b"\xef\xbb\xbf")
            text = raw.decode("utf-8-sig")
            new_text, _changes = sampleupdate.adjust_text(text, ref.xml, rel, frames, session.map_position)
            if new_text != text:
                updates.append((xml_path, (b"\xef\xbb\xbf" if bom else b"") + new_text.encode("utf-8")))
        backup.save(path)
        audioedit.rewrite_wav(path, session)
        for xml_path, data in updates:
            backup.save(xml_path)
            tmp = xml_path.with_name(xml_path.name + ".blackbook-tmp")
            tmp.write_bytes(data)
            tmp.replace(xml_path)
            adjusted.append(card.relative(xml_path))
        cache = path.with_name(path.name + ".pk")
        if cache.is_file():
            cache.unlink()
        samplemeta.SampleMeta(card.root).refresh_hash(rel)
        return adjusted

    @app.post("/api/sample/rename")
    def sample_rename(body: RenameIn) -> dict:
        """Rename a WAV on the card and every reference to it. Without apply only lists what would change."""
        if body.source.partition(":")[0] != "card":
            raise HTTPException(400, "only samples on the card can be renamed here")
        if not active_present():
            raise HTTPException(409, "card not connected")
        path = sources.resolve(body.source)
        if not path.is_file() or path.suffix.lower() != ".wav":
            raise HTTPException(404, "WAV file not found")
        rel = card.relative(path)
        block = overwrite_block(rel)
        if block:
            raise HTTPException(403, "Factory samples are never renamed.")
        new_name = body.name.strip()
        if not new_name.lower().endswith(".wav"):
            new_name += ".wav"
        errors, warnings = validate_name(new_name, 64)
        if new_name.casefold() == "preview.wav":
            errors.append("preview.wav is reserved for the patch preview")
        if new_name == path.name:
            errors.append("the name is unchanged")
        clash = [p for p in path.parent.iterdir() if p.name.casefold() == new_name.casefold() and p != path]
        if clash:
            errors.append(f"{clash[0].name} already exists in this folder")
        if errors:
            raise HTTPException(400, "; ".join(errors))
        target = path.with_name(new_name)
        updates = rename_updates(rel, new_name)
        cache = path.with_name(path.name + ".pk")
        summary = {
            "path": rel,
            "new_path": card.relative(target.parent) + "/" + new_name,
            "warnings": warnings,
            "references": [{"xml": card.relative(u[0]), "kind": u[3], "count": u[2]} for u in updates],
            "cache": cache.is_file(),
        }
        if not body.apply:
            return summary
        what = f"renaming {rel} to {new_name}"
        snapshots.before_write(what)
        try:
            apply_rename(path, target, updates)
        except OSError as exc:
            raise HTTPException(400, f"renaming failed: {exc}") from exc
        snapshots.after_write(what)
        new_source = "card:" + card.relative(target)
        return {**summary, "source": new_source, "name": new_name}

    def rename_updates(rel: str, new_name: str) -> list[tuple[Path, bytes, int, str]]:
        """New text of every XML that references rel when the file is called new_name."""
        updates: list[tuple[Path, bytes, int, str]] = []
        for ref in find_references(card.root, rel):
            xml_path = card.root / ref.xml
            if any(u[0] == xml_path for u in updates):
                continue
            raw = xml_path.read_bytes()
            bom = raw.startswith(b"\xef\xbb\xbf")
            text = raw.decode("utf-8-sig")
            new_text, count = sampleupdate.rename_in_text(text, ref.xml, rel, new_name)
            if count:
                updates.append((xml_path, (b"\xef\xbb\xbf" if bom else b"") + new_text.encode("utf-8"), count, ref.kind))
        return updates

    def apply_rename(path: Path, target: Path, updates: list[tuple[Path, bytes, int, str]]) -> None:
        rel = card.relative(path)
        for xml_path, _data, _count, _kind in updates:
            backup.save(xml_path)
        backup.save(path)
        if target.exists() and target.name.casefold() != path.name.casefold():
            raise OSError(f"{target.name} already exists")
        # Through a temporary name, so a change of upper and lower case works on FAT32 and exFAT
        temp = path.with_name(path.name + ".blackbook-rename")
        path.rename(temp)
        temp.rename(target)
        backup.record_created(target)
        write_updates(updates)
        cache = path.with_name(path.name + ".pk")
        if cache.is_file():
            cache.unlink()
        samplemeta.SampleMeta(card.root).move(rel, card.relative(target))
        new_source = "card:" + card.relative(target)
        for session in editor.sessions.values():
            if session.source == "card:" + rel:
                session.source = new_source
                session.name = target.name

    @app.post("/api/samples/rename")
    def samples_rename(body: BatchRenameIn) -> dict:
        """Rename several samples by the name scheme, each in its folder, with every reference.

        Device, type, tags and key come from common where given, else from the info of each file; the
        info of each renamed file is updated to match. Without apply only lists the new names."""
        targets = [card_wav(source) for source in body.sources]
        blocked = [rel for _path, rel in targets if overwrite_block(rel)]
        if blocked:
            raise HTTPException(403, "Factory samples are never renamed: " + ", ".join(blocked[:3]))
        meta = samplemeta.SampleMeta(card.root)
        stored = meta.load()
        common = {k: v for k, v in body.common.items() if k in ("device", "type", "tags", "key") and v not in (None, "", [])}
        items = []
        folders: dict[str, list[str]] = {}
        for path, rel in targets:
            own = stored.get(meta.find(stored, rel) or rel, {})
            fields = {k: own.get(k) for k in ("device", "type", "tags", "bpm", "key") if own.get(k) not in (None, "", [])}
            items.append({"path": rel, "fields": {**fields, **common}})
            folder = rel.rpartition("/")[0]
            if folder not in folders:
                folders[folder] = [p.name for p in path.parent.iterdir()]
        plans = naming.batch_names(items, body.use_bpm, folders)
        summary = {"items": [
            {"path": p["path"], "name": p["name"], "new_name": p["new_name"], "reason": p["reason"],
             "too_long": len(p["new_name"]) > naming.DISPLAY_LENGTH}
            for p in plans
        ]}
        todo = [p for p in plans if p["new_name"]]
        if not body.apply or not todo:
            return summary
        what = f"renaming {len(todo)} sample{'s' if len(todo) > 1 else ''} by the name scheme"
        snapshots.before_write(what)
        if meta.path.is_file():
            backup.save(meta.path)
        renamed = []
        try:
            for index, plan in enumerate(todo):
                report(plan["path"], index, len(todo))
                path = card.root / plan["path"]
                target = path.with_name(plan["new_name"])
                apply_rename(path, target, rename_updates(plan["path"], plan["new_name"]))
                new_rel = card.relative(target)
                info = {k: plan["fields"].get(k) for k in ("device", "type", "tags", "key")}
                samplemeta.SampleMeta(card.root).update(new_rel, info)
                renamed.append({"path": plan["path"], "new_path": new_rel, "source": "card:" + new_rel})
        except (OSError, ValueError) as exc:
            raise HTTPException(400, f"renaming failed after {len(renamed)} files: {exc}") from exc
        snapshots.after_write(what)
        return summary | {"renamed": renamed}

    @app.get("/api/samples")
    def samples_index(factory: bool = False) -> list[dict]:
        """Every WAV on the card with the patches and projects that use it."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        items = samplemeta.SampleMeta(card.root).attach(samplelib.sample_index(card.root, factory, wav_cache))
        wav_cache.save()
        return items

    def library_list() -> list[dict]:
        fixed = set(sources.fixed)
        return [{"id": key, "path": str(path), "name": path.name, "exists": path.is_dir(), "fixed": path in fixed}
                for key, path in sources.libraries()]

    @app.get("/api/libraries")
    def libraries_get() -> list[dict]:
        """Sample folders on the computer: from --library (fixed) and from the settings."""
        return library_list()

    @app.put("/api/libraries")
    def libraries_put(body: LibrariesIn) -> list[dict]:
        """Store the sample folders of the settings. blackbook only reads them, it never writes there."""
        clean: list[str] = []
        for raw in body.paths:
            text = raw.strip()
            if not text:
                continue
            path = Path(text).expanduser()
            if not path.is_absolute():
                raise HTTPException(400, f"{text}: give the full path of the folder")
            path = path.resolve()
            if not path.is_dir():
                raise HTTPException(400, f"{path}: folder not found")
            # The backup folder holds the snapshots and the clone of the card
            guarded = [phys.root, card.root] + ([snapshots.repo.target.resolve()] if snapshots.repo is not None else [])
            for root in guarded:
                if path == root or path.is_relative_to(root) or root.is_relative_to(path):
                    raise HTTPException(400, f"{path}: the card, the backup folder with the clone and folders that hold them cannot be a library")
            if str(path) not in clean and path not in sources.fixed:
                clean.append(str(path))
        settings.set_value("libraries", clean)
        sources.set_libraries([Path(p) for p in clean])
        return library_list()

    @app.get("/api/library/{root}/samples")
    def library_samples(root: str) -> dict:
        """Every WAV of a sample folder on the computer, with the files on the card that have the same audio."""
        base = dict(sources.libraries()).get(root)
        if base is None:
            raise HTTPException(404, f"unknown library: {root}")
        if not base.is_dir():
            raise HTTPException(404, f"{base}: folder not found")
        items = samplelib.library_index(root, base, wav_cache)
        same: dict[str, list[str]] = {}
        if active_present():
            card_items = samplelib.sample_index(card.root, cache=wav_cache)
            same = samplemeta.on_card(card.root, base, items, card_items)
        for item in items:
            item["on_card"] = same.get(item["source"], [])
        wav_cache.save()
        return {"id": root, "path": str(base), "items": items}

    @app.get("/api/samples/peaks")
    def samples_peaks(src: Annotated[list[str] | None, Query()] = None) -> dict:
        """Small waveforms of samples on the card, in the inbox or a library, from the local cache or read once."""
        paths: dict[str, Path] = {}
        for source in (src or [])[:200]:
            try:
                path = sources.resolve(source)
            except HTTPException:
                continue
            if path.suffix.lower() == ".wav":
                paths[source] = path
        found = wavcache.peaks_for(wav_cache, list(paths.values()))
        return {source: found.get(str(path)) for source, path in paths.items()}

    @app.get("/api/samples/duplicates")
    def samples_duplicates() -> list[list[str]]:
        """Groups of user samples with identical audio, whatever their names."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        return samplemeta.duplicate_groups(card.root, samplelib.sample_index(card.root, cache=wav_cache))

    def card_wav(source: str) -> tuple[Path, str]:
        if source.partition(":")[0] != "card":
            raise HTTPException(400, "only samples on the card")
        if not active_present():
            raise HTTPException(409, "card not connected")
        path = sources.resolve(source)
        if not path.is_file() or path.suffix.lower() != ".wav":
            raise HTTPException(404, "WAV file not found")
        return path, card.relative(path)

    @app.get("/api/sample/info")
    def sample_info(src: str) -> dict:
        """Format, metadata and identical files of one sample on the card."""
        path, rel = card_wav(src)
        try:
            info = read_info(path)
        except (WavError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        items = samplelib.sample_index(card.root, include_factory=True, cache=wav_cache)
        meta = samplemeta.SampleMeta(card.root)
        own = {k: v for k, v in meta.get(rel).items() if k in samplemeta.INFO_FIELDS}
        identical = []
        for other in samplemeta.identical_to(card.root, path, items):
            info_other = {k: v for k, v in meta.get(other).items() if k in samplemeta.INFO_FIELDS}
            identical.append({
                "path": other,
                "same_name": other.rsplit("/", 1)[-1].casefold() == path.name.casefold(),
                "same_info": info_other == own,
            })
        return {
            "path": rel,
            "format": info.describe(),
            "frames": info.frames,
            "duration": round(info.duration, 3),
            "size": path.stat().st_size,
            "hash": samplemeta.audio_hash(path),
            "meta": {k: v for k, v in samplemeta.SampleMeta(card.root).get(rel).items() if k in samplemeta.FIELDS},
            "identical": identical,
        }

    @app.put("/api/sample/meta")
    def sample_meta(body: SampleMetaIn) -> dict:
        """Store device, type, tags, tempo, key and notes of a sample in the metadata file of the card."""
        _path, rel = card_wav(body.source)
        meta = samplemeta.SampleMeta(card.root)
        if meta.path.is_file():
            backup.save(meta.path)
        try:
            entry = meta.update(rel, body.fields)
        except (OSError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {k: v for k, v in entry.items() if k in samplemeta.FIELDS}

    @app.get("/api/naming")
    def naming_get() -> dict:
        return naming.load()

    @app.put("/api/naming")
    def naming_put(body: dict) -> dict:
        try:
            return naming.save(body)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/api/sample/copy")
    def sample_copy(body: SampleCopyIn) -> dict:
        """Copy a WAV into a folder of the card under a new name, with its metadata. Patches and
        projects keep using the original. Without apply only checks the target and finds identical audio.
        A file from a sample folder on the computer is copied onto the card; its full path is the origin."""
        if body.source.partition(":")[0].startswith("lib"):
            if not active_present():
                raise HTTPException(409, "card not connected")
            path = sources.resolve(body.source)
            if not path.is_file() or path.suffix.lower() != ".wav":
                raise HTTPException(404, "WAV file not found")
            rel = str(path)
        else:
            path, rel = card_wav(body.source)
        folder = body.folder.strip().strip("/")
        if folder.split("/")[0] != "Samples" or ".." in folder.split("/"):
            raise HTTPException(400, "the target folder must lie under Samples/")
        name = body.name.strip()
        if not name.lower().endswith(".wav"):
            name += ".wav"
        errors, warnings = validate_name(name, naming.DISPLAY_LENGTH)
        if name.casefold() == "preview.wav":
            errors.append("preview.wav is reserved for the patch preview")
        target_dir = card.root / folder
        target = target_dir / name
        if target_dir.is_dir() and any(p.name.casefold() == name.casefold() for p in target_dir.iterdir()):
            errors.append(f"{name} already exists in {folder}")
        if errors:
            raise HTTPException(400, "; ".join(errors))
        items = samplelib.sample_index(card.root, cache=wav_cache)
        summary = {
            "path": rel,
            "new_path": f"{folder}/{name}",
            "warnings": warnings,
            "identical": samplemeta.identical_to(card.root, path, items),
        }
        if not body.apply:
            return summary
        what = f"copying {rel} to {folder}/{name}"
        snapshots.before_write(what)
        meta = samplemeta.SampleMeta(card.root)
        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(target.name + ".blackbook-tmp")
            shutil.copyfile(path, tmp)
            tmp.replace(target)
            backup.record_created(target)
            if meta.path.is_file():
                backup.save(meta.path)
            meta.copy(rel, f"{folder}/{name}", body.fields)
        except OSError as exc:
            raise HTTPException(400, f"copying failed: {exc}") from exc
        snapshots.after_write(what)
        return {**summary, "source": f"card:{folder}/{name}", "name": name}

    @app.post("/api/samples/batch")
    def samples_batch(body: SampleBatchIn) -> dict:
        """Auto trim and auto gain for several samples, each written over its original with every patch
        and project adjusted. One snapshot before and one after."""
        if not body.trim and not body.gain:
            raise HTTPException(400, "choose auto trim, auto gain or both")
        targets = [card_wav(source) for source in body.sources]
        blocked = [rel for _path, rel in targets if overwrite_block(rel)]
        if blocked:
            raise HTTPException(403, "factory samples are never changed: " + ", ".join(blocked[:3]))
        what = f"auto {'trim and gain' if body.trim and body.gain else 'trim' if body.trim else 'gain'} on {len(targets)} samples"
        snapshots.before_write(what)
        done: list[dict] = []
        skipped: list[dict] = []
        for index, (path, rel) in enumerate(targets):
            report(rel, index, len(targets))
            try:
                session = editor.open(path, "card:" + rel)
            except audioedit.EditError as exc:
                skipped.append({"path": rel, "reason": str(exc)})
                continue
            try:
                notes: list[str] = []
                if body.trim:
                    try:
                        start, end = editor.auto_trim(session, body.threshold)
                        notes.append(f"trimmed {start} frames at the start, {len(session.history[0]) - end} at the end")
                    except audioedit.EditError as exc:
                        notes.append(str(exc))
                if body.gain:
                    before = audioedit.peak_db(session.data)
                    editor.auto_gain(session, min(0.0, body.target))
                    notes.append(f"peak {before:.1f} to {body.target:.1f} dBFS" if before is not None else "silent")
                if session.position == 0:
                    skipped.append({"path": rel, "reason": "; ".join(notes) or "nothing to do"})
                    continue
                adjusted = overwrite_original(path, rel, session)
                done.append({"path": rel, "notes": notes, "adjusted": adjusted})
            except (audioedit.EditError, OSError, UnicodeDecodeError) as exc:
                skipped.append({"path": rel, "reason": str(exc)})
            finally:
                editor.close(session.id)
        snapshots.after_write(what)
        return {"done": done, "skipped": skipped}

    @app.post("/api/sample/delete")
    def sample_delete(body: SampleIn) -> dict:
        """Delete a WAV nobody uses. The file is copied to the local backup folder first."""
        if body.source.partition(":")[0] != "card":
            raise HTTPException(400, "only samples on the card can be deleted")
        if not active_present():
            raise HTTPException(409, "card not connected")
        path = sources.resolve(body.source)
        if not path.is_file() or path.suffix.lower() != ".wav":
            raise HTTPException(404, "WAV file not found")
        rel = card.relative(path)
        if overwrite_block(rel):
            raise HTTPException(403, "Factory samples are never deleted.")
        refs = find_references(card.root, rel)
        if refs:
            raise HTTPException(409, "still used by " + ", ".join(sorted({r.xml for r in refs})))
        what = f"deleting {rel}"
        snapshots.before_write(what)
        try:
            backup.save(path)
            path.unlink()
            cache = path.with_name(path.name + ".pk")
            if cache.is_file():
                cache.unlink()
            samplemeta.SampleMeta(card.root).remove(rel)
        except OSError as exc:
            raise HTTPException(400, f"deleting failed: {exc}") from exc
        snapshots.after_write(what)
        return {"deleted": rel}

    @app.post("/api/sample/relink")
    def sample_relink(body: RelinkIn) -> dict:
        """Point the patches and projects that use one WAV to another WAV on the card.

        Factory patches are never changed. In the same folder only the file name changes; a file in another
        folder is referenced from the card root, which projects use; patches keep their samples in their own
        folder, so a patch is only changed when the new file is in the same folder.
        """
        for src in (body.source, body.target):
            if src.partition(":")[0] != "card":
                raise HTTPException(400, "only samples on the card can be used here")
        old_path, new_path = sources.resolve(body.source), sources.resolve(body.target)
        if not new_path.is_file():
            raise HTTPException(404, "the new file does not exist")
        old_rel, new_rel = card.relative(old_path), card.relative(new_path)
        updates, skipped = relink_plan(old_path, new_path)
        summary = {
            "path": old_rel,
            "new_path": new_rel,
            "references": [{"xml": card.relative(u[0]), "kind": u[3], "count": u[2]} for u in updates],
            "skipped": skipped,
        }
        if not body.apply or not updates:
            return summary
        what = f"using {new_rel} instead of {old_rel}"
        snapshots.before_write(what)
        try:
            write_updates(updates)
        except OSError as exc:
            raise HTTPException(400, f"updating the references failed: {exc}") from exc
        snapshots.after_write(what)
        return summary

    def write_updates(updates: list[tuple[Path, bytes, int, str]]) -> None:
        for xml_path, data, _count, _kind in updates:
            backup.save(xml_path)
            tmp = xml_path.with_name(xml_path.name + ".blackbook-tmp")
            tmp.write_bytes(data)
            tmp.replace(xml_path)

    def relink_plan(old_path: Path, new_path: Path) -> tuple[list[tuple[Path, bytes, int, str]], list[str]]:
        """New text of every XML that uses old_path when it points to new_path instead, and the XML
        files that stay as they are (factory patches, patches whose sample would leave their folder)."""
        old_rel = card.relative(old_path)
        # FAT32 and exFAT ignore case; a missing file's folder comes casefolded from its reference
        same_folder = str(old_path.parent).casefold() == str(new_path.parent).casefold()
        root_reference = join_reference(*new_path.relative_to(card.root).parts)
        updates: list[tuple[Path, bytes, int, str]] = []
        skipped: list[str] = []
        for ref in find_references(card.root, old_rel):
            xml_path = card.root / ref.xml
            if any(u[0] == xml_path for u in updates) or ref.xml in skipped:
                continue
            if overwrite_block(ref.xml) or (ref.kind == "patch" and not same_folder):
                skipped.append(ref.xml)
                continue
            raw = xml_path.read_bytes()
            bom = raw.startswith(b"\xef\xbb\xbf")
            text = raw.decode("utf-8-sig")
            new_text, count = sampleupdate.relink_in_text(
                text, ref.xml, old_rel,
                (lambda f: sampleupdate.renamed_reference(f, new_path.name)) if same_folder else (lambda _f: root_reference),
            )
            if count:
                updates.append((xml_path, (b"\xef\xbb\xbf" if bom else b"") + new_text.encode("utf-8"), count, ref.kind))
        return updates, skipped

    @app.get("/api/sample/candidates")
    def sample_candidates(name: str) -> list[dict]:
        """WAVs on the card with this file name, as replacements for a missing sample."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        wanted = name.replace("\\", "/").rsplit("/", 1)[-1].casefold()
        items = samplemeta.SampleMeta(card.root).attach(samplelib.sample_index(card.root, include_factory=True, cache=wav_cache))
        return [i for i in items if i["name"].casefold() == wanted]

    def card_case(rel: str, name: str) -> str:
        """rel (casefolded, as reference_target gives it) with the case of the folders on the card and
        name as the last part."""
        parts = rel.split("/")
        current = card.root
        out: list[str] = []
        for part in parts[:-1]:
            found = None
            if current.is_dir():
                found = next((c.name for c in current.iterdir() if c.name.casefold() == part), None)
            out.append(found or part)
            current = current / out[-1]
        return "/".join([*out, name])

    @app.post("/api/project/relink-missing")
    def project_relink_missing(body: RelinkMissingIn) -> dict:
        """Point a sample reference whose file is gone to another WAV on the card. Every patch and project
        with the same broken reference is updated too; patches only when the file lies in their folder."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        xml_rel = f"Projects/{body.project}/project.xml"
        if not (card.root / xml_rel).is_file():
            raise HTTPException(404, f"project not found: {body.project}")
        existing = resolve_sample_reference(card.root, body.filename, (card.root / xml_rel).parent)
        if existing is not None and existing.is_file():
            raise HTTPException(409, "the file is on the card, nothing is missing")
        old_rel = card_case(reference_target(body.filename, xml_rel), body.filename.replace("\\", "/").rsplit("/", 1)[-1])
        old_path = card.root / old_rel
        new_path, new_rel = card_wav(body.target)
        updates, skipped = relink_plan(old_path, new_path)
        summary = {
            "path": old_rel,
            "new_path": new_rel,
            "references": [{"xml": card.relative(u[0]), "kind": u[3], "count": u[2]} for u in updates],
            "skipped": skipped,
        }
        if not body.apply or not updates:
            return summary
        what = f"using {new_rel} for the missing {body.filename}"
        snapshots.before_write(what)
        try:
            write_updates(updates)
        except OSError as exc:
            raise HTTPException(400, f"updating the references failed: {exc}") from exc
        snapshots.after_write(what)
        return summary

    @app.post("/api/samples/merge")
    def samples_merge(body: MergeIn) -> dict:
        """Files with the same audio: every project using one of the copies uses the kept file instead.
        Copies nobody uses afterwards are deleted on request. Without apply only lists what would change."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        plan: list[dict] = []
        work: list[tuple[Path, str, list, bool, str]] = []
        # Names given to copies in this merge: two copies in one folder never get the same name
        claimed: set[str] = set()
        for group in body.groups:
            keep_path, keep_rel = card_wav(group.keep)
            keep_hash = samplemeta.audio_hash(keep_path)
            for source in group.replace:
                path, rel = card_wav(source)
                if path == keep_path:
                    continue
                if samplemeta.audio_hash(path) != keep_hash:
                    raise HTTPException(400, f"{rel} does not have the same audio as {keep_rel}")
                updates, skipped = relink_plan(path, keep_path)
                touched = {card.relative(u[0]) for u in updates}
                left = [r.xml for r in find_references(card.root, rel) if r.xml not in touched]
                deletable = body.delete_unused and not left and not overwrite_block(rel)
                rename_to = None
                if body.align and not deletable and not overwrite_block(rel) and path.name.casefold() != keep_path.name.casefold():
                    wanted = str(path.parent / keep_path.name).casefold()
                    clash = wanted in claimed or any(p.name.casefold() == keep_path.name.casefold() for p in path.parent.iterdir())
                    rename_to = None if clash else keep_path.name
                    if rename_to:
                        claimed.add(wanted)
                plan.append({
                    "path": rel,
                    "keep": keep_rel,
                    "references": [{"xml": card.relative(u[0]), "kind": u[3], "count": u[2]} for u in updates],
                    "skipped": skipped,
                    "delete": deletable,
                    "rename": rename_to,
                    "align": body.align and not deletable and not overwrite_block(rel),
                })
                work.append((path, rel, rename_to, deletable, keep_rel))
        if not body.apply:
            return {"plan": plan}
        what = f"merging {len(work)} duplicate samples"
        snapshots.before_write(what)
        meta = samplemeta.SampleMeta(card.root)
        if meta.path.is_file():
            backup.save(meta.path)
        try:
            # Different copies can point into the same XML; each later plan must start from the written text
            for index, (path, rel, rename_to, deletable, keep_rel) in enumerate(work):
                report(rel, index, len(work))
                updates, _skipped = relink_plan(path, card.root / keep_rel)
                write_updates(updates)
                if not deletable and body.align and not overwrite_block(rel):
                    # A copy that stays (a patch needs it) gets the name and the info of the kept file
                    kept = {k: v for k, v in meta.get(keep_rel).items() if k in samplemeta.FIELDS and k != "origin"}
                    if rename_to:
                        target = path.with_name(rename_to)
                        apply_rename(path, target, rename_updates(rel, rename_to))
                        rel = card.relative(target)
                    if kept:
                        meta.update(rel, {**{k: None for k in samplemeta.FIELDS if k != "origin"}, **kept})
                    continue
                if deletable and not find_references(card.root, rel):
                    stored, kept = meta.get(rel), meta.get(keep_rel)
                    extra = {k: v for k, v in stored.items() if k in samplemeta.FIELDS and k != "origin" and not kept.get(k)}
                    if extra:
                        meta.update(keep_rel, extra)
                    backup.save(path)
                    path.unlink()
                    cache = path.with_name(path.name + ".pk")
                    if cache.is_file():
                        cache.unlink()
                    meta.remove(rel)
        except OSError as exc:
            raise HTTPException(400, f"merging failed: {exc}") from exc
        snapshots.after_write(what)
        return {"plan": plan}

    @app.delete("/api/audio-edit/{session_id}")
    def audio_edit_close(session_id: str) -> dict:
        editor.close(session_id)
        return {"ok": True}

    @app.get("/api/padparams")
    def pad_params(kind: str = "oneshot") -> list[dict]:
        if kind not in padparams.TABLES:
            raise HTTPException(400, f"unknown pad type: {kind}")
        return padparams.describe(kind)

    def wav_frames(source: str | None) -> int | None:
        if source is None:
            return None
        try:
            return read_info(sources.resolve(source)).frames
        except (WavError, OSError):
            return None

    def window_within(attrs: dict[str, str], frames: int | None, slot: int, adjusted: list[str]) -> dict:
        """Playback window of a pad, shortened when the file on the card is shorter than the patch says."""
        start = int(attrs.get("samstart", 0) or 0)
        length = int(attrs.get("samlen", 0) or 0)
        if frames is not None and start + length > frames:
            start = min(start, max(0, frames - 1))
            length = frames - start
            adjusted.append(f"pad {builder.pad_number(slot)}")
        return {"start": start, "length": length, "frames": frames}

    def loop_groups_of(all_cells: list) -> list[dict] | None:
        """Loop groups by lgindex; None when the patch has none, the device then seeds them from the top row."""
        groups: dict[int, dict] = {}
        for cell in all_cells:
            if cell.type != "loopgroup":
                continue
            a = cell.attrs
            try:
                index = int(a.get("lgindex", ""))
                mask = int(a.get("lgmask", 0) or 0)
                quant = int(a.get("quantsizeseq", 1) or 0)
            except ValueError:
                continue
            groups.setdefault(index, {"name": a.get("cellname", ""), "mask": mask, "quant": quant})
        if not groups:
            return None
        return [groups.get(i, {"name": "", "mask": 0, "quant": 1}) for i in range(templates.LOOP_GROUPS)]

    @app.get("/api/patch/load")
    def patch_load(ref: str) -> dict:
        """Builder state of an existing one-shot, loop, Shredder, Slicer or multisample patch."""
        try:
            patch_dir = card.patch_dir(ref)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        text = (patch_dir / "patch.xml").read_bytes().decode("utf-8-sig")
        if not text.strip():
            raise HTTPException(422, DAMAGED_XML.format(name="patch.xml"))
        all_cells = patchedit.cells(text)
        track = re.search(r'<track type="(\w+)"', text)
        track_type = track.group(1) if track else ""
        root = ref.replace("/", "\\").split("\\")[0]

        def source_of(filename: str) -> str | None:
            if not filename:
                return None
            path = resolve_sample_reference(card.root, filename, patch_dir)
            return "card:" + card.relative(path) if path and path.is_file() else None

        def milli_to(value: str | None) -> float:
            return round(int(value or 0) / 1000, 3)

        result: dict = {
            "ref": ref,
            "name": patch_dir.name,
            "is_user": root == "UserPatches",
            "tags": card.load_index(root).tags_for(ref),
        }
        if track_type in ("samtrack", "looptrack"):
            kind = "loop" if track_type == "looptrack" else "oneshot"
            inst_type = "loopinst" if kind == "loop" else "saminst"
            pads = []
            missing = []
            adjusted: list[str] = []
            for i, cell in enumerate(all_cells):
                if cell.type != inst_type or "celldisppos" not in cell.attrs:
                    continue
                nxt = all_cells[i + 1] if i + 1 < len(all_cells) and all_cells[i + 1].type == "samasst" else None
                filename = nxt.attrs.get("filename", "") if nxt else ""
                if not filename or filename.endswith("\\"):
                    continue
                source = source_of(filename)
                slot = int(cell.attrs["celldisppos"])
                if source is None:
                    missing.append(filename)
                a = cell.attrs
                pads.append(
                    {
                        "slot": slot,
                        "source": source,
                        "filename": filename,
                        "loop_mode": int(a.get("loopmodes", 0) or 0),
                        "params": padparams.read(a, kind),
                        # Length in ticks the device measured for a loop on Beat # Auto
                        "cliplength": int(a.get("cliplength", 0) or 0) if kind == "loop" else 0,
                        **window_within(nxt.attrs, wav_frames(source), slot, adjusted),
                    }
                )
            result.update(type=kind, pads=pads, missing=missing, adjusted=adjusted)
            if kind == "loop":
                result["groups"] = loop_groups_of(all_cells)
        elif track_type in ("granslicertrack", "slicertrack"):
            kind = "slicer" if track_type == "slicertrack" else "shredder"
            pads = []
            missing = []
            for i, cell in enumerate(all_cells):
                if cell.type != ("slicer" if kind == "slicer" else "granslicer"):
                    continue
                nxt = all_cells[i + 1] if i + 1 < len(all_cells) and all_cells[i + 1].type == "samasst" else None
                filename = nxt.attrs.get("filename", "") if nxt else ""
                if not filename or filename.endswith("\\"):
                    continue
                source = source_of(filename)
                if source is None:
                    missing.append(filename)
                pads.append(
                    {
                        "slot": 0,
                        "source": source,
                        "filename": filename,
                        "params": padparams.read(cell.attrs, kind),
                        "slices": patchedit.slice_positions(text[nxt.start : nxt.end]),
                        "frames": wav_frames(source),
                    }
                )
                break
            result.update(type=kind, pads=pads, missing=missing, adjusted=[])
        elif track_type == "multisamtrack":
            inst = next((c for c in all_cells if c.type == "saminst"), None)
            zones = projectseq.zones_of(text)
            missing = []
            for zone in zones:
                zone["source"] = source_of(zone["filename"])
                zone["frames"] = wav_frames(zone["source"])
                if zone["source"] is None:
                    missing.append(zone["filename"])
            pad = {
                "slot": 0,
                "source": None,
                "filename": "",
                "params": padparams.read(inst.attrs, "multisample") if inst else {},
                "zones": zones,
            }
            result.update(type="multisample", pads=[pad], missing=missing, adjusted=[])
        else:
            raise HTTPException(400, f"{track_type or 'this'} patches cannot be edited yet")
        return result

    def folder_users(folder_rel: str, skip_prefix: str) -> list[str]:
        """Patches and projects outside skip_prefix that reference a file in the card folder folder_rel."""
        prefix = folder_rel.strip("/").casefold() + "/"
        users = set()
        for xml_rel, _kind in xml_files(card.root):
            if xml_rel.casefold().startswith(skip_prefix.casefold() + "/"):
                continue
            try:
                text = (card.root / xml_rel).read_bytes().decode("utf-8-sig", errors="replace")
            except OSError:
                continue
            for filename in re.findall(r'<cell type="samasst">\s*<params[^>]*?filename="([^"]+)"', text):
                if not filename.endswith("\\") and reference_target(filename, xml_rel).startswith(prefix):
                    users.add(xml_rel.rsplit("/", 1)[0])
                    break
        return sorted(users, key=str.casefold)

    def folder_summary(folder: Path) -> dict:
        files = [p for p in folder.rglob("*") if p.is_file()]
        return {
            "folder": card.relative(folder),
            "files": len(files),
            "wavs": sum(1 for p in files if p.suffix.lower() == ".wav" and p.name.lower() != "preview.wav"),
            "bytes": sum(p.stat().st_size for p in files),
        }

    def delete_folder(folder: Path) -> None:
        """Copy every file of a card folder to the local backup folder, then remove the folder."""
        for path in sorted(p for p in folder.rglob("*") if p.is_file()):
            backup.save(path)
        shutil.rmtree(folder)

    def write_xml(xml_rel: str, text: str) -> None:
        """Write a patch or project file with the BOM it had."""
        path = card.root / xml_rel
        raw = path.read_bytes()
        backup.save(path)
        bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
        tmp = path.with_name(path.name + ".blackbook-tmp")
        tmp.write_bytes(bom + text.encode("utf-8"))
        tmp.replace(path)

    def write_project_copies(plans: list) -> None:
        """Copy the samples into the project folders and point the projects to them."""
        meta = samplemeta.SampleMeta(card.root)
        if meta.path.is_file():
            backup.save(meta.path)
        for plan in plans:
            for source, target in plan.copies:
                tmp = target.with_name(target.name + ".blackbook-tmp")
                shutil.copy2(source, tmp)
                tmp.replace(target)
                backup.record_created(target)
                if meta.get(card.relative(source)):
                    meta.copy(card.relative(source), card.relative(target))
            write_xml(plan.xml, plan.text)

    def rename_card_folder(old: Path, new: Path) -> None:
        # Through a temporary name, so a change of upper and lower case works on FAT32 and exFAT
        temp = old.with_name(old.name + ".blackbook-rename")
        old.rename(temp)
        temp.rename(new)

    def check_folder_name(name: str, siblings: Path, current: Path) -> str:
        new_name = name.strip()
        errors, _warnings = validate_name(new_name, 64)
        if new_name.endswith(" - autosave"):
            errors.append("names ending in - autosave belong to the device")
        if new_name == current.name:
            errors.append("the name is unchanged")
        clash = [p for p in siblings.iterdir() if p.name.casefold() == new_name.casefold() and p != current]
        if clash:
            errors.append(f"{clash[0].name} already exists")
        if errors:
            raise HTTPException(400, "; ".join(errors))
        return new_name

    @app.post("/api/patch/rename")
    def patch_rename(body: RenamePatchIn) -> dict:
        """Rename a user patch folder and every reference into it in other patches and projects, its tags
        and its sample info. Without apply only lists what would change."""
        if body.ref.replace("/", "\\").split("\\")[0] != "UserPatches":
            raise HTTPException(403, "Factory patches are never renamed.")
        if not active_present():
            raise HTTPException(409, "card not connected")
        try:
            patch_dir = card.patch_dir(body.ref)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        new_name = check_folder_name(body.name, patch_dir.parent, patch_dir)
        old_rel = card.relative(patch_dir)
        new_rel = card.relative(patch_dir.parent) + "/" + new_name
        changes = folderops.rename_plan(card.root, old_rel, new_rel, skip=(old_rel + "/",))
        summary = {"path": old_rel, "new_path": new_rel, "references": [{"xml": c.xml, "kind": c.kind, "count": c.count} for c in changes]}
        if not body.apply:
            return summary
        what = f"renaming patch {old_rel} to {new_name}"
        snapshots.before_write(what)
        try:
            for change in changes:
                write_xml(change.xml, change.text)
            own = patch_dir / "patch.xml"
            text = own.read_bytes().decode("utf-8-sig")
            renamed_text = folderops.set_track_name(text, new_name)
            if renamed_text != text:
                write_xml(card.relative(own), renamed_text)
            index = card.load_index("UserPatches")
            old_ref, new_ref = old_rel.replace("/", "\\"), new_rel.replace("/", "\\")
            tags = index.tags_for(old_ref)
            if tags:
                backup.save(card.index_path("UserPatches"))
                index.set_tags(old_ref, [])
                index.set_tags(new_ref, tags)
                index.save()
            rename_card_folder(patch_dir, patch_dir.with_name(new_name))
            samplemeta.SampleMeta(card.root).move_prefix(old_rel, new_rel)
        except OSError as exc:
            raise HTTPException(400, f"renaming failed: {exc}") from exc
        snapshots.after_write(what)
        return summary | {"ref": new_rel.replace("/", "\\")}

    @app.post("/api/project/rename")
    def project_rename(body: RenameProjectIn) -> dict:
        """Rename a project folder and its autosave copy, every reference into them, the last loaded project
        in bb2-stng.mml and the sample info. Without apply only lists what would change."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        projects = card.root / "Projects"
        folder = projects / body.name
        if "/" in body.name or "\\" in body.name or not (folder / "project.xml").is_file():
            raise HTTPException(404, f"no project {body.name}")
        if body.name.endswith(" - autosave"):
            raise HTTPException(400, "rename the project itself, its autosave copy follows")
        new_name = check_folder_name(body.new_name, projects, folder)
        pairs = [(folder, projects / new_name)]
        autosave = projects / f"{body.name} - autosave"
        if autosave.is_dir():
            target = projects / f"{new_name} - autosave"
            if target.exists() and target.name.casefold() != autosave.name.casefold():
                raise HTTPException(400, f"{target.name} already exists")
            pairs.append((autosave, target))
        changes: list = []
        for old, new in pairs:
            old_rel, new_rel = card.relative(old), "Projects/" + new.name
            for change in folderops.rename_plan(card.root, old_rel, new_rel):
                known = next((c for c in changes if c.xml == change.xml), None)
                if known is None:
                    changes.append(change)
                else:
                    known.text, more = folderops.rewrite(known.text, change.xml, old_rel,
                        lambda f, t, o=old_rel, n=new_rel: None if folderops.is_relative(f) else folderops.moved_reference(f, t, o, n),
                        lambda f, n=new_rel: folderops.join_reference(*n.split("/")) + "\\")
                    known.count += more
        settings_file = card.root / "bb2-stng.mml"
        settings_text = settings_file.read_bytes().decode("utf-8-sig", errors="replace") if settings_file.is_file() else ""
        names = {old.name.casefold(): new.name for old, new in pairs}
        last = re.search(r'<preset name="([^"]*)"', settings_text)
        last_loaded = bool(last and last.group(1).casefold() in names)
        summary = {
            "folders": [{"path": card.relative(o), "new_path": "Projects/" + n.name} for o, n in pairs],
            "references": [{"xml": c.xml, "kind": c.kind, "count": c.count} for c in changes],
            "last_loaded": last_loaded,
        }
        if not body.apply:
            return summary
        what = f"renaming project {body.name} to {new_name}"
        snapshots.before_write(what)
        try:
            for change in changes:
                write_xml(change.xml, change.text)
            if last_loaded:
                raw = settings_file.read_bytes()
                backup.save(settings_file)
                new_settings = settings_text[: last.start(1)] + names[last.group(1).casefold()] + settings_text[last.end(1):]
                bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
                settings_file.write_bytes(bom + new_settings.encode("utf-8"))
            for old, new in pairs:
                rename_card_folder(old, new)
                samplemeta.SampleMeta(card.root).move_prefix(card.relative(new.parent) + "/" + old.name, "Projects/" + new.name)
        except OSError as exc:
            raise HTTPException(400, f"renaming failed: {exc}") from exc
        snapshots.after_write(what)
        return summary | {"name": new_name}

    @app.post("/api/projects/clear-folder-pads")
    def projects_clear_folder_pads(body: ClearFolderPadsIn) -> dict:
        """Set empty pads stored as a bare folder to filename="" so Pack on the device runs through.

        names lists projects, each with its autosave copy; without names every project on the card, and the
        empty pad cells of user one-shot and loop patches are removed too: the device turns them into bare
        folders when it loads such a patch. Without apply only lists what would change."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        projects_dir = card.root / "Projects"
        if body.names is None:
            folders = sorted((p for p in projects_dir.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()) \
                if projects_dir.is_dir() else []
        else:
            folders = []
            for name in body.names:
                project_xml(name)
                folders.append(projects_dir / name)
                autosave = projects_dir / f"{name} - autosave"
                if not name.endswith(" - autosave") and autosave.is_dir():
                    folders.append(autosave)
        changes: list[tuple[str, str, int]] = []
        for folder in folders:
            xml_path = folder / "project.xml"
            if not xml_path.is_file():
                continue
            try:
                text = xml_path.read_bytes().decode("utf-8-sig")
            except UnicodeDecodeError:
                # Writing back a text read with replacements would change bytes blackbook does not know
                log.warning("%s is not valid UTF-8, empty pads not cleaned up", xml_path)
                continue
            new_text, count = folderops.clear_folder_pads(text)
            if count:
                changes.append((folder.name, new_text, count))
        patch_changes: list[tuple[str, str, int]] = []
        if body.names is None:
            for patch in card.patches():
                if not patch.empty_pads:
                    continue
                rel = card.relative(card.patch_dir(patch.ref)) + "/patch.xml"
                try:
                    text = (card.root / rel).read_bytes().decode("utf-8-sig")
                except UnicodeDecodeError:
                    log.warning("%s is not valid UTF-8, empty pads not cleaned up", rel)
                    continue
                new_text, count = patchedit.drop_empty_pads(text)
                if count:
                    patch_changes.append((rel, new_text, count))
        summary = {
            "projects": [{"name": name, "count": count} for name, _, count in changes],
            "patches": [{"ref": rel.rsplit("/", 1)[0].replace("/", "\\"), "count": count} for rel, _, count in patch_changes],
        }
        if not body.apply or not (changes or patch_changes):
            return summary
        parts = [f"{n} {word}{'s' if n > 1 else ''}" for n, word in ((len(changes), "project"), (len(patch_changes), "patch")) if n]
        what = "cleaning up empty pads in " + " and ".join(parts).replace("patchs", "patches")
        snapshots.before_write(what)
        try:
            for name, text, _ in changes:
                write_xml(f"Projects/{name}/project.xml", text)
            for rel, text, _ in patch_changes:
                write_xml(rel, text)
        except OSError as exc:
            raise HTTPException(400, f"writing failed: {exc}") from exc
        snapshots.after_write(what)
        return summary

    @app.post("/api/patch/delete")
    def patch_delete(body: DeletePatchIn) -> dict:
        """Delete a user patch folder; with apply false only report what would go."""
        root = body.ref.replace("/", "\\").split("\\")[0]
        if root != "UserPatches":
            raise HTTPException(403, "Factory patches are never deleted.")
        if not active_present():
            raise HTTPException(409, "card not connected")
        try:
            patch_dir = card.patch_dir(body.ref)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        rel = card.relative(patch_dir)
        plans, patch_users = folderops.copy_into_projects(card.root, rel)
        summary = folder_summary(patch_dir) | {
            "used_by": folder_users(rel, rel),
            "tags": card.load_index("UserPatches").tags_for(body.ref),
            "projects": [
                {"xml": p.xml, "project": p.xml.split("/")[1], "copies": len(p.copies), "renamed": p.renamed, "cleared": p.cleared}
                for p in plans
            ],
            "patches": patch_users,
        }
        if not body.apply:
            return summary
        what = f"deleting patch {rel}"
        snapshots.before_write(what)
        try:
            if body.localize:
                write_project_copies(plans)
            samplemeta.SampleMeta(card.root).remove_prefix(rel)
            delete_folder(patch_dir)
            index_path = card.index_path("UserPatches")
            if summary["tags"]:
                backup.save(index_path)
                index = card.load_index("UserPatches")
                index.set_tags(body.ref, [])
                index.save()
        except OSError as exc:
            raise HTTPException(400, f"deleting failed: {exc}") from exc
        snapshots.after_write(what)
        log.info("deleted patch %s (%d files)", rel, summary["files"])
        return summary | {"deleted": rel}

    @app.post("/api/project/delete")
    def project_delete(body: DeleteProjectIn) -> dict:
        """Delete a project folder and its autosave copy; with apply false only report what would go."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        if not body.name or "/" in body.name or "\\" in body.name or body.name in (".", ".."):
            raise HTTPException(400, "invalid project name")
        folder = card.root / "Projects" / body.name
        if not (folder / "project.xml").is_file():
            raise HTTPException(404, f"no project {body.name}")
        folders = [folder]
        autosave = card.root / "Projects" / f"{body.name} - autosave"
        if body.autosave and autosave.is_dir() and not body.name.endswith(" - autosave"):
            folders.append(autosave)
        settings_file = card.root / "bb2-stng.mml"
        try:
            last = re.search(r'<preset name="([^"]*)"', settings_file.read_text(encoding="utf-8-sig", errors="replace"))
        except OSError:
            last = None
        gone = tuple(card.relative(f).casefold() + "/" for f in folders)
        plans = []
        for f in folders:
            for plan in folderops.copy_into_projects(card.root, card.relative(f))[0]:
                if plan.xml.casefold().startswith(gone):
                    continue
                known = next((p for p in plans if p.xml == plan.xml), None)
                if known is None:
                    plans.append(plan)
                else:
                    # The same project uses both folders: plan the second on top of the first
                    more = folderops.project_copy(card.root, plan.xml, known.text, card.relative(f))
                    if more is not None:
                        known.text = more.text
                        known.copies += more.copies
                        known.renamed += more.renamed
                        known.cleared += more.cleared
        summary = {
            "folders": [folder_summary(f) for f in folders],
            "used_by": sorted({u for f in folders for u in folder_users(card.relative(f), card.relative(f))}),
            "last_loaded": bool(last and last.group(1).casefold() == body.name.casefold()),
            "projects": [
                {"xml": p.xml, "project": p.xml.split("/")[1], "copies": len(p.copies), "renamed": p.renamed, "cleared": p.cleared}
                for p in plans
            ],
        }
        if not body.apply:
            return summary
        what = f"deleting project {body.name}"
        snapshots.before_write(what)
        try:
            if body.localize:
                write_project_copies(plans)
            meta = samplemeta.SampleMeta(card.root)
            for f in folders:
                meta.remove_prefix(card.relative(f))
                delete_folder(f)
        except OSError as exc:
            raise HTTPException(400, f"deleting failed: {exc}") from exc
        snapshots.after_write(what)
        log.info("deleted project %s (%s)", body.name, ", ".join(card.relative(f) for f in folders))
        return summary | {"deleted": [card.relative(f) for f in folders]}

    @app.put("/api/patch/tags")
    def set_tags(body: TagsIn) -> dict:
        root = body.ref.replace("/", "\\").split("\\")[0]
        if root != "UserPatches":
            raise HTTPException(403, "only user patches can be tagged")
        card.patch_dir(body.ref)
        snapshots.before_write(f"tagging {body.ref}")
        index_path = card.index_path("UserPatches")
        backup.save(index_path)
        index = card.load_index("UserPatches")
        index.set_tags(body.ref, body.tags)
        index.save()
        return {"ref": body.ref, "tags": index.tags_for(body.ref)}

    @app.get("/api/projects")
    def projects() -> list[dict]:
        return [asdict(p) for p in card.projects()]

    def project_xml(name: str) -> Path:
        try:
            project_dir = card.safe_path(f"Projects/{name}")
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc
        xml_path = project_dir / "project.xml"
        if not name.strip() or "/" in name or not xml_path.is_file():
            raise HTTPException(404, f"project not found: {name}")
        return xml_path

    @app.get("/api/project/detail")
    def project_detail(name: str) -> dict:
        """Tempo, tracks, MIDI channels, sequences, and pads and loop groups of one-shot and loop tracks."""
        xml_path = project_xml(name)
        text = xml_path.read_bytes().decode("utf-8-sig")
        if not text.strip():
            raise HTTPException(422, DAMAGED_XML.format(name="project.xml"))
        data = projectseq.read_project(text)
        by_index = {t.index: t for t in projectseq.tracks(text)}
        for track in data["tracks"]:
            # Patch folders the samples of the track point into that are gone from the card
            gone: set[str] = set()
            body = by_index.get(track["index"])
            for cell in patchedit.cells(text[body.start:body.end]) if body else []:
                ref = cell.attrs.get("filename", "") if cell.type == "samasst" else ""
                if not ref or ref.endswith("\\"):
                    continue
                path = resolve_sample_reference(card.root, ref, xml_path.parent)
                if path is None or not path.is_file():
                    patch = missing_location(ref, xml_path.parent)["missing_patch"]
                    if patch:
                        gone.add(patch)
            track["deleted_patches"] = sorted(gone)
            for pad in track["pads"]:
                for item in [pad, *pad.get("zones", [])]:
                    if not item["filename"]:
                        item["source"] = item["frames"] = None
                        continue
                    path = resolve_sample_reference(card.root, item["filename"], xml_path.parent)
                    item["source"] = f"card:{card.relative(path)}" if path and path.is_file() else None
                    item["frames"] = wav_frames(item["source"])
        data["name"] = name
        data["autosave"] = (xml_path.parent.parent / f"{name} - autosave" / "project.xml").is_file()
        data["step_lengths"] = projectseq.STEP_LENGTHS
        data["quant_sizes"] = projectseq.QUANT_SIZES
        return data

    def track_pad_updates(
        text: str, index: int, pads: list[PadIn], project_dir: Path, copies: list[tuple[Path, Path]]
    ) -> dict[int, tuple[dict, dict]]:
        """Pad changes of a one-shot, loop, Shredder or Slicer track in a project.

        Samples on the card are referenced where they are, relative to the card root. Samples from the
        inbox or a library are copied into the project folder and referenced as .\\name, like recordings.
        """
        track = next((tr for tr in projectseq.tracks(text) if tr.index == index), None)
        if track is None or track.type not in projectseq.PAD_TRACKS:
            raise HTTPException(400, f"track {index} is not a one-shot, loop, Shredder or Slicer track")
        kind = projectseq.PAD_TRACKS[track.type][1]
        is_loop = kind == "loop"
        # Shredder and Slicer: one WAV with slices on pad 0
        is_shredder = kind in ("shredder", "slicer")
        existing = {p["slot"]: p for p in projectseq.pads_of(text, track)}
        used = {p.name.casefold() for p in project_dir.iterdir()} | {t.name.casefold() for _, t in copies}
        errors: list[str] = []
        updates: dict[int, tuple[dict, dict]] = {}
        listed = set()
        for pad in pads:
            listed.add(pad.slot)
            if not 0 <= pad.slot <= (0 if is_shredder else 15):
                raise HTTPException(400, f"invalid pad {pad.slot}")
            if pad.source is None:
                continue
            label = kind.capitalize() if is_shredder else f"pad {builder.pad_number(pad.slot)}"
            errors += padparams.validate(pad.params, label, kind)
            path = sources.resolve(pad.source)
            info = builder.check_wav(path, label, errors, [])
            if info is None:
                continue
            old = existing.get(pad.slot)
            old_path = resolve_sample_reference(card.root, old["filename"], project_dir) if old else None
            same_file = old_path is not None and old_path.resolve() == path.resolve()
            slices = None
            if is_shredder and pad.slices is not None:
                slices = builder.check_slices(pad.slices, info.frames, errors, [])
            if is_loop or is_shredder:
                # Loop pads and Shredder tracks play the whole file, as on the device
                inst = builder.loop_inst_values(pad.params, same_file) if is_loop else dict(pad.params)
                start, length = 0, info.frames
            else:
                inst = {"loopmodes": pad.loop_mode, **pad.params}
                start = pad.start or 0
                length = info.frames - start if pad.length is None else pad.length
            if start < 0 or length < 1 or start + length > info.frames:
                errors.append(f"{label}: start {start} and length {length} exceed the {info.frames} frames of the file")
                continue
            if same_file:
                sample: dict = {} if is_loop or is_shredder else {"samstart": start, "samlen": length}
                if slices is not None:
                    sample["slices"] = slices
                updates[pad.slot] = (inst, sample)
                continue
            if path.is_relative_to(card.root):
                reference = join_reference(*path.relative_to(card.root).parts)
            else:
                name = path.name
                stem, n = path.stem, 2
                while name.casefold() in used:
                    name = f"{stem}_{n}{path.suffix}"
                    n += 1
                used.add(name.casefold())
                copies.append((path, project_dir / name))
                reference = ".\\" + name
            sample = {"filename": reference, "samstart": start, "samlen": length, "loopstart": 0, "loopend": info.frames}
            if is_shredder:
                sample["slices"] = slices if slices is not None else [0]
            updates[pad.slot] = (inst, sample)
        for slot, old in existing.items():
            if slot not in listed:
                empty: dict = {"filename": "", "samstart": 0, "samlen": 0, "loopstart": 0, "loopend": 0}
                if is_shredder:
                    empty["slices"] = []
                updates[slot] = ({}, empty)
        if errors:
            raise HTTPException(400, "; ".join(errors))
        return updates

    def track_zone_updates(
        text: str, index: int, pad: PadIn, project_dir: Path, copies: list[tuple[Path, Path]]
    ) -> tuple[dict, dict[int, dict], list[dict]]:
        """Instrument values and zones of a multisample track in a project, as patchedit.edit_multisample takes them.

        Samples are referenced like the pads of other tracks: on the card where they are, from the inbox or a
        library copied into the project folder.
        """
        track = next((tr for tr in projectseq.tracks(text) if tr.index == index), None)
        if track is None or track.type != "multisamtrack":
            raise HTTPException(400, f"track {index} is not a multisample track")
        body = text[track.start:track.end]
        old_cells = patchedit.zone_cells(body)
        used = {p.name.casefold() for p in project_dir.iterdir()} | {t.name.casefold() for _, t in copies}
        errors = padparams.validate(pad.params, "Multisample", "multisample")
        keep: dict[int, dict] = {}
        add: list[dict] = []
        for z in pad.zones or []:
            item = multisample_zone(z)
            label = item.source.name if item.source else f"zone {z.cell + 1 if z.cell is not None else '?'}"
            if not (0 <= z.key_low <= z.key_high <= 127 and 0 <= z.vel_low <= z.vel_high <= 127 and 0 <= z.root <= 127):
                errors.append(f"{label}: invalid key or velocity range")
            values = {
                "rootnote": z.root, "keyrangebottom": z.key_low, "keyrangetop": z.key_high, "velroot": z.vel_root,
                "velrangebottom": z.vel_low, "velrangetop": 128 if z.vel_high == 127 else z.vel_high,
            }
            known = z.cell is not None and 0 <= z.cell < len(old_cells) and z.cell not in keep
            # The top layer stays as the file writes it, 127 or 128
            if known and z.vel_high == 127 and old_cells[z.cell].attrs.get("velrangetop") in ("127", "128"):
                values.pop("velrangetop")
            if item.source is None:
                if not known:
                    errors.append(f"{label}: zone without a sample")
                    continue
                keep[z.cell] = values
                continue
            info = builder.check_wav(item.source, label, errors, [])
            if info is None:
                continue
            old_ref = old_cells[z.cell].attrs.get("filename", "") if known else ""
            old_path = resolve_sample_reference(card.root, old_ref, project_dir) if old_ref else None
            same_file = old_path is not None and old_path.resolve() == item.source.resolve()
            window = builder.zone_window(item, info.frames, label, errors)
            if same_file:
                keep[z.cell] = values | window
                continue
            path = item.source
            if path.is_relative_to(card.root):
                reference = join_reference(*path.relative_to(card.root).parts)
            else:
                name = path.name
                stem, n = path.stem, 2
                while name.casefold() in used:
                    name = f"{stem}_{n}{path.suffix}"
                    n += 1
                used.add(name.casefold())
                copies.append((path, project_dir / name))
                reference = ".\\" + name
            full = {"filename": reference, **values, "samstart": 0, "samlen": info.frames,
                    "loopstart": 0, "loopend": info.frames} | window
            if known:
                keep[z.cell] = full
            else:
                add.append(full)
        if errors:
            raise HTTPException(400, "; ".join(errors))
        return dict(pad.params), keep, add

    @app.post("/api/project/change-patch")
    def project_change_patch(body: ChangePatchIn) -> dict:
        """Load a patch into a project track, or into an empty slot, as Change Patch on the device."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        xml_path = project_xml(body.name)
        try:
            patch_dir = card.patch_dir(body.ref)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        patch_text = (patch_dir / "patch.xml").read_bytes().decode("utf-8-sig")
        if not patch_text.strip():
            raise HTTPException(422, DAMAGED_XML.format(name="patch.xml"))
        if not 0 <= body.position <= 3:
            raise HTTPException(400, "track position must be 1 to 4")

        def reference(filename: str) -> str:
            # The project points to the samples in the patch folder, from the card root
            path = resolve_sample_reference(card.root, filename, patch_dir)
            if path is not None:
                return join_reference(*path.relative_to(card.root).parts)
            return join_reference(*patch_dir.relative_to(card.root).parts, filename.replace("/", "\\").split("\\")[-1])

        raw = xml_path.read_bytes()
        bom = raw.startswith(b"\xef\xbb\xbf")
        text = raw.decode("utf-8-sig")
        try:
            result = projectseq.load_patch(text, body.index, body.position, patch_text, reference)
        except projectseq.SequenceError as exc:
            raise HTTPException(400, str(exc)) from exc
        summary = {
            "patch": body.ref.replace("\\", "/"),
            "old_type": result.old_type,
            "new_type": result.new_type,
            "sequences_kept": result.sequences_kept,
            "samples": result.samples,
        }
        if not body.apply:
            return summary
        what = f"loading patch {patch_dir.name} into project {body.name}"
        snapshots.before_write(what)
        backup.save(xml_path)
        tmp = xml_path.with_name(xml_path.name + ".blackbook-tmp")
        tmp.write_bytes((b"\xef\xbb\xbf" if bom else b"") + result.text.encode("utf-8"))
        tmp.replace(xml_path)
        snapshots.after_write(what)
        return summary

    @app.post("/api/project/save-patch")
    def project_save_patch(body: SavePatchIn) -> dict:
        """Save a project track as a user patch, as Save Patch on the device: the track with its sequences,
        every sample copied into the patch folder, a preview.wav. The project is not changed."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        xml_path = project_xml(body.name)
        text = xml_path.read_bytes().decode("utf-8-sig")
        track = next((t for t in projectseq.tracks(text) if t.index == body.index and t.type != "mastrack"), None)
        if track is None:
            raise HTTPException(400, f"no instrument track {body.index}")
        folder = next((f for f, kind in PATCH_TYPES.items() if kind == track.type), None)
        if folder is None:
            raise HTTPException(400, f"tracks of type {track.type} cannot be saved as a patch")
        patch_name = body.patch_name.strip()
        errors, _warnings = validate_name(patch_name)
        if errors:
            raise HTTPException(400, f"patch name: {'; '.join(errors)}")
        existing = resolve_case_insensitive(card.root, ["UserPatches", folder, patch_name])
        exists = existing is not None and existing.is_dir()
        target = existing if exists else card.root / "UserPatches" / folder / patch_name
        ref = join_reference("UserPatches", folder, target.name)

        sources: dict[str, Path] = {}
        missing: list[str] = []
        for cell in patchedit.cells(text[track.start:track.end]):
            filename = cell.attrs.get("filename", "") if cell.type == "samasst" else ""
            if not filename or filename.endswith("\\"):
                continue
            path = resolve_sample_reference(card.root, filename, xml_path.parent)
            if path is None or not path.is_file():
                missing.append(filename.replace("\\", "/"))
            else:
                sources[filename] = path
        unique = list(dict.fromkeys(sources.values()))
        # A file of the same name and content already in the patch folder is used as it is
        same: dict[Path, str] = {}
        if exists:
            for src in unique:
                twin = target / src.name
                if src.parent != target and twin.is_file() and filecmp.cmp(src, twin, shallow=False):
                    same[src] = twin.name
        names = {**builder.assign_names([s for s in unique if s not in same], target if exists else None), **same}
        copies = [
            builder.FileCopy(src, names[src], "") for src in unique if src not in same and not (exists and src.parent == target)
        ]
        summary = {
            "patch": ref.replace("\\", "/"),
            "name": target.name,
            "type": track.type,
            "exists": exists,
            "samples": len(unique),
            "copies": len(copies),
            "missing": sorted(set(missing)),
        }
        if not body.apply:
            return summary
        if missing:
            raise HTTPException(409, f"{len(summary['missing'])} samples of this track are missing on the card, the patch cannot be complete")
        if exists and not body.overwrite:
            raise HTTPException(409, f"a patch {target.name} exists already")
        xml = projectseq.track_as_patch(text, body.index, target.name, lambda f: names[sources[f]] if f in sources else "")
        if track.type == "looptrack":
            preview = [(p, None, 2.0, 0) for p in unique[:4]]
        elif track.type == "samtrack":
            preview = [(p, None, 0.5, 0) for p in unique]
        else:
            preview = [(p, None, 1.0, 0) for p in unique[:8]]
        tags = PatchIndex(card.index_path("UserPatches")).tags_for(ref) if exists else []
        plan = builder.Plan(folder, "edit" if exists else "new", target, ref, xml, True, copies, tags, preview)
        progress["what"] = f"saving patch {target.name}"
        what = f"saving track {body.index + 1} of project {body.name} as patch {ref}"
        report("Backup snapshot before writing", 0, 0)
        snapshots.before_write(what)
        written = builder.apply(card, plan, backup, report)
        report("Backup snapshot after writing", len(copies), len(copies))
        snapshots.after_write(what)
        flush_to_disk()
        return {**summary, "written": written}

    @app.put("/api/project/sequences")
    def project_sequences(body: ProjectChangeIn) -> dict:
        """Write MIDI channels, sequences, pads, mixer values, master effects and the tempo into a project.xml."""
        if not active_present():
            raise HTTPException(409, "card not connected")
        xml_path = project_xml(body.name)
        raw = xml_path.read_bytes()
        bom = raw.startswith(b"\xef\xbb\xbf")
        text = raw.decode("utf-8-sig")
        copies: list[tuple[Path, Path]] = []
        changes = []
        track_types = {tr.index: tr.type for tr in projectseq.tracks(text)}
        for t in body.tracks:
            zones = None
            pad_updates: dict = {}
            if t.pads is not None and track_types.get(t.index) == "multisamtrack":
                pad = next((p for p in t.pads if p.slot == 0), None)
                if pad is not None:
                    zones = track_zone_updates(text, t.index, pad, xml_path.parent, copies)
            elif t.pads is not None:
                pad_updates = track_pad_updates(text, t.index, t.pads, xml_path.parent, copies)
            groups = None
            if t.groups is not None:
                loop_groups = [builder.LoopGroup(g.name.strip(), g.mask, g.quant) for g in t.groups]
                group_errors: list[str] = []
                every_pad = {slot: builder.Pad(None) for slot in range(16)}
                builder.check_loop_groups(loop_groups, every_pad, group_errors, [])
                if group_errors:
                    raise HTTPException(400, "; ".join(group_errors))
                groups = [{"cellname": g.name, "lgmask": g.mask, "quantsizeseq": g.quant} for g in loop_groups]
            changes.append(
                projectseq.TrackChange(t.index, t.midiinchan, t.midioutchan, t.sequences, pad_updates, groups, t.mix, zones)
            )
        try:
            new_text = projectseq.apply_changes(text, changes, body.fx, body.tempo)
            for index in sorted(set(body.unload), reverse=True):
                new_text = projectseq.unload_track(new_text, index)
        except (projectseq.SequenceError, KeyError, TypeError) as exc:
            raise HTTPException(400, f"cannot write the changes: {exc}") from exc
        if new_text == text and not copies:
            return {"changed": False}
        what = f"saving project {body.name}"
        snapshots.before_write(what)
        for src, target in copies:
            shutil.copy2(src, target)
            backup.record_created(target)
        backup.save(xml_path)
        tmp = xml_path.with_name(xml_path.name + ".blackbook-tmp")
        tmp.write_bytes((b"\xef\xbb\xbf" if bom else b"") + new_text.encode("utf-8"))
        tmp.replace(xml_path)
        snapshots.after_write(what)
        return {"changed": True}

    def missing_location(ref: str, project_dir: Path) -> dict:
        """Where the path of a missing sample breaks off: the first missing folder and, inside
        Patches or UserPatches, the patch folder that is gone."""
        parts = split_reference(ref)
        local = ref.replace("/", "\\").startswith(".\\") or len(parts) == 1
        base = project_dir if local else card.root
        parts = [p for p in parts if p != "."]
        for depth in range(1, len(parts)):
            if resolve_case_insensitive(base, parts[:depth]) is None:
                folder = "/".join(parts[:depth])
                if local:
                    folder = f"{card.relative(project_dir)}/{folder}"
                patch = (
                    parts[2]
                    if not local and depth <= 3 and len(parts) >= 4 and parts[0].casefold() in ("patches", "userpatches")
                    else ""
                )
                return {"missing_folder": folder, "missing_patch": patch, "patch_folder": "/".join(parts[:3]) if patch else ""}
        return {"missing_folder": "", "missing_patch": "", "patch_folder": ""}

    @app.get("/api/project/samples")
    def project_samples(name: str) -> list[dict]:
        """Every WAV a project references, once, with its card path, the number of uses and the track positions."""
        try:
            project_dir = card.safe_path(f"Projects/{name}")
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc
        xml_path = project_dir / "project.xml"
        if not xml_path.is_file():
            raise HTTPException(404, f"project not found: {name}")
        text = xml_path.read_bytes().decode("utf-8-sig")
        found: dict[str, dict] = {}
        for track in projectseq.tracks(text):
            position = int(track.attrs.get("celldisppos", track.index) or 0)
            for cell in patchedit.cells(text[track.start:track.end]):
                ref = cell.attrs.get("filename", "") if cell.type == "samasst" else ""
                if not ref or ref.endswith("\\"):
                    continue
                resolved = resolve_sample_reference(card.root, ref, project_dir)
                exists = resolved is not None and resolved.is_file()
                key = card.relative(resolved).casefold() if exists else ref.casefold()
                entry = found.setdefault(key, {
                    "filename": ref,
                    "path": card.relative(resolved) if exists else "",
                    "source": f"card:{card.relative(resolved)}" if exists else None,
                    "uses": 0,
                    "tracks": [],
                    **({} if exists else missing_location(ref, project_dir)),
                })
                entry["uses"] += 1
                if position not in entry["tracks"]:
                    entry["tracks"].append(position)
        return sorted(found.values(), key=lambda e: (e["path"] or e["filename"]).casefold())

    @app.get("/api/browse")
    def browse_folder(root: str = "card", path: str = "", dirs: bool = False) -> dict:
        """Subfolders and WAVs of a folder; dirs=true lists only the subfolders (for the folder tree).
        WAVs on the card carry their sample info."""
        base = sources.roots.get(root)
        if base is None:
            raise HTTPException(404, f"unknown root: {root}")
        try:
            entries = [asdict(e) for e in browse(base, path, dirs_only=dirs, cache=wav_cache)]
        except (FileNotFoundError, PermissionError) as exc:
            raise HTTPException(404, str(exc)) from exc
        wav_cache.save()
        if root == "card" and not dirs:
            stored = samplemeta.SampleMeta(card.root).load()
            by_path = {k.casefold(): v for k, v in stored.items()}
            for entry in entries:
                if entry["kind"] == "wav":
                    found = by_path.get(entry["path"].casefold(), {})
                    entry["meta"] = {k: v for k, v in found.items() if k in samplemeta.INFO_FIELDS}
        return {"root": root, "path": path.strip("/"), "entries": entries}

    @app.get("/api/audio")
    def audio(src: str) -> FileResponse:
        path = sources.resolve(src)
        if not path.is_file() or path.suffix.lower() != ".wav":
            raise HTTPException(404, "not a WAV file")
        return FileResponse(path, media_type="audio/wav")

    @app.get("/api/wavinfo")
    def wavinfo(src: str) -> dict:
        path = sources.resolve(src)
        try:
            info = read_info(path)
        except (WavError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"info": info.describe(), "frames": info.frames, "duration": info.duration, "cues": info.cues}

    bpm_cache: dict[tuple[str, int, int], dict] = {}

    @app.get("/api/bpm")
    def bpm_estimate(src: str) -> dict:
        path = sources.resolve(src)
        try:
            stat = path.stat()
            key = (str(path), stat.st_mtime_ns, stat.st_size)
            if key not in bpm_cache:
                if len(bpm_cache) > 64:
                    bpm_cache.clear()
                bpm_cache[key] = bpm.analyze(path)
        except (WavError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return bpm_cache[key]

    @app.post("/api/multisample/automap")
    def multisample_automap(body: AutomapIn) -> list[dict]:
        pairs = [(s, Path(s.partition(":")[2]).stem) for s in body.sources]
        return [zone_out(z) for z in automap(pairs, body.gap_rule)]

    @app.post("/api/multisample/remap")
    def multisample_remap(body: RemapIn) -> list[dict]:
        zones = [
            Zone(z.source or "", z.root, z.key_low, z.key_high, z.vel_low, z.vel_high, z.vel_root) for z in body.zones
        ]
        assign_key_ranges(zones, body.gap_rule)
        return [zone_out(z) for z in zones]

    def changes_of(body: BuildIn, plan: builder.Plan) -> list[str] | None:
        """What saving changes compared with the patch it starts from; None for a new patch."""
        base = make_base(body)
        if base is None:
            return None
        return patchedit.describe_changes(base.text, plan.xml)

    @app.post("/api/build/plan")
    def build_plan(body: BuildIn) -> dict:
        plan = make_plan(body)
        repo = snapshots.repo
        if repo is None or not repo.initialized:
            plan.warnings.append(
                "No backup is set up, this change is not saved in a snapshot. Set up the backup in the Backup tab "
                "or keep your own copy of the card."
            )
        return {
            "ok": plan.ok,
            "target": card.relative(plan.target_dir) if plan.target_dir.is_relative_to(card.root) else "",
            "errors": plan.errors,
            "warnings": plan.warnings,
            "files": [{"source": str(c.source), "name": c.target_name, "info": c.info} for c in plan.copies],
            "preview_seconds": plan.preview_seconds,
            "changes": changes_of(body, plan),
            "tags": plan.tags,
            "xml": plan.xml,
        }

    @app.post("/api/build/apply")
    def build_apply(body: BuildIn) -> dict:
        progress["what"] = f"saving {body.name.strip() or 'a patch'}"
        report("Checking the patch", 0, 0)
        plan = make_plan(body)
        if not plan.ok:
            log.warning("not written %s: %s", plan.target_ref, "; ".join(plan.errors))
            raise HTTPException(400, "; ".join(plan.errors))
        what = f"{'saving' if plan.mode == 'edit' else 'creating'} {plan.target_ref}"
        report("Backup snapshot before writing", 0, 0)
        snapshots.before_write(what)
        written = builder.apply(card, plan, backup, report)
        report("Backup snapshot after writing", len(plan.copies), len(plan.copies))
        snapshots.after_write(what)
        report("Writing everything to the card", len(plan.copies), len(plan.copies))
        flush_to_disk()
        return {"ref": plan.target_ref, "written": written}

    # ---------- backup ----------

    def snapshot_call(func, *args):
        try:
            return func(*args)
        except SnapshotError as exc:
            raise HTTPException(400, str(exc)) from exc

    # ---------- local clone of the card ----------

    # Result of the last automatic sync that could not run on its own
    sync_notice: dict = {"text": ""}
    # Longest list of paths per category returned to the browser
    sync_list_limit = 400

    def sync_state() -> dict:
        sync = clone_sync()
        state = {
            "available": sync is not None,
            "enabled": bool(settings.get("clone_sync", False)) and sync is not None,
            "source": source["name"],
            "notice": sync_notice["text"],
        }
        if sync is not None:
            state |= sync.info()
        return state

    def require_sync() -> CloneSync:
        sync = clone_sync()
        if sync is None:
            raise HTTPException(409, "set up the backup folder first, the clone is stored there")
        return sync

    def plan_out(plan) -> dict:
        summary = plan.summary()
        out = {"changes": summary["changes"], "mass_delete": summary["mass_delete"], "first": summary["first"]}
        for key in ("to_clone", "to_card", "delete_clone", "delete_card"):
            out[key] = summary[key][:sync_list_limit]
            out[key + "_count"] = len(summary[key])
        out["conflicts"] = summary["conflicts"]
        return out

    def run_sync(sync: CloneSync, resolutions: dict[str, str], allow_mass_delete: bool) -> dict:
        snapshots.repo.require_free()
        snapshots.before_write("synchronizing with the clone", force=True)
        try:
            result = sync.run(phys.root, resolutions, allow_mass_delete, report)
        except SyncError as exc:
            raise HTTPException(409, str(exc)) from exc
        finally:
            flush_to_disk()
        snapshots.after_write("synchronizing with the clone", force=True)
        sync_notice["text"] = ""
        snapshots.event("Synchronized with the clone: " + sync.info()["last_result"])
        return result

    def auto_sync() -> None:
        """Synchronize after the card was connected, unless a decision is needed."""
        sync = clone_sync()
        if sync is None or not settings.get("clone_sync", False) or not sync.exists:
            return
        if not write_lock.acquire(blocking=False):
            snapshots.event("Automatic sync skipped: another save is running")
            return
        progress.update(active=True, what="synchronizing the card and the clone", step="Comparing", done=0, total=0)
        try:
            plan = sync.plan(phys.root)
            if plan.conflicts or plan.mass_delete:
                reason = (
                    f"{len(plan.conflicts)} files changed on the card and in the clone"
                    if plan.conflicts
                    else f"{len(plan.delete_card) + len(plan.delete_clone)} files would be deleted"
                )
                sync_notice["text"] = f"Sync waits for you: {reason}. Open the sync menu and choose Sync now."
                snapshots.event(sync_notice["text"])
                return
            if plan.changes or plan.mkdir_card or plan.mkdir_clone or plan.rmdir_card or plan.rmdir_clone:
                run_sync(sync, {}, False)
        except (HTTPException, SnapshotError, OSError) as exc:
            detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
            snapshots.event(f"Automatic sync failed: {detail}")
        finally:
            progress.update(active=False, step="", done=0, total=0)
            write_lock.release()

    snapshots.on_connect = auto_sync

    @app.get("/api/sync/status")
    def sync_status() -> dict:
        return sync_state()

    @app.put("/api/sync/enabled")
    def sync_enabled(body: SyncEnabledIn) -> dict:
        if body.enabled:
            require_sync()
        settings.set_value("clone_sync", body.enabled)
        if not body.enabled and source["name"] == "clone":
            set_source("card")
        return sync_state()

    @app.get("/api/sync/plan")
    def sync_plan() -> dict:
        sync = require_sync()
        if not snapshots.card_present():
            raise HTTPException(409, "card not connected")
        return plan_out(sync.plan(phys.root))

    @app.post("/api/sync/run")
    def sync_run(body: SyncRunIn) -> dict:
        sync = require_sync()
        if not snapshots.card_present():
            raise HTTPException(409, "card not connected")
        if any(side not in ("card", "clone") for side in body.resolutions.values()):
            raise HTTPException(400, "a conflict is resolved with card or clone")
        try:
            result = run_sync(sync, body.resolutions, body.allow_mass_delete)
        except SnapshotError as exc:
            raise HTTPException(409, str(exc)) from exc
        return result | {"state": sync_state()}

    def set_source(name: str) -> None:
        if name == "clone":
            sync = require_sync()
            if not sync.exists:
                raise HTTPException(409, "there is no clone yet: connect the card and synchronize once")
            point_at(sync.clone)
        else:
            point_at(phys.root)
        source["name"] = name
        snapshots.on_clone = name == "clone"
        snapshots.event("Working on the local clone" if name == "clone" else "Working on the card")

    @app.put("/api/sync/source")
    def sync_source(body: SyncSourceIn) -> dict:
        if body.source not in ("card", "clone"):
            raise HTTPException(400, "source is card or clone")
        if write_lock.locked():
            raise HTTPException(409, f"Another save is still running ({progress['what']}). Wait until it has finished.")
        if body.source != source["name"]:
            set_source(body.source)
        return sync_state()

    @app.get("/api/backup/status")
    def backup_status() -> dict:
        repo = snapshots.repo
        status = repo.status() if repo else {"target": None, "initialized": False}
        status["card_present"] = snapshots.card_present()
        status["events"] = list(snapshots.events)
        status["inside_program"] = bool(repo) and inside_program(repo.target)
        return status

    @app.put("/api/backup/target")
    def backup_target(body: BackupTargetIn) -> dict:
        path = Path(body.path).expanduser()
        if not path.is_absolute():
            raise HTTPException(400, "absolute path required")
        if path.resolve() == phys.root or path.resolve().is_relative_to(phys.root):
            raise HTTPException(400, "the backup folder must not be on the card")
        if inside_program(path):
            raise HTTPException(400, PROGRAM_FOLDER_MESSAGE)
        # A folder that already holds other files gets its own subfolder for the backup
        try:
            foreign = path.is_dir() and any(path.iterdir()) and not (path / CONFIG_NAME).exists()
        except OSError:
            foreign = False
        if foreign:
            path = path / "blackbook-backup"
        repo = SnapshotRepo(path)
        snapshot_call(repo.init)
        old = snapshots.repo
        snapshots.repo = repo
        # The folder used before is free for other blackbook instances again
        if old is not None and old.target != repo.target:
            old.release()
        settings.set_value("backup_target", str(repo.target))
        # A new backup folder starts with a complete snapshot of the card
        if snapshots.card_present() and not repo.has_commits():
            commit = snapshot_call(repo.snapshot, phys.root, "Initial snapshot")
            snapshots.record("Initial snapshot", commit)
        return repo.status()

    @app.post("/api/backup/setup")
    def backup_setup() -> dict:
        """Set up the suggested backup folder and take the first snapshot."""
        return backup_target(BackupTargetIn(path=str(default_target())))

    # ---------- folder picker ----------

    @app.get("/api/fs/dirs")
    def fs_dirs(path: str = "") -> dict:
        base = Path(path).expanduser() if path else Path.home()
        if not base.is_absolute() or not base.is_dir():
            raise HTTPException(404, f"folder not found: {path}")
        try:
            dirs = sorted(
                (p.name for p in base.iterdir() if p.is_dir() and not p.name.startswith(".")), key=str.casefold
            )
        except OSError as exc:
            raise HTTPException(403, f"cannot open {base}: {exc.strerror}") from exc
        roots = [str(Path.home())]
        if sys.platform == "win32":
            roots += [f"{d}:\\" for d in "CDEFGHIJKLMNOPQRSTUVWXYZ" if Path(f"{d}:\\").exists()]
        else:
            roots.append("/")
        return {
            "path": str(base),
            "parent": str(base.parent) if base.parent != base else None,
            "dirs": dirs,
            "roots": roots,
            "is_card": base.resolve() == phys.root or base.resolve().is_relative_to(phys.root),
            "is_program": inside_program(base),
        }

    @app.post("/api/fs/mkdir")
    def fs_mkdir(body: MkdirIn) -> dict:
        name = body.name.strip()
        if not name or any(ch in name for ch in '/\\:*?"<>|'):
            raise HTTPException(400, "invalid folder name")
        target = Path(body.path) / name
        try:
            target.mkdir(parents=False, exist_ok=False)
        except FileExistsError as exc:
            raise HTTPException(409, f"{name} exists already") from exc
        except OSError as exc:
            raise HTTPException(400, f"cannot create {target}: {exc.strerror}") from exc
        return {"path": str(target)}

    # ---------- first start and updates ----------

    @app.post("/api/welcome/done")
    def welcome_done() -> dict:
        settings.set_value("welcome_done", True)
        return {"ok": True}

    @app.get("/api/notices")
    def notices_list() -> dict:
        return notices.listing()

    @app.post("/api/notices/read")
    def notices_read(body: NoticesReadIn) -> dict:
        return notices.mark_read(body.ids)

    @app.get("/api/update/check")
    def update_check() -> dict:
        return updater.check()

    @app.post("/api/update/apply")
    def update_apply() -> dict:
        try:
            return updater.apply_release()
        except (updater.UpdateError, OSError) as exc:
            raise HTTPException(400, f"update failed: {exc}") from exc

    def stop_server() -> None:
        # The entry point sets stop_server to end uvicorn cleanly; without it the process just ends
        stop = getattr(app.state, "stop_server", None)
        if stop is None:
            os._exit(0)
        stop()

    @app.post("/api/shutdown")
    def shutdown() -> dict:
        # Leave time for the response, then stop so the start script finishes
        threading.Timer(0.5, stop_server).start()
        return {"ok": True}

    @app.post("/api/restart")
    def restart() -> dict:
        app.state.restart_requested = True
        threading.Timer(0.5, stop_server).start()
        return {"ok": True}

    @app.post("/api/backup/snapshot")
    def backup_snapshot(body: SnapshotIn) -> dict:
        repo = snapshots.require()
        if not snapshots.card_present():
            raise HTTPException(409, "card not connected")
        commit = snapshot_call(repo.snapshot, phys.root, body.message.strip() or "Manual snapshot")
        return {"commit": asdict(commit) if commit else None}

    @app.get("/api/backup/log")
    def backup_log(limit: int = 200) -> list[dict]:
        repo = snapshots.require()
        return [asdict(c) for c in snapshot_call(repo.log, limit)]

    @app.get("/api/backup/commit")
    def backup_commit(id: str) -> list[dict]:
        repo = snapshots.require()
        return [asdict(c) for c in snapshot_call(repo.changes, id)]

    @app.get("/api/backup/diff")
    def backup_diff(id: str, path: str) -> dict:
        repo = snapshots.require()
        return {"diff": snapshot_call(repo.file_diff, id, path)}

    @app.get("/api/backup/restore-check")
    def backup_restore_check(commit: str, path: str) -> dict:
        """What a restore of a single WAV affects: where it is used and whether its length changes."""
        repo = snapshots.require()
        rel = path.strip("/")
        if not rel.lower().endswith(".wav"):
            return {"is_wav": False}

        def frames_of(data: bytes) -> int | None:
            with tempfile.TemporaryDirectory() as tmp:
                file = Path(tmp) / "snapshot.wav"
                file.write_bytes(data)
                try:
                    return read_info(file).frames
                except (WavError, OSError):
                    return None

        try:
            data = repo.git("show", f"{commit_id(commit)}:{MIRROR}/{rel}", binary=True)
            frames_snapshot = frames_of(data)
            in_snapshot = True
        except SnapshotError:
            frames_snapshot, in_snapshot = None, False
        current = phys.root / rel
        try:
            frames_now = read_info(current).frames if current.is_file() else None
        except (WavError, OSError):
            frames_now = None
        refs = find_references(phys.root, rel) if snapshots.card_present() else []
        return {
            "is_wav": True,
            "in_snapshot": in_snapshot,
            "frames_snapshot": frames_snapshot,
            "frames_now": frames_now,
            "references": [asdict(r) for r in refs],
        }

    @app.post("/api/backup/restore")
    def backup_restore(body: RestoreIn) -> dict:
        repo = snapshots.require()
        if not snapshots.card_present():
            raise HTTPException(409, "card not connected")
        return snapshot_call(repo.restore, phys.root, body.commit, body.path)

    @app.post("/api/backup/prune")
    def backup_prune(body: PruneIn) -> dict:
        """Delete older snapshots: everything before keep_from, or all but the newest. Without apply
        only counts them."""
        repo = snapshots.require()
        if not repo.initialized:
            raise HTTPException(409, "backup folder not initialized")
        return snapshot_call(repo.prune, body.keep_from, body.apply)

    @app.get("/api/backup/config")
    def backup_config() -> dict:
        repo = snapshots.require()
        if not repo.initialized:
            raise HTTPException(409, "backup folder not initialized")
        return {"name": CONFIG_NAME, "text": repo.config_path.read_text(encoding="utf-8")}

    @app.put("/api/backup/config")
    def backup_config_save(body: ConfigIn) -> dict:
        repo = snapshots.require()
        try:
            tomllib.loads(body.text)
        except tomllib.TOMLDecodeError as exc:
            raise HTTPException(400, f"invalid TOML: {exc}") from exc
        repo.config_path.write_text(body.text, encoding="utf-8")
        snapshot_call(repo.config)
        return {"saved": True}

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    return app
