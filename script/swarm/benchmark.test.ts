import { expect, test } from "bun:test"
import { benchmark } from "./benchmark"

test("replays only scheduled work and keeps artificial faults visible", () => {
  const result = benchmark()
  expect(result.single).toMatchObject({ waves: [1], workers: 1, toolCalls: { total: 1 }, done: true })
  expect(result.parallel).toMatchObject({
    waves: [3],
    fileReads: { assessed: 3, duplicate: 1, corroborating: 1 },
  })
  expect(result.implementation).toMatchObject({ waves: [2, 1], toolCalls: { byTool: { edit: 3 } }, done: true })
  expect(result.disagreement).toMatchObject({ concurrentWriters: 1, deferred: 1 })
  expect(result.review).toMatchObject({
    provenance: "simulated",
    waves: [3, 3, 3, 1],
    reports: { complete: 6, partial: 4 },
    contribution: { contributing: 10, assignmentCoverage: 0.6 },
    routing: { model: { matched: 10 } },
    done: false,
  })
  expect(result.failures).toMatchObject({
    waves: [1],
    workers: 1,
    waiting: 1,
    reports: { failed: 1 },
    errors: { deterministic: 2, repeatedDeterministic: 1, transient: 1 },
    budget: { breached: 1 },
    routing: { model: { variantMismatched: 1 } },
    done: false,
  })
  expect(JSON.stringify(result)).not.toContain("fixture/worker")
})
