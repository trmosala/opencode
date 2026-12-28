export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Effect, Result } from "effect"
import type { Job } from "../../job.js"
import { SessionBackground } from "../background.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SubagentCompletion } from "../subagent-completion.js"

export type Outcome =
  | { readonly type: "succeeded" }
  | { readonly type: "failed"; readonly error: { readonly message: string } }
  | { readonly type: "interrupted"; readonly reason: "user" | "shutdown" }

export type Period = {
  readonly startedSeq: number
  readonly boundGeneration?: number
}

export type Deps = {
  readonly store: Pick<SessionStore.Interface, "get" | "lastAssistantAfter" | "release">
  readonly jobs: Job.Interface
  readonly inbox: Inbox
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly draining: Effect.Effect<ReadonlySet<SessionSchema.ID>>
}

/** Narrow inbox admission so delivery does not depend on the full lifecycle service shape. */
export type Inbox = {
  readonly admit: (request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: SessionInbox.Item
  }) => Effect.Effect<unknown, SessionInbox.LifecycleConflict>
}

type PostCommit =
  | { readonly type: "none" }
  | { readonly type: "cleanup"; readonly notificationID: SessionMessage.ID }
  | { readonly type: "deliver"; readonly report: Job.SubagentOutboxReport }

export const stopped = Effect.fnUntraced(function* (
  store: Pick<SessionStore.Interface, "lastAssistantAfter">,
  sessionID: SessionSchema.ID,
  reason: string,
  startedSeq: number | undefined,
) {
  // Without this period's start boundary an excerpt could come from an earlier round.
  const visible =
    startedSeq === undefined
      ? undefined
      : yield* store
          .lastAssistantAfter({ sessionID, afterSeq: startedSeq, mode: "recovery" })
          .pipe(Effect.orElseSucceed(() => undefined))
  return {
    body: SubagentCompletion.partial(reason, sessionID, visible),
    report: visible
      ? {
          availability: "partial" as const,
          messageID: visible.id,
          route: { agent: visible.agent, model: visible.model },
        }
      : { availability: "none" as const },
  }
})

export const make = (deps: Deps) => {
  const periods = new Map<SessionSchema.ID, Period>()

  const started = (sessionID: SessionSchema.ID, period: Period) => {
    periods.set(sessionID, period)
  }

  const clear = (sessionID: SessionSchema.ID) => {
    periods.delete(sessionID)
  }

  const resolveBody = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
    startedSeq: number | undefined,
    mode: "background" | "none",
  ): Effect.fn.Return<
    | {
        readonly status: Exclude<Job.Status, "running">
        readonly body: string
        readonly report: NonNullable<Job.SubagentOutboxReport["recovery"]["report"]>
      }
    | undefined
  > {
    const none = { availability: "none" } as const
    if (outcome.type !== "succeeded") {
      const status = outcome.type === "failed" ? "error" : "cancelled"
      const reason = outcome.type === "failed" ? outcome.error.message : "Subagent cancelled"
      return { status, ...(yield* stopped(deps.store, sessionID, reason, startedSeq)) }
    }
    // A corrupt message row must not abort the release or skip the outbox row.
    const assistant = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: startedSeq }).pipe(Effect.result)
    if (Result.isFailure(assistant)) return { status: "error", body: assistant.failure.message, report: none }
    if (assistant.success !== undefined) {
      const message = assistant.success
      const visible = message.content.some((part) => part.type === "text" && part.text.trim().length > 0)
      return {
        status: "completed",
        body: visible ? SubagentCompletion.text(message) : SubagentCompletion.NO_TEXT,
        report: visible
          ? { availability: "full", messageID: message.id, route: { agent: message.agent, model: message.model } }
          : none,
      }
    }
    // An empty wake or control-only period has no result to report unless a Job promised one.
    if (mode === "background") return { status: "completed", body: SubagentCompletion.NO_TEXT, report: none }
    return undefined
  })

  const hasInactiveWorkerAncestor = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen = new Set<SessionSchema.ID>()
    let current: SessionSchema.ID | undefined = sessionID
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      if (CodeModeAgents.isStopping(current)) return true
      const session: SessionSchema.Info | undefined = yield* deps.store.get(current)
      if (!session) return false
      if (CodeModeAgents.isClosedWorker(session.id, session.metadata)) return true
      current = session.parentID
    }
    return false
  })

  const deliverReport = Effect.fnUntraced(function* (report: Job.SubagentOutboxReport) {
    const parentID = report.recovery.parentSessionID
    // Match restart delivery. A saved report no longer belongs in the inbox after the child is deleted.
    const child = yield* deps.store.get(report.recovery.childSessionID)
    if (
      child?.parentID !== parentID ||
      !(yield* deps.store.get(parentID)) ||
      CodeModeAgents.isStopping(report.recovery.childSessionID) ||
      (yield* hasInactiveWorkerAncestor(parentID))
    ) {
      yield* deps.jobs.completeBackground(report.notificationID)
      return
    }
    const delivered = yield* SubagentCompletion.deliver(
      {
        synthetic: (notice) =>
          deps.inbox.admit({
            id: notice.id ?? report.notificationID,
            sessionID: notice.sessionID,
            item: {
              type: "synthetic",
              payload: SessionInbox.SyntheticPayload.make({
                text: notice.text,
                description: notice.description,
                metadata: notice.metadata,
              }),
              delivery: "steer",
            },
          }),
      },
      deps.jobs,
      report,
    ).pipe(
      Effect.as(true),
      // Retain the outbox row: the conflict proves the notification ID is already
      // owned elsewhere, so deleting it would lose the report without admitting anything.
      Effect.catchTag("SessionInbox.LifecycleConflict", (conflict) =>
        Effect.logWarning("Subagent report notification ID conflicted in parent inbox", {
          childSessionID: report.recovery.childSessionID,
          parentSessionID: parentID,
          notificationID: report.notificationID,
          conflict,
        }).pipe(Effect.as(false)),
      ),
      // The parent may be deleted in the microsecond after the read above, which surfaces as a
      // foreign-key defect from admission. Treat a missing parent as acknowledged work.
      Effect.catchDefect((defect) =>
        deps.store
          .get(parentID)
          .pipe(
            Effect.flatMap((parent) =>
              parent === undefined
                ? deps.jobs.completeBackground(report.notificationID).pipe(Effect.as(false))
                : Effect.die(defect),
            ),
          ),
      ),
    )
    if (!delivered) return
    const parent = yield* deps.store.get(parentID)
    if (parent && !parent.revert && !(yield* hasInactiveWorkerAncestor(parentID))) yield* deps.wake(parentID)
  })

  const prepare = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
  ) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, period?.boundGeneration)
    const initial = yield* deps.store.get(sessionID)
    // An automation run's child or a Code Mode agent() child finishes quietly; only a follow-up the parent sent through a Job reports back.
    if (
      (!initial?.parentID ||
        Automation.isRunSession(sessionID) ||
        CodeModeAgents.sessionMarker(sessionID, initial.metadata) !== undefined) &&
      jobState.mode === "none"
    ) {
      return {
        commit: () => deps.store.release(sessionID, period?.startedSeq),
        deliver: Effect.void,
      }
    }
    const running = initial?.parentID
      ? yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, yield* deps.draining)
      : []

    const box: { postCommit: PostCommit } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = () =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        const child = yield* deps.store.get(sessionID)
        const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
        if (
          !child?.parentID ||
          !parent ||
          CodeModeAgents.isStopping(sessionID) ||
          (yield* hasInactiveWorkerAncestor(parent.id))
        ) {
          if (jobState.mode === "background") {
            yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
            box.postCommit = { type: "cleanup", notificationID: jobState.notificationID }
          }
          return
        }
        const resolved = yield* resolveBody(sessionID, outcome, period?.startedSeq, jobState.mode)
        if (!resolved) return
        const recovery =
          jobState.mode === "background"
            ? jobState.recovery
            : {
                kind: "subagent" as const,
                parentSessionID: child.parentID,
                childSessionID: child.id,
                agent: child.agent ?? "subagent",
                description: child.title ?? "Subagent",
              }
        const report: Job.SubagentOutboxReport = {
          notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
          recovery: { ...recovery, report: resolved.report, outstanding: running },
          status: resolved.status,
          ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
          ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
        }
        yield* deps.jobs.recordSubagentReport(report)
        box.postCommit = { type: "deliver", report }
      }).pipe(
        // Resolve the report while the claim still identifies a resumed turn.
        Effect.tap(() => deps.store.release(sessionID, period?.startedSeq)),
      )

    const deliver = Effect.uninterruptible(
      Effect.suspend(() => {
        const current = box.postCommit
        if (current.type === "none") return Effect.void
        if (current.type === "cleanup") return deps.jobs.completeBackground(current.notificationID)
        return deliverReport(current.report)
      }),
    )

    return { commit, deliver }
  })

  return { started, clear, prepare }
}
