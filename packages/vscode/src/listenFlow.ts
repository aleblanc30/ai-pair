// Speech input, between the listen worker and the session: holding the mic, or speech starting in
// hands-free mode, pauses playback the way typing a reply does; what was heard is sent as the
// programmer's message, the way pressing Send does. No vscode import, so it's tested on its own.

export type ListenMode = "pushToTalk" | "handsFree"

/** What the listen worker writes, one JSON object per line. */
export type ListenFrame =
  | { type: "speech_start" }
  | { type: "partial"; text: string }
  | { type: "final"; text: string }
  | { type: "error"; message: string }

export type ListenStatus = "idle" | "listening" | "hearing" | "transcribing" | "waiting" | "error"

export type ListenEffects = {
  /** Hold playback, as a reply being typed does. */
  pause(): void
  /** Let it go on, when nothing came of the listening. */
  resume(): void
  /** What has been heard so far, for the reply box. */
  draft(text: string): void
  /** The programmer's message: playback resumes and the agent hears it. */
  send(text: string): void
  /** Start and stop the worker's capture. */
  arm(): void
  disarm(): void
  status(state: ListenStatus, detail?: string): void
}

/** What speech models write for silence or noise, bracketed or not: never a message. */
const NO_SPEECH = /^[\s.…]*$|^\s*[[(][^\])]*[\])]\s*$/

export function heard(text: string): string {
  const trimmed = text.trim()
  return NO_SPEECH.test(trimmed) ? "" : trimmed
}

export class ListenFlow {
  private mode: ListenMode
  private headphones: boolean
  /** Push to talk: the mic is held. */
  private held = false
  /** Hands-free: listening is on (it may be waiting out the agent's voice). */
  private on = false
  private armed = false
  /** The worker is transcribing what was said after the mic was let go. */
  private transcribing = false
  private paused = false
  private voiceSounding = false

  constructor(
    private readonly effects: ListenEffects,
    options: { mode: ListenMode; headphones: boolean },
  ) {
    this.mode = options.mode
    this.headphones = options.headphones
  }

  setMode(mode: ListenMode, headphones: boolean): void {
    if (mode === this.mode && headphones === this.headphones) return
    if (this.on) this.stop()
    if (this.held) this.release()
    this.mode = mode
    this.headphones = headphones
  }

  /** Push to talk: the mic button went down. */
  press(): void {
    if (this.mode !== "pushToTalk" || this.held) return
    this.held = true
    this.pause()
    this.arm()
    this.effects.status("listening")
  }

  /** Push to talk: the mic button came up. What was heard arrives as a `final` frame. */
  release(): void {
    if (this.mode !== "pushToTalk" || !this.held) return
    this.held = false
    this.disarm()
    this.transcribing = true
    this.effects.status("transcribing")
  }

  /** A key can't be held in VS Code: the command starts listening, and pressing it again stops. */
  toggle(): void {
    if (this.mode === "handsFree") {
      if (this.on) this.stop()
      else this.start()
      return
    }
    if (this.held) this.release()
    else this.press()
  }

  /** Hands-free: listen until stopped. */
  start(): void {
    if (this.mode !== "handsFree" || this.on) return
    this.on = true
    this.listenUnlessVoice()
  }

  stop(): void {
    if (this.mode !== "handsFree" || !this.on) return
    this.on = false
    this.disarm()
    if (this.paused) this.resume()
    this.effects.status("idle")
  }

  /**
   * The agent's voice started or stopped sounding. Without headphones the mic would hear it, so
   * hands-free listening waits it out: half-duplex, in place of echo cancellation.
   */
  speaking(on: boolean): void {
    this.voiceSounding = on
    if (this.mode !== "handsFree" || !this.on || this.headphones) return
    if (on && this.armed) {
      this.disarm()
      this.effects.status("waiting")
    } else if (!on && !this.armed && !this.transcribing) {
      this.listenUnlessVoice()
    }
  }

  frame(f: ListenFrame): void {
    switch (f.type) {
      case "speech_start":
        if (this.mode !== "handsFree" || !this.on) return
        this.pause()
        this.effects.status("hearing")
        return
      case "partial":
        if (f.text.trim() !== "") this.effects.draft(f.text.trim())
        return
      case "final": {
        this.transcribing = false
        const text = heard(f.text)
        if (text === "") {
          if (this.paused) this.resume()
        } else {
          // Sending resumes playback itself, as Send does.
          this.paused = false
          this.effects.send(text)
        }
        this.settle()
        return
      }
      case "error":
        this.transcribing = false
        this.held = false
        this.disarm()
        if (this.paused) this.resume()
        this.effects.status("error", f.message)
        return
    }
  }

  /** After an utterance: hands-free goes on listening, push to talk goes idle. */
  private settle(): void {
    if (this.mode === "handsFree" && this.on) {
      if (this.armed) this.effects.status("listening")
      else this.listenUnlessVoice()
    } else if (!this.held) {
      this.effects.status("idle")
    }
  }

  private listenUnlessVoice(): void {
    if (this.voiceSounding && !this.headphones) {
      this.effects.status("waiting")
      return
    }
    this.arm()
    this.effects.status("listening")
  }

  private pause(): void {
    if (this.paused) return
    this.paused = true
    this.effects.pause()
  }

  private resume(): void {
    this.paused = false
    this.effects.resume()
  }

  private arm(): void {
    if (this.armed) return
    this.armed = true
    this.effects.arm()
  }

  private disarm(): void {
    if (!this.armed) return
    this.armed = false
    this.effects.disarm()
  }
}
