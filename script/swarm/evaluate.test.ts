import { describe, expect, test } from "bun:test"
import { evaluate, parseInput } from "./evaluate"

const fixturePath = `${import.meta.dir}/fixture.json`
const fixture = parseInput(await Bun.file(fixturePath).json())

const read = (id: string, path: string, offset: number, limit: number, created: number) => ({
  type: "tool",
  id,
  name: "read",
  returned: { start: offset, end: offset + limit - 1 },
  state: { status: "completed", input: { path, offset, limit } },
  time: { created },
})
const worker = (id: string, content: unknown[], extra: Record<string, unknown> = {}) => ({
  id,
  messages: [{ type: "assistant", agent: "explore", content }],
  ...extra,
})

describe("swarm evaluate", () => {
  test("measures the synthetic fixture", () => {
    const report = evaluate(fixture)
    expect(report.provenance).toBe("simulated")
    expect(report.workers).toBe(4)
    expect(report.toolCalls).toEqual({
      total: 9,
      byStatus: { completed: 6, error: 3, running: 0, streaming: 0 },
      byTool: { grep: 2, read: 6, webfetch: 1 },
    })
    expect(report.repeatReads.assessed).toBe(6)
    expect(report.repeatReads.duplicate).toBe(2)
    expect(report.repeatReads.groups).toEqual([
      { id: "g1", tool: "read", workers: ["w1", "w2", "w3"], calls: 3, duplicates: 1 },
      { id: "g2", tool: "grep", workers: ["w1", "w2"], calls: 2, duplicates: 1 },
    ])
    expect(report.verification).toEqual({ declared: 1, corroborating: 1 })
    expect(report.errors).toEqual({
      total: 3,
      deterministic: 2,
      transient: 1,
      unclassified: 0,
      repeatedDeterministic: 1,
    })
    expect(report.reports).toEqual({ complete: 1, partial: 1, failed: 1, missing: 1, incomplete: 2 })
    expect(report.contribution).toEqual({
      labelledWorkers: 3,
      unlabelledWorkers: 1,
      contributing: 2,
      coverage: 0.667,
      assignments: 3,
      assignmentsCompleted: 1,
      assignmentCoverage: 0.333,
    })
    expect(report.routing).toEqual({
      agent: { matched: 2, mismatched: 1, unknown: 1 },
      model: { matched: 1, mismatched: 1, variantMismatched: 1, unknown: 1 },
    })
    expect(report.budget).toEqual({
      unassignedWorkers: 1,
      within: 1,
      breached: 1,
      unknown: 1,
      breaches: [{ assignment: "a2", budget: 2, used: 3 }],
    })
  })

  test("never echoes paths, patterns, models, IDs, text or hashes", () => {
    const output = JSON.stringify(evaluate(fixture))
    for (const raw of [
      "src/",
      "alpha",
      "TODO",
      "worker-",
      "assign-",
      "call-",
      "msg_",
      "redacted",
      "example",
      "synthetic",
      "other-model",
    ])
      expect(output).not.toContain(raw)
    expect(output).not.toMatch(/[0-9a-f]{12}/)
  })

  test("is deterministic", () => {
    expect(evaluate(parseInput(structuredClone(fixture)))).toEqual(evaluate(fixture))
  })

  test("separates declared verification from duplicate reads", () => {
    const input = (labels?: Record<string, string>) =>
      parseInput({
        workers: [
          worker("one", [read("a", "f", 1, 10, 1)]),
          worker("two", [read("b", "f", 5, 10, 2)], labels ? { labels } : {}),
        ],
      })
    const verified = evaluate(input({ b: "verification" }))
    expect([verified.repeatReads.duplicate, verified.verification.corroborating]).toEqual([0, 1])
    expect(verified.repeatReads.groups).toEqual([])
    const duplicated = evaluate(input())
    expect([duplicated.repeatReads.duplicate, duplicated.verification.declared]).toEqual([1, 0])
  })

  test("separates file reads from searches and exposes missing scopes and independent checks", () => {
    const search = { type: "tool", name: "grep", id: "g", state: { status: "completed", input: { pattern: "x" } } }
    const missing = { type: "tool", name: "read", id: "m", state: { status: "completed", input: {} } }
    const result = evaluate(
      parseInput({
        workers: [
          worker("one", [read("a", "f", 1, 5, 1), search]),
          worker("two", [read("b", "f", 2, 5, 2), search, missing]),
          worker("three", [read("c", "f", 1, 5, 3)], { labels: { c: "verification" } }),
        ],
      }),
    )
    expect(result.repeatReads.duplicate).toBe(2)
    expect(result.fileReads).toEqual({
      assessed: 3,
      unassessed: 1,
      duplicate: 1,
      corroborating: 1,
      duplicateRate: 0.333,
    })
    expect(evaluate(parseInput({ workers: [worker("one", [search])] })).fileReads.duplicateRate).toBeNull()
  })

  test("ignores disjoint ranges and same-worker rereads", () => {
    const report = evaluate(
      parseInput({
        workers: [
          worker("one", [read("a", "f", 1, 100, 1), read("b", "f", 1, 100, 2)]),
          worker("two", [read("c", "f", 101, 100, 3)]),
        ],
      }),
    )
    expect(report.repeatReads.duplicate).toBe(0)
  })

  test("uses creation time and inclusive endpoints to rank cross-worker overlaps", () => {
    const workers = [
      worker("one", [read("a", "f", 1, 10, 2), read("b", "f", 20, 5, 3), read("c", "g", 1, 1, 1)]),
      worker("two", [read("d", "f", 10, 11, 1), read("e", "g", 1, 1, 1)]),
      worker("check", [read("v", "h", 1, 1, 4)], { labels: { v: "verification" } }),
    ]
    const report = evaluate(parseInput({ workers }))
    expect(report.fileReads).toEqual({ assessed: 6, unassessed: 0, duplicate: 3, corroborating: 0, duplicateRate: 0.5 })
    expect(report.repeatReads.groups).toEqual([
      { id: "g1", tool: "read", workers: ["w1", "w2"], calls: 3, duplicates: 2 },
      { id: "g2", tool: "read", workers: ["w1", "w2"], calls: 2, duplicates: 1 },
    ])
  })

  test("uses returned lines after EOF adjustment and byte truncation, leaving unknown ranges unassessed", () => {
    const workers = [
      worker("past", [{ ...read("a", "f", 9, 2, 1), returned: { start: 4, end: 5 } }]),
      worker("direct", [read("b", "f", 4, 2, 2)]),
      worker("short", [{ ...read("c", "f", 1, 100, 3), returned: { start: 1, end: 3 } }]),
      worker("unknown", [{ ...read("d", "f", 1, 10, 4), returned: undefined }]),
      worker("invalid", [{ ...read("e", "f", 1, 10, 5), returned: { start: 5, end: 4 } }]),
      worker("tail", [{ ...read("v", "f", -2, 2, 6), returned: { start: 4, end: 5 } }], {
        labels: { v: "verification" },
      }),
    ]
    const result = evaluate(parseInput({ workers }))
    expect(result.fileReads).toEqual({
      assessed: 4,
      unassessed: 2,
      duplicate: 1,
      corroborating: 1,
      duplicateRate: 0.25,
    })
    expect(result.repeatReads.unassessed).toBe(2)
  })

  test("only groups the original, duplicate and overlapping verifier on a shared path", () => {
    const workers = [
      worker("first", [read("a", "f", 1, 10, 1)]),
      worker("next", [read("b", "f", 9, 2, 2)]),
      worker("other", [read("c", "f", 100, 11, 3)]),
      worker("review", [read("v", "f", 1, 2, 0)], { labels: { v: "verification" } }),
    ]
    expect(evaluate(parseInput({ workers })).repeatReads.groups).toEqual([
      { id: "g1", tool: "read", workers: ["w1", "w2", "w4"], calls: 3, duplicates: 1 },
    ])
  })

  test("includes hosted tools in totals but only charges local attempts", () => {
    const assignment = { id: "a", budget: { toolCalls: 1 } }
    const calls = [read("a", "f", 1, 2, 1), { ...read("b", "g", 1, 2, 2), executed: true }]
    const report = evaluate(parseInput({ workers: [worker("one", calls, { assignment })] }))
    expect(report.toolCalls.total).toBe(2)
    expect(report.budget.within).toBe(1)
    expect(() => parseInput({ workers: [worker("one", [{ ...calls[1], executed: "true" }])] })).toThrow()
  })

  test("counts malformed calls without treating missing arguments as identical", () => {
    const calls = [{}, {}, { path: "a" }, { path: "b" }, { path: "a" }].map((input, i) => ({
      type: "tool",
      name: "edit",
      id: `e${i}`,
      state: { status: "error", input, error: { type: "tool.input-json" } },
    }))
    expect(evaluate(parseInput({ workers: [worker("one", calls)] })).errors).toMatchObject({
      total: 5,
      deterministic: 5,
      repeatedDeterministic: 1,
    })
  })

  test("matches repeated Core permission failures and leaves generic failures unclassified", () => {
    const calls = ["permission.rejected", "permission.rejected", "tool.execution", "tool.execution"].map((type, i) => ({
      type: "tool",
      name: "edit",
      id: `e${i}`,
      state: { status: "error", input: { path: "file" }, error: { type, message: "[redacted]" } },
    }))
    expect(evaluate(parseInput({ workers: [worker("one", calls)] })).errors).toEqual({
      total: 4,
      deterministic: 2,
      unclassified: 2,
      transient: 0,
      repeatedDeterministic: 1,
    })
  })

  test("a shared assignment that uses its last call is still within budget", () => {
    const assignment = { id: "shared", budget: { toolCalls: 2 } }
    const workers = [
      worker("one", [read("a", "f", 1, 1, 1)], { assignment }),
      worker("two", [read("b", "g", 1, 1, 2)], { assignment }),
    ]
    expect(evaluate(parseInput({ workers })).budget).toEqual({
      unassignedWorkers: 0,
      within: 1,
      breached: 0,
      unknown: 0,
      breaches: [],
    })
  })

  test("groups equivalent glob searches across limits and counts only searches with a pattern", () => {
    const glob = (id: string, input: object) => ({
      type: "tool",
      id,
      name: "glob",
      state: { status: "completed", input },
    })
    const workers = [
      worker("one", [glob("a", { pattern: "*.ts", limit: 1 })]),
      worker("two", [glob("b", { limit: 10, pattern: "*.ts" }), glob("c", {})]),
    ]
    expect(evaluate(parseInput({ workers })).repeatReads).toEqual({
      assessed: 2,
      unassessed: 1,
      duplicate: 1,
      groups: [{ id: "g1", tool: "glob", workers: ["w1", "w2"], calls: 2, duplicates: 1 }],
    })
  })

  test("compares assignment.model with assistant model metadata", () => {
    const routed = (id: string, model: string | undefined, actual: Array<Record<string, string> | undefined>) => ({
      id,
      assignment: { id, ...(model ? { model } : {}) },
      messages: actual.map((ref) => ({ type: "assistant", content: [], ...(ref ? { model: ref } : {}) })),
    })
    const ref = { providerID: "p", id: "m/x" }
    const report = evaluate(
      parseInput({
        workers: [
          routed("match", "p/m/x", [ref]),
          routed("any-variant", "p/m/x", [{ ...ref, variant: "low" }]),
          routed("variant", "p/m/x#high", [ref, { ...ref, variant: "low" }]),
          routed("variant-absent", "p/m/x#high", [ref]),
          routed("provider", "q/m/x#high", [{ ...ref, variant: "high" }]),
          routed("no-evidence", "p/m/x", [undefined]),
          routed("no-model", undefined, [ref]),
        ],
      }),
    )
    expect(report.routing.model).toEqual({ matched: 2, mismatched: 1, variantMismatched: 1, unknown: 3 })
  })

  test("missing assistant metadata prevents a confirmed match unless a mismatch is known", () => {
    const assigned = { id: "a", route: "explore", model: "p/m" }
    const message = { type: "assistant", agent: "explore", model: { providerID: "p", id: "m" } }
    const workers = ["explore", "general"].map((agent) => ({
      id: agent,
      assignment: assigned,
      messages: [{ ...message, agent }, { type: "assistant" }],
    }))
    const result = evaluate(parseInput({ workers }))
    expect(result.routing.agent).toEqual({ matched: 0, mismatched: 1, unknown: 1 })
    expect(result.routing.model.unknown).toBe(2)
    expect(() => parseInput({ workers: [{ id: "x", messages: [{ ...message, agent: 4 }] }] })).toThrow(/agent/)
  })

  test("independent verification finishing first does not make primary evidence redundant", () => {
    const result = evaluate(
      parseInput({
        workers: [
          worker("review", [read("a", "f", 1, 10, 1)], { labels: { a: "verification" } }),
          worker("owner", [read("b", "f", 5, 10, 2)], { labels: { b: "evidence" } }),
        ],
      }),
    )
    expect(result.repeatReads.duplicate).toBe(0)
    expect(result.verification.corroborating).toBe(1)
  })

  test("retry signatures ignore nested object key order but preserve array order", () => {
    const inputs = [
      [{ path: "a", line: 2 }, { path: "b" }],
      [{ line: 2, path: "a" }, { path: "b" }],
      [{ path: "b" }, { path: "a", line: 2 }],
    ]
    const content = inputs.map((items, index) => ({
      id: String(index),
      name: "batch",
      type: "tool",
      state: { status: "error", input: { items }, error: { type: "InvalidInput" } },
    }))
    expect(evaluate(parseInput({ workers: [worker("one", content)] })).errors.repeatedDeterministic).toBe(1)
  })

  test("HTTP retry status takes precedence over a deterministic error type", () => {
    const content = [408, 429, 499, 500, 599, 600].map((status) => ({
      id: String(status),
      type: "tool",
      name: "webfetch",
      state: { status: "error", input: {}, error: { type: "NotFound", status } },
    }))
    expect(evaluate(parseInput({ workers: [worker("one", content)] })).errors).toEqual({
      total: 6,
      transient: 4,
      deterministic: 2,
      unclassified: 0,
      repeatedDeterministic: 0,
    })
  })

  test("unknown failures are not counted as deterministic retries", () => {
    const content = ["Other", "Other", "NotFound", "InvalidInput", "NotFound"].map((type, i) => ({
      type: "tool",
      name: "read",
      id: String(i),
      state: { status: "error", input: { path: "f" }, error: { type } },
    }))
    expect(evaluate(parseInput({ workers: [worker("one", content)] })).errors).toEqual({
      total: 5,
      deterministic: 3,
      transient: 0,
      unclassified: 2,
      repeatedDeterministic: 1,
    })
  })

  test("reports absent evidence as unknown", () => {
    const report = evaluate(parseInput({ workers: [worker("solo", [])] }))
    expect(report.provenance).toBe("unknown")
    expect(report.contribution.coverage).toBeNull()
    expect(report.contribution.assignmentCoverage).toBeNull()
    expect(report.routing).toEqual({
      agent: { matched: 0, mismatched: 0, unknown: 1 },
      model: { matched: 0, mismatched: 0, variantMismatched: 0, unknown: 1 },
    })
    expect(report.reports.missing).toBe(1)
    expect(report.budget).toEqual({ unassignedWorkers: 1, within: 0, breached: 0, unknown: 0, breaches: [] })
  })

  test("rejects malformed input with its own message", () => {
    expect(() => parseInput({ workers: {} })).toThrow(/workers array/)
    expect(() => parseInput({ workers: [], provenance: "estimated" })).toThrow(/provenance/)
    expect(() => parseInput({ workers: [{ id: "secret-value" }] })).toThrow(/^worker 0: messages/)
    expect(() => parseInput({ workers: [worker("x", [], { report: { status: "done" } })] })).toThrow(/report\.status/)
  })

  test("rejects duplicate workers, invalid budgets, malformed tools and models", () => {
    const rejects = (workers: unknown[], reason: RegExp) => expect(() => parseInput({ workers })).toThrow(reason)
    rejects([worker("x", []), worker("x", [])], /^worker 1: duplicate worker id$/)
    rejects([{ id: 1, messages: [] }], /id must be a string/)
    rejects([{ id: "x", messages: [{ type: "assistant", agent: 1 }] }], /assistant agent/)
    rejects([{ id: "x", messages: [{ type: 1 }] }], /messages must be V2/)
    rejects([worker("x", [{ type: 1 }])], /messages must be V2/)
    rejects([worker("x", [], { assignment: {} })], /assignment.id/)
    rejects([worker("x", [], { assignment: { id: "a", route: 1 } })], /assignment.route/)
    for (const toolCalls of [-1, 1.5, "3", null])
      rejects([worker("x", [], { assignment: { id: "a", budget: { toolCalls } } })], /budget\.toolCalls/)
    rejects([worker("x", [], { assignment: { id: "a", budget: 3 } })], /budget\.toolCalls/)
    rejects([worker("x", [], { labels: { missing: "evidence" } })], /labels/)
    const shared = (id: string, toolCalls: number) => worker(id, [], { assignment: { id: "a", budget: { toolCalls } } })
    rejects([shared("x", 0), shared("y", 10)], /conflicting assignment budget/)
    const valid = read("t", "f", 1, 1, 1)
    for (const part of [
      { ...valid, name: undefined },
      { ...valid, state: { status: "done", input: {} } },
      { ...valid, state: { status: "completed", input: "partial" } },
      { ...valid, state: { status: "streaming", input: {} } },
      { ...valid, state: { status: "error", input: {} } },
      { ...valid, state: { status: "completed", input: {}, error: { type: "X" } } },
      { ...valid, time: { created: "now" } },
    ])
      rejects([worker("x", [part])], /tool records/)
    rejects([worker("x", [valid, valid])], /tool call ids must be unique/)
    for (const model of ["p", "/m", "p/", "p/m#", "p/m#a#b", "p#x/m", 7])
      rejects([worker("x", [], { assignment: { id: "a", model } })], /assignment\.model/)
    rejects(
      [{ id: "x", messages: [{ type: "assistant", model: { providerID: "p" }, content: [] }] }],
      /assistant model/,
    )
  })

  test("CLI reads stdin and keeps invalid input out of stderr", async () => {
    const run = (stdin: Blob) => {
      const proc = Bun.spawn([process.execPath, `${import.meta.dir}/evaluate.ts`], {
        stdin,
        stdout: "pipe",
        stderr: "pipe",
      })
      return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    }
    const [ok, bad] = await Promise.all([run(Bun.file(fixturePath)), run(new Blob(["{ secret-token"]))])
    expect(ok[2]).toBe(0)
    expect(JSON.parse(ok[0])).toEqual(evaluate(fixture))
    expect(bad[1]).toContain("input is not valid JSON")
    expect(bad[1]).not.toContain("secret-token")
    expect(bad[2]).toBe(1)
  })
})
