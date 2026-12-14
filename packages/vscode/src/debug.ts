// What the debugger is doing, for `invoke`'s reports: a debug adapter tracker on every session
// hears the adapter's `stopped` and `terminated` events, and the stack and locals are asked of
// the adapter with the Debug Adapter Protocol's own requests.

import * as vscode from "vscode"
import type { DebugState } from "@ai-pair/protocol"

type Stop = { session: vscode.DebugSession; kind: "stopped" | "terminated"; reason?: string; threadId?: number }

/** How many frames, and locals of the innermost one, a report shows; values longer than this are cut. */
const MAX_FRAMES = 5
const MAX_LOCALS = 30
const MAX_VALUE = 200

export class DebugWatcher implements vscode.Disposable {
  /** The debugger stopped or ended while no `invoke` was waiting for it. */
  onUnsolicited?: (state: DebugState) => void
  private readonly waiters = new Set<(stop: Stop) => void>()
  private readonly registration: vscode.Disposable

  constructor() {
    this.registration = vscode.debug.registerDebugAdapterTrackerFactory("*", {
      createDebugAdapterTracker: (session) => ({
        onDidSendMessage: (m: unknown) => this.message(session, m),
      }),
    })
  }

  /**
   * Waits for the debugger's next stop or end, started before the command that causes it, so it
   * can't be missed. Settles with the state then, or "running" if none came within `waitMs`, or
   * when `signal` aborts. `cancel` lets go without waiting.
   */
  next(signal: AbortSignal, waitMs: number): { promise: Promise<DebugState>; cancel: () => void } {
    let cancel = () => {}
    const promise = new Promise<DebugState>((resolve) => {
      const done = (state: DebugState) => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
        signal.removeEventListener("abort", aborted)
        resolve(state)
      }
      const waiter = (stop: Stop) => {
        this.waiters.delete(waiter)
        void this.describe(stop).then(done)
      }
      const aborted = () => done({ state: "running" })
      const timer = setTimeout(() => done({ state: vscode.debug.activeDebugSession ? "running" : "terminated" }), waitMs)
      cancel = () => done({ state: "running" })
      this.waiters.add(waiter)
      signal.addEventListener("abort", aborted, { once: true })
    })
    return { promise, cancel }
  }

  private message(session: vscode.DebugSession, m: unknown): void {
    if (typeof m !== "object" || m === null) return
    const msg = m as { type?: string; event?: string; body?: { reason?: string; threadId?: number } }
    if (msg.type !== "event") return
    if (msg.event === "stopped") this.emit({ session, kind: "stopped", reason: msg.body?.reason, threadId: msg.body?.threadId })
    else if (msg.event === "terminated") this.emit({ session, kind: "terminated" })
  }

  private emit(stop: Stop): void {
    if (this.waiters.size > 0) {
      for (const waiter of [...this.waiters]) waiter(stop)
      return
    }
    const report = this.onUnsolicited
    if (report) void this.describe(stop).then(report)
  }

  /** Asks the adapter where it stopped: the top frames, and the innermost frame's first cheap scope. */
  private async describe(stop: Stop): Promise<DebugState> {
    if (stop.kind === "terminated") return { state: "terminated" }
    const state: DebugState = { state: "stopped", ...(stop.reason ? { reason: stop.reason } : {}) }
    const session = stop.session
    try {
      const threadId = stop.threadId ?? ((await session.customRequest("threads")) as { threads?: { id: number }[] }).threads?.[0]?.id
      if (threadId === undefined) return state
      const trace = (await session.customRequest("stackTrace", { threadId, startFrame: 0, levels: MAX_FRAMES })) as {
        stackFrames?: { id: number; name: string; line?: number; source?: { path?: string } }[]
      }
      const frames = (trace.stackFrames ?? []).slice(0, MAX_FRAMES)
      state.frames = frames.map((f) => ({
        name: String(f.name),
        ...(f.source?.path ? { file: f.source.path } : {}),
        ...(typeof f.line === "number" && f.line > 0 ? { line: f.line } : {}),
      }))
      const top = frames[0]
      if (!top) return state
      const { scopes } = (await session.customRequest("scopes", { frameId: top.id })) as {
        scopes?: { variablesReference: number; expensive?: boolean }[]
      }
      const scope = scopes?.find((s) => !s.expensive && s.variablesReference > 0)
      if (!scope) return state
      const { variables } = (await session.customRequest("variables", { variablesReference: scope.variablesReference, start: 0, count: MAX_LOCALS })) as {
        variables?: { name: string; value: string; type?: string }[]
      }
      state.locals = (variables ?? []).slice(0, MAX_LOCALS).map((v) => ({
        name: String(v.name),
        value: cut(String(v.value)),
        ...(v.type ? { type: String(v.type) } : {}),
      }))
    } catch {
      // The adapter may have moved on, or not answer these: report what was gathered.
    }
    return state
  }

  dispose(): void {
    this.registration.dispose()
    for (const waiter of [...this.waiters]) waiter({ session: undefined as unknown as vscode.DebugSession, kind: "terminated" })
  }
}

function cut(value: string): string {
  return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value
}
