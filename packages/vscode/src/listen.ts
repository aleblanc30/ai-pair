// Speech input: the listen worker (listenWorker.py, run by uv) captures the microphone and
// transcribes locally; ListenFlow turns its frames, the mic button and the agent's voice into
// pauses, drafts and replies. Only a click may download: the model and packages are fetched the
// first time the programmer uses the mic, with a notification saying so.

import { spawn, type ChildProcess } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"
import * as readline from "node:readline"
import * as vscode from "vscode"
import type { Controller } from "@ai-pair/core"
import { execProgram, which, type Host } from "./agents"
import { ListenFlow, type ListenFrame, type ListenMode, type ListenStatus } from "./listenFlow"
import type { ListenPort, NarrationPanel } from "./panel"

const HOST: Host = { home: os.homedir(), env: process.env, platform: process.platform, exec: execProgram }

/** Pinned, like the voice workers: the worker is written against these. */
const FASTER_WHISPER = "faster-whisper==1.2.1"
const SOUNDDEVICE = "sounddevice==0.5.6"

export type ListenConfig = {
  mode: ListenMode
  headphones: boolean
  /** A faster-whisper model name: tiny, base, small, medium, large-v3, or an `.en` variant. */
  model: string
  /** A language code, or "" to detect it. */
  language: string
}

export class ListenEngine implements ListenPort, vscode.Disposable {
  private readonly flow: ListenFlow
  private readonly output = vscode.window.createOutputChannel("AI Pair Listen")
  private worker?: ChildProcess
  private ready = false
  private loading?: Promise<void>
  private killing = false
  private applied: ListenConfig

  constructor(
    private readonly options: { extensionPath: string; config: () => ListenConfig; panel: NarrationPanel; controller: Controller },
  ) {
    this.applied = options.config()
    const { panel, controller } = options
    this.flow = new ListenFlow(
      {
        pause: () => {
          if (controller.isActive) controller.pause("reply")
        },
        resume: () => {
          if (controller.isActive) controller.resume("reply")
        },
        draft: (text) => panel.showHeard(text, false),
        send: (text) => panel.showHeard(text, true),
        arm: () => this.send({ type: "arm", segment: this.applied.mode === "handsFree" }),
        disarm: () => this.send({ type: "disarm" }),
        status: (state, detail) => this.show(state, detail),
      },
      { mode: this.applied.mode, headphones: this.applied.headphones },
    )
    panel.onSpeaking = (speaking) => this.flow.speaking(speaking)
    this.show("idle")
  }

  press(): void {
    if (this.whenReady()) this.flow.press()
  }

  release(): void {
    this.flow.release()
  }

  toggle(): void {
    if (this.whenReady()) this.flow.toggle()
  }

  /** The settings changed: a new model or language restarts the worker; a new mode resets the flow. */
  configure(): void {
    const next = this.options.config()
    const restart = next.model !== this.applied.model || next.language !== this.applied.language
    this.applied = next
    this.flow.setMode(next.mode, next.headphones)
    if (restart) this.stopWorker()
    this.show("idle")
  }

  /** True when the worker is up; otherwise starts it (downloading what it needs) and says so. */
  private whenReady(): boolean {
    if (this.ready) return true
    if (!this.loading) {
      this.show("loading")
      this.loading = this.startWorker()
        .then(() => this.show("idle"))
        .catch((error: unknown) => {
          this.output.appendLine(String(error))
          this.show("error", error instanceof Error ? error.message : String(error))
        })
        .finally(() => {
          this.loading = undefined
        })
    }
    return false
  }

  private async startWorker(): Promise<void> {
    const uv = which(HOST, "uv", [path.join(HOST.home, ".local", "bin"), path.join(HOST.home, ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"])
    if (!uv) throw new Error("Speech input is run by uv, which wasn't found. Install it from https://docs.astral.sh/uv/.")
    const script = path.join(this.options.extensionPath, "dist", "listenWorker.py")
    const args = ["tool", "run", "--python", "3.12", "--from", FASTER_WHISPER, "--with", SOUNDDEVICE, "python", script]
    const env = {
      ...process.env,
      AI_PAIR_LISTEN_MODEL: this.applied.model,
      AI_PAIR_LISTEN_LANGUAGE: this.applied.language,
      TQDM_DISABLE: "1",
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "AI Pair: starting speech input (the first time fetches the model)…" },
      () => this.spawnWorker(uv, args, env),
    )
  }

  private spawnWorker(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
    const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] })
    this.worker = child
    this.killing = false
    child.stderr?.on("data", (data: Buffer) => this.output.append(data.toString()))
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Speech input took too long to load.")), 1_800_000)
      const lines = readline.createInterface({ input: child.stdout! })
      lines.on("line", (line) => {
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(line) as Record<string, unknown>
        } catch {
          return
        }
        if (frame.type === "ready") {
          clearTimeout(timer)
          this.ready = true
          resolve()
          return
        }
        if (frame.type === "fatal") {
          clearTimeout(timer)
          reject(new Error(typeof frame.error === "string" ? frame.error : "Speech input couldn't load."))
          return
        }
        const parsed = toFrame(frame)
        if (parsed) this.flow.frame(parsed)
      })
      child.on("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on("exit", () => {
        clearTimeout(timer)
        const wasReady = this.ready
        this.ready = false
        if (this.worker === child) this.worker = undefined
        if (!this.killing && wasReady) this.flow.frame({ type: "error", message: "The speech process stopped. Its words are in the AI Pair Listen output." })
        reject(new Error("The speech process stopped while loading. Its words are in the AI Pair Listen output."))
      })
    })
  }

  private send(command: Record<string, unknown>): void {
    this.worker?.stdin?.write(`${JSON.stringify(command)}\n`)
  }

  private show(state: ListenStatus | "loading", detail?: string): void {
    this.options.panel.showListening({ state, mode: this.applied.mode, ...(detail ? { detail } : {}) })
  }

  private stopWorker(): void {
    this.ready = false
    if (!this.worker) return
    this.killing = true
    this.worker.kill()
    this.worker = undefined
  }

  dispose(): void {
    this.stopWorker()
    this.output.dispose()
  }
}

/** A worker line as a frame, or nothing for one it doesn't know. */
function toFrame(frame: Record<string, unknown>): ListenFrame | undefined {
  switch (frame.type) {
    case "speech_start":
      return { type: "speech_start" }
    case "partial":
    case "final":
      return { type: frame.type, text: typeof frame.text === "string" ? frame.text : "" }
    case "error":
      return { type: "error", message: typeof frame.message === "string" ? frame.message : "Speech input ran into trouble." }
    default:
      return undefined
  }
}
