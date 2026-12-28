import { evaluate, parseInput } from "./evaluate"
import { plan, type Input } from "./plan"

type Assignment = Input["assignments"][number]
type Outcome = "complete" | "partial" | "failed"
type Run = {
  assignment: Assignment
  status: Outcome
  content: unknown[]
  verification?: boolean
  variant?: string
}

function assignment(id: string, path: string, access: "read" | "write" = "read"): Assignment {
  return {
    id,
    role: access === "read" ? "reviewer" : "implementer",
    agent: access === "read" ? "explore" : "general",
    model: "fixture/worker#high",
    owns: [{ path, scope: "file", access }],
    budget: { toolCalls: 3 },
  }
}

function tool(id: string, name: string, path: string, error?: string) {
  const input = { path }
  return {
    type: "tool",
    id,
    name,
    returned: name === "read" && !error ? { start: 1, end: 10 } : undefined,
    state: error ? { status: "error", input, error: { type: error } } : { status: "completed", input },
  }
}

function replay(runs: Run[]) {
  const assignments = runs.map((run) => run.assignment)
  const finished: Array<{ id: string; status: "complete" | "partial" | "blocked" }> = []
  const waves: number[] = []
  const workers = []
  const brief = { version: 1, ref: "fixture" }
  for (;;) {
    const next = plan({ version: 1, brief, concurrency: 3, assignments, finished })
    if (!next.launch.length) {
      const metrics = evaluate(parseInput({ provenance: "simulated", workers }))
      return { waves, done: next.done, waiting: next.waiting.length, ...metrics }
    }
    waves.push(next.launch.length)
    for (const item of next.launch) {
      const run = runs.find((entry) => entry.assignment.id === item.id)
      if (!run || finished.some((entry) => entry.id === item.id)) throw new Error("unexpected or duplicate launch")
      finished.push({ id: item.id, status: run.status === "failed" ? "blocked" : run.status })
      workers.push({
        id: item.id,
        assignment: { id: item.id, route: item.agent, model: item.model, budget: item.budget },
        report: { status: run.status },
        labels: { source: run.verification ? "verification" : "evidence" },
        messages: [
          {
            type: "assistant",
            agent: run.assignment.agent,
            model: { providerID: "fixture", id: "worker", variant: run.variant ?? "high" },
            content: run.content,
          },
        ],
      })
    }
  }
}

export function benchmark() {
  const investigate = (id: string, path: string): Run => ({
    assignment: assignment(id, path),
    status: "complete",
    content: [tool("source", "read", path)],
  })
  const implement = (id: string, path: string): Run => ({
    assignment: assignment(id, path, "write"),
    status: "complete",
    content: [tool("source", "read", path), tool("change", "edit", path)],
  })
  const owner = investigate("owner", "shared")
  const check = { ...investigate("check", "shared"), verification: true }
  const review = Array.from(
    { length: 10 },
    (_, i): Run => ({
      ...investigate(`review-${i}`, `module-${i}`),
      status: i < 6 ? "complete" : "partial",
    }),
  )
  // Resolve a disputed scheduling claim with the planner's observable result, not a vote.
  const first = implement("first", "shared")
  const second = implement("second", "shared")
  const decision = plan({
    version: 1,
    brief: { version: 1, ref: "conflict" },
    concurrency: 3,
    assignments: [first.assignment, second.assignment],
  })
  return {
    provenance: "simulated",
    single: replay([owner]),
    parallel: replay([owner, investigate("repeat", "shared"), check]),
    implementation: replay([first, second, implement("independent", "separate")]),
    disagreement: {
      claim: "two writers may start on the same file",
      concurrentWriters: decision.launch.length,
      deferred: decision.waiting.length,
    },
    review: replay(review),
    failures: replay([
      {
        ...owner,
        status: "failed",
        variant: "low",
        content: [
          ...owner.content,
          tool("bad", "read", "absent", "NotFound"),
          tool("again", "read", "absent", "NotFound"),
          tool("network", "webfetch", "remote", "Timeout"),
        ],
      },
      { ...check, assignment: { ...check.assignment, dependsOn: ["owner"] } },
    ]),
  }
}

if (import.meta.main) console.log(JSON.stringify(benchmark(), null, 2))
