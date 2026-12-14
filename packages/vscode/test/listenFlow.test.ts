// Speech input, between the listen worker and the session: what holding the mic, the worker's
// frames and the agent's voice turn into. The effects are recorded in order; no worker, no editor.

import { describe, expect, it } from "vitest"
import { ListenFlow, type ListenEffects } from "../src/listenFlow"

function recorder() {
  const log: string[] = []
  const effects: ListenEffects = {
    pause: () => log.push("pause"),
    resume: () => log.push("resume"),
    draft: (text) => log.push(`draft:${text}`),
    send: (text) => log.push(`send:${text}`),
    arm: () => log.push("arm"),
    disarm: () => log.push("disarm"),
    status: (state, detail) => log.push(detail ? `status:${state}:${detail}` : `status:${state}`),
  }
  return { log, effects }
}

describe("push to talk", () => {
  it("arms the worker and pauses playback while held, then sends what was heard", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.press()
    expect(log).toEqual(["pause", "arm", "status:listening"])
    flow.release()
    expect(log.slice(3)).toEqual(["disarm", "status:transcribing"])
    flow.frame({ type: "final", text: "  why does this retry twice? " })
    expect(log.slice(5)).toEqual(["send:why does this retry twice?", "status:idle"])
  })

  it("resumes playback and sends nothing when nothing was heard", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.press()
    flow.release()
    flow.frame({ type: "final", text: "" })
    expect(log.slice(-2)).toEqual(["resume", "status:idle"])
    expect(log.some((l) => l.startsWith("send:"))).toBe(false)
  })

  it("treats the model's no-speech markers as nothing heard", () => {
    for (const text of ["[BLANK_AUDIO]", "(silence)", " [ Silence ] ", "..."]) {
      const { log, effects } = recorder()
      const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
      flow.press()
      flow.release()
      flow.frame({ type: "final", text })
      expect(log.some((l) => l.startsWith("send:")), text).toBe(false)
      expect(log).toContain("resume")
    }
  })

  it("sends a one-word answer", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.press()
    flow.release()
    flow.frame({ type: "final", text: "Yes." })
    expect(log).toContain("send:Yes.")
  })

  it("ignores a second press while held, and a release without a press", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.release()
    expect(log).toEqual([])
    flow.press()
    flow.press()
    expect(log.filter((l) => l === "arm")).toHaveLength(1)
  })

  it("toggles: the first toggle starts listening, the second stops and transcribes", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.toggle()
    expect(log).toContain("arm")
    flow.toggle()
    expect(log.slice(-2)).toEqual(["disarm", "status:transcribing"])
  })

  it("shows partial transcripts as a draft", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.press()
    flow.frame({ type: "partial", text: "why does" })
    expect(log).toContain("draft:why does")
  })

  it("doesn't arm because the agent's voice stopped", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.speaking(true)
    flow.speaking(false)
    expect(log).toEqual([])
  })

  it("on a worker error, says so and resumes what it paused", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.press()
    flow.frame({ type: "error", message: "No microphone" })
    expect(log.slice(-2)).toEqual(["resume", "status:error:No microphone"])
  })

  it("doesn't resume on an error when it hadn't paused", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "pushToTalk", headphones: false })
    flow.frame({ type: "error", message: "No microphone" })
    expect(log).toEqual(["status:error:No microphone"])
  })
})

describe("hands-free", () => {
  it("stays armed, pauses when speech starts, and sends each utterance", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "handsFree", headphones: false })
    flow.start()
    expect(log).toEqual(["arm", "status:listening"])
    flow.frame({ type: "speech_start" })
    expect(log.slice(2)).toEqual(["pause", "status:hearing"])
    flow.frame({ type: "final", text: "go on" })
    expect(log.slice(4)).toEqual(["send:go on", "status:listening"])
    expect(log).not.toContain("disarm")
  })

  it("stops listening while the agent's voice sounds, unless on headphones", () => {
    const speakers = recorder()
    const flow = new ListenFlow(speakers.effects, { mode: "handsFree", headphones: false })
    flow.start()
    flow.speaking(true)
    expect(speakers.log.slice(2)).toEqual(["disarm", "status:waiting"])
    flow.speaking(false)
    expect(speakers.log.slice(4)).toEqual(["arm", "status:listening"])

    const headphones = recorder()
    const worn = new ListenFlow(headphones.effects, { mode: "handsFree", headphones: true })
    worn.start()
    worn.speaking(true)
    worn.speaking(false)
    expect(headphones.log).toEqual(["arm", "status:listening"])
  })

  it("doesn't arm when started while the voice is sounding, until it stops", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "handsFree", headphones: false })
    flow.speaking(true)
    flow.start()
    expect(log).toEqual(["status:waiting"])
    flow.speaking(false)
    expect(log.slice(1)).toEqual(["arm", "status:listening"])
  })

  it("disarms when stopped, and ignores the voice after", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "handsFree", headphones: false })
    flow.start()
    flow.stop()
    expect(log.slice(2)).toEqual(["disarm", "status:idle"])
    flow.speaking(true)
    flow.speaking(false)
    expect(log).toHaveLength(4)
  })

  it("lets a press and release work as push to talk within hands-free", () => {
    const { log, effects } = recorder()
    const flow = new ListenFlow(effects, { mode: "handsFree", headphones: false })
    flow.toggle()
    expect(log).toEqual(["arm", "status:listening"])
    flow.toggle()
    expect(log.slice(2)).toEqual(["disarm", "status:idle"])
  })
})
