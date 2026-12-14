import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PanelEvent } from "../src/ports"
import { advance, setup, until } from "./fake"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const confirmsOf = (events: PanelEvent[]) => events.filter((e) => e.type === "run" && e.phase === "confirm")
const idOf = (e: PanelEvent | undefined) => (e?.type === "run" ? e.id : -1)

describe("invoke", () => {
  it("plays a view command without asking, at the agent cursor, and reports it", async () => {
    const { editor, panel, controller } = setup({ "a.ts": "const x = f()\n" })
    await controller.start()
    await controller.read("a.ts")
    await controller.step([{ say: "Here's what f returns.", do: [{ move: { file: "a.ts", line: 1, at: "const x = ▌f()" } }, { invoke: "editor.action.showHover" }] }])
    const report = await until(controller.step([]))
    expect(report.batches).toMatchObject([{ status: "completed", invokes: [{ command: "editor.action.showHover" }] }])
    expect(editor.invoked).toHaveLength(1)
    expect(editor.invoked[0]).toMatchObject({ id: "editor.action.showHover", args: [], options: { at: { file: editor.resolvePath("a.ts"), offset: 10 }, debug: false } })
    expect(confirmsOf(panel.events)).toEqual([])
  })

  it("rejects a command outside the allowed lists at submission, saying how to allow it", async () => {
    const { editor, controller } = setup({})
    await controller.start()
    const report = await until(controller.step([{ do: [{ invoke: "workbench.action.files.delete" }] }]))
    expect(report.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("aiPair.invoke.allow") })
    expect(editor.invoked).toEqual([])
  })

  it("lets the programmer allow more commands by id or prefix, and deny wins over allow", async () => {
    const { editor, panel, controller } = setup({}, { confirmCommands: false })
    controller.setInvokePolicy({ allow: ["myext.*", "other.exact"], deny: ["myext.dangerous"] })
    await controller.start()
    const denied = await until(controller.step([{ do: [{ invoke: "myext.dangerous" }] }]))
    expect(denied.rejected?.error).toMatchObject({ kind: "invalid_action" })
    const prefixOnly = await until(controller.step([{ do: [{ invoke: "other.exact.more" }] }]))
    expect(prefixOnly.rejected?.error).toMatchObject({ kind: "invalid_action" })
    await controller.step([{ do: [{ invoke: "myext.show" }, { invoke: "other.exact" }] }])
    await until(controller.step([]))
    expect(editor.invoked.map((i) => i.id)).toEqual(["myext.show", "other.exact"])
    expect(confirmsOf(panel.events)).toEqual([])
  })

  it("rejects a command that isn't a non-empty id, or args that aren't a list", async () => {
    const { controller } = setup({})
    await controller.start()
    const empty = await until(controller.step([{ do: [{ invoke: "" }] }]))
    expect(empty.rejected?.error).toMatchObject({ kind: "invalid_action" })
    const args = await until(controller.step([{ do: [{ invoke: "editor.fold", args: "x" as unknown as unknown[] }] }]))
    expect(args.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("args") })
  })

  it("asks before a debug command, saying it's a VS Code command, and fails the batch when declined", async () => {
    const { editor, panel, controller } = setup({})
    await controller.start()
    await controller.step([{ do: [{ invoke: "workbench.action.debug.start" }] }, { say: "Now it stops." }])
    await advance(1000)
    const confirm = confirmsOf(panel.events)[0]
    expect(confirm).toMatchObject({ command: "workbench.action.debug.start", target: "editor" })
    expect(editor.invoked).toEqual([])
    controller.decideRun(idOf(confirm), false)
    const report = await until(controller.listen())
    expect(report.batches).toMatchObject([{ status: "failed", error: { kind: "command_declined" }, unplayed: [{ do: [{ invoke: "workbench.action.debug.start" }] }, { say: "Now it stops." }] }])
    expect(editor.invoked).toEqual([])
  })

  it("plays every debug command without asking once the programmer allows debug commands for the session", async () => {
    const { editor, panel, controller } = setup({})
    await controller.start()
    await controller.step([{ do: [{ invoke: "workbench.action.debug.start" }] }])
    await advance(100)
    controller.decideRun(idOf(confirmsOf(panel.events).at(-1)), true, "program")
    await controller.step([{ do: [{ invoke: "workbench.action.debug.stepOver" }, { invoke: "workbench.action.debug.continue" }] }])
    await until(controller.step([]))
    expect(confirmsOf(panel.events)).toHaveLength(1)
    expect(editor.invoked.map((i) => i.id)).toEqual(["workbench.action.debug.start", "workbench.action.debug.stepOver", "workbench.action.debug.continue"])
    expect(editor.invoked.every((i) => i.options.debug)).toBe(true)
  })

  it("doesn't let allowing debug commands allow a shell program of the same name, or the reverse", async () => {
    const { editor, panel, controller } = setup({})
    await controller.start()
    await controller.step([{ do: [{ invoke: "workbench.action.debug.start" }] }])
    await advance(100)
    controller.decideRun(idOf(confirmsOf(panel.events).at(-1)), true, "program")
    await until(controller.step([]))
    await controller.step([{ do: [{ run: "debug --version" }] }])
    await advance(100)
    expect(confirmsOf(panel.events)).toHaveLength(2)
    expect(editor.commands).toEqual([])
  })

  it("plays debug commands without asking when commands aren't confirmed", async () => {
    const { editor, panel, controller } = setup({}, { confirmCommands: false })
    await controller.start()
    await controller.step([{ do: [{ invoke: "workbench.action.debug.stepInto" }] }])
    await until(controller.step([]))
    expect(editor.invoked.map((i) => i.id)).toEqual(["workbench.action.debug.stepInto"])
    expect(confirmsOf(panel.events)).toEqual([])
  })

  it("reports where the debugger stopped, with paths relative to the agent's working directory", async () => {
    const { editor, controller } = setup({}, { confirmCommands: false })
    editor.invokeScript["workbench.action.debug.stepOver"] = {
      debug: {
        state: "stopped",
        reason: "step",
        frames: [{ name: "train", file: editor.resolvePath("sub/model.py"), line: 42 }, { name: "<module>" }],
        locals: [{ name: "loss", value: "0.31", type: "float" }],
      },
    }
    await controller.start(undefined, "/project/sub")
    await controller.step([{ do: [{ invoke: "workbench.action.debug.stepOver" }] }])
    const report = await until(controller.step([]))
    expect(report.batches[0]!.invokes).toEqual([
      {
        command: "workbench.action.debug.stepOver",
        debug: {
          state: "stopped",
          reason: "step",
          frames: [{ name: "train", file: "model.py", line: 42 }, { name: "<module>" }],
          locals: [{ name: "loss", value: "0.31", type: "float" }],
        },
      },
    ])
  })

  it("returns an empty step as soon as a debug command's state is in, without waiting for the batches behind it", async () => {
    const { editor, controller } = setup({ "a.ts": "x\n" }, { confirmCommands: false, workAheadBatches: 2 })
    editor.invokeScript["workbench.action.debug.stepOver"] = { debug: { state: "stopped", reason: "step" } }
    await controller.start()
    await controller.read("a.ts")
    // The step plays for a while before its command, so the next batch is queued behind it.
    await controller.step([{ say: "Let's step over this line and see.", do: [{ invoke: "workbench.action.debug.stepOver" }] }])
    const queued = await controller.step([{ say: "A long sentence that takes a while to read out in full.", do: [{ point: { file: "a.ts", line: 1, text: "x" } }] }])
    expect(queued.batches).toEqual([])
    const report = await until(controller.step([]))
    expect(report.batches).toHaveLength(1)
    expect(report.batches[0]).toMatchObject({ id: 1, status: "completed" })
    expect(report.batches[0]!.invokes?.[0]?.debug?.state).toBe("stopped")
    expect(report.submitted).toBeUndefined()
  })

  it("fails the batch when the command reports an error, and discards what follows", async () => {
    const { editor, controller } = setup({}, { confirmCommands: false })
    editor.invokeScript["editor.action.peekDefinition"] = { error: "No definition found" }
    await controller.start()
    await controller.step([{ do: [{ invoke: "editor.action.peekDefinition" }] }, { say: "There it is." }])
    const report = await until(controller.step([{ say: "Next." }]))
    expect(report.batches).toMatchObject([
      { id: 1, status: "failed", error: { kind: "command_failed", message: expect.stringContaining("No definition found") }, invokes: [{ command: "editor.action.peekDefinition", error: "No definition found" }] },
      { id: 2, status: "discarded" },
    ])
  })

  it("isn't allowed during the programmer's turn", async () => {
    const { editor, controller } = setup({}, { confirmCommands: false })
    await controller.start()
    controller.takeTurn()
    await until(controller.listen())
    const report = await until(controller.step([{ do: [{ invoke: "editor.action.showHover" }] }]))
    expect(report.rejected?.error).toMatchObject({ kind: "not_your_turn" })
    expect(editor.invoked).toEqual([])
  })

  it("is allowed in explain mode", async () => {
    const { editor, controller } = setup({}, { confirmCommands: false })
    controller.setMode("explain")
    await controller.start()
    await controller.step([{ do: [{ invoke: "workbench.action.debug.start" }] }])
    const report = await until(controller.step([]))
    expect(report.batches).toMatchObject([{ status: "completed" }])
    expect(editor.invoked).toHaveLength(1)
  })
})

describe("breakpoints", () => {
  it("sets one at a file and line relative to the agent's working directory, without asking", async () => {
    const { editor, panel, controller } = setup({ "sub/a.py": "x = 1\n" })
    await controller.start(undefined, "/project/sub")
    await controller.step([{ do: [{ invoke: "aiPair.breakpoint", args: [{ file: "a.py", line: 1, condition: "x > 0" }] }] }])
    await until(controller.step([]))
    expect(editor.invoked[0]).toMatchObject({ id: "aiPair.breakpoint", args: [{ file: editor.resolvePath("sub/a.py"), line: 1, condition: "x > 0" }] })
    expect(confirmsOf(panel.events)).toEqual([])
  })

  it("passes a removal on", async () => {
    const { editor, controller } = setup({ "a.py": "x\n" })
    await controller.start()
    await controller.step([{ do: [{ invoke: "aiPair.breakpoint", args: [{ file: "a.py", line: 1, remove: true }] }] }])
    await until(controller.step([]))
    expect(editor.invoked[0]).toMatchObject({ args: [{ file: editor.resolvePath("a.py"), line: 1, remove: true }] })
  })

  it("defaults to the agent cursor's file", async () => {
    const { editor, controller } = setup({ "a.py": "x = 1\ny = 2\n" })
    await controller.start()
    await controller.read("a.py")
    await controller.step([{ do: [{ move: { file: "a.py", line: 2, to: "line_end" } }, { invoke: "aiPair.breakpoint", args: [{ line: 2 }] }] }])
    await until(controller.step([]))
    expect(editor.invoked[0]).toMatchObject({ args: [{ file: editor.resolvePath("a.py"), line: 2 }] })
  })

  it("rejects a breakpoint without a line, or without a file when the cursor is nowhere", async () => {
    const { controller } = setup({ "a.py": "x\n" })
    await controller.start()
    const noLine = await until(controller.step([{ do: [{ invoke: "aiPair.breakpoint", args: [{ file: "a.py" }] }] }]))
    expect(noLine.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("line") })
    const noFile = await until(controller.step([{ do: [{ invoke: "aiPair.breakpoint", args: [{ line: 1 }] }] }]))
    expect(noFile.rejected?.error).toMatchObject({ kind: "no_cursor", message: expect.stringContaining("file") })
  })
})

describe("debug events", () => {
  it("wakes a waiting listen when the debugger stops on its own, with the stop as an event", async () => {
    const { editor, controller } = setup({})
    await controller.start()
    const listening = controller.listen()
    await advance(100)
    controller.debugStopped({ state: "stopped", reason: "breakpoint", frames: [{ name: "f", file: editor.resolvePath("a.py"), line: 3 }] })
    const report = await until(listening)
    expect(report.events).toEqual([{ kind: "debug", state: { state: "stopped", reason: "breakpoint", frames: [{ name: "f", file: "a.py", line: 3 }] } }])
  })

  it("doesn't interrupt a playing batch", async () => {
    const { editor, controller } = setup({ "a.ts": "" }, { confirmCommands: false })
    await controller.start()
    await controller.read("a.ts")
    await controller.step([{ do: [{ move: { file: "a.ts", line: 1, to: "line_end" } }, { type: "abcdef▌" }] }])
    await advance(200)
    controller.debugStopped({ state: "stopped", reason: "breakpoint" })
    const report = await until(controller.step([]))
    expect(report.batches).toMatchObject([{ status: "completed" }])
    expect(editor.text("a.ts")).toBe("abcdef")
    expect(report.events).toEqual([{ kind: "debug", state: { state: "stopped", reason: "breakpoint" } }])
  })

  it("is dropped outside a session", () => {
    const { controller } = setup({})
    expect(() => controller.debugStopped({ state: "terminated" })).not.toThrow()
  })
})
