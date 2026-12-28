import { describe, expect, test } from "bun:test"
import type { JobInfo, SessionInfo, SessionMessageInfo } from "@opencode/client/promise"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { createSwarm, readReport, swarmCounts, swarmMembers } from "./swarm"

// SAFETY: the swarm reads only a session's id, parentID, agent, model, outcome, title and creation time.
const session = (input: { id: string; parentID?: string; created: number; outcome?: SessionInfo["outcome"] }) =>
  ({
    id: input.id,
    parentID: input.parentID,
    outcome: input.outcome,
    time: { created: input.created, updated: input.created },
  }) as SessionInfo

// SAFETY: the swarm reads only a job's id, kind, status, sessionID and childSessionID.
const job = (id: string, sessionID: string) =>
  ({ id, kind: "shell", sessionID, status: "running", time: { started: 0 } }) as JobInfo

const report = (childID: string, state: string, body: string): Extract<SessionMessageInfo, { type: "synthetic" }> => ({
  id: `msg_${childID}`,
  type: "synthetic",
  text: `<background-result kind="subagent" sessionID="${childID}" state="${state}">\n${body}\n</background-result>`,
  metadata: { source: "subagent", childID, agent: "explore", state },
  time: { created: 0 },
})

describe("swarm", () => {
  test("reads only the active transcript and replaces stale reports when history changes", () => {
    createRoot((dispose) => {
      const [state, set] = createStore<{ sessionID?: string; messages: SessionMessageInfo[] }>({
        messages: [report("a", "error", "partial")],
      })

      const reads: string[] = []

      const members = createSwarm({
        sessionID: () => state.sessionID,
        sessions: () => [
          session({ id: "b", parentID: "root", created: 1 }),
          session({ id: "a", parentID: "root", created: 1 }),
        ],
        status: () => "idle",
        jobs: () => [],
        more: () => false,
        revertMessageID: () => undefined,
        sync: async () => {},
        messages: (id) => {
          reads.push(id)

          return state.messages
        },
      })

      expect(members()).toEqual([])
      expect(reads).toEqual([])
      set("sessionID", "root")
      expect(members().map((member) => member.sessionID)).toEqual(["a", "b"])
      expect(reads).toEqual(["root"])
      expect(members()[0]?.report?.text).toBe("partial")
      set("messages", 1, { ...report("a", "completed", "done"), id: "msg_retry" })
      expect(members()[0]?.report).toEqual({ state: "completed", text: "done" })
      set("sessionID", undefined)
      expect(members()).toEqual([])
      const count = reads.length
      set("messages", [])
      expect(reads).toHaveLength(count)
      set("sessionID", "root")
      expect(members()[0]?.report).toBeUndefined()
      dispose()
    })
  })

  test("distinguishes unloaded history from a confirmed missing report", () => {
    createRoot((dispose) => {
      const [state, set] = createStore<{ more: boolean; messages: SessionMessageInfo[] }>({ more: true, messages: [] })

      const members = createSwarm({
        sessionID: () => "root",
        sessions: () => [session({ id: "a", parentID: "root", created: 1, outcome: "failed" })],
        status: () => "idle",
        jobs: () => [],
        messages: () => state.messages,
        more: () => state.more,
        revertMessageID: () => undefined,
        sync: async () => {},
      })

      expect(members()[0]?.reportUnloaded).toBe(true)
      set("messages", [
        {
          ...report("a", "error", "Stopped"),
          metadata: {
            source: "subagent",
            childID: "a",
            state: "error",
            report: {
              availability: "none",
              validity: "unknown",
              verification: "unverified",
            },
          },
        },
      ])
      expect(members()[0]?.reportUnloaded).toBe(false)
      expect(members()[0]?.report?.evidence?.availability).toBe("none")
      set({ more: false, messages: [] })
      expect(members()[0]?.reportUnloaded).toBe(false)
      dispose()
    })
  })

  test("restores missing ancestors of running shells after reload and targets only their owner", () => {
    const [sessions, set] = createStore([
      session({ id: "a", parentID: "root", created: 1, outcome: "succeeded" }),
      session({ id: "b", parentID: "root", created: 2 }),
    ])

    const loads: string[] = []

    const view = createRoot((dispose) => ({
      dispose,
      members: createSwarm({
        sessionID: () => "root",
        sessions: () => sessions,
        status: () => "idle",
        jobs: () => [job("one", "leaf"), job("two", "leaf"), { ...job("old", "old"), status: "completed" }],
        messages: () => [],
        more: () => false,
        revertMessageID: () => undefined,
        sync: async (id) => {
          loads.push(id)
          set(sessions.length, session({ id, parentID: id === "leaf" ? "grand" : "a", created: 3 }))
        },
      }),
    }))

    try {
      expect(view.members().map((member) => [member.status, member.jobs])).toEqual([
        ["running", ["one", "two"]],
        ["idle", []],
      ])
      expect(loads).toEqual(["leaf", "grand"])
    } finally {
      view.dispose()
    }
  })

  test("reads the latest report before the rewind boundary and restores it on redo", () => {
    createRoot((dispose) => {
      const [state, set] = createStore<{ boundary?: string }>({ boundary: "msg_b" })

      const members = createSwarm({
        sessionID: () => "root",
        sessions: () => [session({ id: "a", parentID: "root", created: 1 })],
        status: () => "idle",
        jobs: () => [],
        messages: () => [report("a", "completed", "visible"), { ...report("a", "error", "undone"), id: "msg_c" }],
        more: () => false,
        revertMessageID: () => state.boundary,
        sync: async () => {},
      })

      expect(members()[0]?.report?.text).toBe("visible")
      set("boundary", undefined)
      expect(members()[0]?.report?.text).toBe("undone")
      dispose()
    })
  })

  test("keeps only the report body when the description contains angle brackets", () => {
    const message = report("a", "completed", "Result > 0")
    expect(
      readReport({
        ...message,
        text: `<background-result kind="subagent" sessionID="a" state="completed" description="Review Promise<T> handling">
Result > 0
</background-result>`,
      })?.report.text,
    ).toBe("Result > 0")
  })

  test("strips the full multiline description even when its first line ends in an angle bracket", () => {
    const description = "Review Promise<T>\nhandling"
    const body = "Result > 0\nNext line"
    const message = report("a", "completed", body)
    expect(
      readReport({
        ...message,
        description,
        text: message.text.replace('state="completed"', `state="completed" description="${description}"`),
      })?.report.text,
    ).toBe(body)
  })

  test("lists direct children in creation order, running while a descendant job runs", () => {
    const members = swarmMembers({
      sessionID: "root",
      sessions: [
        session({ id: "c", parentID: "root", created: 3, outcome: "interrupted" }),
        session({ id: "b", parentID: "root", created: 2, outcome: "succeeded" }),
        session({ id: "a", parentID: "root", created: 1, outcome: "failed" }),
        session({ id: "grand", parentID: "b", created: 3 }),
        session({ id: "other", created: 0 }),
      ],
      status: () => "idle",
      reports: new Map(),
      jobs: [job("job_1", "grand")],
    })

    expect(members.map((member) => [member.sessionID, member.status, member.jobs])).toEqual([
      ["a", "failed", []],
      ["b", "running", ["job_1"]],
      ["c", "interrupted", []],
    ])
    expect(swarmCounts(members)).toEqual({ total: 3, running: 1, failed: 1 })
  })

  test("keeps nested jobs with their owner before the child session arrives, without targeting siblings", () => {
    const nested = {
      kind: "subagent",
      id: "grand",
      sessionID: "a",
      childSessionID: "grand",
      agent: "explore",
      description: "Inspect",
      status: "running",
      time: { started: 0 },
    } satisfies JobInfo

    const input = {
      sessionID: "root",
      sessions: [
        session({ id: "a", parentID: "root", created: 1 }),
        session({ id: "b", parentID: "root", created: 2 }),
      ],
      status: () => "idle",
      reports: new Map(),
      jobs: [
        job("shell", "grand"),
        nested,
        { ...nested, id: "b", sessionID: "root", childSessionID: "b" },
        job("unrelated", "other"),
        { ...job("done", "a"), status: "completed" },
      ],
    } satisfies Parameters<typeof swarmMembers>[0]

    expect(swarmMembers(input).map((member) => [member.sessionID, member.status, member.jobs])).toEqual([
      ["a", "running", ["shell", "grand"]],
      ["b", "running", ["b"]],
    ])

    input.sessions.push(session({ id: "grand", parentID: "b", created: 3 }))
    expect(swarmMembers(input).map((member) => member.jobs)).toEqual([[], ["shell", "grand", "b"]])
  })

  test("retains report evidence independently of execution status and preserves legacy failure reasons", () => {
    const message = report("ses_a", "error", "Stopped")
    const metadata = { source: "subagent", childID: "ses_a", state: "error" }

    const partial = {
      availability: "partial",
      messageID: "msg_source",
      validity: "incomplete",
      verification: "unverified",
    } as const

    const none = { availability: "none", validity: "unknown", verification: "unverified" } as const

    const full = {
      ...partial,
      availability: "full",
      validity: "unknown",
      route: { agent: "build", model: { providerID: "provider", id: "actual", variant: "high" } },
    } as const

    for (const evidence of [partial, none, full]) {
      const state = evidence === full ? "completed" : "error"
      expect(readReport({ ...message, metadata: { ...metadata, state, report: evidence } })?.report).toEqual({
        state,
        text: "Stopped",
        evidence,
      })
    }

    const invalid = { ...partial, verification: "verified" }
    expect(readReport({ ...message, metadata: { ...metadata, report: invalid } })?.report).toEqual({
      state: "error",
      text: "Stopped",
    })
  })

  test("reads a report's body and state, and ignores other synthetic messages", () => {
    expect(readReport(report("ses_a", "error", "partial text"))).toEqual({
      childID: "ses_a",
      report: { state: "error", text: "partial text" },
    })
    expect(readReport({ ...report("ses_a", "error", "x"), metadata: { source: "shell" } })).toBeUndefined()
    expect(readReport(report("ses_a", "unknown", "x"))).toBeUndefined()
  })
})
