"""Destructive WAV editing with undo: sessions hold the audio in memory until it is saved.

Audio is kept as float32 with shape (frames, channels), 32 bit PCM as float64. PCM is scaled by 2^(bits-1) in both directions,
so samples that are not touched by an edit are written back bit-identical.
"""

from __future__ import annotations

import struct
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from .wav import FORMAT_FLOAT, FORMAT_PCM, WavError, read_audio, read_info

MAX_SESSIONS = 32
MAX_HISTORY = 50
# Auto trim: level below which the start and the end count as silence, in dBFS
TRIM_THRESHOLD_DB = -60.0
# Auto trim: fade at a cut end, so the cut tail does not click
TRIM_FADE_SECONDS = 0.005
# Auto gain: peak level of the loudest sample, in dBFS
AUTO_GAIN_DB = -0.3

OPS = ("crop", "delete", "silence", "fade_in", "fade_out", "gain", "normalize", "reverse")
# Loop crossfade: longest blend in seconds
MAX_CROSSFADE_SECONDS = 2.0


class EditError(Exception):
    pass


@dataclass
class Session:
    id: str
    source: str
    name: str
    sample_rate: int
    bits: int
    is_float: bool
    history: list[np.ndarray] = field(default_factory=list)
    # Per history entry the operations from the opened file to that version, for mapping frame positions
    chains: list[list[tuple[str, int, int]]] = field(default_factory=list)
    # Per history entry the cue markers (frames, sorted) and the loop (start, end) or None
    marks: list[list[int]] = field(default_factory=list)
    loops: list[tuple[int, int] | None] = field(default_factory=list)
    root_note: int = 60
    position: int = 0

    @property
    def data(self) -> np.ndarray:
        return self.history[self.position]

    @property
    def ops(self) -> list[tuple[str, int, int]]:
        return self.chains[self.position]

    @property
    def markers(self) -> list[int]:
        return self.marks[self.position]

    @property
    def loop(self) -> tuple[int, int] | None:
        return self.loops[self.position]

    def map_position(self, frame: int) -> int:
        return map_position(self.ops, frame)

    def state(self) -> dict:
        return {
            "id": self.id,
            "source": self.source,
            "name": self.name,
            "sample_rate": self.sample_rate,
            "channels": self.data.shape[1],
            "bits": self.bits,
            "frames": len(self.data),
            "version": self.position,
            "can_undo": self.position > 0,
            "can_redo": self.position < len(self.history) - 1,
            "changed": self.position > 0,
            "peak_db": peak_db(self.data),
            "markers": list(self.markers),
            "loop": list(self.loop) if self.loop else None,
        }


class Editor:
    def __init__(self) -> None:
        self.sessions: OrderedDict[str, Session] = OrderedDict()

    def open(self, path: Path, source: str) -> Session:
        try:
            info = read_info(path)
            if info.format_tag not in (FORMAT_PCM, FORMAT_FLOAT) or info.bits not in ((32,) if info.is_float else (16, 24, 32)):
                raise EditError(f"{path.name}: {info.describe()} cannot be edited, supported are 16, 24 and 32 bit PCM and 32 bit float")
            data, rate = read_audio(path, info, exact=True)
        except (WavError, OSError) as exc:
            raise EditError(str(exc)) from exc
        frames = len(data)
        markers = sorted({c for c in info.cues if 0 <= c < frames})
        loop = info.loop if info.loop and 0 <= info.loop[0] < info.loop[1] <= frames else None
        session = Session(
            uuid.uuid4().hex, source, path.name, rate, info.bits, info.is_float, [data.copy()], [[]],
            [markers], [loop], info.root_note if info.root_note is not None else 60,
        )
        self.sessions[session.id] = session
        while len(self.sessions) > MAX_SESSIONS:
            self.sessions.popitem(last=False)
        return session

    def get(self, session_id: str) -> Session:
        session = self.sessions.get(session_id)
        if session is None:
            raise EditError("This edit is no longer open in blackbook (for example after a restart). Close the editor and open the sample again.")
        self.sessions.move_to_end(session_id)
        return session

    def close(self, session_id: str) -> None:
        self.sessions.pop(session_id, None)

    def apply(self, session: Session, op: str, start: int, end: int, value: float = 0.0) -> None:
        if op == "loop_crossfade":
            self.loop_crossfade(session, value)
            return
        self.push(session, apply_op(session.data, op, start, end, value), [(op, start, end)])

    def set_markers(self, session: Session, markers: list[int], loop: tuple[int, int] | None) -> None:
        """Cue markers and loop as one undo step; the audio stays as it is."""
        frames = len(session.data)
        if any(not 0 <= m < frames for m in markers):
            raise EditError(f"markers must lie between 0 and {frames - 1}")
        if loop is not None and not 0 <= loop[0] < loop[1] <= frames:
            raise EditError(f"invalid loop {loop[0]} to {loop[1]} of {frames} frames")
        self.push(session, session.data, [], sorted(set(markers)), tuple(loop) if loop else None)

    def loop_crossfade(self, session: Session, milliseconds: float) -> None:
        """Blend the end of the loop into the audio before its start, so the jump back does not click."""
        if session.loop is None:
            raise EditError("set a loop first")
        start, end = session.loop
        length = min(
            round(min(milliseconds, MAX_CROSSFADE_SECONDS * 1000) * session.sample_rate / 1000),
            start,
            end - start,
        )
        if length < 1:
            raise EditError("a crossfade needs audio before the loop start: move the loop start away from the beginning")
        result = session.data.copy()
        ramp = np.linspace(0.0, 1.0, length, endpoint=False, dtype=np.float64)[:, None]
        tail = result[end - length:end].astype(np.float64)
        before = session.data[start - length:start].astype(np.float64)
        result[end - length:end] = (tail * (1.0 - ramp) + before * ramp).astype(np.float32)
        self.push(session, result, [])

    def auto_trim(self, session: Session, threshold_db: float = TRIM_THRESHOLD_DB) -> tuple[int, int]:
        """Cut the silence at both ends as one undo step; returns the kept range of the previous version."""
        start, end = trim_range(session.data, session.sample_rate, threshold_db)
        if (start, end) == (0, len(session.data)):
            raise EditError(f"no silence below {threshold_db:g} dB at the start or the end")
        self.push(session, trimmed(session.data, session.sample_rate, start, end), [("crop", start, end)])
        return start, end

    def auto_gain(self, session: Session, target_db: float = AUTO_GAIN_DB) -> None:
        """Raise or lower the whole sample so its loudest peak sits at target_db."""
        frames = len(session.data)
        self.push(session, apply_op(session.data, "normalize", 0, frames, target_db), [("normalize", 0, frames)])

    def push(
        self,
        session: Session,
        result: np.ndarray,
        ops: list[tuple[str, int, int]],
        markers: list[int] | None = None,
        loop: tuple[int, int] | None | bool = False,
    ) -> None:
        """New history entry; markers and loop follow the operations unless given (loop=False: follow)."""
        chain = session.chains[session.position] + ops
        frames = len(result)
        if markers is None:
            markers = sorted({min(map_position(ops, m), frames - 1) for m in session.markers}) if frames else []
        if loop is False:
            loop = session.loop
            if loop is not None and ops:
                start, end = map_position(ops, loop[0]), min(map_position(ops, loop[1]), frames)
                loop = (start, end) if start < end else None
        for stack in (session.history, session.chains, session.marks, session.loops):
            del stack[session.position + 1:]
        session.history.append(result)
        session.chains.append(chain)
        session.marks.append(markers)
        session.loops.append(loop)
        if len(session.history) > MAX_HISTORY:
            for stack in (session.history, session.chains, session.marks, session.loops):
                stack.pop(0)
        session.position = len(session.history) - 1

    def undo(self, session: Session) -> None:
        if session.position > 0:
            session.position -= 1

    def redo(self, session: Session) -> None:
        if session.position < len(session.history) - 1:
            session.position += 1


def apply_op(data: np.ndarray, op: str, start: int, end: int, value: float = 0.0) -> np.ndarray:
    """Return a new array with op applied to the frames start..end (end exclusive)."""
    frames = len(data)
    if op not in OPS:
        raise EditError(f"unknown operation {op}")
    if not 0 <= start < end <= frames:
        raise EditError(f"invalid selection {start} to {end} of {frames} frames")
    if op == "crop":
        return data[start:end].copy()
    if op == "delete":
        if end - start >= frames:
            raise EditError("cannot delete the whole sample")
        return np.concatenate([data[:start], data[end:]])
    result = data.copy()
    part = result[start:end]
    if op == "silence":
        part[:] = 0
    elif op in ("fade_in", "fade_out"):
        # Equal power curve: smooth onset, no audible step at the ends
        ramp = np.sin(np.linspace(0.0, np.pi / 2, end - start, dtype=np.float64)) ** 2
        if op == "fade_out":
            ramp = ramp[::-1]
        part *= ramp[:, None].astype(np.float32)
    elif op == "gain":
        part *= np.float32(10 ** (value / 20))
    elif op == "normalize":
        peak = float(np.max(np.abs(part))) if part.size else 0.0
        if peak == 0:
            raise EditError("the selection is silent, nothing to normalize")
        part *= np.float32(10 ** (value / 20) / peak)
    elif op == "reverse":
        part[:] = part[::-1].copy()
    return result


def peak_db(data: np.ndarray) -> float | None:
    """Level of the loudest sample in dBFS, None for silence."""
    peak = float(np.max(np.abs(data))) if data.size else 0.0
    return round(20 * float(np.log10(peak)), 2) if peak > 0 else None


def trim_range(data: np.ndarray, rate: int, threshold_db: float = TRIM_THRESHOLD_DB) -> tuple[int, int]:
    """Frames to keep after cutting the silence at both ends.

    The start moves back to the zero crossing before the first frame above the threshold, so the attack
    stays whole. The end is the frame after the last one above the threshold.
    """
    frames = len(data)
    if frames == 0:
        return 0, 0
    level = np.max(np.abs(data), axis=1) if data.ndim > 1 else np.abs(data)
    loud = np.nonzero(level > 10 ** (threshold_db / 20))[0]
    if loud.size == 0:
        raise EditError(f"the whole sample is below {threshold_db:g} dB")
    first, last = int(loud[0]), int(loud[-1])
    start = first
    if first > 0:
        mono = data[: first + 1].sum(axis=1)
        signs = np.signbit(mono)
        crossings = np.nonzero((signs[1:] != signs[:-1]) | (mono[1:] == 0))[0] + 1
        crossings = crossings[crossings <= first]
        start = int(crossings[-1]) if crossings.size and first - int(crossings[-1]) <= rate // 50 else first
    return start, min(frames, last + 1)


def trimmed(data: np.ndarray, rate: int, start: int, end: int) -> np.ndarray:
    """data[start:end] with a short fade at the end when the end was cut."""
    result = data[start:end].copy()
    if end < len(data):
        fade = min(len(result), max(1, int(rate * TRIM_FADE_SECONDS)))
        ramp = np.cos(np.linspace(0.0, np.pi / 2, fade, dtype=np.float64)) ** 2
        result[-fade:] *= ramp[:, None].astype(np.float32)
    return result


def map_position(ops: list[tuple[str, int, int]], frame: int) -> int:
    """Where a frame of the opened file ends up after the operations; removed frames go to the cut."""
    for op, start, end in ops:
        if op == "crop":
            frame = min(max(frame - start, 0), end - start)
        elif op == "delete":
            if frame >= end:
                frame -= end - start
            elif frame > start:
                frame = start
    return frame


def nearest_zero_crossing(data: np.ndarray, position: int, radius: int = 2000) -> int:
    """Frame closest to position where the channel sum changes sign or is zero."""
    frames = len(data)
    if frames == 0:
        return 0
    low, high = max(0, position - radius), min(frames - 1, position + radius)
    mono = data[low:high + 1].sum(axis=1)
    if mono.size < 2:
        return position
    signs = np.signbit(mono)
    candidates = np.nonzero((signs[1:] != signs[:-1]) | (mono[1:] == 0))[0] + 1 + low
    if candidates.size == 0:
        return position
    return int(candidates[np.argmin(np.abs(candidates - position))])


def pcm_bytes(data: np.ndarray) -> bytes:
    """Interleaved little endian float32 for the browser."""
    return np.ascontiguousarray(data, dtype="<f4").tobytes()


def write_wav(path: Path, data: np.ndarray, sample_rate: int, bits: int, is_float: bool) -> None:
    """Write audio in the given format, PCM scaled by 2^(bits-1) and clipped."""
    channels = data.shape[1]
    format_tag, payload = wav_payload(data, bits, is_float)
    block_align = channels * bits // 8
    fmt = struct.pack("<HHIIHH", format_tag, channels, sample_rate, sample_rate * block_align, block_align, bits)
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(payload)) + payload
    if len(payload) & 1:
        body += b"\x00"
    tmp = path.with_name(path.name + ".blackbook-tmp")
    tmp.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)
    tmp.replace(path)


def wav_payload(data: np.ndarray, bits: int, is_float: bool) -> tuple[int, bytes]:
    """Format tag and interleaved little endian sample bytes, PCM scaled by 2^(bits-1) and clipped."""
    if is_float:
        if bits != 32:
            raise EditError(f"unsupported float width {bits}")
        return FORMAT_FLOAT, np.ascontiguousarray(data, dtype="<f4").tobytes()
    full = float(2 ** (bits - 1))
    ints = np.clip(np.round(data.astype(np.float64) * full), -full, full - 1).astype(np.int64).reshape(-1)
    if bits == 16:
        return FORMAT_PCM, ints.astype("<i2").tobytes()
    if bits == 24:
        raw = np.empty((len(ints), 3), dtype=np.uint8)
        raw[:, 0] = ints & 0xFF
        raw[:, 1] = (ints >> 8) & 0xFF
        raw[:, 2] = (ints >> 16) & 0xFF
        return FORMAT_PCM, raw.tobytes()
    if bits == 32:
        return FORMAT_PCM, ints.astype("<i4").tobytes()
    raise EditError(f"unsupported PCM width {bits}")


def cue_chunk(markers: list[int], first_id: int = 0) -> bytes:
    """cue chunk body in the layout of the device: id, position, 'data', 0, 0, position."""
    body = struct.pack("<I", len(markers))
    for i, frame in enumerate(markers):
        body += struct.pack("<II4sIII", first_id + i, frame, b"data", 0, 0, frame)
    return body


def smpl_chunk(sample_rate: int, root_note: int, loop: tuple[int, int]) -> bytes:
    """smpl chunk body with one forward loop."""
    period = round(1_000_000_000 / sample_rate) if sample_rate else 0
    header = struct.pack("<9I", 0, 0, period, root_note, 0, 0, 0, 1, 0)
    return header + struct.pack("<6I", 0, 0, loop[0], loop[1], 0, 0)


def with_loop(body: bytes, loop: tuple[int, int] | None, map_frame) -> bytes:
    """Existing smpl body with its first loop set to loop (or removed); further loops follow the edit."""
    body = bytearray(body)
    count = struct.unpack_from("<I", body, 28)[0]
    loops = []
    for i in range(count):
        offset = 36 + i * 24
        if offset + 24 > len(body):
            break
        loops.append(bytearray(body[offset:offset + 24]))
    tail = bytes(body[36 + len(loops) * 24:])
    for record in loops[1:]:
        for field_offset in (8, 12):
            struct.pack_into("<I", record, field_offset, map_frame(struct.unpack_from("<I", record, field_offset)[0]))
    if loop is None:
        loops = loops[1:]
    elif loops:
        struct.pack_into("<II", loops[0], 8, loop[0], loop[1])
    else:
        loops = [bytearray(struct.pack("<6I", 0, 0, loop[0], loop[1], 0, 0))]
    struct.pack_into("<I", body, 28, len(loops))
    return bytes(body[:36]) + b"".join(bytes(r) for r in loops) + tail


def rewrite_wav(path: Path, session: Session, target: Path | None = None) -> None:
    """Write the session over path, or to target with the chunks of path.

    All chunks except the audio, the cue markers and the loop stay byte-identical and in their order.
    The cue chunk holds the markers of the session, the first loop of the smpl chunk its loop; both are
    added at the end when the file had none.
    """
    original = path.read_bytes()
    if original[:4] != b"RIFF" or original[8:12] != b"WAVE":
        raise EditError(f"{path.name} is not a RIFF/WAVE file")
    _tag, payload = wav_payload(session.data, session.bits, session.is_float)
    frames = len(session.data)

    def map_frame(frame: int) -> int:
        return min(session.map_position(frame), frames)

    out = bytearray()
    pos = 12
    seen_cue = seen_smpl = False
    while pos + 8 <= len(original):
        chunk_id, size = struct.unpack_from("<4sI", original, pos)
        body = original[pos + 8:pos + 8 + size]
        pos += 8 + size + (size & 1)
        if chunk_id == b"data":
            body = payload
        elif chunk_id == b"cue " and len(body) >= 4:
            seen_cue = True
            if not session.markers:
                continue
            first_id = struct.unpack_from("<I", body, 4)[0] if len(body) >= 28 else 0
            body = cue_chunk(session.markers, min(first_id, 1))
        elif chunk_id == b"smpl" and len(body) >= 36:
            seen_smpl = True
            body = with_loop(body, session.loop, map_frame)
        out += chunk_id + struct.pack("<I", len(body)) + body
        if len(body) & 1:
            out += b"\x00"
    extra = []
    if session.markers and not seen_cue:
        extra.append((b"cue ", cue_chunk(session.markers)))
    if session.loop and not seen_smpl:
        extra.append((b"smpl", smpl_chunk(session.sample_rate, session.root_note, session.loop)))
    for chunk_id, body in extra:
        out += chunk_id + struct.pack("<I", len(body)) + body
    target = target or path
    tmp = target.with_name(target.name + ".blackbook-tmp")
    tmp.write_bytes(b"RIFF" + struct.pack("<I", 4 + len(out)) + b"WAVE" + bytes(out))
    tmp.replace(target)


def save_session(target: Path, session: Session, original: Path | None) -> None:
    """Write the session as a new file; chunks of the original (tempo, root note, others) come along."""
    if original is not None and original.is_file():
        rewrite_wav(original, session, target)
        return
    write_wav(target, session.data, session.sample_rate, session.bits, session.is_float)
    if session.markers or session.loop:
        rewrite_wav(target, session)


def free_name(folder: Path, stem: str, suffix: str = ".wav") -> Path:
    used = {p.name.casefold() for p in folder.iterdir()} if folder.is_dir() else set()
    candidate = f"{stem}{suffix}"
    n = 2
    while candidate.casefold() in used:
        candidate = f"{stem}_{n}{suffix}"
        n += 1
    return folder / candidate
