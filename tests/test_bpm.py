import numpy as np
import pytest

from blackbook import bpm

RATE = 44100


def clicks(tempo, beats, accent=True):
    """Kick-like decaying bursts on every beat, the first of every four louder."""
    seconds = beats * 60 / tempo
    out = np.zeros(int(seconds * RATE), dtype=np.float32)
    rng = np.random.default_rng(1)
    burst = rng.standard_normal(2000).astype(np.float32) * np.exp(-np.arange(2000) / 300)
    for i in range(beats):
        start = int(i * 60 / tempo * RATE)
        out[start : start + 2000] += burst[: len(out) - start] * (1.0 if not accent or i % 4 == 0 else 0.6)
    return out


@pytest.mark.parametrize("tempo, beats", [(120, 16), (96, 8), (140, 32), (160, 16)])
def test_click_track_tempo(tempo, beats):
    result = bpm.estimate(clicks(tempo, beats), RATE)
    assert not result["uncertain"]
    # The half tempo fits a click track as well and is listed as an alternative
    assert result["bpm"] in (pytest.approx(tempo, abs=0.1), pytest.approx(tempo / 2, abs=0.1))
    assert any(a["bpm"] == pytest.approx(tempo, abs=0.1) and a["beats"] == beats for a in result["alternatives"])


def test_sustained_pad_is_unsure():
    t = np.arange(6 * RATE) / RATE
    pad = (np.sin(2 * np.pi * 220 * t) + np.sin(2 * np.pi * 330.5 * t)).astype(np.float32) * 0.3
    result = bpm.estimate(pad, RATE)
    assert result["uncertain"] and result["bpm"] is None


def test_silence_and_short_file_are_unsure():
    assert bpm.estimate(np.zeros(RATE * 4, dtype=np.float32), RATE)["bpm"] is None
    assert bpm.estimate(np.zeros(100, dtype=np.float32), RATE)["bpm"] is None


def test_bpm_endpoint(tmp_path):
    from fastapi.testclient import TestClient

    from blackbook import wav
    from blackbook.server import create_app

    card = tmp_path / "card"
    (card / "Projects").mkdir(parents=True)
    (card / "Patches").mkdir()
    audio = clicks(120, 16)
    wav.write_pcm24(card / "loop.wav", np.stack([audio, audio], axis=1), RATE)
    client = TestClient(create_app(card, [], tmp_path / "copies", inbox_dir=tmp_path / "inbox"))
    data = client.get("/api/bpm", params={"src": "card:loop.wav"}).json()
    assert data["bpm"] == pytest.approx(120, abs=0.1) and data["beats"] == 16
    assert client.get("/api/bpm", params={"src": "card:missing.wav"}).status_code in (400, 404)


def test_file_cut_off_the_beat_gets_the_free_pulse() -> None:
    for tempo in (97, 135):
        beat = int(RATE * 60 / tempo)
        r = bpm.estimate(clicks(tempo, 16)[: beat * 15 + RATE // 5], RATE)
        assert not r["uncertain"] and r["beats"] is None
        # Half or double tempo fit a click track alike
        assert any(r["bpm"] == pytest.approx(t, rel=0.01) for t in (tempo, tempo / 2, tempo * 2))


@pytest.mark.parametrize("seconds", [0.05, 0.24, 0.5, 0.9])
def test_short_files_are_unsure_and_do_not_fail(seconds):
    t = np.arange(int(RATE * seconds)) / RATE
    hit = (np.sin(2 * np.pi * 60 * t) * np.exp(-t * 8)).astype(np.float32)
    result = bpm.estimate(hit, RATE)
    assert result["uncertain"] and result["bpm"] is None
