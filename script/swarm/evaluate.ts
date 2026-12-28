/**
 * Offline swarm evaluator. Reads sanitized per-worker V2 assistant messages as JSON on stdin and prints aggregate
 * metrics. Paths, patterns, models, IDs and text never reach the output: workers, assignments and duplicate groups
 * appear only as report-local sequential IDs (`w1`, `a1`, `g1`), which carry no information about input values.
 * Absent evidence is reported as unknown (null ratios or `unknown` counts), never guessed.
 */

type Label = "evidence" | "verification"
type ToolStatus = (typeof TOOL_STATUSES)[number]
type ToolError = { type: string; status?: number }
type ToolPart = {
  type: "tool"
  id: string
  name: string
  executed?: boolean
  returned?: unknown
  state: { status: ToolStatus; input: Record<string, unknown> | string; error?: ToolError }
  time?: { created?: number }
}
type ModelRef = { providerID: string; id: string; variant?: string }
type Message = { type: string; agent?: string; model?: ModelRef; content?: ReadonlyArray<{ type: string }> }
type Worker = {
  id: string
  assignment?: { id: string; route?: string; model?: string; budget?: { toolCalls?: number } }
  report?: { status: "complete" | "partial" | "failed" }
  labels?: Record<string, Label>
  messages: ReadonlyArray<Message>
}
type RawMessage = Record<string, unknown> & { type: string; content?: ReadonlyArray<Record<string, unknown>> }
export type Input = { provenance?: "measured" | "simulated"; workers: ReadonlyArray<Worker> }
type Scope = { key: string; tool: string; start: number; end: number }
type Call = { worker: string; part: ToolPart; label?: Label; index: number; scope?: Scope }
type ScopedCall = Call & { scope: Scope }
type Repeat = { call: ScopedCall; repeat: boolean; involved: boolean }

const TOOL_STATUSES = ["completed", "error", "running", "streaming"] as const
const TOOL_STATUS_SET = new Set<unknown>(TOOL_STATUSES)
const BUILTIN_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "edit",
  "write",
  "shell",
  "webfetch",
  "websearch",
  "execute",
  "skill",
])
const REPORT_STATUSES = new Set<unknown>(["complete", "partial", "failed"])
const MODEL_OUTCOMES = ["mismatched", "variantMismatched", "unknown", "matched"] as const
const TRANSIENT_ERROR = /timeout|rate.?limit|network|overloaded/i
const DETERMINISTIC_ERROR = new Set([
  "NotFound",
  "InvalidInput",
  "InvalidArgument",
  "ValidationError",
  "PermissionDenied",
  "permission.rejected",
  "tool.input-json",
  "provider.unsupported-operation",
])

export function evaluate(input: Input) {
  const workerIndex = new Map(input.workers.map((worker, position) => [worker.id, position + 1]))
  const calls: Call[] = input.workers
    .flatMap((worker) =>
      worker.messages
        .filter((message) => message.type === "assistant")
        .flatMap((message) => (message.content ?? []).filter(isToolPart))
        .map((part) => ({ worker: worker.id, part, label: worker.labels?.[part.id] })),
    )
    .map((call, index) => ({ ...call, index, scope: scopeOf(call.part) }))
  const repeats = crossWorkerRepeats(calls)
  const failed = calls.filter((call) => call.part.state.status === "error")
  const signatures = failed
    .filter((call) => errorKind(call.part.state.error) === "deterministic")
    // Core records {} when parsing fails, even for different original arguments.
    .filter(({ part }) => part.state.error?.type !== "tool.input-json" || Object.keys(inputOf(part)).length > 0)
    .map(({ part }) =>
      JSON.stringify([part.name, part.state.error?.type, part.state.error?.status, stableJson(inputOf(part))]),
    )
  const labelled = input.workers.filter((worker) => worker.labels !== undefined)
  const assignments = assignmentUsage(input.workers, calls)
  const reports = tally(
    input.workers.map((worker) => worker.report?.status ?? "missing"),
    ["complete", "partial", "failed", "missing"],
  )
  const completed = calls.filter((call) => call.part.state.status === "completed")
  const reads = repeats.filter((item) => item.call.scope.tool === "read")
  const duplicates = reads.filter(isDuplicate).length

  return {
    provenance: input.provenance ?? "unknown",
    workers: input.workers.length,
    toolCalls: {
      total: calls.length,
      byStatus: tally(
        calls.map((call) => call.part.state.status),
        [...TOOL_STATUSES],
      ),
      byTool: tally(calls.map((call) => (BUILTIN_TOOLS.has(call.part.name) ? call.part.name : "other"))),
    },
    fileReads: {
      assessed: reads.length,
      unassessed: completed.filter((call) => call.part.name === "read").length - reads.length,
      duplicate: duplicates,
      corroborating: reads.filter((item) => item.repeat && item.call.label === "verification").length,
      duplicateRate: ratio(duplicates, reads.length),
    },
    repeatReads: {
      assessed: repeats.length,
      unassessed: completed.length - repeats.length,
      duplicate: repeats.filter(isDuplicate).length,
      groups: duplicateGroups(repeats, workerIndex),
    },
    verification: {
      declared: calls.filter((call) => call.label === "verification").length,
      corroborating: repeats.filter((item) => item.repeat && item.call.label === "verification").length,
    },
    errors: {
      total: failed.length,
      ...tally(
        failed.map((call) => errorKind(call.part.state.error)),
        ["deterministic", "transient", "unclassified"],
      ),
      repeatedDeterministic: signatures.length - new Set(signatures).size,
    },
    reports: { ...reports, incomplete: (reports.partial ?? 0) + (reports.failed ?? 0) },
    contribution: {
      labelledWorkers: labelled.length,
      unlabelledWorkers: input.workers.length - labelled.length,
      contributing: labelled.filter((worker) =>
        completed.some((call) => call.worker === worker.id && call.label === "evidence"),
      ).length,
      coverage: ratio(
        labelled.filter((worker) => completed.some((call) => call.worker === worker.id && call.label === "evidence"))
          .length,
        labelled.length,
      ),
      assignments: assignments.length,
      assignmentsCompleted: assignments.filter((item) => item.complete).length,
      assignmentCoverage: ratio(assignments.filter((item) => item.complete).length, assignments.length),
    },
    routing: {
      agent: tally(input.workers.map(agentOutcome), ["matched", "mismatched", "unknown"]),
      model: tally(input.workers.map(modelOutcome), MODEL_OUTCOMES),
    },
    budget: {
      unassignedWorkers: input.workers.filter((worker) => worker.assignment === undefined).length,
      ...tally(
        assignments.map((item) =>
          item.budget === undefined ? "unknown" : item.used > item.budget ? "breached" : "within",
        ),
        ["within", "breached", "unknown"],
      ),
      breaches: assignments
        .filter((item) => item.budget !== undefined && item.used > item.budget)
        .map((item) => ({ assignment: item.label, budget: item.budget, used: item.used })),
    },
  }
}

export function parseInput(value: unknown): Input {
  if (!isRecord(value) || !Array.isArray(value.workers)) throw new Error("input must be an object with a workers array")
  if (value.provenance !== undefined && value.provenance !== "measured" && value.provenance !== "simulated")
    throw new Error("provenance must be measured or simulated")
  const seen = new Set<string>()
  const budgets = new Map<string, number>()
  value.workers.forEach((worker, index) => requireWorker(worker, index, seen, budgets))
  return value as Input
}

/** Validation messages name the field, never the offending value, so they are safe to print. */
function requireWorker(worker: unknown, index: number, seen: Set<string>, budgets: Map<string, number>) {
  const fail = (reason: string): never => {
    throw new Error(`worker ${index}: ${reason}`)
  }
  if (!isRecord(worker) || typeof worker.id !== "string") return fail("id must be a string")
  if (seen.has(worker.id)) return fail("duplicate worker id")
  seen.add(worker.id)
  if (!Array.isArray(worker.messages) || !worker.messages.every(isMessage)) return fail("messages must be V2 messages")
  const assistant = worker.messages.filter((message) => message.type === "assistant")
  if (assistant.some((message) => message.agent !== undefined && typeof message.agent !== "string"))
    return fail("assistant agent must be a string")
  if (assistant.some((message) => message.model !== undefined && !isModelRef(message.model)))
    return fail("assistant model must be a Model.Ref")
  const tools = assistant.flatMap((message) => message.content ?? []).filter((part) => part.type === "tool")
  if (!tools.every(isToolRecord)) return fail("tool records must be V2 assistant tool parts")
  const toolIDs = new Set(tools.map((part) => part.id))
  if (toolIDs.size !== tools.length) return fail("tool call ids must be unique")
  if (worker.report !== undefined && !(isRecord(worker.report) && REPORT_STATUSES.has(worker.report.status)))
    return fail("report.status must be complete, partial or failed")
  if (
    worker.labels !== undefined &&
    !(
      isRecord(worker.labels) &&
      Object.entries(worker.labels).every(
        ([id, label]) => toolIDs.has(id) && (label === "evidence" || label === "verification"),
      )
    )
  )
    return fail("labels must map tool call IDs to evidence or verification")
  if (worker.assignment !== undefined) requireAssignment(worker.assignment, budgets, fail)
}

function requireAssignment(assignment: unknown, budgets: Map<string, number>, fail: (reason: string) => never) {
  if (!isRecord(assignment) || typeof assignment.id !== "string") return fail("assignment.id is required")
  if (assignment.route !== undefined && typeof assignment.route !== "string")
    return fail("assignment.route must be a string")
  if (assignment.model !== undefined && (typeof assignment.model !== "string" || !parseModelRef(assignment.model)))
    return fail("assignment.model must be providerID/modelID[#variant]")
  const budget = assignment.budget
  if (budget === undefined) return
  if (!isRecord(budget) || !(budget.toolCalls === undefined || isCount(budget.toolCalls)))
    return fail("assignment.budget.toolCalls must be a non-negative integer")
  if (budget.toolCalls === undefined) return
  const prior = budgets.get(assignment.id)
  if (prior !== undefined && prior !== budget.toolCalls) return fail("conflicting assignment budget")
  budgets.set(assignment.id, budget.toolCalls)
}

function isMessage(message: unknown): message is RawMessage {
  if (!isRecord(message) || typeof message.type !== "string") return false
  return message.content === undefined || (Array.isArray(message.content) && message.content.every(isPart))
}

function isPart(part: unknown) {
  return isRecord(part) && typeof part.type === "string"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

/** Mirrors V2 `Model.Ref` (`packages/schema/src/model.ts`). */
function isModelRef(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.providerID === "string" &&
    typeof value.id === "string" &&
    (value.variant === undefined || typeof value.variant === "string")
  )
}

/** Mirrors V2 `Session.Message.Assistant.Tool` and its `ToolState` union. */
function isToolRecord(part: Record<string, unknown>) {
  const state = part.state
  const time = part.time
  if (typeof part.id !== "string" || typeof part.name !== "string" || !isRecord(state)) return false
  if (part.executed !== undefined && typeof part.executed !== "boolean") return false
  if (!TOOL_STATUS_SET.has(state.status)) return false
  const input = state.status === "streaming" ? typeof state.input === "string" : isRecord(state.input)
  const error =
    state.status === "error"
      ? isRecord(state.error) &&
        typeof state.error.type === "string" &&
        (state.error.status === undefined || Number.isInteger(state.error.status))
      : state.error === undefined
  const created =
    time === undefined || (isRecord(time) && (time.created === undefined || typeof time.created === "number"))
  return input && error && created
}

/** Same rules as V2 `Model.Ref.parse`; returns undefined instead of throwing with the input in the message. */
function parseModelRef(input: string): ModelRef | undefined {
  const providerEnd = input.indexOf("/")
  if (providerEnd <= 0) return undefined
  const providerID = input.slice(0, providerEnd)
  const variantStart = input.indexOf("#", providerEnd + 1)
  const id = input.slice(providerEnd + 1, variantStart === -1 ? undefined : variantStart)
  const variant = variantStart === -1 ? undefined : input.slice(variantStart + 1)
  if (!id || providerID.includes("#") || (variant !== undefined && (!variant || variant.includes("#"))))
    return undefined
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function isToolPart(part: { type: string }): part is ToolPart {
  return part.type === "tool"
}

function inputOf(part: ToolPart) {
  return typeof part.state.input === "string" ? {} : part.state.input
}

/** The read range or search parameters that make two calls the same investigation. Other tools are not assessed. */
function scopeOf(part: ToolPart): Scope | undefined {
  const input = inputOf(part)
  if (part.name === "read" && typeof input.path === "string" && input.path.trim()) {
    // EOF adjustment and byte truncation can both change the requested range.
    const range = part.returned
    if (!isRecord(range) || !isCount(range.start) || !isCount(range.end)) return undefined
    if (range.start < 1 || range.end < range.start || !Number.isSafeInteger(range.end)) return undefined
    return { key: `read\0${input.path}`, tool: "read", start: range.start, end: range.end }
  }
  if ((part.name === "grep" || part.name === "glob") && typeof input.pattern === "string")
    return { key: `${part.name}\0${stableJson({ ...input, limit: undefined })}`, tool: part.name, start: 0, end: 0 }
  return undefined
}

/** Verification can corroborate work in either order, but never makes a primary investigation redundant. */
function crossWorkerRepeats(calls: ReadonlyArray<Call>): Repeat[] {
  const ordered = calls
    .filter((call): call is ScopedCall => call.part.state.status === "completed" && call.scope !== undefined)
    .toSorted((a, b) => (a.part.time?.created ?? 0) - (b.part.time?.created ?? 0) || a.index - b.index)
  return ordered.map((call, position) => {
    const verification = call.label === "verification"
    const repeat = ordered.some(
      (other, index) => (verification || index < position) && other.label !== "verification" && overlaps(call, other),
    )
    const involved = repeat || (!verification && ordered.some((other) => overlaps(call, other)))
    return { call, repeat, involved }
  })
}

function overlaps(a: ScopedCall, b: ScopedCall) {
  return (
    a.worker !== b.worker && a.scope.key === b.scope.key && a.scope.start <= b.scope.end && b.scope.start <= a.scope.end
  )
}

function isDuplicate(item: Repeat) {
  return item.repeat && item.call.label !== "verification"
}

function duplicateGroups(repeats: ReadonlyArray<Repeat>, workerIndex: ReadonlyMap<string, number>) {
  return (
    [...new Set(repeats.filter(isDuplicate).map((item) => item.call.scope.key))]
      .map((key) => {
        const members = repeats.filter((item) => item.involved && item.call.scope.key === key)
        return {
          tool: members[0]?.call.scope.tool,
          workers: [...new Set(members.map((item) => workerIndex.get(item.call.worker) ?? 0))]
            .toSorted((a, b) => a - b)
            .map((position) => `w${position}`),
          calls: members.length,
          duplicates: members.filter(isDuplicate).length,
        }
      })
      // The sort is stable, so ties keep the order in which their first duplicate occurred.
      .toSorted((a, b) => b.duplicates - a.duplicates)
      .map((group, position) => ({ id: `g${position + 1}`, ...group }))
  )
}

function assignmentUsage(workers: ReadonlyArray<Worker>, calls: ReadonlyArray<Call>) {
  const assigned = workers.filter((worker) => worker.assignment !== undefined)
  return [...new Set(assigned.map((worker) => worker.assignment?.id ?? ""))].map((id, position) => {
    const members = assigned.filter((worker) => worker.assignment?.id === id)
    return {
      label: `a${position + 1}`,
      budget: members.map((worker) => worker.assignment?.budget?.toolCalls).find((value) => value !== undefined),
      used: calls.filter((call) => !call.part.executed && members.some((worker) => worker.id === call.worker)).length,
      complete: members.some((worker) => worker.report?.status === "complete"),
    }
  })
}

function agentOutcome(worker: Worker) {
  const route = worker.assignment?.route
  if (!route) return "unknown"
  const assistants = worker.messages.filter((message) => message.type === "assistant")
  if (assistants.some((message) => message.agent && message.agent !== route)) return "mismatched"
  return assistants.length && assistants.every((message) => message.agent) ? "matched" : "unknown"
}

/** The worst outcome across the worker's assistant messages: mismatched, then variantMismatched, then unknown. */
function modelOutcome(worker: Worker) {
  const model = worker.assignment?.model
  const assigned = model === undefined ? undefined : parseModelRef(model)
  if (assigned === undefined) return "unknown"
  const outcomes = worker.messages
    .filter((message) => message.type === "assistant")
    .map((message) => (message.model ? compareModel(assigned, message.model) : "unknown"))
  return MODEL_OUTCOMES.find((outcome) => outcomes.includes(outcome)) ?? "unknown"
}

function compareModel(assigned: ModelRef, actual: ModelRef) {
  if (assigned.providerID !== actual.providerID || assigned.id !== actual.id) return "mismatched"
  // An assignment without a variant does not constrain it; an assigned variant needs explicit evidence.
  if (assigned.variant === undefined) return "matched"
  if (actual.variant === undefined) return "unknown"
  return assigned.variant === actual.variant ? "matched" : "variantMismatched"
}

function errorKind(error: ToolError | undefined) {
  if (!error?.type) return "unclassified"
  const status = error.status ?? 0
  if (status === 408 || status === 429 || (status >= 500 && status < 600) || TRANSIENT_ERROR.test(error.type))
    return "transient"
  return DETERMINISTIC_ERROR.has(error.type) ? "deterministic" : "unclassified"
}

function stableJson(value: Record<string, unknown>) {
  return JSON.stringify(value, (_, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  )
}

function tally<const K extends string>(values: readonly string[], keys: readonly K[]): Record<K, number>
function tally(values: readonly string[]): Record<string, number>
function tally(values: readonly string[], keys: readonly string[] = [...new Set(values)].toSorted()) {
  return Object.fromEntries(keys.map((key) => [key, values.filter((value) => value === key).length]))
}

function ratio(part: number, whole: number) {
  return whole === 0 ? null : Math.round((part / whole) * 1000) / 1000
}

if (import.meta.main) {
  // Print only our own messages: a JSON syntax error can quote the input, which may be sensitive.
  const result = await Bun.stdin
    .text()
    .then((text) => ({ report: evaluate(parseInput(JSON.parse(text))) }))
    .catch((error: unknown) => ({
      error:
        error instanceof SyntaxError
          ? "input is not valid JSON"
          : error instanceof Error
            ? error.message
            : "evaluation failed",
    }))
  if ("error" in result) {
    console.error(`swarm-evaluate: ${result.error}`)
    process.exit(1)
  }
  console.log(JSON.stringify(result.report, null, 2))
}
