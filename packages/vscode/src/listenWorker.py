# The listen worker: the programmer's speech, captured from the default microphone and transcribed
# locally by faster-whisper, kept warm in its own process the way the voice workers are. uv runs it,
# so its Python and packages come and go with uv's cache instead of the machine's own Python.
#
# Lines in:  { type: "arm", segment: bool }  start capturing. `segment`: hands-free, cut the audio
#                                            into utterances by voice activity; otherwise push to
#                                            talk, one utterance until disarm.
#            { type: "disarm" }              stop capturing; push to talk transcribes what it has.
# Lines out: { type: "ready" }, then { type: "speech_start" } when an utterance begins (hands-free),
#            { type: "final", text } for each utterance, { type: "error", message } for trouble that
#            doesn't stop it. Fatal trouble before ready: { type: "fatal", error }.
#
# The voice activity detection is energy against an adaptive noise floor: enough for a room with a
# programmer talking, not for a noisy one. Segmenter and clean() import with numpy alone, for tests.

import json
import os
import queue
import re
import sys
import threading
from collections import deque

import numpy as np

RATE = 16000
FRAME_MS = 30

NO_SPEECH = re.compile(r"^[\s.…]*$|^\s*[\[(][^\])]*[\])]\s*$")


def clean(text):
    """What was heard, or "" for nothing: the model's markers for silence or noise are not speech."""
    trimmed = text.strip()
    return "" if NO_SPEECH.match(trimmed) else trimmed


class Segmenter:
    """Cuts a stream of frames into utterances by loudness against the room's noise floor.

    feed() returns events: ("start",) when speech has gone on for `start_ms`, and ("end", audio)
    once it has been quiet for `end_ms`. The audio includes a little lead-in before the start and
    a little of the quiet after, which the model transcribes better than a hard cut.
    """

    def __init__(self, rate=RATE, frame_ms=FRAME_MS, start_ms=90, end_ms=700, lead_ms=210, tail_ms=210,
                 calibrate_ms=300, factor=3.0, min_level=0.004):
        per = lambda ms: max(1, round(ms / frame_ms))  # noqa: E731
        self.start_frames = per(start_ms)
        self.end_frames = per(end_ms)
        self.tail_frames = per(tail_ms)
        self.calibrate_frames = per(calibrate_ms)
        self.factor = factor
        self.min_level = min_level
        self.lead = deque(maxlen=per(lead_ms))
        self.calibration = []
        self.floor = None
        self.reset()

    def reset(self):
        """Drops any utterance in progress; the noise floor is kept."""
        self.in_speech = False
        self.loud_run = []
        self.quiet_run = 0
        self.segment = []
        self.lead.clear()

    def feed(self, frame):
        frame = np.asarray(frame, dtype=np.float32).reshape(-1)
        level = float(np.sqrt(np.mean(frame * frame))) if frame.size else 0.0
        if self.floor is None:
            self.calibration.append(level)
            self.lead.append(frame)
            if len(self.calibration) >= self.calibrate_frames:
                self.floor = float(np.median(self.calibration))
            return []
        loud = level > max(self.min_level, self.floor * self.factor)
        if not self.in_speech:
            if loud:
                self.loud_run.append(frame)
                if len(self.loud_run) >= self.start_frames:
                    self.in_speech = True
                    self.segment = list(self.lead) + self.loud_run
                    self.loud_run = []
                    self.quiet_run = 0
                    return [("start",)]
                return []
            # A loud stretch too short to be speech (a click, a knock) goes back into the lead-in.
            for f in self.loud_run:
                self.lead.append(f)
            self.loud_run = []
            self.lead.append(frame)
            self.floor = 0.95 * self.floor + 0.05 * level
            return []
        self.segment.append(frame)
        if loud:
            self.quiet_run = 0
            return []
        self.quiet_run += 1
        if self.quiet_run < self.end_frames:
            return []
        keep = len(self.segment) - self.quiet_run + self.tail_frames
        audio = np.concatenate(self.segment[:keep])
        self.reset()
        return [("end", audio)]


def say(out, frame):
    out.write(json.dumps(frame) + "\n")
    out.flush()


def main():
    # Anything the libraries print would garble the replies, so stdout is ours alone.
    replies = sys.stdout
    sys.stdout = sys.stderr
    try:
        import sounddevice as sd
        from faster_whisper import WhisperModel

        model_name = os.environ.get("AI_PAIR_LISTEN_MODEL", "small")
        language = os.environ.get("AI_PAIR_LISTEN_LANGUAGE", "") or None
        model = WhisperModel(model_name, device="auto", compute_type="int8")
        # The first transcription pays for warming up; better here than in the first question.
        list(model.transcribe(np.zeros(RATE, dtype=np.float32), language=language or "en", beam_size=1)[0])
    except Exception as error:  # noqa: BLE001 - whatever stopped the load is what the person reads.
        say(replies, {"type": "fatal", "error": str(error) or type(error).__name__})
        sys.exit(1)

    def transcribe(audio):
        if audio is None or len(audio) < RATE * 0.3:
            return ""
        segments, _ = model.transcribe(audio, language=language, beam_size=1, condition_on_previous_text=False)
        return clean("".join(s.text for s in segments))

    events = queue.Queue()

    def read_commands():
        for line in sys.stdin:
            try:
                events.put(("command", json.loads(line)))
            except ValueError:
                continue
        events.put(("command", {"type": "exit"}))

    threading.Thread(target=read_commands, daemon=True).start()

    frame_size = RATE * FRAME_MS // 1000
    stream = None
    segmenter = Segmenter()
    segmenting = False
    recording = []

    def on_audio(data, frames, time, status):  # noqa: ARG001 - sounddevice's callback signature
        events.put(("audio", data[:, 0].copy()))

    def open_stream():
        nonlocal stream
        if stream is not None:
            return
        stream = sd.InputStream(samplerate=RATE, channels=1, dtype="float32", blocksize=frame_size, callback=on_audio)
        stream.start()

    def close_stream():
        nonlocal stream
        if stream is None:
            return
        stream.stop()
        stream.close()
        stream = None

    say(replies, {"type": "ready"})
    while True:
        kind, value = events.get()
        if kind == "audio":
            if stream is None:
                continue
            if not segmenting:
                recording.append(value)
                continue
            for event in segmenter.feed(value):
                if event[0] == "start":
                    say(replies, {"type": "speech_start"})
                else:
                    say(replies, {"type": "final", "text": transcribe(event[1])})
            continue
        command = value.get("type") if isinstance(value, dict) else None
        if command == "exit":
            close_stream()
            return
        try:
            if command == "arm":
                segmenting = bool(value.get("segment"))
                segmenter.reset()
                recording = []
                open_stream()
            elif command == "disarm":
                was_recording = stream is not None and not segmenting
                close_stream()
                segmenter.reset()
                if was_recording:
                    audio = np.concatenate(recording) if recording else None
                    recording = []
                    say(replies, {"type": "final", "text": transcribe(audio)})
        except Exception as error:  # noqa: BLE001 - a missing or busy microphone, say: tell and go on.
            close_stream()
            say(replies, {"type": "error", "message": str(error) or type(error).__name__})


if __name__ == "__main__":
    main()
