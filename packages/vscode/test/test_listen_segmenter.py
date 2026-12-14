# The listen worker's voice activity detection, on synthetic audio: no microphone, no model.
# Run with: pytest packages/vscode/test (needs numpy).

import importlib.util
import pathlib

import numpy as np
import pytest

WORKER = pathlib.Path(__file__).resolve().parents[1] / "src" / "listenWorker.py"
spec = importlib.util.spec_from_file_location("listen_worker", WORKER)
listen_worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(listen_worker)
Segmenter = listen_worker.Segmenter

RATE = 16000
FRAME = RATE * 30 // 1000  # 30 ms


def frames(signal):
    for i in range(0, len(signal) - FRAME + 1, FRAME):
        yield signal[i : i + FRAME]


def noise(seconds, level=0.002, seed=0):
    return (np.random.default_rng(seed).standard_normal(int(RATE * seconds)) * level).astype(np.float32)


def tone(seconds, level=0.2):
    t = np.arange(int(RATE * seconds)) / RATE
    return (np.sin(2 * np.pi * 220 * t) * level).astype(np.float32)


def run(segmenter, signal):
    events = []
    for f in frames(signal):
        events.extend(segmenter.feed(f))
    return events


def test_one_utterance_gives_one_start_and_one_end_with_its_audio():
    seg = Segmenter(rate=RATE)
    events = run(seg, np.concatenate([noise(1.0), tone(1.0), noise(1.0, seed=1)]))
    kinds = [e[0] for e in events]
    assert kinds == ["start", "end"]
    audio = events[1][1]
    # The utterance, a little lead-in before it, and the trailing silence that ended it.
    assert 1.0 <= len(audio) / RATE <= 2.0


def test_a_click_is_not_speech():
    seg = Segmenter(rate=RATE)
    click = np.zeros(FRAME, dtype=np.float32) + 0.5
    events = run(seg, np.concatenate([noise(1.0), click, noise(1.0, seed=1)]))
    assert events == []


def test_two_utterances_apart_give_two_segments():
    seg = Segmenter(rate=RATE)
    signal = np.concatenate([noise(1.0), tone(0.6), noise(1.0, seed=1), tone(0.6), noise(1.0, seed=2)])
    kinds = [e[0] for e in run(seg, signal)]
    assert kinds == ["start", "end", "start", "end"]


def test_a_short_pause_inside_an_utterance_does_not_split_it():
    seg = Segmenter(rate=RATE)
    signal = np.concatenate([noise(1.0), tone(0.5), noise(0.2, seed=1), tone(0.5), noise(1.0, seed=2)])
    kinds = [e[0] for e in run(seg, signal)]
    assert kinds == ["start", "end"]


def test_quiet_speech_over_a_quiet_room_is_heard():
    seg = Segmenter(rate=RATE)
    signal = np.concatenate([noise(1.0, level=0.0005), tone(1.0, level=0.03), noise(1.0, level=0.0005, seed=1)])
    assert [e[0] for e in run(seg, signal)] == ["start", "end"]


def test_reset_drops_a_segment_in_progress():
    seg = Segmenter(rate=RATE)
    events = run(seg, np.concatenate([noise(1.0), tone(0.5)]))
    assert [e[0] for e in events] == ["start"]
    seg.reset()
    assert run(seg, noise(1.0, seed=3)) == []


@pytest.mark.parametrize("text, expected", [("  hello  ", "hello"), ("", ""), (" [BLANK_AUDIO] ", "")])
def test_clean_strips_and_drops_no_speech_markers(text, expected):
    assert listen_worker.clean(text) == expected
