import type { JobInfo, SessionInfo, SessionMessageInfo } from "@opencode/client/promise"
import { Option, Schema } from "effect"
import { createMemo, mapArray } from "solid-js"

const route = Schema.optionalKey(
  Schema.Struct({
    agent: Schema.NonEmptyString,
    model: Schema.Struct({
      id: Schema.NonEmptyString,
      providerID: Schema.NonEmptyString,
      variant: Schema.optionalKey(Schema.NonEmptyString),
    }),
  }),
)

const evidence = Schema.Union([
  Schema.Struct({
    availability: Schema.Literal("none"),
    validity: Schema.Literal("unknown"),
    verification: Schema.Literal("unverified"),
  }),
  Schema.Struct({
    availability: Schema.Literal("full"),
    messageID: Schema.NonEmptyString,
    route,
    validity: Schema.Literal("unknown"),
    verification: Schema.Literal("unverified"),
  }),
  Schema.Struct({
    availability: Schema.Literal("partial"),
    messageID: Schema.NonEmptyString,
    route,
    validity: Schema.Literal("incomplete"),
    verification: Schema.Literal("unverified"),
  }),
])

const decodeEvidence = Schema.decodeUnknownOption(evidence)

export type SwarmReport = {
  readonly state: "completed" | "error" | "cancelled"
  readonly text: string
  readonly evidence?: typeof evidence.Type
}

export type SwarmStatus = "running" | "succeeded" | "failed" | "interrupted" | "idle"

// One specialist the session started: a direct child session, with what the server reports about it.
export type SwarmMember = {
  readonly sessionID: string
  readonly title: string | undefined
  readonly agent: string | undefined
  readonly model: SessionInfo["model"]
  readonly status: SwarmStatus
  readonly created: number
  // Running jobs in its tree, which its interrupt cancels.
  readonly jobs: readonly string[]
  // The latest report the child sent back to this session. A failed or cancelled report may hold partial output.
  readonly report: SwarmReport | undefined
}

const decodeReport = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.Literal("subagent"),
    childID: Schema.String,
    state: Schema.Literals(["completed", "error", "cancelled"]),
    report: Schema.optionalKey(Schema.Unknown),
  }),
)

/** Keep the notification body even when its evidence is absent or uses a newer format. */
export function readReport(message: SessionMessageInfo) {
  if (message.type !== "synthetic") return
  const meta = Option.getOrUndefined(decodeReport(message.metadata))

  if (!meta) return

  const detail = meta.report === undefined ? undefined : Option.getOrUndefined(decodeEvidence(meta.report))
  const report = { state: meta.state, text: reportBody(message.text) }

  return { childID: meta.childID, report: detail ? { ...report, evidence: detail } : report }
}

export function swarmMembers(input: {
  sessionID: string
  sessions: readonly SessionInfo[]
  status: (id: string) => "idle" | "running"
  reports: ReadonlyMap<string, SwarmReport>
  jobs: readonly JobInfo[]
}): SwarmMember[] {
  const parents = new Map(input.sessions.map((info) => [info.id, info.parentID]))
  const running = input.jobs.filter((job) => job.status === "running")

  // Job updates can arrive before session metadata. Fill only missing links before assigning any jobs.
  for (const job of running) {
    if (job.kind === "subagent" && !parents.has(job.childSessionID)) parents.set(job.childSessionID, job.sessionID)
  }

  // Ordered by creation, then id, so a member keeps its row while its info is read again.
  return input.sessions
    .filter((info) => info.parentID === input.sessionID)
    .toSorted((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((info) => {
      const jobs = running.flatMap((job) => {
        const owner = job.kind === "subagent" ? job.childSessionID : job.sessionID

        return owner === info.id || descends(parents, owner, info.id) ? [job.id] : []
      })

      return {
        sessionID: info.id,
        title: info.title,
        agent: info.agent,
        model: info.model,
        // Like the activity capsule, a child runs while its session runs or its tree still runs a job.
        status: input.status(info.id) === "running" || jobs.length > 0 ? "running" : (info.outcome ?? "idle"),
        created: info.time.created,
        jobs,
        report: input.reports.get(info.id),
      }
    })
}

export function swarmCounts(members: readonly SwarmMember[]) {
  return {
    total: members.length,
    running: members.filter((member) => member.status === "running").length,
    failed: members.filter((member) => member.status === "failed").length,
  }
}

/** The session's swarm. `sessionID` is undefined while the dashboard is off, so the transcript is not read then. */
export function createSwarm(input: {
  sessionID: () => string | undefined
  sessions: () => readonly SessionInfo[]
  status: (id: string) => "idle" | "running"
  messages: (id: string) => SessionMessageInfo[]
  jobs: () => readonly JobInfo[]
}) {
  // A message is read again only when it changes, so a history page that lands costs that page.
  const facts = mapArray(
    () => {
      const id = input.sessionID()

      return id ? input.messages(id) : []
    },
    (message) => createMemo(() => readReport(message)),
  )

  const reports = createMemo(() =>
    facts().reduce((map, read) => {
      const fact = read()

      if (fact) map.set(fact.childID, fact.report)

      return map
    }, new Map<string, SwarmReport>()),
  )

  return createMemo(() => {
    const id = input.sessionID()

    if (!id) return []

    return swarmMembers({
      sessionID: id,
      sessions: input.sessions(),
      status: input.status,
      reports: reports(),
      jobs: input.jobs(),
    })
  })
}

function descends(parents: ReadonlyMap<string, string | undefined>, sessionID: string, ancestor: string) {
  const seen = new Set<string>()
  let parentID = parents.get(sessionID)

  while (parentID && !seen.has(parentID)) {
    if (parentID === ancestor) return true
    seen.add(parentID)
    parentID = parents.get(parentID)
  }

  return false
}

// The report text inside its `<background-result>` wrapper.
function reportBody(text: string) {
  return text
    .replace(/^\s*<background-result\b[^>]*>\n?/, "")
    .replace(/\n?<\/background-result>\s*$/, "")
    .trim()
}
