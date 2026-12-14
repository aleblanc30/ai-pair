// Which VS Code commands the agent may `invoke`, and how: view commands play at once, debug
// commands ask the programmer first (like `run`), commands the programmer added ask too, and
// everything else is refused. An id ending in `*` matches by prefix.

/** The breakpoint pseudo-command, played by the editor itself with the debug API. */
export const BREAKPOINT = "aiPair.breakpoint"

export type InvokePolicy = {
  /** Change only what is shown: played without asking, at the agent cursor. */
  view: string[]
  /** Start, step and stop debug sessions: asked about, and then reported with the debugger's state. */
  debug: string[]
  /** Added by the programmer: asked about like a `run`. */
  allow: string[]
  /** Refused whatever else lists them. */
  deny: string[]
}

export type InvokeGroup = "view" | "debug" | "breakpoint" | "allowed" | "denied"

export const defaultInvokePolicy: InvokePolicy = {
  view: [
    "editor.action.showHover",
    "editor.action.peekDefinition",
    "editor.action.peekImplementation",
    "editor.action.peekTypeDefinition",
    "editor.action.referenceSearch.trigger",
    "editor.showCallHierarchy",
    "editor.fold",
    "editor.unfold",
    "editor.foldAll",
    "editor.unfoldAll",
    "editor.foldRecursively",
    "editor.unfoldRecursively",
    "closeReferenceSearch",
    "workbench.action.focusActiveEditorGroup",
    "workbench.debug.action.focusVariablesView",
    "workbench.debug.action.focusCallStackView",
    "workbench.debug.action.focusWatchView",
    "workbench.debug.action.toggleRepl",
  ],
  debug: [
    "workbench.action.debug.start",
    "workbench.action.debug.run",
    "workbench.action.debug.stepOver",
    "workbench.action.debug.stepInto",
    "workbench.action.debug.stepOut",
    "workbench.action.debug.continue",
    "workbench.action.debug.pause",
    "workbench.action.debug.restart",
    "workbench.action.debug.stop",
    "editor.debug.action.runToCursor",
  ],
  allow: [],
  deny: [],
}

function matches(pattern: string, id: string): boolean {
  return pattern.endsWith("*") ? id.startsWith(pattern.slice(0, -1)) : id === pattern
}

export function invokeGroup(policy: InvokePolicy, id: string): InvokeGroup {
  if (policy.deny.some((p) => matches(p, id))) return "denied"
  if (id === BREAKPOINT) return "breakpoint"
  if (policy.view.some((p) => matches(p, id))) return "view"
  if (policy.debug.some((p) => matches(p, id))) return "debug"
  if (policy.allow.some((p) => matches(p, id))) return "allowed"
  return "denied"
}

/** The default policy with the programmer's additions. */
export function withInvokeSettings(extra: { allow?: string[]; deny?: string[] }): InvokePolicy {
  const clean = (list: unknown) => (Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [])
  return { ...defaultInvokePolicy, allow: clean(extra.allow), deny: clean(extra.deny) }
}
