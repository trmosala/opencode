/**
 * Offline swarm wave planner for leads. It reads a versioned brief, assignments with explicit read or write ownership,
 * and the IDs already running or finished. It returns the next wave that can launch and the reason each other pending
 * assignment waits. It is pure: no network, model calls, sessions or files. It never chooses an agent, model or
 * provider. Requested routes are copied verbatim, and an absent model stays absent.
 */

type Claim = { path: string; scope: "file" | "subtree"; access: "read" | "write" }
type Status = "complete" | "partial" | "blocked"
type Assignment = {
  id: string
  role: string
  agent: string
  model?: string
  owns: ReadonlyArray<Claim>
  dependsOn?: ReadonlyArray<string>
  budget: { toolCalls: number }
}
export type Input = {
  version: 1
  brief: { version: number; ref: string; evidence?: ReadonlyArray<string> }
  concurrency: number
  assignments: ReadonlyArray<Assignment>
  running?: ReadonlyArray<{ id: string; brief: number }>
  finished?: ReadonlyArray<{ id: string; status: Status }>
  // Optional ceiling on the sum of every assignment's budget, checked once in parseInput and never echoed.
  teamBudget?: { toolCalls: number }
}

// The swarm skill allows at most 3 specialists at once and about 30 tool calls each; 100 is the hard ceiling here.
const MAX_CONCURRENCY = 3
const MAX_TOOL_CALLS = 100
// Lowercase only, so two IDs cannot differ by case alone.
const ID = /^[a-z0-9][a-z0-9-]*$/
const STATUSES = new Set<unknown>(["complete", "partial", "blocked"])

export function plan(input: Input) {
  const running = input.running ?? []
  const finished = new Map((input.finished ?? []).map((item) => [item.id, item.status]))
  const busy = new Set(running.map((item) => item.id))
  const owns = new Map(input.assignments.map((item) => [item.id, item.owns]))
  const slots = input.concurrency - running.length
  const wave = input.assignments
    .filter((item) => !finished.has(item.id) && !busy.has(item.id))
    .reduce(
      (acc, assignment) => {
        const blockers = [
          ...(assignment.dependsOn ?? []).flatMap((dep) => dependencyBlocker(dep, finished.get(dep), busy)),
          ...running.flatMap((item) =>
            conflicts(assignment.owns, owns.get(item.id) ?? []).map(
              (path) => `conflicts with running ${item.id} on ${path}`,
            ),
          ),
          ...acc.launch.flatMap((other) =>
            conflicts(assignment.owns, other.owns).map((path) => `conflicts with ${other.id} in this wave on ${path}`),
          ),
        ]
        const reasons =
          blockers.length > 0 || acc.launch.length < slots
            ? blockers
            : [`concurrency limit ${input.concurrency} reached`]
        if (reasons.length === 0) acc.launch.push(assignment)
        if (reasons.length > 0) acc.waiting.push({ id: assignment.id, reasons })
        return acc
      },
      { launch: [] as Assignment[], waiting: [] as Array<{ id: string; reasons: string[] }> },
    )

  return {
    brief: input.brief,
    launch: wave.launch.map((item) => ({
      id: item.id,
      role: item.role,
      agent: item.agent,
      ...(item.model === undefined ? {} : { model: item.model }),
      brief: input.brief.version,
      owns: item.owns,
      dependsOn: item.dependsOn ?? [],
      budget: item.budget,
    })),
    waiting: wave.waiting,
    // Running specialists briefed on an older version need the delta, sent with their sessionID.
    stale: running.filter((item) => item.brief < input.brief.version).map((item) => item.id),
    incomplete: (input.finished ?? []).filter((item) => item.status !== "complete"),
    done: input.assignments.every((item) => finished.get(item.id) === "complete"),
  }
}

export function parseInput(value: unknown): Input {
  if (!isRecord(value) || value.version !== 1) throw new Error("input must be an object with version 1")
  const brief = value.brief
  if (!isRecord(brief) || !isInteger(brief.version, 1, Number.MAX_SAFE_INTEGER) || !isText(brief.ref))
    throw new Error("brief needs a positive integer version and a ref")
  if (brief.evidence !== undefined && !(Array.isArray(brief.evidence) && brief.evidence.every(isText)))
    throw new Error("brief.evidence must be an array of references")
  const current = brief.version
  if (!isInteger(value.concurrency, 1, MAX_CONCURRENCY))
    throw new Error(`concurrency must be an integer from 1 to ${MAX_CONCURRENCY}`)
  if (!Array.isArray(value.assignments) || value.assignments.length === 0)
    throw new Error("assignments must be a non-empty array")
  value.assignments.forEach(requireAssignment)
  const assignments = value.assignments as Assignment[]
  const ids = assignments.map((item) => item.id)
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
  if (duplicate !== undefined) throw new Error(`duplicate assignment id ${duplicate}`)
  const known = new Set(ids)
  assignments.forEach((item) =>
    (item.dependsOn ?? []).forEach((dep) => {
      if (dep === item.id) throw new Error(`assignment ${item.id} depends on itself`)
      if (!known.has(dep)) throw new Error(`assignment ${item.id}: unknown dependency ${dep}`)
    }),
  )
  const cycle = findCycle(new Map(assignments.map((item) => [item.id, item.dependsOn ?? []])))
  if (cycle !== undefined) throw new Error(`dependency cycle: ${cycle.join(" -> ")}`)
  const listed = [
    ...requireEntries(
      value.running,
      "running",
      known,
      (item) => isInteger(item.brief, 1, current),
      `needs a known id and a brief version from 1 to ${current}`,
    ),
    ...requireEntries(
      value.finished,
      "finished",
      known,
      (item) => STATUSES.has(item.status),
      "needs a known id and status complete, partial or blocked",
    ),
  ]
  const twice = listed.find((id, index) => listed.indexOf(id) !== index)
  if (twice !== undefined) throw new Error(`assignment ${twice} is listed more than once across running and finished`)
  if (value.teamBudget === undefined) return value as Input
  if (!isRecord(value.teamBudget) || !isInteger(value.teamBudget.toolCalls, 1, Number.MAX_SAFE_INTEGER))
    throw new Error("teamBudget.toolCalls must be a positive integer")
  // Every allocation stays reserved, so running and finished units count with their full budget.
  const reserved = assignments.reduce((sum, item) => sum + item.budget.toolCalls, 0)
  if (reserved > value.teamBudget.toolCalls)
    throw new Error(
      `teamBudget.toolCalls ${value.teamBudget.toolCalls} is overcommitted: assignments reserve ${reserved} across all waves, including running and finished`,
    )
  return value as Input
}

function requireAssignment(value: unknown, index: number) {
  const fail = (reason: string): never => {
    throw new Error(`assignment ${index}: ${reason}`)
  }
  if (!isRecord(value) || typeof value.id !== "string" || !ID.test(value.id))
    return fail("id must be lowercase letters, digits and hyphens")
  if (!isText(value.role)) return fail("role is required")
  if (!isText(value.agent)) return fail("agent is required; the planner never chooses one")
  if (value.model !== undefined && !isText(value.model)) return fail("model must be a non-empty string when requested")
  if (!Array.isArray(value.owns) || value.owns.length === 0) return fail("owns must list at least one claim")
  value.owns.forEach((claim: unknown, position) => {
    if (!isClaim(claim)) fail(`owns ${position} needs a relative path, scope file or subtree, and access read or write`)
  })
  if (value.dependsOn !== undefined && !(Array.isArray(value.dependsOn) && value.dependsOn.every(isText)))
    return fail("dependsOn must be an array of assignment ids")
  if (!isRecord(value.budget) || !isInteger(value.budget.toolCalls, 1, MAX_TOOL_CALLS))
    return fail(`budget.toolCalls must be an integer from 1 to ${MAX_TOOL_CALLS}`)
}

function requireEntries(
  list: unknown,
  name: string,
  known: Set<string>,
  valid: (item: Record<string, unknown>) => boolean,
  reason: string,
) {
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error(`${name} must be an array`)
  return list.map((item: unknown, index) => {
    if (!isRecord(item) || typeof item.id !== "string" || !known.has(item.id) || !valid(item))
      throw new Error(`${name} ${index}: ${reason}`)
    return item.id
  })
}

function dependencyBlocker(dep: string, status: Status | undefined, busy: Set<string>) {
  if (status === "complete") return []
  return [`dependency ${dep} is ${status ?? (busy.has(dep) ? "running" : "pending")}`]
}

/** Paths two claim lists both touch while at least one writes, reported as the narrower path. */
function conflicts(mine: ReadonlyArray<Claim>, theirs: ReadonlyArray<Claim>) {
  return [
    ...new Set(
      mine.flatMap((a) =>
        theirs
          .filter((b) => (a.access === "write" || b.access === "write") && (covers(a, b.path) || covers(b, a.path)))
          .map((b) => (a.path.length >= b.path.length ? a.path : b.path)),
      ),
    ),
  ]
}

/** A file claim covers its own path; a subtree claim also covers every descendant. */
function covers(claim: Claim, path: string) {
  return claim.path === path || (claim.scope === "subtree" && path.startsWith(`${claim.path}/`))
}

function findCycle(deps: Map<string, ReadonlyArray<string>>) {
  const settled = new Set<string>()
  const visit = (id: string, trail: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
    if (trail.includes(id)) return [...trail.slice(trail.indexOf(id)), id]
    if (settled.has(id)) return undefined
    const found = (deps.get(id) ?? []).reduce<ReadonlyArray<string> | undefined>(
      (cycle, dep) => cycle ?? visit(dep, [...trail, id]),
      undefined,
    )
    settled.add(id)
    return found
  }
  return [...deps.keys()].reduce<ReadonlyArray<string> | undefined>((cycle, id) => cycle ?? visit(id, []), undefined)
}

function isClaim(claim: unknown) {
  return (
    isRecord(claim) &&
    isPath(claim.path) &&
    (claim.scope === "file" || claim.scope === "subtree") &&
    (claim.access === "read" || claim.access === "write")
  )
}

/** Relative POSIX paths only: no root, home, drive, glob or backslash, and no empty, `.` or `..` segment. */
function isPath(path: unknown) {
  return (
    typeof path === "string" &&
    !/^[~/]|[\\*?[\]{}:]/.test(path) &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isInteger(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
}

if (import.meta.main) {
  // Print only our own messages: a JSON syntax error can quote the input.
  const result = await Bun.stdin
    .text()
    .then((text) => ({ plan: plan(parseInput(JSON.parse(text))) }))
    .catch((error: unknown) => ({
      error:
        error instanceof SyntaxError
          ? "input is not valid JSON"
          : error instanceof Error
            ? error.message
            : "plan failed",
    }))
  if ("error" in result) {
    console.error(`swarm-plan: ${result.error}`)
    process.exit(1)
  }
  console.log(JSON.stringify(result.plan, null, 2))
}
