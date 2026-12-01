from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from blackbook import stretch
from blackbook.server import create_app

RATE = 48000


def peak_hz(signal: np.ndarray) -> float:
    spectrum = np.abs(np.fft.rfft(signal * np.hanning(len(signal))))
    return float(np.argmax(spectrum) * RATE / len(signal))


@pytest.mark.parametrize("ratio", [0.75, 1.25, 1.6])
def test_stretch_keeps_pitch_and_level(ratio: float) -> None:
    t = np.arange(RATE * 2) / RATE
    tone = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)[:, None].repeat(2, 1)
    out = stretch.stretch(tone, int(len(tone) * ratio))
    assert out.shape == (int(len(tone) * ratio), 2)
    middle = out[len(out) // 4 : len(out) // 4 + RATE // 2, 0]
    assert abs(peak_hz(middle) - 440) < 3
    assert abs(np.sqrt(np.mean(middle**2)) - 0.5 / np.sqrt(2)) < 0.02


def test_stretch_moves_attacks_onto_the_new_grid() -> None:
    clicks = np.zeros(RATE * 2, np.float32)
    for k in range(8):
        s = k * RATE // 4
        clicks[s : s + 2000] = np.sin(np.arange(2000) / 3) * np.exp(-np.arange(2000) / 300)
    out = stretch.stretch(clicks[:, None], int(len(clicks) * 1.5))[:, 0]
    block = RATE // 200
    env = np.abs(out[: len(out) // block * block]).reshape(-1, block).max(axis=1)
    onsets = [i * block / RATE for i in range(1, len(env)) if env[i] > 0.3 and env[i - 1] <= 0.3]
    for k, onset in enumerate(onsets, start=1):
        assert abs(onset - k * 0.375) < 0.02


def test_stretch_limits() -> None:
    data = np.zeros((RATE, 1), np.float32)
    with pytest.raises(ValueError):
        stretch.stretch(data, RATE * 9)
    assert stretch.stretch(data, RATE).shape == (RATE, 1)


def test_stretch_endpoint(card: Path, tmp_path: Path) -> None:
    app = create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox")
    with TestClient(app) as client:
        response = client.get("/api/pcm/stretch", params={"src": "card:Samples/Pack/BD.wav", "length": 3000})
        assert response.status_code == 200
        assert response.headers["X-Channels"] == "1"
        assert len(response.content) == 3000 * 4
        bad = client.get("/api/pcm/stretch", params={"src": "card:Samples/Pack/BD.wav", "length": 100000})
        assert bad.status_code == 400


def test_stretch_keeps_the_start() -> None:
    data = np.ones((RATE, 1), np.float32) * 0.5
    out = stretch.stretch(data, int(RATE * 1.3))
    # A constant level stays constant from the first frame on, nothing fades in
    assert np.allclose(out[: RATE // 2, 0], 0.5, atol=1e-3)
