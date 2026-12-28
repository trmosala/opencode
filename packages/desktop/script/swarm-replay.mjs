// Offline cross-package experiment. Run in packages/desktop with
// bun --preload ./test/preload.ts ./script/swarm-replay.mjs
import assert from "node:assert/strict"
import { Effect } from "effect"
import { AIError } from "../../ai/src/schema/index.ts"
import { classifyProviderFailure } from "../../ai/src/provider-error.ts"
import { ModelRetry } from "../../core/src/model-retry.ts"
import { handleChatCompletions } from "../src/main/wpp-bridge/proxy/openaiCompat.mjs"

process.env.O1_CODE_PROXY_LOGS = "0"
const prompts = [
  "Please conclude now using findings so far; no more tools.",
  "Please conclude now using evidence already gathered, no more tool calls.",
  "Please conclude now with your strongest visual findings from M0 evidence already seen, no further tools.",
  "Please conclude now with M0 evidence already gathered, no more tools.",
  "Please conclude now, no more tools.",
  "Please conclude now, no tools needed.",
  "Please conclude now from material already gathered; no more tools.",
  "Summarise the previous results.",
  "Conclude now.",
  "Report the findings.",
]
const threads = new Set()
const runs = []
const errors = []
const reports = await Promise.all(prompts.map(replay))
const result = {
  scenario: "simulated reporting follow-ups",
  reports: reports.filter(Boolean).length,
  errorResponses: errors.length,
  errorsPerChild: prompts.map((_, index) => errors.filter((child) => child === index).length),
  bridgeRuns: runs.length,
  threadKeys: threads.size,
}
console.log(JSON.stringify(result, null, 2))
assert.equal(result.reports, prompts.length)
assert.equal(result.errorResponses, 0)
assert.equal(result.bridgeRuns, prompts.length)
assert.equal(result.threadKeys, prompts.length)

async function replay(prompt, index) {
  const id = `child-${index}`
  const headers = {
    "x-opencode-client": "desktop",
    "x-opencode-runtime-id": "offline",
    "x-parent-session-id": "parent",
    "x-opencode-session-id": id,
    "x-session-affinity": "parent",
  }
  const body = {
    model: "CM_Opus5.5-Medium",
    stream: true,
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
    messages: [
      { role: "user", content: "Use the tools to investigate." },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "a", content: `Evidence ${index}` },
      { role: "user", content: prompt },
    ],
  }
  const report = `Evidence ${index}. ${"A verified fixture observation. ".repeat(12)}No changes made.`
  const bridge = {
    hasSession: () => false,
    run: async (_prompt, options) => {
      assert.equal(options.model, body.model)
      threads.add(options.sessionKey)
      runs.push(index)
      options.onProgress?.({ finalText: report })
      return { response: { finalText: report + "\nCM_TASK_COMPLETE_V1", source: "network" } }
    },
  }
  // Consume the real retry policy without waiting for backoff or contacting a model.
  const decide = await Effect.runPromise(ModelRetry.policy)
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = {
      text: "",
      setHeader() {},
      writeHead() {},
      write(chunk) {
        this.text += chunk
      },
      end() {},
    }
    await handleChatCompletions({ headers }, response, body, { bridge })
    const frames = response.text
      .split("\n\n")
      .filter((s) => s.startsWith("data: {"))
      .map((s) => JSON.parse(s.slice(6)))
    const failure = frames.find((frame) => frame.error)
    const answers = frames.flatMap((frame) => frame.choices ?? [])
    const text = answers.map((choice) => choice.delta.content ?? "").join("")
    if (!failure) {
      assert.equal(answers.at(-1)?.finish_reason, "stop")
      assert.equal(text.trim(), report)
      return true
    }
    assert.equal(failure.error.type, "o1_code_required_tool_not_called")
    assert.ok(text.length > 300)
    errors.push(index)
    const cause = new AIError({
      reason: classifyProviderFailure({ message: failure.error.message, rawBody: JSON.stringify(failure) }),
    })
    const next = await Effect.runPromise(decide({ cause, retry: cause.isRetryable }))
    if (!next?.retry) return false
  }
  throw new Error("Retry policy exceeded the experiment's safety bound")
}
