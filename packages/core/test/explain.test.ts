import * as nodePath from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setup, until } from "./fake"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("explain mode", () => {
  it("tells the agent the session is in explain mode, with no drive", async () => {
    const { controller } = setup({ "a.ts": "" })
    controller.setMode("explain")
    const start = await controller.start()
    expect(start.mode).toBe("explain")
    expect(start.drive).toBeUndefined()
  })

  it("ignores a drive given with explain mode", async () => {
    const { controller } = setup({ "a.ts": "" })
    controller.setMode("explain", "together")
    expect((await controller.start()).drive).toBeUndefined()
  })

  it("rejects typing at submission and leaves the file as it was", async () => {
    const { editor, controller } = setup({ "a.ts": "const x = 1\n" })
    controller.setMode("explain")
    await controller.start()
    await controller.read("a.ts")
    const report = await until(controller.step([{ do: [{ move: { file: "a.ts", line: 1, to: "line_end" } }, { type: " // one▌" }] }]))
    expect(report.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("Explain mode") })
    await until(controller.step([]))
    expect(editor.text("a.ts")).toBe("const x = 1\n")
    expect(editor.edits).toEqual([])
  })

  it("rejects fast typing", async () => {
    const { controller } = setup({ "a.ts": "x\n" })
    controller.setMode("explain")
    await controller.start()
    await controller.read("a.ts")
    const report = await until(controller.step([{ do: [{ move: { file: "a.ts", line: 1, to: "line_end" } }, { type_fast: "y▌" }] }]))
    expect(report.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("Explain mode") })
  })

  it("rejects a deletion, but lets the selection before it stand on its own", async () => {
    const { editor, controller } = setup({ "a.ts": "abc\n" })
    controller.setMode("explain")
    await controller.start()
    await controller.read("a.ts")
    const rejected = await until(controller.step([{ do: [{ select: { file: "a.ts", line: 1, text: "b" } }, { delete: true }] }]))
    expect(rejected.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("Explain mode") })
    const selected = await until(controller.step([{ do: [{ select: { file: "a.ts", line: 1, text: "b" } }] }]))
    expect(selected.rejected).toBeUndefined()
    await until(controller.step([]))
    expect(editor.text("a.ts")).toBe("abc\n")
  })

  it("lets the agent move, point and talk", async () => {
    const { editor, controller } = setup({ "a.ts": "function f() {\n  return 1\n}\n" })
    controller.setMode("explain")
    await controller.start()
    await controller.read("a.ts")
    const report = await until(
      controller.step([
        { say: "This returns one.", do: [{ point: { file: "a.ts", line: 2, text: "return 1" } }] },
        { do: [{ move: { file: "a.ts", line: 1, at: "function ▌f" } }] },
      ]),
    )
    expect(report.rejected).toBeUndefined()
    const done = await until(controller.step([]))
    expect(done.batches).toMatchObject([{ status: "completed" }])
    expect(editor.edits).toEqual([])
  })

  it("doesn't create a missing file by moving or pointing to it", async () => {
    const { editor, controller } = setup({ "a.ts": "x\n" })
    controller.setMode("explain")
    await controller.start()
    const moved = await until(controller.step([{ do: [{ move: { file: "new.ts", line: 1, to: "line_end" } }] }]))
    expect(moved.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("new.ts") })
    const pointed = await until(controller.step([{ do: [{ point: { file: "gone.ts", line: 1, text: "x" } }] }]))
    expect(pointed.rejected?.error).toMatchObject({ kind: "invalid_action", message: expect.stringContaining("gone.ts") })
    expect(editor.files.has(nodePath.resolve("/project", "new.ts"))).toBe(false)
    expect(editor.files.has(nodePath.resolve("/project", "gone.ts"))).toBe(false)
  })

  it("still creates a file by moving to it in build mode", async () => {
    const { editor, controller } = setup({})
    await controller.start()
    await until(controller.step([{ do: [{ move: { file: "new.ts", line: 1, to: "line_end" } }] }]))
    await until(controller.step([]))
    expect(editor.files.has(nodePath.resolve("/project", "new.ts"))).toBe(true)
  })

  it("keeps a running session in the mode it started in", async () => {
    const { editor, controller } = setup({ "a.ts": "" })
    controller.setMode("explain")
    await controller.start()
    controller.setMode("build")
    await controller.read("a.ts")
    const report = await until(controller.step([{ do: [{ move: { file: "a.ts", line: 1, to: "line_end" } }, { type: "x▌" }] }]))
    expect(report.rejected?.error).toMatchObject({ kind: "invalid_action" })
    expect(editor.text("a.ts")).toBe("")
  })
})
