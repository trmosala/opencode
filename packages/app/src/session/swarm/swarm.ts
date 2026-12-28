import type { JobInfo, SessionInfo, SessionMessageInfo } from "@opencode/client/promise"
import { Option, Schema } from "effect"
import { createEffect, createMemo, mapArray, untrack } from "solid-js"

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
  readonly reportUnloaded: boolean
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
  const report = { state: meta.state, text: reportBody(message.text, message.description) }

  return { childID: meta.childID, report: detail ? { ...report, evidence: detail } : report }
}

export function swarmMembers(input: {
  sessionID: string
  sessions: readonly SessionInfo[]
  status: (id: string) => "idle" | "running"
  reports: ReadonlyMap<string, SwarmReport>
  more?: boolean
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

      const status = input.status(info.id) === "running" || jobs.length > 0 ? "running" : (info.outcome ?? "idle")
      const report = input.reports.get(info.id)

      return {
        sessionID: info.id,
        title: info.title,
        agent: info.agent,
        model: info.model,
        status,
        created: info.time.created,
        jobs,
        report,
        reportUnloaded: !!input.more && !report && status !== "running" && status !== "idle",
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
  more: (id: string) => boolean
  revertMessageID: () => string | undefined
  sync: (id: string) => Promise<void>
  jobs: () => readonly JobInfo[]
}) {
  // Reload fetches only direct children. Follow active jobs up the tree, fetching just missing metadata.
  createEffect(() => {
    const root = input.sessionID()

    if (!root) return

    const running = input.jobs().filter((job) => job.status === "running")

    if (!running.length) return

    const parents = new Map(input.sessions().map((info) => [info.id, info.parentID]))
    const seen = new Set([root])

    for (const job of running) {
      let id: string | undefined = job.kind === "subagent" ? job.childSessionID : job.sessionID

      while (id && !seen.has(id)) {
        seen.add(id)

        if (!parents.has(id)) {
          const missing = id

          void untrack(() => input.sync(missing)).catch(() => undefined)
          break
        }

        id = parents.get(id)
      }
    }
  })

  // A message is read again only when it changes, so a history page that lands costs that page.
  const facts = mapArray(
    () => {
      const id = input.sessionID()

      return id ? input.messages(id) : []
    },
    (message) =>
      createMemo(() => {
        const fact = readReport(message)

        return fact && { ...fact, id: message.id }
      }),
  )

  const reports = createMemo(() => {
    const boundary = input.sessionID() && input.revertMessageID()

    return facts().reduce((map, read) => {
      const fact = read()

      if (fact && (!boundary || fact.id < boundary)) map.set(fact.childID, fact.report)

      return map
    }, new Map<string, SwarmReport>())
  })

  return createMemo(() => {
    const id = input.sessionID()

    if (!id) return []

    return swarmMembers({
      sessionID: id,
      sessions: input.sessions(),
      status: input.status,
      reports: reports(),
      more: input.more(id),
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
function reportBody(text: string, description?: string) {
  // Core appends the description verbatim, so even a line ending in > can be part of the attribute.
  const prefix = text.match(/^\s*<background-result\b[^>\r\n]*? description="/)?.[0]
  const opening = prefix && description !== undefined ? `${prefix}${description}">` : undefined

  const body =
    opening && text.startsWith(opening)
      ? text.slice(opening.length)
      : text.replace(/^\s*<background-result\b[^\r\n]*>\r?\n/, "")

  return body.replace(/\n?<\/background-result>\s*$/, "").trim()
}
