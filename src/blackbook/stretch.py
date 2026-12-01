"""Time-stretching without a change of pitch (WSOLA), for loops played at the project tempo.

Waveform similarity overlap-add: the output is built from windowed frames of the input at a fixed output hop.
Each frame is taken near the place the stretch asks for, shifted within a small tolerance to where it best
continues the frame before (cross-correlation of the mono sum). The pitch stays, transients stay short.
"""

from __future__ import annotations

import numpy as np

FRAME = 1024
HOP = FRAME // 2
TOLERANCE = 256
MAX_RATIO = 8.0


def _correlation_peak(template: np.ndarray, segment: np.ndarray, size: int) -> int:
    """Shift of template inside segment with the highest correlation, 0 to len(segment) - len(template)."""
    spectrum = np.fft.rfft(segment, size) * np.conj(np.fft.rfft(template, size))
    corr = np.fft.irfft(spectrum, size)[: len(segment) - len(template) + 1]
    return int(np.argmax(corr))


def stretch(data: np.ndarray, length: int) -> np.ndarray:
    """Audio (frames, channels) stretched or compressed to `length` frames at the same pitch."""
    frames = len(data)
    if length <= 0:
        raise ValueError("length must be positive")
    if frames == 0:
        return np.zeros((length, data.shape[1]), dtype=np.float32)
    ratio = length / frames
    if not 1 / MAX_RATIO <= ratio <= MAX_RATIO:
        raise ValueError(f"stretch ratio {ratio:.3f} outside 1/{MAX_RATIO:g} to {MAX_RATIO:g}")
    if abs(ratio - 1) < 1e-4 or frames < FRAME * 2:
        # Nothing to do, or too short for frames: plain resampling of the index keeps the length exact
        index = np.minimum((np.arange(length) / ratio).astype(np.int64), frames - 1)
        return data[index].astype(np.float32)

    window = np.hanning(FRAME + 1)[:FRAME].astype(np.float32)
    analysis_hop = HOP / ratio
    # The output starts one hop early, so its first frames overlap fully and the start is not faded in
    lead = TOLERANCE + int(np.ceil(analysis_hop))
    tail = FRAME + 2 * TOLERANCE
    source = np.concatenate([np.zeros((lead, data.shape[1]), np.float32), data.astype(np.float32),
                             np.zeros((tail, data.shape[1]), np.float32)])
    mono = source.mean(axis=1)
    count = int(np.ceil(length / HOP)) + 2
    out = np.zeros((count * HOP + FRAME, data.shape[1]), np.float32)
    size = 1 << int(np.ceil(np.log2(FRAME + 2 * TOLERANCE + FRAME)))
    previous = 0  # where the frame before was taken, in source frames
    for k in range(count):
        ideal = lead + round((k - 1) * analysis_hop)
        if k == 0:
            start = ideal
        else:
            # The natural continuation of the frame before, matched inside the tolerance around the ideal place
            template = mono[previous + HOP : previous + HOP + FRAME]
            low = max(0, ideal - TOLERANCE)
            segment = mono[low : low + FRAME + 2 * TOLERANCE]
            if len(segment) < FRAME or len(template) < FRAME:
                start = ideal
            else:
                start = low + _correlation_peak(template, segment, size)
        chunk = source[start : start + FRAME]
        if len(chunk) < FRAME:
            break
        out[k * HOP : k * HOP + FRAME] += chunk * window[:, None]
        previous = start
    return out[HOP : HOP + length]
