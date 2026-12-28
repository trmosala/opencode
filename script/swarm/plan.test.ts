import { describe, expect, test } from "bun:test"
import { parseInput, plan } from "./plan"

const doc = await Bun.file(`${import.meta.dir}/PLAN.md`).text()
const example = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1] ?? ""))

const unit = (id: string, owns: unknown[], extra: Record<string, unknown> = {}) => ({
  id,
  role: "implementer",
  agent: "general",
  owns,
  budget: { toolCalls: 10 },
  ...extra,
})
const write = (path: string, scope = "file") => ({ path, scope, access: "write" })
const read = (path: string, scope = "file") => ({ path, scope, access: "read" })
const input = (assignments: unknown[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  brief: { version: 1, ref: "brief.md" },
  concurrency: 3,
  assignments,
  ...extra,
})
const next = (value: unknown) => plan(parseInput(value))
const ids = (result: ReturnType<typeof plan>) => result.launch.map((item) => item.id)
const reasons = (result: ReturnType<typeof plan>, id: string) => result.waiting.find((item) => item.id === id)?.reasons

describe("swarm plan", () => {
  test("matches the documented example", () => {
    expect(example).toHaveLength(2)
    expect(next(example[0])).toEqual(example[1])
  })

  test("launches independent units up to the concurrency limit in input order", () => {
    const result = next(
      input([unit("a", [write("a.ts")]), unit("b", [write("b.ts")]), unit("c", [write("c.ts")])], { concurrency: 2 }),
    )
    expect(ids(result)).toEqual(["a", "b"])
    expect(result.waiting).toEqual([{ id: "c", reasons: ["concurrency limit 2 reached"] }])
  })

  test("an independent assignment waits when a running worker occupies the last slot", () => {
    const units = [unit("busy", [read("a.ts")]), unit("ready", [read("b.ts")])]
    const wave = next(input(units, { concurrency: 1, running: [{ id: "busy", brief: 1 }] }))
    expect(wave.launch).toEqual([])
    expect(wave.waiting).toEqual([{ id: "ready", reasons: ["concurrency limit 1 reached"] }])
  })

  test("running claims block parent and child paths, but not prefix siblings", () => {
    const result = next(
      input(
        [
          unit("tree", [write("src/a", "subtree")]),
          unit("child", [read("src/a/b.ts")]),
          unit("parent", [write("src", "subtree")]),
          unit("reader", [read("src", "subtree")]),
          unit("sibling", [write("src/ab.ts")]),
        ],
        { running: [{ id: "tree", brief: 1 }] },
      ),
    )
    expect(ids(result)).toEqual(["sibling"])
    expect(reasons(result, "child")).toEqual(["conflicts with running tree on src/a/b.ts"])
    expect(reasons(result, "parent")).toEqual(["conflicts with running tree on src/a"])
    expect(reasons(result, "reader")).toEqual(["conflicts with running tree on src/a"])
  })

  test("the earlier unit wins a conflict inside one wave, and reads share", () => {
    const result = next(
      input([
        unit("first", [write("pkg", "subtree")]),
        unit("second", [write("pkg/x.ts")]),
        unit("docs", [read("docs", "subtree")]),
        unit("page", [read("docs/a.md")]),
      ]),
    )
    expect(ids(result)).toEqual(["first", "docs", "page"])
    expect(reasons(result, "second")).toEqual(["conflicts with first in this wave on pkg/x.ts"])
  })

  test("only a complete dependency releases a dependent", () => {
    const units = [
      unit("a", [write("a.ts")]),
      unit("b", [write("b.ts")]),
      unit("c", [write("c.ts")]),
      unit("d", [write("d.ts")]),
      unit("after", [write("e.ts")], { dependsOn: ["a", "b", "c", "d"] }),
    ]
    const complete = (list: string[]) => list.map((id) => ({ id, status: "complete" }))
    const waiting = next(
      input(units, {
        running: [{ id: "b", brief: 1 }],
        finished: [
          { id: "a", status: "complete" },
          { id: "c", status: "blocked" },
        ],
      }),
    )
    expect(ids(waiting)).toEqual(["d"])
    expect(reasons(waiting, "after")).toEqual([
      "dependency b is running",
      "dependency c is blocked",
      "dependency d is pending",
    ])
    expect(waiting.incomplete).toEqual([{ id: "c", status: "blocked" }])

    const released = next(input(units, { finished: complete(["a", "b", "c", "d"]) }))
    expect([ids(released), released.done]).toEqual([["after"], false])

    const done = next(input(units, { finished: complete(["a", "b", "c", "d", "after"]) }))
    expect([done.launch, done.waiting, done.done]).toEqual([[], [], true])
  })

  test("copies requested routes verbatim and never fills in a model", () => {
    const result = next(
      input([
        unit("routed", [write("a.ts")], { agent: "explore", model: "cookiemonster/CM_Opus5.5-Medium" }),
        unit("plain", [write("b.ts")]),
      ]),
    )
    expect(result.launch[0]).toMatchObject({ agent: "explore", model: "cookiemonster/CM_Opus5.5-Medium" })
    expect(result.launch[1]?.agent).toBe("general")
    expect(result.launch[1]).not.toHaveProperty("model")
  })

  test("flags running units briefed on an older version", () => {
    const result = next({
      ...input([unit("old", [write("a.ts")]), unit("new", [write("b.ts")]), unit("todo", [write("c.ts")])], {
        running: [
          { id: "old", brief: 1 },
          { id: "new", brief: 2 },
        ],
      }),
      brief: { version: 2, ref: "brief.md" },
    })
    expect(result.stale).toEqual(["old"])
    expect(result.launch).toEqual([expect.objectContaining({ id: "todo", brief: 2 })])
  })

  test.each([
    ["empty assignments", input([]), /non-empty array/],
    ["empty ownership", input([unit("a", [])]), /owns must list/],
    ["blank role", input([unit("a", [read("f")], { role: " " })]), /role is required/],
    ["non-string id", input([{ ...unit("a", [read("f")]), id: 1 }]), /assignment 0: id/],
    ["invalid brief", input([], { brief: { version: 0, ref: "b" } }), /brief needs/],
    ["missing brief ref", input([], { brief: { version: 1 } }), /brief needs/],
    ["invalid evidence", input([], { brief: { version: 1, ref: "b", evidence: [null] } }), /brief.evidence/],
    ["invalid dependencies", input([unit("a", [read("f")], { dependsOn: [null] })]), /dependsOn/],
    ["absolute path", input([unit("a", [write("/abs.ts")])]), /^assignment 0: owns 0/],
    ["parent segment", input([unit("a", [write("../a.ts")])]), /^assignment 0: owns 0/],
    ["dot segment", input([unit("a", [write("./a.ts")])]), /^assignment 0: owns 0/],
    ["trailing slash", input([unit("a", [write("src/", "subtree")])]), /^assignment 0: owns 0/],
    ["glob", input([unit("a", [write("src/*.ts")])]), /^assignment 0: owns 0/],
    ["backslash", input([unit("a", [write("src\\a.ts")])]), /^assignment 0: owns 0/],
    ["unknown scope", input([unit("a", [write("a.ts", "dir")])]), /^assignment 0: owns 0/],
    ["uppercase id", input([unit("A", [write("a.ts")])]), /^assignment 0: id/],
    ["duplicate id", input([unit("a", [write("a.ts")]), unit("a", [write("b.ts")])]), /duplicate assignment id a/],
    ["unknown dependency", input([unit("a", [write("a.ts")], { dependsOn: ["z"] })]), /unknown dependency z/],
    ["self dependency", input([unit("a", [write("a.ts")], { dependsOn: ["a"] })]), /depends on itself/],
    [
      "cycle",
      input([
        unit("a", [write("a.ts")], { dependsOn: ["b"] }),
        unit("b", [write("b.ts")], { dependsOn: ["c"] }),
        unit("c", [write("c.ts")], { dependsOn: ["a"] }),
      ]),
      /dependency cycle: a -> b -> c -> a/,
    ],
    ["missing agent", input([unit("a", [write("a.ts")], { agent: undefined })]), /agent is required/],
    ["concurrency above 3", input([unit("a", [write("a.ts")])], { concurrency: 4 }), /concurrency/],
    ["zero budget", input([unit("a", [write("a.ts")], { budget: { toolCalls: 0 } })]), /budget\.toolCalls/],
    ["missing running entry", input([unit("a", [read("a.ts")])], { running: [null] }), /^running 0/],
    ["unknown running id", input([unit("a", [write("a.ts")])], { running: [{ id: "z", brief: 1 }] }), /^running 0/],
    ["future brief", input([unit("a", [write("a.ts")])], { running: [{ id: "a", brief: 2 }] }), /^running 0/],
    ["bad status", input([unit("a", [write("a.ts")])], { finished: [{ id: "a", status: "done" }] }), /^finished 0/],
    [
      "running and finished",
      input([unit("a", [write("a.ts")])], {
        running: [{ id: "a", brief: 1 }],
        finished: [{ id: "a", status: "complete" }],
      }),
      /more than once/,
    ],
    ["wrong version", { ...input([unit("a", [write("a.ts")])]), version: 2 }, /version 1/],
    [
      "zero team budget",
      input([unit("a", [write("a.ts")])], { teamBudget: { toolCalls: 0 } }),
      /teamBudget\.toolCalls must be a positive integer/,
    ],
    [
      "fractional team budget",
      input([unit("a", [write("a.ts")])], { teamBudget: { toolCalls: 1.5 } }),
      /teamBudget\.toolCalls must be a positive integer/,
    ],
  ])("rejects %s", (_name, value, message) => {
    expect(() => parseInput(value)).toThrow(message)
  })

  test("an optional team budget reserves every allocation across all waves, including running and finished", () => {
    const units = [
      unit("a", [write("a.ts")]),
      unit("b", [write("b.ts")]),
      unit("c", [write("c.ts")], { budget: { toolCalls: 5 } }),
    ]
    const state = { running: [{ id: "a", brief: 1 }], finished: [{ id: "b", status: "complete" }] }
    expect(next(input(units, { ...state, teamBudget: { toolCalls: 25 } }))).toEqual(next(input(units, state)))
    expect(() => parseInput(input(units, { ...state, teamBudget: { toolCalls: 24 } }))).toThrow(
      "teamBudget.toolCalls 24 is overcommitted: assignments reserve 25 across all waves, including running and finished",
    )
  })

  test("CLI reads stdin and keeps invalid input out of stderr", async () => {
    const run = (stdin: Blob) => {
      const proc = Bun.spawn([process.execPath, `${import.meta.dir}/plan.ts`], {
        stdin,
        stdout: "pipe",
        stderr: "pipe",
      })
      return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    }
    const [ok, bad] = await Promise.all([
      run(new Blob([JSON.stringify(example[0])])),
      run(new Blob(["{ secret-token"])),
    ])
    expect(ok[2]).toBe(0)
    expect(JSON.parse(ok[0])).toEqual(example[1])
    expect(bad[1]).toContain("input is not valid JSON")
    expect(bad[1]).not.toContain("secret-token")
    expect(bad[2]).toBe(1)
  })
})
