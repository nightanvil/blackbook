"""Tempo estimate of a loop or recording.

Spectral flux of the mono signal gives an onset curve; its autocorrelation scores the tempi from 60 to 200 BPM.
A loop or recording usually covers whole beats, so the candidates are the whole beat counts of the file length.
Sustained sounds (pads, drones) have no clear onsets and get no tempo.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from . import wav

MIN_BPM = 60.0
MAX_BPM = 200.0
FRAME = 1024
HOP = 256
# Below this autocorrelation score the file has no usable pulse
MIN_SCORE = 0.18
# Onset peaks (99th percentile) over the mean of the onset curve; sustained sounds stay far below
MIN_CLARITY = 6.0
# A whole beat count scoring below this share of the free pulse means the file is cut off the beat
FREE_PULSE_RATIO = 0.6
# Longest part of a file that is analysed, in seconds
MAX_SECONDS = 120.0


def onset_curve(mono: np.ndarray, rate: int) -> tuple[np.ndarray, float]:
    """Spectral flux per frame and the frame rate of the curve."""
    hop = max(1, round(HOP * rate / 44100))
    frame = 1 << max(8, int(np.ceil(np.log2(FRAME * rate / 44100))))
    if len(mono) < frame * 2:
        return np.zeros(0), rate / hop
    count = 1 + (len(mono) - frame) // hop
    index = np.arange(frame)[None, :] + hop * np.arange(count)[:, None]
    power = np.abs(np.fft.rfft(mono[index] * np.hanning(frame), axis=1)) ** 2
    # Log-spaced bands: the beating of two close partials does not look like onsets
    edges = np.unique(np.geomspace(2, power.shape[1], 25).astype(int))
    bands = np.add.reduceat(power, edges[:-1], axis=1)
    flux = np.maximum(np.diff(np.log1p(1000.0 * bands), axis=0), 0.0).sum(axis=1)
    # Only what stands out from the surroundings counts as an onset
    # The window never exceeds the curve, else "same" returns the longer of the two
    window = min(len(flux), max(3, round(0.25 * rate / hop)))
    if window < 1:
        return np.zeros(0), rate / hop
    local = np.convolve(flux, np.ones(window) / window, mode="same")
    flux = np.maximum(flux - local - 0.1 * local.mean(), 0.0)
    return flux, rate / hop


def autocorrelation(flux: np.ndarray) -> np.ndarray:
    centred = flux - flux.mean()
    size = 1 << int(np.ceil(np.log2(len(centred) * 2)))
    spec = np.fft.rfft(centred, size)
    acf = np.fft.irfft(spec * np.conj(spec), size)[: len(centred)]
    # Each lag adds up fewer products; compare them as means
    acf = acf / np.maximum(1, np.arange(len(centred), 0, -1))
    return acf / acf[0] if acf[0] > 0 else acf


def _score(acf: np.ndarray, lag: float) -> float:
    """Mean autocorrelation at the beat lag and its multiples that fit into the file."""
    values = []
    for k in (1, 2, 4):
        pos = lag * k
        if pos > len(acf) * 0.6:
            break
        low = int(pos)
        # The lag can be off by a frame, take the strongest neighbour
        values.append(acf[max(0, low - 1) : low + 3].max())
    return float(np.mean(values)) if values else 0.0


def _prior(bpm: float) -> float:
    """Mild preference for 90 to 160 BPM, so a pulse and its half or double do not tie."""
    return float(np.exp(-0.5 * (np.log2(bpm / 120.0) / 1.2) ** 2))


def _free_peak(acf: np.ndarray, fps: float) -> dict | None:
    """Strongest pulse of the autocorrelation in the tempo range, without a beat count."""
    lags = np.arange(int(fps * 60 / MAX_BPM), min(len(acf) - 2, int(fps * 60 / MIN_BPM)))
    if len(lags) == 0:
        return None
    peak = int(lags[np.argmax(acf[lags] * np.array([_prior(60.0 * fps / lag) for lag in lags]))])
    # Parabolic interpolation between the neighbouring lags for a tempo finer than one frame
    a, b, c = acf[peak - 1], acf[peak], acf[peak + 1]
    shift = 0.5 * (a - c) / (a - 2 * b + c) if (a - 2 * b + c) != 0 else 0.0
    bpm = 60.0 * fps / (peak + float(np.clip(shift, -0.5, 0.5)))
    return {"bpm": round(bpm, 2), "beats": None, "score": round(float(acf[peak]), 3)}


def estimate(mono: np.ndarray, rate: int, seconds: float | None = None) -> dict:
    """Tempo candidates for a mono signal.

    Returns bpm (None when unsure), beats (whole beats of the file at that tempo), confidence 0..1,
    uncertain and alternatives, a list of {bpm, beats, score}.
    """
    seconds = seconds if seconds else len(mono) / rate
    result: dict = {"bpm": None, "beats": None, "confidence": 0.0, "uncertain": True, "alternatives": [], "seconds": round(seconds, 3)}
    flux, fps = onset_curve(mono[: int(MAX_SECONDS * rate)], rate)
    if len(flux) < fps * 1.0 or flux.max() <= 0:
        return result
    # Without sharp onsets (pad, drone, noise) any pulse would be made up
    clarity = float(np.percentile(flux, 99) / (flux.mean() + 1e-12))
    result["clarity"] = round(clarity, 1)
    if clarity < MIN_CLARITY:
        return result
    acf = autocorrelation(flux)
    whole = seconds <= MAX_SECONDS
    candidates: dict[int, dict] = {}
    if whole:
        for beats in range(2, 513):
            bpm = beats * 60.0 / seconds
            if MIN_BPM <= bpm <= MAX_BPM:
                weight = 1.0 if beats % 4 == 0 else 0.94 if beats % 2 == 0 else 0.88
                candidates[beats] = {"bpm": round(bpm, 2), "beats": beats, "score": _score(acf, 60.0 / bpm * fps) * weight * (0.85 + 0.15 * _prior(bpm))}
    free = _free_peak(acf, fps)
    if not candidates:
        # Longer than two minutes or no whole beat count fits: free peak of the autocorrelation
        if free is None:
            return result
        result["alternatives"] = [free]
        if free["score"] >= MIN_SCORE:
            result.update(bpm=free["bpm"], confidence=round(min(1.0, free["score"] * 2), 2), uncertain=False)
        return result
    ranked = sorted(candidates.values(), key=lambda c: -c["score"])
    best = ranked[0]
    if free is not None and free["score"] >= MIN_SCORE and best["score"] < FREE_PULSE_RATIO * free["score"]:
        # The file is not a whole number of beats long (trimmed, cut by hand): the free pulse counts
        result["alternatives"] = [free] + [{**c, "score": round(c["score"], 3)} for c in ranked[:3]]
        result.update(bpm=free["bpm"], confidence=round(min(1.0, free["score"] * 2), 2), uncertain=False)
        return result
    others = [c["score"] for c in ranked[1:6]]
    margin = best["score"] - (max(others) if others else 0.0)
    confidence = float(np.clip(best["score"] * 2.0, 0, 1) * np.clip(0.6 + margin * 4, 0.6, 1.0))
    result["alternatives"] = [{**c, "score": round(c["score"], 3)} for c in ranked[:4]]
    if best["score"] >= MIN_SCORE:
        result.update(bpm=best["bpm"], beats=best["beats"], confidence=round(confidence, 2), uncertain=False)
    return result


def analyze(path: Path) -> dict:
    """Tempo estimate of a WAV file; the tempo in the file name is not used here."""
    data, rate = wav.read_audio(path)
    seconds = len(data) / rate
    mono = data.mean(axis=1) if data.ndim > 1 else data
    return estimate(mono.astype(np.float32), rate, seconds)
