# Explainer additions

A design note for three additions to ai-pair that turn it into a tool for
having code explained by an agent the way an experienced colleague would
explain it: talking, pointing at the code, operating the editor and the
debugger, and taking spoken questions in return.

Status: **draft**. Base branch: `bedirt-voice` (faiface's `main` plus
BedirT's voice commits). Each addition is developed on its own branch off
the branch carrying this note.

## What ai-pair already provides

The agent already submits beats of `say` plus actions (`move`, `select`,
`type`, `type_fast`, `delete`, `point`, `run`), played at human pace, with
the voice (Kokoro or Chatterbox) spoken in step with the actions. A `point`
highlights code and keeps the view on it while the words about it are
heard. The programmer can pause, interrupt, take the turn, or write a
message from the panel, optionally with their editor selection attached,
and every such event stops playback and reaches the agent exactly once
(PROTOCOL.md, "Events"). The Learn mode page already says that existing code
can be taught by walking it, one pointed piece at a time.

Three things are missing for the explainer use case:

1. The agent cannot press VS Code's buttons. `run` reaches the shell only,
   so it cannot start the debugger, step, set a breakpoint, open a peek
   view or a hover, and it never sees debugger state.
2. The programmer can only type. A colleague is interrupted by voice.
3. No mode describes the register wanted here. Learn is a teacher growing
   code from nothing; Build is getting a task done. Explaining existing code
   to a competent peer differs from both.

## 1. The `invoke` action

### Shape

```ts
type Action =
  | …existing actions
  | { invoke: string; args?: unknown[] }
```

`invoke` runs a VS Code command by id. The name avoids a clash with `run`,
which means a shell command throughout the protocol and the code
(`runCommand`, `command_failed`, `command_declined`).

It is played through a new `EditorPort` method:

```ts
invoke(id: string, args: unknown[], signal: AbortSignal): Promise<InvokeOutcome>

type InvokeOutcome = {
  value?: string      // the command's return value, as JSON, cut to a few KB
  debug?: DebugState  // when a debug session exists after the command
  error?: string      // the command threw
}
```

### Which commands

Commands are sorted into three groups. The extension ships the first two
lists; the programmer can extend them with settings.

- View commands change only what is shown: `editor.action.showHover`,
  `editor.action.peekDefinition`, `editor.action.referenceSearch.trigger`,
  `editor.fold`, `editor.unfold`, `editor.foldAll`, `editor.unfoldAll`,
  `workbench.action.focusActiveEditorGroup`. They play without asking.
- Debug commands: `workbench.action.debug.start`, `.stepOver`, `.stepInto`,
  `.stepOut`, `.continue`, `.pause`, `.restart`, `.stop`. They start
  processes, so the first one in a session asks the programmer, the way
  `run` does, with "allow for the session".
- Everything else is rejected at submission with `invalid_action`, unless
  listed in `aiPair.invoke.allow` (command ids, with a trailing `*` as a
  prefix match). Ids in `aiPair.invoke.deny` are always rejected.

Several commands act at the editor's cursor (hover, peek), which is the
programmer's cursor, not the agent's. The player therefore moves the
editor's own cursor and focus to the agent cursor before such a command, and
leaves them there: moving the cursor back would close the hover it opened.
Breakpoints get a pseudo-command handled by the extension itself,
`aiPair.breakpoint`, with `args: [{ file?, line, condition?, remove? }]`,
implemented with `vscode.debug.addBreakpoints` and `removeBreakpoints`, so
the agent does not have to move a cursor to set one. It plays without
asking.

`invoke` is allowed only during the agent's turn, like every action but
`point`. A navigator popping a hover over the programmer's typing would get
in the way.

### Debugger state in reports

A step is useless to the agent if it cannot see where execution stopped. The
extension registers a debug adapter tracker
(`vscode.debug.registerDebugAdapterTrackerFactory`) and watches for the
adapter's `stopped` and `terminated` events. After a debug command, the
player waits for one of them, up to a timeout (`aiPair.invoke.debugWaitMs`,
default 10 s), then asks the adapter for the top frames and the top frame's
locals with `customRequest("stackTrace" | "scopes" | "variables")`:

```ts
type DebugState = {
  state: "stopped" | "running" | "terminated"
  reason?: string                  // "step", "breakpoint", "exception", …
  frames?: { name: string; file?: string; line?: number }[]  // top 5
  locals?: { name: string; value: string; type?: string }[]  // top frame, values cut to 200 chars
}
```

The report shows it under the batch, the way a `run`'s output is shown. When
the debugger stops while the agent is in `listen` (the programmer pressed
Continue and a breakpoint was hit), that is a new event:

```ts
| { kind: "debug"; state: DebugState }
```

It does not interrupt playback, since it is usually the result of the
agent's own command.

The debugger reveals the stopped line by itself. After a debug command, the
player sets the view's focus to that line (a third `Focus` value, `"debug"`)
so that follow mode does not pull the view back to the agent cursor before
the agent has talked about it.

### Changes

- `protocol`: the action, `InvokeResult` in `BatchResult`, the `debug`
  event, `DebugState`.
- `core/player.ts`: `invokeCommand` beside `runCommand`, with the same
  confirmation flow; `actionKinds` and the turn check learn the new key.
- `core/ports.ts`: `EditorPort.invoke`, `Focus` gains `"debug"`.
- `vscode/editor.ts`: the implementation, the allowlist, the cursor swap,
  the tracker.
- `relay/tools.ts`: the zod schema and a paragraph of tool description.
- `AGENT_GUIDE.md`: when to step instead of explaining from the source
  ("show what the code does when what it does is the question"), and the
  list of command ids.
- Tests against the fake editor in `core/test`.

## 2. Speech input

### Constraints

- Microphone capture inside a webview is unreliable. One report on the
  Claude Code extension, whose chat panel is a webview, describes a mic
  button that shows "recording" while no audio arrives and no
  `getUserMedia` call is logged at all. Building on webview capture would
  make the feature depend on Electron's permission handling on each OS.
- VS Code's own dictation (1.131 and later) transcribes locally and inserts
  text into chat, the Agents window, editors and terminals. It does not
  insert into an extension's webview, and it does not submit.
- The extension API for speech providers (`registerSpeechProvider`) is a
  proposed API, which extensions published on the Marketplace cannot use.

So the extension captures audio itself, outside the webview, in the same
way it already speaks outside it.

### Design

A **listen worker**, a long-lived process like the voice workers, captures
the default microphone and runs a local speech-to-text model. It writes JSON
lines to the extension:

```jsonc
{ "type": "ready" }
{ "type": "speech_start" }               // voice activity began
{ "type": "partial", "text": "why does" } // optional, if the engine streams
{ "type": "final", "text": "why does this retry twice?" }
{ "type": "error", "message": "…" }
```

and takes commands on stdin: `{ "type": "arm", "segment": bool }` and
`{ "type": "disarm" }`. `segment` is hands-free: the worker cuts the audio
into utterances itself. Without it, one utterance runs from arm to disarm.
The microphone is open only while armed.

The extension maps these onto paths that exist already:

- `speech_start` does what typing a draft does: `c.pause("reply")`, and
  stops the agent's voice, so the agent stops talking when the programmer
  starts.
- `partial` fills the panel's reply box, so the programmer sees what was
  heard.
- `final` puts the text in the reply box and sends it from there, the way
  pressing Send does, so the editor selection is attached under the same
  rule as a typed reply. The agent receives an ordinary `message` event and
  needs no protocol change. Outside a session the text stays in the box.
- An empty `final`, or one that is only the model's no-speech marker
  (`[BLANK_AUDIO]`, `(silence)`), resumes playback and sends nothing. A
  one-word answer ("Yes.") is sent.

Two ways to talk:

- **Push to talk** (default): hold the panel's mic button. VS Code gives
  extensions no key-up events, so a key can't be held: the command
  _AI Pair: Talk to the Agent_ starts listening, and running it again
  stops and sends. The worker is armed only while the mic is held. This
  avoids picking up the agent's own voice from the speakers.
- **Hands-free**: the worker stays armed and segments speech with voice
  activity detection. Without echo cancellation the agent's voice would
  trigger it, so in this mode the worker is disarmed while the voice is
  sounding (the panel already receives `speaking` events), unless
  `aiPair.listen.headphones` is set. Half-duplex is the price of not
  shipping echo cancellation in v1.

### Engine

The worker is Python, run with `uv tool run --from <pinned package>` like
the Chatterbox worker, so no system Python is needed and the model is
fetched only when the programmer turns listening on. v1 candidates, to be
compared on a laptop CPU for latency on a 5-second utterance:

- `faster-whisper` with a small English or multilingual model, int8 on CPU,
  `sounddevice` for capture and Silero VAD for segmentation. Whisper is not
  streaming, so there are no partials; the transcript arrives after the
  utterance ends.
- An NVIDIA Parakeet or Nemotron streaming model through ONNX (for example
  via `sherpa-onnx`), which would give partials.

v1 ships the first, with an energy-based voice activity detector against an
adaptive noise floor (`Segmenter` in `listenWorker.py`), which is enough in
a quiet room. Settings: `aiPair.listen.mode`, `.headphones`, `.model`
(default `small`) and `.language` (empty: detect). The worker starts, and
the first time downloads its packages and model, on the first press of the
mic. The logic between the worker and the session is `ListenFlow`
(`listenFlow.ts`), which has no VS Code dependency and is unit-tested.

Testing needs a real microphone. The cloud workspace this was planned in has
none, so the worker protocol and the extension wiring get unit tests with a
fake worker, and the end-to-end check happens on the programmer's machine.

## 3. Explain mode

A third mode beside Build and Learn, picked in the panel and fixed for the
session: `mode: "explain"`. Its page in `relay/modeGuide.ts`:

- The listener is a competent programmer new to this code. Assume they know
  the language and the common libraries; explain what is particular to this
  codebase.
- Start with what the code is for and the one path through it that matters
  for the question, then walk that path, pointing at each piece in the beat
  that talks about it.
- Spend words on what the source does not say: why it is done this way,
  what invariant a line protects, what would break if it changed, where it
  is called from. Skip what the code says plainly.
- Read before asserting. If something depends on code not yet read, read it
  first, or say it is a guess and from what.
- When behaviour is the question, show it: run the test, or set a
  breakpoint and step, and talk about the values as they appear.
- A question from the programmer comes first. Answer it directly, pointing
  at the code it is about, then say where the walk was and continue from
  there unless they steer elsewhere.
- No quizzes and no exercises. Check understanding only by asking whether
  to go deeper or move on, at the end of a path.

The mode is read-only: `type`, `type_fast` and `delete` are rejected with
`invalid_action` ("Explain mode doesn't edit files; ask the programmer to
switch to Build"). Experiments go through `run` or the debugger. This keeps
an explanation from leaving changes in the programmer's files.

Changes: `mode` in `Report` gains `"explain"`, the panel's mode picker gains
an entry, the player checks the mode before edit actions, and `modeGuide`
returns the page.

## Order of work

1. `explain-mode`: smallest, and it lets the other two be tried in the
   setting they are meant for.
2. `invoke`: the action, the allowlist, debugger state, tests on the fake
   editor.
3. `speech-input`: the worker, the wiring, then the engine comparison on a
   machine with a microphone.

## Open questions

- Whether view commands should be allowed during the programmer's turn,
  for a navigator that opens a peek on request.
- Whether `DebugState` should include watch expressions the agent sets
  (`evaluate` requests), which would let it talk about a value without
  stepping to it.
- Whether a spoken message should go through a short confirm window (the
  transcript visible for a second, cancellable) before it interrupts.
- How the agent should treat a long silence in hands-free mode: currently
  it waits in `listen` as with a silent typist.

## References

- VS Code, Voice support (dictation and Voice Mode):
  https://code.visualstudio.com/docs/configure/accessibility/voice
- VS Code, proposed speech API:
  `vscode.proposed.speech.d.ts` in the VS Code repository
- Report on webview microphone capture in the Claude Code extension:
  https://claudeissues.com/issue/57883-in-chat-microphone-shows-recording-but-captures-no-audio-no-getusermedia-activit
- Debug adapter protocol, `stopped` event and `stackTrace`, `scopes`,
  `variables` requests:
  https://microsoft.github.io/debug-adapter-protocol/specification
