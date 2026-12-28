import { expect } from "bun:test"
import { ai, AI, AIError, LanguageModel } from "@opencode/ai/effect"
import { RequestExecutor } from "@opencode/ai/internal"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Cause, Effect, Exit, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"

const VISIBLE = "Partial visible answer before the bridge gave up."
const SENTINEL = "SENTINEL: a second provider request was made"

const chunk = (delta: object, finish: string | null = null) => ({
  id: "chatcmpl-test",
  choices: [{ delta, finish_reason: finish }],
  usage: null,
})
const sse = (...chunks: ReadonlyArray<unknown>) =>
  `${chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("")}data: [DONE]\n\n`

// The WPP bridge incident: a valid OpenAI chat stream shows prose, then reports a terminal bridge failure in-band.
const incident = (code: string) =>
  sse(chunk({ role: "assistant", content: VISIBLE }), {
    error: {
      message: "The WPP agent returned two terminal responses without the tool call required by this turn.",
      type: code,
      code,
    },
  })
// Served to any retry, so a regression shows up as a second request instead of a hang.
const sentinel = sse(chunk({ role: "assistant", content: SENTINEL }), chunk({}, "stop"))

const layers = (code: string, requests: Array<string>) => {
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.url)
        return HttpClientResponse.fromWeb(
          request,
          new Response(requests.length === 1 ? incident(code) : sentinel, {
            headers: { "content-type": "text/event-stream" },
          }),
        )
      }),
    ),
  )
  return Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node]), [
      Bus.node.replace(Bus.configured({ persist: true })),
    ]),
    AI.layer.pipe(Layer.provide(RequestExecutor.layer.pipe(Layer.provide(http)))),
  )
}

const model = SessionRunnerModel.resolved(
  LanguageModel.make({
    id: "test-model",
    provider: "test",
    api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
  }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 100_000, output: 1_000 },
    cost: [],
  },
)

for (const code of [
  "o1_code_required_tool_not_called",
  "o1_code_tool_choice_violation",
  "o1_code_task_incomplete",
  "o1_code_submission_unverified",
  "wpp_project_access_denied",
]) {
  const denied = code === "wpp_project_access_denied"
  const requests: Array<string> = []
  const it = testEffect(layers(code, requests))

  it.effect(`fails the step terminally on an in-stream ${code} after visible text`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      let executions = 0
      let snapshotFiles = 0
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.succeed(undefined),
            files: () => Effect.sync(() => (snapshotFiles++, [])),
          }),
        ),
      )
      // The production retry policy, as SessionRunner wires it, so the test asserts its real decision.
      const decide = yield* SessionRunnerRetry.policy(sessionID)
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
      yield* db
        .insert(SessionTable)
        .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
        .run()

      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Edit the file" }),
            options: {},
            executeTool: () =>
              Effect.sync(() => {
                executions++
                return { content: [{ type: "text", text: "unexpected" }] }
              }),
          },
          retry: (cause, error, proposed) =>
            decide({
              cause,
              error,
              agent: Agent.defaultID,
              model: model.ref,
              hook: () => Effect.void,
              retry: proposed,
            }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
          recoverSignature: Effect.succeed(false),
        })
        .pipe(Effect.exit)

      const [message] = yield* SessionHistory.withParts(
        db,
        yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
      )
      const types = (yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()).map((event) => event.type)
      const data = message?.data as
        | { finish?: string; error?: { type?: string }; content?: ReadonlyArray<{ type: string; text?: string }> }
        | undefined

      // Terminal: the step fails with the classified bridge error instead of returning a Retry outcome.
      expect(Exit.isFailure(result)).toBe(true)
      const failure = Exit.isFailure(result) ? Cause.squash(result.cause) : undefined
      expect(failure).toBeInstanceOf(AIError)
      expect(failure instanceof AIError ? [failure.reason._tag, failure.code, failure.isRetryable] : []).toEqual([
        denied ? "Authentication" : "InvalidProviderOutput",
        code,
        false,
      ])
      // Exactly one provider request; the sentinel never streamed.
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(message?.data)).not.toContain("SENTINEL")
      // Visible prose survives on the failed assistant message.
      expect(data?.content?.filter((part) => part.type === "text").map((part) => part.text)).toEqual([VISIBLE])
      expect(data?.finish).toBe("error")
      expect(data?.error?.type).toBe(denied ? "provider.auth" : "provider.invalid-output")
      // No side effects: no tool ran, no tool part, no retry scheduled.
      expect(executions).toBe(0)
      expect(data?.content?.some((part) => part.type === "tool")).toBe(false)
      expect(snapshotFiles).toBe(0)
      expect(types).toContain("session.step.failed.1")
      expect(types.some((type) => type.startsWith("session.retry"))).toBe(false)
    }),
  )
}
