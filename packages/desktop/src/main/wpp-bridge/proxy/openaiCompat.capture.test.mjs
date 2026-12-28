import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MODEL_PROFILES } from "./modelProfiles.mjs"
import { CM_TASK_COMPLETE_PROTOCOL } from "./protocol.mjs"
import { writeChatCompletionBody } from "./streamAdapter.mjs"
import { StreamGate } from "./streamGate.mjs"
import { chooseAssistantResponse } from "./toolCallNormalizer.mjs"

// openaiCompat -> extensionBridge -> worker-pool -> session.ts imports electron; the shared stub in
// packages/desktop/test/preload.ts supplies it before any test file links.

const {
  extractReasoningFromMessage,
  generateLocalTitle,
  handleChatCompletions,
  isCompactionRequest,
  isSummaryRequest,
  isTitleGenerationRequest,
  loginRequiredFailure,
  sanitizeCompactionSummary,
  shouldRetryFreshReplay,
  shouldRecoverIncompleteTask,
  shouldRecoverMissingRequiredToolCall,
} = await import("./openaiCompat.mjs")
const { commitThread, resetThread, threadContextUsage } = await import("./sessionThreads.mjs")
const { estimateTokens } = await import("./tokenEstimate.mjs")

const IDENTITY = { "x-opencode-client": "cli", "x-opencode-runtime-id": "runtime-A" }
const KEY = JSON.stringify(["cli", "runtime-A", "sess-A", "CM_Opus5.5-XHigh"])

afterEach(() => {
  resetThread(KEY)
})

describe("WPP conversation ownership", () => {
  test("ten V2 children sharing cache affinity keep independent WPP threads across follow-ups", async () => {
    const calls = []
    const bridge = {
      hasSession: () => true,
      run: async (prompt, options) => {
        calls.push({ options, messages: JSON.parse(prompt).messages })
        return bridgeRun("findings")
      },
    }
    const children = Array.from({ length: 10 }, (_, i) => `child-${i}`)
    const send = (id, ...messages) =>
      handleChatCompletions(
        {
          headers: {
            ...IDENTITY,
            "x-opencode-session-id": id,
            "x-parent-session-id": "parent",
            "x-opencode-session": "parent",
            "x-session-id": "parent",
            "x-session-affinity": "parent",
          },
        },
        fakeResponse(),
        { ...body(...messages), model: "CM_Opus5.5-Medium" },
        { bridge },
      )
    try {
      await withNoRunLogs(async () => {
        await Promise.all(children.map((id) => send(id, user(id))))
        await Promise.all(children.map((id) => send(id, user(id), assistant("findings"), user("Conclude now"))))
      })
      const keys = new Set(calls.map((call) => call.options.sessionKey))
      expect(keys.size).toBe(10)
      expect(calls.every((call) => call.options.subagent)).toBe(true)
      for (const key of keys) {
        const turns = calls.filter((call) => call.options.sessionKey === key)
        expect(turns.map((turn) => turn.options.continueThread)).toEqual([false, true])
        expect(turns[1].messages).toEqual([user("Conclude now")])
      }
    } finally {
      calls.forEach((call) => resetThread(call.options.sessionKey))
    }
  })

  test.each([
    [{ "x-parent-session-id": "parent" }, { model: "CM_Unlisted" }],
    [{ "x-opencode-parent-session-id": "parent" }, { model: "CM_Unlisted" }],
    [{ "x-opencode-parent-session-id": "parent" }, { model: "CM_Opus 5 - High", o1_code_model: "CM_Opus5.5-Auto" }],
    [{ "x-parent-session-id": "parent" }, { model: "CM_Opus5.5-XHigh", o1_code_model: "CM_Unlisted" }],
    [{ "x-parent-session-id": "parent" }, { model: "CM_Opus5.5-XHigh", o1_code_model: "CM_Opus5.5-Medium" }],
    [{ "x-opencode-session-id": "primary" }, { model: "CM_Unlisted" }],
    [{ "x-opencode-session-id": "primary" }, { model: "CM_Opus5.5-XHigh", o1_code_model: "CM_Opus5.5-Medium" }],
  ])("rejects unknown or conflicting session routes before sending a prompt: %j %j", async (headers, route) => {
    const calls = []
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls.push(options.model)
        return bridgeRun("done")
      },
    }
    await expect(
      withNoRunLogs(() =>
        handleChatCompletions({ headers }, fakeResponse(), { ...body(user("hello")), ...route }, { bridge }),
      ),
    ).rejects.toMatchObject({ statusCode: 400, type: "invalid_model" })
    expect(calls).toHaveLength(0)
  })
  test("a late response cannot recreate a retired tab's mirror", async () => {
    let alive = true
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const bridge = {
      hasSession: () => alive,
      run: async () => {
        alive = false
        resetThread(KEY)
        return bridgeRun("done")
      },
    }
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        fakeResponse(),
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )
    expect(threadContextUsage(KEY)).toBeUndefined()
  })
  test("keeps GUI and separate CLI runtimes out of an existing conversation", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const calls = []
    const bridge = {
      hasSession: (key) => key === KEY,
      run: async (_prompt, options) => {
        calls.push(options)
        return bridgeRun("done")
      },
    }
    const identities = [
      { ...IDENTITY, "x-opencode-client": "desktop" },
      { ...IDENTITY, "x-opencode-runtime-id": "runtime-B" },
      {},
      { "x-opencode-client": "cli" },
      { "x-opencode-runtime-id": "runtime-A" },
      { ...IDENTITY, "x-opencode-runtime-id": " " },
    ]
    for (const identity of identities) {
      await withNoRunLogs(() =>
        handleChatCompletions(
          { headers: { ...identity, "x-session-affinity": "sess-A" } },
          fakeResponse(),
          body(user("hello"), assistant("previous"), user("more")),
          { bridge },
        ),
      )
    }
    expect(calls).toHaveLength(identities.length)
    expect(calls.every((call) => !call.continueThread && call.sessionKey !== KEY)).toBe(true)
    expect(calls[0].sessionKey).not.toBe(calls[1].sessionKey)
    expect(calls.slice(2).every((call) => call.sessionKey === "")).toBe(true)
    calls.forEach((call) => resetThread(call.sessionKey))
  })
})

describe("Opus High routing compatibility", () => {
  for (const [model, o1_code_model] of [
    ["CM_Opus 5 - High"],
    ["CM_Opus5.5-High"],
    ["CM_Opus 5 - High", "CM_Opus5.5-High"],
    ["CM_Opus5.5-High", "CM_Opus 5 - High"],
  ]) {
    test(`routes ${model} with override ${o1_code_model} to the renamed WPP agent`, async () => {
      const calls = []
      const response = fakeResponse()
      const bridge = {
        hasSession: () => false,
        run: async (prompt, options) => {
          calls.push({ prompt: JSON.parse(prompt), options })
          return bridgeRun("done")
        },
      }
      try {
        await withNoRunLogs(() =>
          handleChatCompletions(
            {
              headers: {
                ...IDENTITY,
                "x-session-affinity": "sess-opus-high",
                "x-opencode-session-id": "sess-opus-high",
              },
            },
            response,
            { ...body(user("hello")), model, o1_code_model },
            { bridge },
          ),
        )

        expect(response.statusCode).toBe(200)
        expect(calls).toHaveLength(1)
        expect(calls[0].options.model).toBe("CM_Opus5.5-High")
        expect(calls[0].options.sessionKey).toBe(
          JSON.stringify(["cli", "runtime-A", "sess-opus-high", "CM_Opus5.5-High"]),
        )
        expect(calls[0].prompt.toolCallProtocol).toBe("CM_XML_TOOL_CALL_V1")
        expect(JSON.parse(response.body).model).toBe(model)
      } finally {
        resetThread(JSON.stringify(["cli", "runtime-A", "sess-opus-high", "CM_Opus5.5-High"]))
        resetThread(JSON.stringify(["cli", "runtime-A", "sess-opus-high", "CM_GPT-5.6-Sol_High"]))
      }
    })
  }
})

describe("Family effort routing", () => {
  for (const [model, profile] of Object.entries(MODEL_PROFILES).filter(([, profile]) => profile.reasoningEfforts)) {
    test(`dispatches every ${model} effort to distinct agents and threads while retaining the family response ID`, async () => {
      const calls = []
      const bridge = {
        hasSession: () => false,
        run: async (prompt, options) => {
          calls.push({ prompt: JSON.parse(prompt), options })
          return bridgeRun("Resolved.")
        },
      }
      try {
        for (const reasoning_effort of [undefined, ...Object.keys(profile.reasoningEfforts)]) {
          const response = fakeResponse()
          await withNoRunLogs(() =>
            handleChatCompletions(
              {
                headers: {
                  "x-opencode-session-id": "family-routing",
                  "x-session-affinity": "family-routing",
                  "x-opencode-client": "desktop",
                  "x-opencode-runtime-id": "family-test",
                },
              },
              response,
              {
                model,
                ...(reasoning_effort === undefined ? {} : { reasoning_effort }),
                messages: [user("hello")],
              },
              { bridge },
            ),
          )
          expect(response.statusCode).toBe(200)
          expect(JSON.parse(response.body).model).toBe(model)
        }
        expect(calls.map((call) => call.options.model)).toEqual([
          profile.reasoningEfforts.medium,
          ...Object.values(profile.reasoningEfforts),
        ])
        for (const call of calls) {
          expect(call.options.sessionKey).toBe(
            JSON.stringify(["desktop", "family-test", "family-routing", call.options.model]),
          )
          expect(call.prompt.toolCallProtocol).toBe("CM_XML_TOOL_CALL_V1")
        }
        expect(calls[0].options.sessionKey).toBe(
          calls[1 + Object.keys(profile.reasoningEfforts).indexOf("medium")].options.sessionKey,
        )
        expect(new Set(calls.map((call) => call.options.sessionKey)).size).toBe(
          Object.keys(profile.reasoningEfforts).length,
        )
      } finally {
        for (const call of calls) resetThread(call.options.sessionKey)
      }
    })

    test(`rejects an unavailable ${model} effort before any WPP dispatch`, async () => {
      let calls = 0
      await expect(
        handleChatCompletions(
          { headers: {} },
          fakeResponse(),
          { model, reasoning_effort: "unsupported", messages: [user("hello")] },
          {
            bridge: {
              run: async () => {
                calls += 1
                return bridgeRun("wrong route")
              },
            },
          },
        ),
      ).rejects.toMatchObject({ statusCode: 400, type: "invalid_reasoning_effort" })
      expect(calls).toBe(0)
    })
  }
})

describe("handleChatCompletions capture retry", () => {
  test("does not replay a possibly submitted request after a capture failure", async () => {
    const response = fakeResponse()
    let calls = 0
    const bridge = {
      hasSession: () => false,
      run: async () => {
        calls += 1
        throw captureError("recorder_parser_miss")
      },
    }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, body(user("hello")), { bridge }))
    expect(calls).toBe(1)
    expect(response.statusCode).toBe(502)
  })
  test("retries a verified pre-submit failure once as a fresh replay", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async (_prompt, options) => {
        calls.push(options)
        if (calls.length === 1) throw typedError("o1_code_recorder_not_armed")
        return bridgeRun("done")
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(calls).toHaveLength(2)
    expect(calls[0].runId).toBe(response.headers["x-o1-code-proxy-run-id"])
    expect(calls[1].runId).toBe(calls[0].runId)
    expect(calls[0].continueThread).toBe(true)
    expect(calls[1].continueThread).toBe(false)
    expect(response.statusCode).toBe(200)
    expect(response.headers["x-o1-code-response-source"]).toBe("network")
    expect(JSON.parse(response.body).choices[0].message.content).toBe("done")
  })

  test("validates required tool use after a successful fresh replay", async () => {
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls.push(options)
        if (calls.length === 1) throw typedError("o1_code_recorder_not_armed")
        if (calls.length === 2) return bridgeRun("The workspace looks fine.")
        return bridgeRun(
          '<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status</parameter></invoke></function_calls>',
        )
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        toolBody(user("Inspect the workspace with the available local tools.")),
        { bridge },
      ),
    )

    expect(calls).toHaveLength(3)
    expect(calls[1].continueThread).toBe(false)
    expect(calls[2].continueThread).toBe(false)
    expect(JSON.parse(response.body).choices[0].finish_reason).toBe("tool_calls")
  })

  test("surfaces a typed capture failure without repeating an uncertain submission", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async () => {
        throw captureError("submit_or_ui_failure")
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(response.statusCode).toBe(502)
    expect(JSON.parse(response.body).error).toMatchObject({
      type: "o1_code_capture_failure",
      kind: "submit_or_ui_failure",
      retryCount: 0,
    })
  })

  // When the retry is exhausted AND the live WPP session probes as logged out, the bare capture
  // failure is reclassified as wpp_auth_required (and the SSO window is popped via markAuthRequired)
  // so the operator is told to log in rather than shown a recorder/capture error.
  test("reclassifies an exhausted failure as auth-required when the session is logged out", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const response = fakeResponse()
    let authMarked = null
    const bridge = {
      hasSession: () => true,
      run: async () => {
        throw captureError("submit_or_ui_failure")
      },
      checkAuthState: async () => "WPP page is asking for sign-in",
      markAuthRequired: (reason) => {
        authMarked = reason
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(authMarked).toBe("WPP page is asking for sign-in")
    expect(response.statusCode).toBe(401)
    expect(JSON.parse(response.body).error).toMatchObject({
      type: "wpp_auth_required",
      retryCount: 0,
    })
  })

  test("does not reclassify image attachment desync or project load timeout as auth-required", async () => {
    let authMarked = false
    const bridge = {
      checkAuthState: async () => "WPP page is asking for sign-in",
      markAuthRequired: () => {
        authMarked = true
      },
    }
    for (const type of ["o1_code_image_attachment_desync", "o1_code_project_load_timeout"]) {
      authMarked = false
      const failure = typedError(type)
      const result = await loginRequiredFailure(bridge, failure)
      expect(result).toBe(failure)
      expect(authMarked).toBe(false)
    }
  })

  // A logged-IN probe (null reason) must leave the original failure untouched — no false auth pop.
  test("leaves the original failure when the session probes as logged in", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const response = fakeResponse()
    let authMarked = false
    const bridge = {
      hasSession: () => true,
      run: async () => {
        throw captureError("submit_or_ui_failure")
      },
      checkAuthState: async () => null,
      markAuthRequired: () => {
        authMarked = true
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(authMarked).toBe(false)
    expect(response.statusCode).toBe(502)
    expect(JSON.parse(response.body).error).toMatchObject({
      type: "o1_code_capture_failure",
      kind: "submit_or_ui_failure",
    })
  })

  test("retries protocol incompatibility and reclassifies an exhausted login failure", async () => {
    const response = fakeResponse()
    let authChecks = 0
    let runs = 0
    const bridge = {
      hasSession: () => false,
      run: async () => {
        runs += 1
        const error = typedError("o1_code_protocol_incompatible")
        error.statusCode = 409
        throw error
      },
      checkAuthState: async () => {
        authChecks += 1
        return "WPP page is on a login or identity-provider URL"
      },
    }

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, body(user("hello")), { bridge }))

    expect(runs).toBe(2)
    expect(authChecks).toBe(1)
    expect(response.statusCode).toBe(401)
    expect(JSON.parse(response.body).error.type).toBe("wpp_auth_required")
  })

  // Pre-submit worker failures (recorder never armed; pinned thread lost) are duplicate-safe to
  // replay because no model request was sent — the worker pool discards the dead tab and throws,
  // and the proxy replays once on a fresh worker exactly like a capture failure.
  for (const type of [
    "o1_code_agent_chat_timeout",
    "o1_code_assistant_popover_timeout",
    "o1_code_greeting_not_settled",
    "o1_code_fresh_chat_failed",
    "o1_code_recorder_not_armed",
    "o1_code_thread_desync",
    "o1_code_image_attachment_desync",
  ]) {
    test(`retries a ${type} failure once as a fresh replay`, async () => {
      commitThread(KEY, body(user("hello")), assistant("previous"))
      const calls = []
      const response = fakeResponse()
      const bridge = {
        hasSession: () => true,
        run: async (_prompt, options) => {
          calls.push(options)
          if (calls.length === 1) throw typedError(type)
          return bridgeRun("done")
        },
      }

      await withNoRunLogs(() =>
        handleChatCompletions(
          { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
          response,
          body(user("hello"), assistant("previous"), user("more")),
          { bridge },
        ),
      )

      expect(calls).toHaveLength(2)
      expect(calls[1].continueThread).toBe(false)
      expect(response.statusCode).toBe(200)
      expect(JSON.parse(response.body).choices[0].message.content).toBe("done")
    })
  }
})

describe("persisted agent-chat timeout diagnostics", () => {
  for (const stream of [false, true]) {
    for (const scenario of [
      {
        name: "valid startup evidence",
        type: "o1_code_agent_chat_timeout",
        diagnostics: { phase: "chat-navigation", chatClicks: 1 },
        expected: { phase: "chat-navigation", chatClicks: 1 },
      },
      {
        name: "valid assistant popover startup evidence",
        type: "o1_code_assistant_popover_timeout",
        diagnostics: {
          phase: "assistant-popover",
          clickCount: 2,
          buttonFound: true,
          expanded: false,
          disabled: false,
          unobscured: false,
          iframePresent: false,
        },
        expected: {
          phase: "assistant-popover",
          clickCount: 2,
          buttonFound: true,
          expanded: false,
          disabled: false,
          unobscured: false,
          iframePresent: false,
        },
      },
      {
        name: "invalid diagnostic values",
        type: "o1_code_agent_chat_timeout",
        diagnostics: { phase: "https://private-diagnostic.test/?token=private-diagnostic", chatClicks: 1.5 },
        expected: {},
      },
      {
        name: "an unrelated failure",
        type: "o1_code_wrong_agent",
        diagnostics: { phase: "chat-navigation", chatClicks: 1 },
        expected: undefined,
      },
    ]) {
      test(`${stream ? "streaming" : "nonstreaming"} log allowlists ${scenario.name}`, async () => {
        const directory = await mkdtemp(join(tmpdir(), "wpp-chat-timeout-log-"))
        const previous = Object.fromEntries(
          ["O1_CODE_PROXY_LOGS", "O1_CODE_PROXY_LOG_DIR", "O1_CODE_PROXY_LOG_PAYLOADS"].map((key) => [
            key,
            process.env[key],
          ]),
        )
        process.env.O1_CODE_PROXY_LOGS = "1"
        process.env.O1_CODE_PROXY_LOG_DIR = directory
        process.env.O1_CODE_PROXY_LOG_PAYLOADS = "0"
        try {
          const response = fakeResponse()
          const bridge = {
            hasSession: () => false,
            run: async () => {
              const error = typedError(scenario.type)
              error.diagnostics = {
                ...scenario.diagnostics,
                tabUrl: "https://private-diagnostic.test/?token=private-diagnostic",
                rawText: "private-diagnostic payload",
                nested: { data: "private-diagnostic payload" },
              }
              throw error
            },
          }
          await handleChatCompletions({ headers: {} }, response, { ...body(user("hello")), stream }, { bridge })
          const files = await readdir(directory)
          expect(files).toHaveLength(1)
          const log = await Bun.file(join(directory, files[0])).json()
          expect(log.error.type).toBe(scenario.type)
          expect(log.error.diagnostics).toEqual(scenario.expected)
          expect(JSON.stringify(log)).not.toContain("private-diagnostic")
          if (!stream) expect(response.headers["x-o1-code-proxy-log"]).toBe(join(directory, files[0]))
        } finally {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
          await rm(directory, { recursive: true, force: true })
        }
      })
    }
  }
})

describe("shouldRetryFreshReplay", () => {
  const opts = { streamSession: null, isCompaction: false }

  test("retries every fresh-replay-healable failure type", () => {
    for (const type of [
      "o1_code_agent_chat_timeout",
      "o1_code_assistant_popover_timeout",
      "o1_code_greeting_not_settled",
      "o1_code_fresh_chat_failed",
      "o1_code_recorder_not_armed",
      "o1_code_thread_desync",
      "o1_code_image_attachment_desync",
    ]) {
      expect(shouldRetryFreshReplay({ type }, opts)).toBe(true)
    }
  })

  test("does not retry a popover timeout when the Assistant button was never found", () => {
    const type = "o1_code_assistant_popover_timeout"
    expect(shouldRetryFreshReplay({ type, diagnostics: { buttonFound: false } }, opts)).toBe(false)
    expect(shouldRetryFreshReplay({ type, diagnostics: { buttonFound: true } }, opts)).toBe(true)
  })

  test("does not retry an unrelated failure type", () => {
    expect(shouldRetryFreshReplay({ type: "o1_code_wrong_agent" }, opts)).toBe(false)
    expect(shouldRetryFreshReplay({ type: undefined }, opts)).toBe(false)
  })

  test("never retries compaction", () => {
    expect(shouldRetryFreshReplay({ type: "o1_code_capture_failure" }, { ...opts, isCompaction: true })).toBe(false)
  })

  test("never retries once prose has been streamed", () => {
    const streamSession = { hasStreamed: () => true }
    expect(shouldRetryFreshReplay({ type: "o1_code_recorder_not_armed" }, { streamSession, isCompaction: false })).toBe(
      false,
    )
  })

  test("retries an empty failed attempt even when an earlier attempt streamed prose", () => {
    const streamSession = { hasStreamed: () => true }
    const error = { type: "o1_code_recorder_not_armed", attemptStreamed: false }
    expect(shouldRetryFreshReplay(error, { streamSession, isCompaction: false })).toBe(true)
  })
})

describe("required tool-call recovery", () => {
  test.each([
    "Please conclude now using findings so far; no more tools.",
    "Please conclude now using evidence already gathered, no more tool calls.",
    "Please conclude now with your strongest visual findings from M0 evidence already seen, no further tools.",
    "Please conclude now with M0 evidence already gathered, no more tools.",
    "Please conclude now, no more tools.",
    "Please conclude now, no tools needed.",
    "Please conclude now from material already gathered; no more tools.",
  ])("delivers a resumed specialist report once: %s", async (prompt) => {
    const response = fakeResponse()
    const calls = []
    const bridge = {
      hasSession: () => false,
      run: async (request) => {
        calls.push(JSON.parse(request).mode)
        return bridgeRun(`Evidence collected: 3 findings.\n${CM_TASK_COMPLETE_PROTOCOL}`)
      },
    }
    const request = toolBody(
      user("Use local tools to review this project."),
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "a", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "a", content: "3 findings" },
      user(prompt),
    )
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    expect(calls).toEqual(["fresh"])
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body).choices[0].message.content).toBe("Evidence collected: 3 findings.")
  })

  test.each([
    ["Do not use any tools.", false],
    ["Stop using tools and report.", false],
    ["No more research or work across multiple tool calls.", false],
    ["Do not search and use tools again.", false],
    ["Return findings using the tool results above.", false],
    ["Use the tools available to you.", true],
    ["Use only the local tools to inspect the project.", true],
    ["Use only the tool results above.", false],
    ["Please use the code search tool.", true],
    ["Use `read` and `grep` tools to check the files.", true],
    ["Use the existing findings, then call a local tool to verify the result.", true],
    ["Don't use the local tools; report only.", false],
    ["Summarise the previous tool results using the tool output already supplied.", false],
    ["How do I use the repository tools?", false],
    ["Explain how to use a tool.", false],
    ['Explain the example "use the tools now".', false],
    ["Document this example: `use the tools`.", false],
    ["Use the read tool, but do not use shell tools.", true],
    ["Don't use network tools. Use the local tools instead.", true],
    ["Continue working across multiple tool calls.", true],
    ["You must call the search tool before answering.", true],
    ["Use the tools again.", true],
    ["Use the grep tool to inspect the files.", true],
    ["- Use the local tools to verify these claims.", true],
    ["You must use a tool before reporting.", true],
    ["Summarise what you found with the tools. Do not investigate further.", false],
    ["Report on the evidence collected using local tools.", false],
    ["Return the result of using the shell tool earlier.", false],
    ["I'm done with the tools. Report only.", false],
    ["Use the tool calls already made to prepare the report.", false],
    ["Don't use web tools and please use local tools.", true],
    ["Don't search and use tools.", false],
    ["I want you to use tools to inspect the code.", true],
  ])("distinguishes an action from a reference: %s", (prompt, required) => {
    const answer = bridgeRun(`Done.\n${CM_TASK_COMPLETE_PROTOCOL}`)
    expect(shouldRecoverMissingRequiredToolCall(toolBody(user(prompt)), answer)).toBe(required)
  })

  test.each([
    ["none", "Use the local tools.", false],
    ["required", "Please conclude now, no more tools.", true],
    [{ type: "function", function: { name: "bash" } }, "Summarise the results.", true],
  ])("respects structured tool choice %j", (tool_choice, prompt, required) => {
    const request = { ...toolBody(user(prompt)), tool_choice }
    expect(shouldRecoverMissingRequiredToolCall(request, bridgeRun("Done."))).toBe(required)
  })

  test("delivers plain text on a step-limit request without advertising cached tool definitions", async () => {
    const response = fakeResponse()
    const prompts = []
    const bridge = {
      hasSession: () => false,
      run: async (prompt) => {
        prompts.push(JSON.parse(prompt))
        return bridgeRun("The check is still pending.")
      },
    }
    const request = { ...toolBody(user("Use local tools."), assistant("Step limit reached.")), tool_choice: "none" }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    expect(prompts.map((prompt) => prompt.tools)).toEqual([[]])
    expect(JSON.parse(response.body).choices[0].message.content).toBe("The check is still pending.")
  })

  test.each([
    { stream: false, tool_choice: "none" },
    { stream: true, tool_choice: { type: "function", function: { name: "read" } } },
  ])("never forwards a call prohibited by $tool_choice", async ({ stream, tool_choice }) => {
    const response = fakeResponse()
    const request = { ...toolBody(user("Check the result.")), stream, tool_choice }
    request.tools.push({ type: "function", function: { name: "read", parameters: { type: "object" } } })
    const prompts = []
    const bridge = {
      hasSession: () => false,
      run: async (prompt) => {
        prompts.push(JSON.parse(prompt).tools.map((tool) => tool.name))
        return bridgeRun(
          '<function_calls><invoke id="b" name="bash"><parameter name="command">ls</parameter></invoke></function_calls>',
        )
      },
    }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    expect(response.body).toContain("o1_code_tool_choice_violation")
    expect(response.body).not.toContain('"tool_calls"')
    expect(prompts).toEqual([tool_choice === "none" ? [] : ["read"]])
    if (!stream) expect(response.headers["x-should-retry"]).toBe("false")
  })

  test.each(["required", { type: "function", function: { name: "bash" } }])(
    "previous progress cannot satisfy the current structured choice %j",
    (tool_choice) => {
      const request = toolBody(user("Continue."), { role: "tool", tool_call_id: "a", content: "Done." })
      const answer = bridgeRun(`Done.\n${CM_TASK_COMPLETE_PROTOCOL}`)
      expect(shouldRecoverMissingRequiredToolCall({ ...request, tool_choice }, answer)).toBe(true)
    },
  )

  test("rejects an unavailable named tool before any provider request", async () => {
    const request = { ...toolBody(user("Check.")), tool_choice: { type: "function", function: { name: "read" } } }
    const calls = []
    const bridge = {
      hasSession: () => false,
      run: async (prompt) => {
        calls.push(prompt)
        return bridgeRun("Done.")
      },
    }
    await expect(
      withNoRunLogs(() => handleChatCompletions({ headers: {} }, fakeResponse(), request, { bridge })),
    ).rejects.toMatchObject({ statusCode: 400, type: "invalid_request_error" })
    expect(calls).toHaveLength(0)
  })

  test("uses the request contract rather than the terminal prose", () => {
    const explicitPrompt = toolBody(user("Review the codebase with the available local tools."))
    const requiredChoice = { ...toolBody(user("inspect the workspace")), tool_choice: "required" }
    expect(shouldRecoverMissingRequiredToolCall(explicitPrompt, bridgeRun("Here is an answer from memory."))).toBe(true)
    expect(shouldRecoverMissingRequiredToolCall(requiredChoice, bridgeRun("Everything looks fine."))).toBe(true)
    expect(
      shouldRecoverMissingRequiredToolCall(
        toolBody(user("Explain dependency injection")),
        bridgeRun("Here is the explanation."),
      ),
    ).toBe(false)
    expect(
      shouldRecoverMissingRequiredToolCall(body(user("Use the local tools.")), bridgeRun("No tools configured.")),
    ).toBe(false)
    expect(
      shouldRecoverMissingRequiredToolCall(explicitPrompt, bridgeRun("No tool call."), { isCompaction: true }),
    ).toBe(false)
  })

  test("does not recover a response that already contains a tool call", () => {
    const run = bridgeRun(
      '<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status</parameter></invoke></function_calls>',
    )
    expect(
      shouldRecoverMissingRequiredToolCall(toolBody(user("Use the local tools to inspect the workspace.")), run),
    ).toBe(false)
  })

  test("allows a terminal findings answer after tool progress in the active turn", () => {
    const request = toolBody(
      user("Review the codebase with the available local tools."),
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call-1", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call-1", content: "clean" },
    )
    expect(shouldRecoverMissingRequiredToolCall(request, bridgeRun("No findings."))).toBe(false)
  })

  test("recovers a GPT announcement after tool progress without reopening an Opus final answer", () => {
    const messages = [
      user("Review the codebase with the available local tools."),
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call-1", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call-1", content: "clean" },
    ]
    const announcement = bridgeRun("I’ll create the report next.\nCM_TASK_COMPLETE_V1")
    const gpt = { ...toolBody(...messages), model: "CM_GPT-5.6 Sol - High" }

    expect(shouldRecoverMissingRequiredToolCall(gpt, announcement)).toBe(true)
    expect(shouldRecoverMissingRequiredToolCall(toolBody(...messages), announcement)).toBe(false)
    expect(shouldRecoverMissingRequiredToolCall(gpt, bridgeRun("Review complete.\nCM_TASK_COMPLETE_V1"))).toBe(false)
    expect(
      shouldRecoverMissingRequiredToolCall(
        gpt,
        bridgeRun("<think>I’ll create the report next.</think>Review complete."),
      ),
    ).toBe(true)
    const encoded = JSON.stringify({
      type: "final",
      message: "<think>I’ll create the report next.</think>Review complete.",
    })
    expect(shouldRecoverMissingRequiredToolCall(gpt, bridgeRun(encoded))).toBe(true)
  })

  test("discards the no-tool answer and replays once with targeted tool recovery", async () => {
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (prompt, options) => {
        calls.push({ prompt: JSON.parse(prompt), options })
        if (calls.length === 1) return bridgeRun("Here is a confident answer without inspecting anything.")
        return bridgeRun(
          '<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status --short</parameter></invoke></function_calls>',
        )
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        toolBody(user("Inspect the workspace with the available local tools.")),
        { bridge },
      ),
    )

    expect(calls).toHaveLength(2)
    expect(calls[0].prompt.instructions[0]).not.toContain("tool-routing step for a local coding session")
    expect(calls[1].prompt.mode).toBe("fresh")
    expect(calls[1].prompt.instructions[0]).toContain("tool-routing step for a local coding session")
    expect(calls[1].prompt.messages).toEqual([
      { role: "user", content: "Inspect the workspace with the available local tools." },
    ])
    expect(calls[1].options.continueThread).toBe(false)
    const completion = JSON.parse(response.body).choices[0]
    expect(completion.finish_reason).toBe("tool_calls")
    expect(completion.message.content).toBeNull()
    expect(completion.message.tool_calls[0].function.name).toBe("bash")
  })

  test("buffers and discards an announcement-only response before tool recovery", async () => {
    const response = fakeResponse()
    let calls = 0
    const progressHandlers = []
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls += 1
        progressHandlers.push(options.onProgress)
        if (calls === 1) {
          const failed = "I am inspecting the workspace. I will stop here without making a tool call."
          options.onProgress?.({ finalText: failed })
          return bridgeRun(failed)
        }
        return bridgeRun(
          '<function_calls><invoke id="call-2" name="bash"><parameter name="command">git diff --stat</parameter></invoke></function_calls>',
        )
      },
    }
    const requestBody = toolBody(user("Inspect the workspace with the available local tools."))
    requestBody.model = "CM_GPT-5.6 Sol - High"
    requestBody.stream = true

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, requestBody, { bridge }))

    expect(calls).toBe(2)
    expect(progressHandlers[0]).toBeUndefined()
    expect(progressHandlers[1]).toBeUndefined()
    expect(response.body).not.toContain("I am inspecting the workspace.")
    expect(response.body).not.toContain("stop here")
    expect(response.body).toContain('"name":"bash"')
    expect(response.body).toContain('"finish_reason":"tool_calls"')
  })

  test("tracks provisional tool-turn progress for Opus", async () => {
    const response = fakeResponse()
    let progressHandler
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        progressHandler = options.onProgress
        options.onProgress?.({ finalText: "I’m inspecting the workspace. Next step." })
        return bridgeRun(
          'I’m inspecting the workspace. Next step.\n<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status</parameter></invoke></function_calls>',
        )
      },
    }
    const requestBody = toolBody(user("Inspect the workspace."))
    requestBody.stream = true

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, requestBody, { bridge }))

    expect(progressHandler).toBeFunction()
    expect(response.body).toContain('"name":"bash"')
  })

  test("streams a visible preamble and its tool call in the same assistant turn", async () => {
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () =>
        bridgeRun(
          'I’ll inspect the workspace now.\n<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status --short</parameter></invoke></function_calls>',
        ),
    }
    const requestBody = toolBody(user("Inspect the workspace."))
    requestBody.stream = true

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, requestBody, { bridge }))

    const content = response.body
      .split("\n")
      .filter((line) => line.startsWith("data: {") && !line.includes('"error"'))
      .map((line) => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content || "")
      .join("")
    expect(content).toBe("I’ll inspect the workspace now.")
    expect(response.body).toContain('"name":"bash"')
    expect(response.body).toContain('"finish_reason":"tool_calls"')
    expect(response.body).not.toContain("<function_calls>")
  })

  test.each(
    ["JSON", "XML"].flatMap((format) =>
      ["one frame", "two frames", "character frames"].map((frames) => ({ format, frames })),
    ),
  )("streams the $format preamble once in $frames", async ({ format, frames }) => {
    const preamble = "I will inspect the document. I will check its title. "
    const call =
      format === "JSON"
        ? '{"type":"tool_call","tool":"sample","args":{}}'
        : '<function_calls><invoke name="sample"></invoke></function_calls>'
    const text = preamble + call
    const ends =
      frames === "one frame"
        ? [text.length]
        : frames === "two frames"
          ? [preamble.length, text.length]
          : Array.from({ length: text.length }, (_, index) => index + 1)
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        expect(options.onProgress).toBeFunction()
        for (const end of ends) options.onProgress({ seq: end, finalText: text.slice(0, end) })
        const live = streamDeltas(response)
          .map((delta) => delta.content || "")
          .join("")
        expect(live).toBe(format === "XML" ? preamble.trimEnd() : preamble)
        return bridgeRun(text)
      },
    }
    const request = { ...toolBody(user("Handle this.")), stream: true }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    const deltas = streamDeltas(response)
    expect(deltas.map((delta) => delta.content || "").join("")).toBe(format === "XML" ? preamble.trimEnd() : preamble)
    expect(
      deltas
        .flatMap((delta) => delta.tool_calls ?? [])
        .map((call) => call.function.name)
        .filter(Boolean),
    ).toEqual(["sample"])
  })

  test("matches the non-streamed XML preamble and call across frame splits", async () => {
    const preamble = "I found the file. I will read it now."
    const raw =
      preamble +
      '\n<function_calls>\n<invoke name="read">\n<parameter name="filePath">b.md</parameter>\n</invoke>\n</function_calls>'
    const request = toolBody(user("Read the file."))
    const plain = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () => bridgeRun(raw),
    }

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, plain, request, { bridge }))
    const message = JSON.parse(plain.body).choices[0].message
    expect(message.content).toBe(preamble)
    expect(message.tool_calls.map((call) => call.function)).toEqual([
      { name: "read", arguments: '{"filePath":"b.md"}' },
    ])

    for (const ends of [
      Array.from({ length: raw.length }, (_, index) => index + 1),
      [preamble.length + 1, raw.length],
      [raw.length],
    ]) {
      const response = fakeResponse()
      await withNoRunLogs(() =>
        handleChatCompletions(
          { headers: {} },
          response,
          { ...request, stream: true },
          {
            bridge: {
              ...bridge,
              run: async (_prompt, options) => {
                for (const end of ends) options.onProgress({ seq: end, finalText: raw.slice(0, end) })
                return bridgeRun(raw)
              },
            },
          },
        ),
      )
      expect(
        streamDeltas(response)
          .map((delta) => delta.content || "")
          .join(""),
      ).toBe(message.content)
      expect(streamedToolCalls(response).map((call) => call.function)).toEqual(
        message.tool_calls.map((call) => call.function),
      )
    }
  })

  test("keeps a rewritten recorder tool-call preamble intact across frame splits", async () => {
    const live = "I found the file. I will read it now."
    const final = "Opening README. Reading the introduction."
    const recorded = { id: "recorded", name: "read", arguments: '{"filePath":"README.md"}' }

    for (const ends of [[live.length], Array.from({ length: live.length }, (_, index) => index + 1)]) {
      const response = fakeResponse()
      const bridge = {
        hasSession: () => false,
        run: async (_prompt, options) => {
          for (const end of ends) options.onProgress({ seq: end, finalText: live.slice(0, end) })
          return bridgeRun(final, { toolCallParts: { recorded } })
        },
      }
      const request = { ...toolBody(user("Read the file.")), stream: true }
      await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))

      expect(
        streamDeltas(response)
          .map((delta) => delta.content || "")
          .join(""),
      ).toBe("I found the file. Opening README. Reading the introduction.")
      expect(streamedToolCalls(response)).toEqual([
        { id: recorded.id, type: "function", function: { name: recorded.name, arguments: recorded.arguments } },
      ])
    }
  })

  test("keeps the live separator before a rewritten tool-call preamble", async () => {
    const preamble = "Reading the current document\n\n"
    const live = preamble + '<invoke name="read"></invoke>'
    const recorded = { id: "recorded", name: "read", arguments: "{}" }
    const frames = {
      whole: [live.length],
      split: [preamble.length, live.length],
      characters: Array.from({ length: live.length }, (_, index) => index + 1),
    }

    for (const quarantine of [false, true]) {
      const request = (quarantine ? toolBody : body)(user("Read the file."))
      for (const [pattern, ends] of Object.entries(frames)) {
        const response = fakeResponse()
        const bridge = {
          hasSession: () => false,
          run: async (_prompt, options) => {
            for (const end of ends) options.onProgress({ seq: end, finalText: live.slice(0, end) })
            return bridgeRun("Opening README.", { toolCallParts: { recorded } })
          },
        }
        await withNoRunLogs(() =>
          handleChatCompletions({ headers: {} }, response, { ...request, stream: true }, { bridge }),
        )

        expect(
          streamDeltas(response)
            .map((delta) => delta.content || "")
            .join(""),
          pattern + ", quarantine=" + quarantine,
        ).toBe("Reading the current document\n\nOpening README.")
        expect(streamedToolCalls(response)).toEqual([
          { id: recorded.id, type: "function", function: { name: recorded.name, arguments: recorded.arguments } },
        ])
      }
    }
  })

  test.each([
    { stream: false, counts: [1, 3], witnessedRequests: 4, unwitnessedRuns: 0 },
    { stream: true, counts: [1, 3], witnessedRequests: 4, unwitnessedRuns: 0 },
    { stream: false, counts: [0, 0], witnessedRequests: 0, unwitnessedRuns: 0 },
    { stream: true, counts: [undefined, undefined], witnessedRequests: null, unwitnessedRuns: 2 },
    { stream: false, counts: [2, undefined], witnessedRequests: 2, unwitnessedRuns: 1 },
  ])(
    "logs request evidence separately from retries: $counts (stream=$stream)",
    async ({ stream, counts, witnessedRequests, unwitnessedRuns }) => {
      const directory = await mkdtemp(join(tmpdir(), "wpp-recovery-"))
      const previous = process.env.O1_CODE_PROXY_LOG_DIR
      const enabled = process.env.O1_CODE_PROXY_LOGS
      process.env.O1_CODE_PROXY_LOG_DIR = directory
      process.env.O1_CODE_PROXY_LOGS = "1"
      try {
        const response = fakeResponse()
        let attempts = 0
        const bridge = {
          hasSession: () => false,
          run: async () => {
            attempts++
            if (attempts === 1) throw typedError("o1_code_recorder_not_armed")
            return bridgeRun("No tool call.", { capture: { cdpRequestCount: counts[attempts - 2] } })
          },
        }
        const request = { ...toolBody(user("Use local tools.")), stream }
        await handleChatCompletions({ headers: {} }, response, request, { bridge })
        expect(attempts).toBe(3)
        const files = await readdir(directory)
        expect(files).toHaveLength(1)
        const log = await Bun.file(join(directory, files[0])).json()
        expect(log.error.type).toBe("o1_code_required_tool_not_called")
        expect(log.attempts).toEqual({
          bridgeRuns: 3,
          witnessedRequests,
          unwitnessedRuns,
          preSubmitRetries: 1,
          toolRecoveries: 1,
          completionRecoveries: 0,
        })
        if (!stream) expect(response.headers["x-should-retry"]).toBe("false")
      } finally {
        if (previous === undefined) delete process.env.O1_CODE_PROXY_LOG_DIR
        else process.env.O1_CODE_PROXY_LOG_DIR = previous
        if (enabled === undefined) delete process.env.O1_CODE_PROXY_LOGS
        else process.env.O1_CODE_PROXY_LOGS = enabled
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  test.each(["o1_code_submission_unverified", "o1_code_incomplete_tool_call", "o1_code_extension_timeout"])(
    "tells HTTP clients not to retry an uncertain outcome: %s",
    async (type) => {
      const response = fakeResponse()
      let attempts = 0
      const bridge = {
        hasSession: () => false,
        run: async () => {
          attempts++
          throw typedError(type)
        },
      }
      const request = { ...toolBody(user("Check the result.")), stream: false }
      await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
      expect(attempts).toBe(1)
      expect(JSON.parse(response.body).error.type).toBe(type)
      expect(response.headers["x-should-retry"]).toBe("false")
    },
  )

  test.each([false, true])("does not replay an ambiguous submission during recovery (stream=%s)", async (stream) => {
    const response = fakeResponse()
    let attempts = 0
    const bridge = {
      hasSession: () => false,
      run: async () => {
        attempts++
        if (attempts === 2) throw typedError("o1_code_capture_failure")
        return bridgeRun(`No action taken.\n${CM_TASK_COMPLETE_PROTOCOL}`)
      },
    }
    const request = { ...toolBody(user("Use local tools.")), stream }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    expect(attempts).toBe(2)
    expect(response.body).toContain("o1_code_capture_failure")
  })

  test("returns a typed error when the bounded replay also omits the required tool call", async () => {
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () => bridgeRun("A terminal answer with no tool call."),
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        toolBody(user("Inspect the workspace with the available local tools.")),
        { bridge },
      ),
    )

    expect(response.statusCode).toBe(502)
    expect(JSON.parse(response.body).error.type).toBe("o1_code_required_tool_not_called")
  })
})

describe("incomplete task recovery", () => {
  test.each([
    {
      name: "a completion marker immediately after a mid-text thought",
      finalText: "Finished.<think>plan</think>\nCM_TASK_COMPLETE_V1",
      request: toolBody(user("Finish this.")),
      content: "Finished.<think>plan</think>",
      turns: 1,
    },
    {
      name: "a leading thought reporting unfinished work after a read",
      finalText: "<think>The requested review remains incomplete.</think>I reviewed a.md.\nCM_TASK_COMPLETE_V1",
      request: {
        ...body(
          user("Review both a.md and b.md."),
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "read-a", type: "function", function: { name: "read", arguments: '{"filePath":"a.md"}' } },
            ],
          },
          { role: "tool", tool_call_id: "read-a", content: "Contents of a.md" },
        ),
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
        tool_choice: "auto",
      },
      content: "I reviewed both files.",
      turns: 2,
    },
  ])("keeps dev's provider turn count for $name", async ({ finalText, request, content, turns }) => {
    const response = fakeResponse()
    let calls = 0
    const bridge = {
      hasSession: () => false,
      run: async () => bridgeRun(++calls === 1 ? finalText : "I reviewed both files.\nCM_TASK_COMPLETE_V1"),
    }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    expect(response.statusCode).toBe(200)
    expect(calls).toBe(turns)
    expect(JSON.parse(response.body).choices[0].message.content).toBe(content)
  })

  test.each(
    [
      { thought: "<think>I could not complete the task.</think>Done.\nCM_TASK_COMPLETE_V1", shouldRecover: true },
      { thought: "<think>I could use a tool.\nCM_TASK_COMPLETE_V1</think>Pending.", shouldRecover: true },
      { thought: "<think>Plan.</think>Done.\nCM_TASK_COMPLETE_V1", shouldRecover: false },
    ].flatMap((scenario) => [false, true].map((stream) => ({ ...scenario, stream }))),
  )(
    "checks completion on the raw normalized final envelope (recover=$shouldRecover, stream=$stream)",
    async ({ thought, shouldRecover, stream }) => {
      const finalText = JSON.stringify({ type: "final", message: thought })
      const request = { ...toolBody(user("Handle this.")), stream }
      const response = fakeResponse()
      let calls = 0
      const bridge = {
        hasSession: () => false,
        run: async (_prompt, options) => {
          if (++calls !== 1) return bridgeRun("Done.\nCM_TASK_COMPLETE_V1")
          for (let seq = 1; seq <= finalText.length; seq++)
            options.onProgress?.({ seq, finalText: finalText.slice(0, seq) })
          return bridgeRun(finalText)
        },
      }
      expect(shouldRecoverIncompleteTask(request, bridgeRun(finalText))).toBe(shouldRecover)
      await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
      expect(calls).toBe(shouldRecover ? 2 : 1)
      expect(
        stream
          ? streamDeltas(response)
              .map((delta) => delta.content || "")
              .join("")
          : JSON.parse(response.body).choices[0].message.content,
      ).toBe("Done.")
    },
  )

  test("rejects an XML intention as a completed task", () => {
    expect(
      shouldRecoverIncompleteTask(
        toolBody(user("Inspect the workspace.")),
        bridgeRun("I’ll inspect the repository and identify the relevant code."),
      ),
    ).toBe(true)
    expect(
      shouldRecoverIncompleteTask(
        toolBody(user("Inspect the workspace.")),
        bridgeRun("Inspection complete.\nCM_TASK_COMPLETE_V1"),
      ),
    ).toBe(false)
  })

  test("rejects a forward-looking local action even when it carries the completion marker", () => {
    expect(
      shouldRecoverIncompleteTask(
        { ...toolBody(user("Inspect the workspace.")), model: "CM_GPT-5.6 Sol - High" },
        bridgeRun("I'll inspect the repository and run the tests now.\nCM_TASK_COMPLETE_V1"),
      ),
    ).toBe(true)
  })

  test("gates forward-looking marker rejection to phase-capable GPT profiles", () => {
    const response = bridgeRun("I’ll create the handoff now.\nCM_TASK_COMPLETE_V1")
    expect(
      shouldRecoverIncompleteTask(
        { ...toolBody(user("Prepare the handoff.")), model: "CM_GPT-5.6 Sol - High" },
        response,
      ),
    ).toBe(true)
    expect(shouldRecoverIncompleteTask(toolBody(user("Prepare the handoff.")), response)).toBe(false)
  })

  test("surfaces an incomplete XML call without repeating the submitted prompt", async () => {
    const response = fakeResponse()
    let calls = 0
    const bridge = {
      hasSession: () => false,
      run: async () => {
        calls += 1
        if (calls === 1) {
          return bridgeRun('<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status')
        }
        return bridgeRun(
          '<function_calls><invoke id="call-2" name="bash"><parameter name="command">git status</parameter></invoke></function_calls>',
        )
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        { ...toolBody(user("Inspect the workspace.")), model: "CM_GPT-5.6 Sol - High" },
        { bridge },
      ),
    )

    expect(calls).toBe(1)
    expect(JSON.parse(response.body).error.type).toBe("o1_code_incomplete_tool_call")
  })

  test("does not reopen handoff language or optional follow-up", () => {
    expect(
      shouldRecoverIncompleteTask(
        toolBody(user("Prepare the patch.")),
        bridgeRun("The patch is ready. I'll leave deployment to you.\nCM_TASK_COMPLETE_V1"),
      ),
    ).toBe(false)
    expect(
      shouldRecoverIncompleteTask(
        toolBody(user("Prepare the patch.")),
        bridgeRun("The patch is ready. Let me know if you'd like another review.\nCM_TASK_COMPLETE_V1"),
      ),
    ).toBe(false)
  })

  test("continues once when an XML response stops at intention", async () => {
    const calls = []
    commitThread(KEY, toolBody(user("hello")), assistant("previous"))
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async (prompt, options) => {
        calls.push({ prompt: JSON.parse(prompt), options })
        if (calls.length === 1) return bridgeRun("I’ll inspect the repository now.")
        return bridgeRun(
          '<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status --short</parameter></invoke></function_calls>',
        )
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        toolBody(user("hello"), assistant("previous"), user("Inspect the workspace.")),
        { bridge },
      ),
    )

    expect(calls).toHaveLength(2)
    expect(calls[1].prompt.resumeIncomplete).toBe(true)
    expect(calls[1].prompt.tools).toEqual([
      { name: "bash", description: "run a command", parameters: { type: "object" } },
    ])
    expect(JSON.parse(response.body).choices[0].finish_reason).toBe("tool_calls")
  })

  test("revalidates the required tool on a completion repair without requesting another repair", async () => {
    const response = fakeResponse()
    const request = toolBody(user("Use the local tools to inspect this project."), {
      role: "tool",
      tool_call_id: "a",
      content: "Findings.",
    })
    request.model = "CM_GPT6.2_Astra"
    let calls = 0
    const bridge = {
      hasSession: () => false,
      run: async () =>
        bridgeRun(++calls === 1 ? "Findings." : `I will inspect the project now.\n${CM_TASK_COMPLETE_PROTOCOL}`),
    }
    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, request, { bridge }))
    expect(calls).toBe(2)
    expect(response.statusCode).toBe(502)
    expect(JSON.parse(response.body).error.type).toBe("o1_code_required_tool_not_called")
  })

  test("returns the deliberate task-incomplete error after two XML marker omissions", async () => {
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () => bridgeRun("I’ll inspect the repository now."),
    }

    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, toolBody(user("Inspect the workspace.")), { bridge }),
    )

    expect(response.statusCode).toBe(502)
    expect(JSON.parse(response.body).error.type).toBe("o1_code_task_incomplete")
  })

  test("streams a typed error instead of completing an announcement-only assistant turn", async () => {
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () => bridgeRun("I’ll inspect the repository now."),
    }
    const requestBody = toolBody(user("Inspect the workspace."))
    requestBody.stream = true

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, requestBody, { bridge }))

    expect(response.body).toContain('"type":"o1_code_task_incomplete"')
    expect(response.body).not.toContain('"finish_reason":"stop"')
    expect(response.body).not.toContain('"delta":{"content":"The WPP agent returned')
  })
})

describe("handleChatCompletions token usage", () => {
  test("does not publish DOM-pill totals as OpenAI usage", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async () =>
        bridgeRun("done", {
          usage: {
            scope: "context",
            source: "dom-pill",
            fidelity: "confirmed",
            totalTokens: 117219,
          },
        }),
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(response.statusCode).toBe(200)
    const usage = JSON.parse(response.body).usage
    expect(usage.total_tokens).not.toBe(117219)
    expect(usage.prompt_tokens_details).toEqual({ cached_tokens: 0 })
    expect(usage.completion_tokens).toBeGreaterThan(0)
    expect(usage.prompt_tokens + usage.completion_tokens).toBe(usage.total_tokens)
  })

  test("falls back to the heuristic prompt tokens when no pill is present", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"))
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async () => bridgeRun("done"),
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    const promptTokens = JSON.parse(response.body).usage.prompt_tokens
    expect(Number.isFinite(promptTokens)).toBe(true)
    expect(promptTokens).toBeGreaterThan(0)
    expect(promptTokens).not.toBe(117219)
  })

  test("prefers exact network usage for non-streaming responses", async () => {
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () =>
        bridgeRun("done", {
          usage: {
            scope: "request",
            source: "network",
            fidelity: "exact",
            promptTokens: 120,
            completionTokens: 30,
            totalTokens: 999,
            cachedTokens: 40,
            reasoningTokens: 12,
          },
        }),
    }

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, body(user("hello")), { bridge }))

    expect(JSON.parse(response.body).usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens_details: { reasoning_tokens: 12 },
    })
  })

  test("streams finish reason, exact usage-only chunk and DONE in order", async () => {
    const response = fakeResponse()
    const requestBody = body(user("hello"))
    requestBody.stream = true
    requestBody.stream_options = { include_usage: true }
    const bridge = {
      hasSession: () => false,
      run: async () =>
        bridgeRun("done", {
          usage: {
            scope: "request",
            source: "network",
            fidelity: "exact",
            promptTokens: 120,
            completionTokens: 30,
            cachedTokens: 40,
            reasoningTokens: 12,
          },
        }),
    }

    await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, requestBody, { bridge }))

    const finish = response.body.indexOf('"finish_reason":"stop"')
    const usage = response.body.indexOf('"choices":[],"usage"')
    const done = response.body.indexOf("data: [DONE]")
    expect(finish).toBeGreaterThanOrEqual(0)
    expect(usage).toBeGreaterThan(finish)
    expect(done).toBeGreaterThan(usage)
    expect(response.body).toContain('"prompt_tokens_details":{"cached_tokens":40}')
    expect(response.body).toContain('"completion_tokens_details":{"reasoning_tokens":12}')
  })

  test("continued fallback includes only the matching session's retained context", async () => {
    const bridge = {
      hasSession: () => true,
      run: async (_prompt, options) =>
        options.continueThread
          ? bridgeRun("second")
          : bridgeRun("first", {
              usage: {
                scope: "request",
                source: "network",
                fidelity: "exact",
                promptTokens: 400,
                completionTokens: 0,
              },
            }),
    }
    const firstResponse = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        firstResponse,
        body(user("hello")),
        {
          bridge,
        },
      ),
    )
    const secondResponse = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        secondResponse,
        body(user("hello"), assistant("first"), user("more")),
        { bridge },
      ),
    )

    expect(JSON.parse(secondResponse.body).usage.prompt_tokens).toBeGreaterThanOrEqual(400)
  })

  test("fresh replay does not reuse retained context from the discarded worker", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"), {
      totalTokens: 400,
      source: "dom-pill",
      fidelity: "confirmed",
    })
    let calls = 0
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async () => {
        calls++
        if (calls === 1) throw typedError("o1_code_recorder_not_armed")
        return bridgeRun("done")
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(JSON.parse(response.body).usage.prompt_tokens).toBeLessThan(400)
  })

  for (const stream of [false, true]) {
    for (const mode of ["continue", "fresh", "replay", "measured-replay"]) {
      test(`incomplete recovery accounts for the current thread: ${mode}, stream=${stream}`, async () => {
        const prior = toolBody(user("hello"))
        commitThread(KEY, prior, assistant("previous"), {
          totalTokens: 200000,
          source: "dom-pill",
          fidelity: "confirmed",
        })
        const calls = []
        const incomplete = "The answer is ready."
        const final = "The result is verified."
        const replay = mode.endsWith("replay")
        const response = fakeResponse()
        const requestBody = {
          ...toolBody(user("hello"), assistant("previous"), user("Summarize the result.")),
          stream,
          stream_options: { include_usage: true },
        }
        const bridge = {
          // A fresh turn spawns the session's pinned tab, so it is live once a run has started.
          hasSession: () => mode !== "fresh" || calls.length > 0,
          run: async (prompt, options) => {
            calls.push({ prompt, continued: options.continueThread })
            if (replay && calls.length === 1) throw typedError("o1_code_recorder_not_armed")
            if (JSON.parse(prompt).resumeIncomplete) return bridgeRun(`${final}\nCM_TASK_COMPLETE_V1`)
            return bridgeRun(
              incomplete,
              mode === "measured-replay"
                ? {
                    // Request-scoped network total becomes the retained context anchor (not a DOM pill).
                    usage: {
                      scope: "request",
                      source: "network",
                      fidelity: "exact",
                      promptTokens: 4000,
                      completionTokens: 0,
                    },
                  }
                : {},
            )
          },
        }

        await withNoRunLogs(() =>
          handleChatCompletions({ headers: { ...IDENTITY, "x-session-affinity": "sess-A" } }, response, requestBody, {
            bridge,
          }),
        )

        expect(response.statusCode).toBe(200)
        expect(calls.map((call) => call.continued)).toEqual(replay ? [true, false, true] : [mode === "continue", true])
        const usage = stream
          ? response.body
              .split("\n")
              .filter((line) => line.startsWith("data: {"))
              .map((line) => JSON.parse(line.slice(6)))
              .find((chunk) => chunk.usage)?.usage
          : JSON.parse(response.body).usage
        const baseline =
          mode === "measured-replay"
            ? 4000
            : (mode === "continue" ? 200000 : 0) +
              estimateTokens(calls[replay ? 1 : 0].prompt) +
              estimateTokens(incomplete)
        expect(usage.prompt_tokens).toBe(baseline + estimateTokens(calls.at(-1).prompt))
        expect(usage.completion_tokens).toBe(estimateTokens(final))
        expect(usage.total_tokens).toBe(usage.prompt_tokens + usage.completion_tokens)
        expect(usage.prompt_tokens_details).toEqual({ cached_tokens: 0 })
        expect(threadContextUsage(KEY)?.totalTokens).toBe(usage.total_tokens)
      })
    }
  }

  test("failed recovery clears retained usage instead of committing its intermediate result", async () => {
    commitThread(KEY, toolBody(user("hello")), assistant("previous"), {
      totalTokens: 200000,
      source: "dom-pill",
      fidelity: "confirmed",
    })
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async () =>
        bridgeRun("The answer is ready.", {
          usage: { scope: "context", source: "dom-pill", fidelity: "confirmed", totalTokens: 210000 },
        }),
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        toolBody(user("hello"), assistant("previous"), user("Summarize the result.")),
        { bridge },
      ),
    )

    expect(response.statusCode).toBe(502)
    expect(threadContextUsage(KEY)).toBeUndefined()
  })

  test("worker replacement does not reuse retained context from the missing pinned tab", async () => {
    commitThread(KEY, body(user("hello")), assistant("previous"), {
      totalTokens: 400,
      source: "dom-pill",
      fidelity: "confirmed",
    })
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async () => bridgeRun("done"),
    }

    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
        response,
        body(user("hello"), assistant("previous"), user("more")),
        { bridge },
      ),
    )

    expect(JSON.parse(response.body).usage.prompt_tokens).toBeLessThan(400)
  })
})

describe("handleChatCompletions image inputs", () => {
  test("forwards images only from the latest user turn", async () => {
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls.push(options)
        return bridgeRun("done")
      },
    }
    const first = user([{ type: "text", text: "first" }, imagePart()])
    const latest = user([
      { type: "text", text: "latest" },
      imagePart(),
      imagePart(),
      imagePart(),
      imagePart(),
      imagePart(),
    ])

    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, body(first, assistant("previous"), latest), { bridge }),
    )

    expect(calls).toHaveLength(1)
    expect(calls[0].images).toHaveLength(5)
    expect(calls[0].images.map((image) => image.id)).toEqual(["image_1", "image_2", "image_3", "image_4", "image_5"])
  })
})

describe("handleChatCompletions session serialization", () => {
  test("calculates the second delta only after the first turn commits", async () => {
    let releaseFirst
    let markFirstStarted
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve
    })
    const firstStarted = new Promise((resolve) => {
      markFirstStarted = resolve
    })
    const calls = []
    const bridge = {
      hasSession: () => true,
      run: async (prompt, options) => {
        calls.push({ prompt, options })
        if (calls.length === 1) {
          markFirstStarted()
          await firstGate
          return bridgeRun("first answer")
        }
        return bridgeRun("second answer")
      },
    }
    const firstResponse = fakeResponse()
    const secondResponse = fakeResponse()
    const previousLogs = process.env.O1_CODE_PROXY_LOGS
    process.env.O1_CODE_PROXY_LOGS = "0"

    const first = handleChatCompletions(
      { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
      firstResponse,
      body(user("hello")),
      { bridge },
    )
    await firstStarted

    const second = handleChatCompletions(
      { headers: { ...IDENTITY, "x-session-affinity": "sess-A" } },
      secondResponse,
      body(user("hello"), assistant("first answer"), user("more")),
      { bridge },
    )
    await Promise.resolve()
    expect(calls).toHaveLength(1)

    releaseFirst()
    try {
      await Promise.all([first, second])
    } finally {
      if (previousLogs == null) delete process.env.O1_CODE_PROXY_LOGS
      else process.env.O1_CODE_PROXY_LOGS = previousLogs
    }

    expect(calls).toHaveLength(2)
    expect(calls[1].options.continueThread).toBe(true)
    expect(JSON.parse(calls[1].prompt).messages).toEqual([{ role: "user", content: "more" }])
  })
})

describe("serialized prompt cap", () => {
  test("rejects an over-cap prompt as a standard context overflow without calling WPP", async () => {
    const previous = process.env.O1_CODE_MAX_PROMPT_CHARS
    process.env.O1_CODE_MAX_PROMPT_CHARS = "100"
    const response = fakeResponse()
    const calls = []
    const bridge = {
      hasSession: () => false,
      run: async (prompt) => {
        calls.push(prompt)
        return bridgeRun("done")
      },
    }
    try {
      await withNoRunLogs(() =>
        handleChatCompletions({ headers: {} }, response, body(user("x".repeat(500))), { bridge }),
      )
    } finally {
      if (previous == null) delete process.env.O1_CODE_MAX_PROMPT_CHARS
      else process.env.O1_CODE_MAX_PROMPT_CHARS = previous
    }

    expect(calls).toHaveLength(0)
    expect(response.statusCode).toBe(413)
    expect(JSON.parse(response.body).error).toMatchObject({
      type: "o1_code_prompt_too_large",
      code: "context_length_exceeded",
    })
  })
})

function body(...messages) {
  return { model: "CM_Opus5.5-XHigh", stream: false, messages }
}

function toolBody(...messages) {
  return {
    ...body(...messages),
    tools: [
      { type: "function", function: { name: "bash", description: "run a command", parameters: { type: "object" } } },
    ],
  }
}

function user(content) {
  return { role: "user", content }
}

function assistant(content) {
  return { role: "assistant", content }
}

function imagePart() {
  return {
    type: "image_url",
    image_url: {
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    },
  }
}

function bridgeRun(content, extraResponse = {}) {
  return {
    response: {
      finalText: content,
      finalThinking: "",
      toolCallParts: {},
      source: "network",
      capture: {
        responseSourceAccepted: "network",
        lowFidelity: false,
        verdict: "network",
      },
      ...extraResponse,
    },
  }
}

describe("OpenCode 2.2.5 compaction, title, summary, and reasoning handling", () => {
  const compaction225User = [
    "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.",
    "You MUST use this format for your response (you may omit sections that aren't applicable). Do not include the <template> tags in your response.",
    "<template>\n## Objective\n- ...\n</template>",
    "- Do not mention the summary process or that context was compacted.",
    "Do not continue the task or call tools.",
  ].join("\n\n")

  const compaction225Nudge =
    "The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template."

  test("detects OpenCode 2.2.5 compaction requests even when tools are forwarded for cache reuse", async () => {
    const reqBody = {
      ...toolBody(user("Help me fix auth"), assistant("Checking auth."), user(compaction225User)),
      stream: true,
    }
    expect(isCompactionRequest(reqBody)).toBe(true)
    expect(
      isCompactionRequest({
        ...toolBody(user("Help me fix auth"), assistant("oops"), user(compaction225Nudge)),
      }),
    ).toBe(true)

    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => true,
      run: async (prompt, options) => {
        calls.push({ prompt: JSON.parse(prompt), options })
        return bridgeRun(
          "<think>Summarizing carefully.</think>\n```markdown\n<template>\n## Objective\n- Fix auth bug\n</template>\n```\nCM_TASK_COMPLETE_V1",
        )
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions({ headers: { ...IDENTITY, "x-session-affinity": "sess-compact" } }, response, reqBody, {
        bridge,
      }),
    )

    expect(response.statusCode).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0].options.sessionKey).toBe("")
    expect(calls[0].options.continueThread).toBe(false)
    expect(calls[0].prompt.purpose).toBe("compaction")
    expect(calls[0].prompt.tools).toEqual([])
    expect(calls[0].prompt.completionProtocol).toBeUndefined()

    const streamedText = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta?.content || "")
      .join("")
    expect(streamedText).toBe("## Objective\n- Fix auth bug")
  })

  test("sanitizeCompactionSummary strips thinking tags, template tags, code fences, and completion markers", () => {
    const dirty = [
      "<thinking>internal planning</thinking>",
      "```markdown",
      "<template>",
      "## Objective",
      "- Ship the fix",
      "</template>",
      "```",
      "CM_TASK_COMPLETE_V1",
    ].join("\n")
    expect(sanitizeCompactionSummary(dirty)).toBe("## Objective\n- Ship the fix")
  })

  test("intercepts OpenCode 2.2.5 title generation locally without dispatching to WPP", async () => {
    const titleReq = {
      model: "CM_Gemini-3.7-Flash_Low",
      messages: [
        {
          role: "system",
          content: "You name conversations so the user can find them later in a list of past sessions.",
        },
        {
          role: "user",
          content:
            "Here is the first message of the conversation:\n\n<message>\nFix session compaction breaking chat history\n</message>\n\nReply with only the title.",
        },
      ],
    }

    expect(isTitleGenerationRequest(titleReq)).toBe(true)
    expect(generateLocalTitle(titleReq)).toBe("Fix session compaction breaking chat history")

    const conversationTitleReq = {
      model: "CM_Gemini-3.7-Flash_Low",
      messages: [
        {
          role: "system",
          content: "You name conversations so the user can find them later in a list of past sessions.",
        },
        {
          role: "user",
          content:
            "<conversation>\nOriginal request:\nAdd Christmas hat to logo\n\nLatest assistant:\nDone!\n</conversation>\n\nReply with only the title.",
        },
      ],
    }
    expect(generateLocalTitle(conversationTitleReq)).toBe("Add Christmas hat to logo")

    let bridgeCalled = false
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions({ headers: { ...IDENTITY, "x-session-affinity": "sess-title" } }, response, titleReq, {
        bridge: {
          hasSession: () => false,
          run: async () => {
            bridgeCalled = true
            return bridgeRun("should not run")
          },
        },
      }),
    )

    expect(bridgeCalled).toBe(false)
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body).choices[0].message.content).toBe("Fix session compaction breaking chat history")
  })

  test("routes OpenCode 2.2.5 background summary turns to an unpinned worker", async () => {
    const summaryReq = {
      model: "CM_Opus5.5-XHigh",
      messages: [
        {
          role: "system",
          content: "Summarize what was done in this conversation. Write like a pull request description.",
        },
        user("What changed?"),
      ],
    }
    expect(isSummaryRequest(summaryReq)).toBe(true)
    const calls = []
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions({ headers: { ...IDENTITY, "x-session-affinity": "sess-summary" } }, response, summaryReq, {
        bridge: {
          hasSession: () => true,
          run: async (prompt, options) => {
            calls.push({ prompt: JSON.parse(prompt), options })
            return bridgeRun("Updated compaction handling.")
          },
        },
      }),
    )
    expect(response.statusCode).toBe(200)
    expect(calls[0].options.sessionKey).toBe("")
    // Summary turns use the existing `compaction` wire purpose, which the WPP contract defines.
    expect(calls[0].prompt.purpose).toBe("compaction")
    expect(calls[0].prompt.tools).toEqual([])
  })

  test("does not treat a tool-bearing chat turn that quotes the compaction prompt as compaction", () => {
    expect(isCompactionRequest(toolBody(user(`Why does this prompt break the proxy?\n\n${compaction225User}`)))).toBe(
      false,
    )
    expect(isCompactionRequest(toolBody(user(`Look at this retry text: ${compaction225Nudge}`)))).toBe(false)
    // Tool-less requests keep the original contract.
    expect(isCompactionRequest(body(user(compaction225User)))).toBe(true)
    // Core's generated prompt is still detected when tools are forwarded.
    const corePrompt = [
      "Here is the conversation so far:",
      "[User]: hi",
      "Output exactly the Markdown structure shown inside the template and keep the section order unchanged.",
      "- Do not mention the summary process or that context was compacted.",
    ].join("\n\n")
    expect(isCompactionRequest(toolBody(user(corePrompt)))).toBe(true)
  })

  test("keeps the fresh replay when only reasoning streamed before a pre-submit failure", async () => {
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls.push(options)
        if (calls.length === 1) {
          options.onProgress?.({ seq: 1, finalText: "", finalThinking: "Checking the request." })
          throw typedError("o1_code_recorder_not_armed")
        }
        return bridgeRun("Recovered answer.")
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, { ...body(user("explain")), stream: true }, { bridge }),
    )

    expect(calls).toHaveLength(2)
    const content = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta?.content || "")
      .join("")
    expect(content).toBe("Recovered answer.")
  })

  test("does not duplicate reasoning that streamed before a fresh replay", async () => {
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls.push(options)
        options.onProgress?.({ seq: 1, finalText: "", finalThinking: "Checking the request." })
        if (calls.length === 1) throw typedError("o1_code_recorder_not_armed")
        options.onProgress?.({ seq: 2, finalText: "", finalThinking: "Checking the request. Then answering." })
        return bridgeRun("Recovered answer.", { finalThinking: "Checking the request. Then answering." })
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, { ...body(user("explain")), stream: true }, { bridge }),
    )

    expect(calls).toHaveLength(2)
    const deltas = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    expect(deltas.map((d) => d.reasoning_content || "").join("")).toBe("Checking the request. Then answering.")
    expect(deltas.map((d) => d.content || "").join("")).toBe("Recovered answer.")
  })

  test("preserves divergent reasoning produced on a fresh replay after a separator", async () => {
    const calls = []
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        calls.push(options)
        if (calls.length === 1) {
          options.onProgress?.({ seq: 1, finalText: "", finalThinking: "Initial thought." })
          throw typedError("o1_code_recorder_not_armed")
        }
        options.onProgress?.({ seq: 2, finalText: "", finalThinking: "Fresh thread thought." })
        return bridgeRun("Recovered answer.", { finalThinking: "Fresh thread thought. Final step." })
      },
    }

    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, { ...body(user("explain")), stream: true }, { bridge }),
    )

    expect(calls).toHaveLength(2)
    const deltas = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    expect(deltas.map((d) => d.reasoning_content || "").join("")).toBe(
      "Initial thought.\n\nFresh thread thought. Final step.",
    )
    expect(deltas.map((d) => d.content || "").join("")).toBe("Recovered answer.")
  })

  test("extracts wire finalThinking and inline <think> tags into reasoning_content", async () => {
    expect(
      extractReasoningFromMessage({ content: "<think>Step 1: inspect</think>\nFinal answer." }, "Wire thought"),
    ).toEqual({
      content: "Final answer.",
      reasoning_content: "Wire thought\n\nStep 1: inspect",
    })

    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        { ...body(user("explain")), stream: true },
        {
          bridge: {
            hasSession: () => false,
            run: async () =>
              bridgeRun("<think>Check the config first.</think>\nHere is the explanation.", {
                finalThinking: "Evaluating request.",
              }),
          },
        },
      ),
    )

    const chunks = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    const reasoning = chunks.map((d) => d.reasoning_content || "").join("")
    const content = chunks.map((d) => d.content || "").join("")
    expect(reasoning).toBe("Evaluating request.\n\nCheck the config first.")
    expect(content).toBe("Here is the explanation.")
  })

  test("preserves indentation in live prose after a leading thought", async () => {
    const text = "<think>plan</think>\n    indented answer ending spaces."
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        { ...body(user("explain")), stream: true },
        {
          bridge: {
            hasSession: () => false,
            run: async (_prompt, options) => {
              options.onProgress?.({
                seq: 1,
                finalText: "<think>plan</think>\n    indented answer ending",
                finalThinking: "",
              })
              options.onProgress?.({ seq: 2, finalText: text, finalThinking: "" })
              return bridgeRun(text)
            },
          },
        },
      ),
    )

    const deltas = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    expect(deltas.map((d) => d.content || "").join("")).toBe("    indented answer ending spaces.")
    expect(deltas.map((d) => d.reasoning_content || "").join("")).toBe("plan")
  })

  test.each([
    { raw: "    # Heading", plain: "    # Heading" },
    { raw: "<think>plan</think>\n    # Heading", plain: "    # Heading" },
    {
      raw: "<think>plan</think>\n\n    line one\n    line two",
      plain: "    line one\n    line two",
    },
  ])("keeps indentation when $raw is too short to stream live", async ({ raw, plain }) => {
    for (const frames of [[], [raw.length], Array.from({ length: raw.length }, (_, index) => index + 1)]) {
      const stream = frames.length > 0
      const response = fakeResponse()
      const bridge = {
        hasSession: () => false,
        run: async (_prompt, options) => {
          for (const seq of frames) options.onProgress({ seq, finalText: raw.slice(0, seq) })
          if (stream) expect(streamDeltas(response).filter((delta) => delta.content)).toEqual([])
          return bridgeRun(raw)
        },
      }
      await withNoRunLogs(() =>
        handleChatCompletions({ headers: {} }, response, { ...body(user("Explain this.")), stream }, { bridge }),
      )
      expect(response.statusCode).toBe(200)
      const content = stream
        ? streamDeltas(response)
            .map((delta) => delta.content || "")
            .join("")
        : JSON.parse(response.body).choices[0].message.content
      expect(content).toBe(plain)
    }
  })

  test("keeps whitespace in whole-body SSE content, reasoning and tool arguments", () => {
    const options = { id: "test", model: "test", created: 0, finishReason: "stop" }

    for (const content of [" \t\n", "    # Heading"]) {
      const response = fakeResponse()
      writeChatCompletionBody(response, { ...options, content, reasoning_content: "\tPlan the work." })
      const deltas = streamDeltas(response)
      expect(deltas.map((delta) => delta.content).filter(Boolean)).toEqual(
        content.trim() ? ["    # ", "Heading"] : [content],
      )
      expect(deltas.map((delta) => delta.reasoning_content || "").join("")).toBe("\tPlan the work.")
    }

    const response = fakeResponse()
    const tool_calls = [{ id: "read", type: "function", function: { name: "read", arguments: ' \t{"path": "A"}\n' } }]
    writeChatCompletionBody(response, { ...options, tool_calls, finishReason: "tool_calls" })
    expect(streamedToolCalls(response)).toEqual(tool_calls)
  })

  test.each([
    { suffix: "\n" + CM_TASK_COMPLETE_PROTOCOL, display: "" },
    { suffix: "\r\n" + CM_TASK_COMPLETE_PROTOCOL + " \n\t", display: "" },
    {
      suffix: "\n" + CM_TASK_COMPLETE_PROTOCOL + " is the completion marker.",
      display: "\n" + CM_TASK_COMPLETE_PROTOCOL + " is the completion marker.",
    },
    { suffix: "\nCM_TASK", display: "\nCM_TASK" },
  ])("matches buffered and live completion-marker handling for $suffix", async ({ suffix, display }) => {
    const prose = "I will inspect the document. I will check its title."
    const raw = prose + suffix
    const request = body(user("Inspect the document."))

    for (const frames of [[], [raw.length], Array.from({ length: raw.length }, (_, index) => index + 1)]) {
      const stream = frames.length > 0
      const response = fakeResponse()
      const bridge = {
        hasSession: () => false,
        run: async (_prompt, options) => {
          for (const seq of frames) options.onProgress({ seq, finalText: raw.slice(0, seq) })
          return bridgeRun(raw)
        },
      }
      await withNoRunLogs(() => handleChatCompletions({ headers: {} }, response, { ...request, stream }, { bridge }))
      const content = stream
        ? streamDeltas(response)
            .map((delta) => delta.content || "")
            .join("")
        : JSON.parse(response.body).choices[0].message.content
      expect(content).toBe(prose + display)
    }
  })

  test("keeps <think> tags inside code fences as answer text", () => {
    const content = "Use this prompt:\n```xml\n<think>sample reasoning</think>\n```\nDone."
    expect(extractReasoningFromMessage({ content })).toEqual({ content })
  })

  test("keeps the rest of the reasoning when finalThinking starts with a newline", async () => {
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        { ...body(user("explain")), stream: true },
        {
          bridge: {
            hasSession: () => false,
            run: async (_prompt, options) => {
              options.onProgress?.({ seq: 1, finalText: "", finalThinking: "\nStep one." })
              return bridgeRun("Answer.", { finalThinking: "\nStep one. Step two." })
            },
          },
        },
      ),
    )

    const deltas = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    expect(deltas.map((d) => d.reasoning_content || "").join("")).toBe("\nStep one. Step two.")
    expect(deltas.map((d) => d.content || "").join("")).toBe("Answer.")
  })

  test("uses raw quoted tool calls when checking recovery", async () => {
    // Tags are assembled from pieces so this file never contains a literal tool-call block.
    const tag = (name, attrs = "") => "<" + name + attrs + ">"
    const close = (name) => "</" + name + ">"
    const quoted = [
      tag("function_calls"),
      tag("invoke", ' id="c1" name="bash"'),
      tag("parameter", ' name="command"') + "ls" + close("parameter"),
      close("invoke"),
      close("function_calls"),
    ].join("\n")
    const finalText = `${tag("think")}I could run\n${quoted}\nbut no tool is needed.${close("think")}\nDone.\nCM_TASK_COMPLETE_V1`
    const requestBody = { ...toolBody(user("Prepare the patch.")), tool_choice: "required" }

    expect(shouldRecoverMissingRequiredToolCall(requestBody, bridgeRun(finalText))).toBe(false)
    expect(shouldRecoverIncompleteTask(requestBody, bridgeRun(finalText))).toBe(false)

    const calls = []
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, requestBody, {
        bridge: {
          hasSession: () => false,
          run: async (prompt) => {
            calls.push(prompt)
            return bridgeRun(finalText)
          },
        },
      }),
    )

    expect(calls).toHaveLength(1)
    const message = JSON.parse(response.body).choices[0].message
    expect(message.tool_calls).toEqual(chooseAssistantResponse(finalText, {}, []).tool_calls)
  })

  test("detects OpenCode 2.2.5 repeat compaction (checkpoint update) when tools are forwarded", () => {
    const repeat = [
      "Update the existing checkpoint in the conversation above into one consolidated summary.",
      "Newer history always takes precedence over the existing checkpoint.",
      "<template>\n## Objective\n- ...\n</template>",
      "- Do not mention the summary process or that context was compacted.",
      "Do not continue the task or call tools.",
    ].join("\n\n")
    expect(isCompactionRequest(toolBody(user("Fix auth"), assistant("Checked."), user(repeat)))).toBe(true)
    expect(isCompactionRequest(toolBody(user(`Explain this prompt:\n\n${repeat}`)))).toBe(false)
  })

  test("keeps literal think tags inside tool-call arguments", async () => {
    const tag = (name, attrs = "") => "<" + name + attrs + ">"
    const close = (name) => "</" + name + ">"
    const command = "printf '%s' '<think>keep me</think>'"
    const finalText = [
      "Writing the file.",
      tag("function_calls"),
      tag("invoke", ' id="c1" name="bash"'),
      tag("parameter", ' name="command"') + command + close("parameter"),
      close("invoke"),
      close("function_calls"),
    ].join("\n")
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, toolBody(user("Write the file.")), {
        bridge: { hasSession: () => false, run: async () => bridgeRun(finalText) },
      }),
    )

    const message = JSON.parse(response.body).choices[0].message
    expect(message.tool_calls).toHaveLength(1)
    expect(JSON.parse(message.tool_calls[0].function.arguments).command).toBe(command)
  })

  test("holds partial and unclosed leading tags out of live content", async () => {
    const final = "<think>Checking the configuration now.</think>\nDone."
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        { ...body(user("explain")), stream: true },
        {
          bridge: {
            hasSession: () => false,
            run: async (_prompt, options) => {
              options.onProgress?.({ seq: 1, finalText: "<thi" })
              options.onProgress?.({ seq: 2, finalText: "<think>Checking the configuration now." })
              expect(
                streamDeltas(response)
                  .map((delta) => delta.content || "")
                  .join(""),
              ).toBe("")
              options.onProgress?.({ seq: 3, finalText: final })
              return bridgeRun(final)
            },
          },
        },
      ),
    )

    const deltas = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    expect(deltas.map((d) => d.content || "").join("")).toBe("Done.")
    expect(deltas.map((d) => d.reasoning_content || "").join("")).toBe("Checking the configuration now.")
  })

  test("incomplete-task recovery returns the recovery attempt's own reasoning", async () => {
    let calls = 0
    const response = fakeResponse()
    await withNoRunLogs(() =>
      handleChatCompletions(
        { headers: {} },
        response,
        { ...toolBody(user("Inspect the workspace.")), stream: true },
        {
          bridge: {
            hasSession: () => false,
            run: async (_prompt, options) => {
              calls++
              if (calls === 1) {
                options.onProgress?.({ seq: 1, finalText: "", finalThinking: "First plan." })
                return bridgeRun("I’ll inspect the repository now.", { finalThinking: "First plan." })
              }
              return bridgeRun("Done.\nCM_TASK_COMPLETE_V1", { finalThinking: "Second plan." })
            },
          },
        },
      ),
    )

    expect(calls).toBe(2)
    const deltas = response.body
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
    const reasoning = deltas.map((d) => d.reasoning_content || "").join("")
    expect(reasoning.endsWith("Second plan.")).toBe(true)
    expect(deltas.map((d) => d.content || "").join("")).toBe("Done.")
  })

  test("keeps think tags inside tilde fences and inline code as answer text", () => {
    const content = "Use `<think>x</think>` inline.\n~~~xml\n<think>sample</think>\n~~~\nDone."
    expect(extractReasoningFromMessage({ content })).toEqual({ content })
  })

  test("emits exactly the raw normalizer's tool calls in both response modes", async () => {
    const write =
      '{"type":"tool_call","tool":"write","args":{"filePath":"template.txt","content":"<think>example</think>"}}'
    const read = '{"type":"tool_call","tool":"read","args":{"path":"A"}}'
    const sample = '{"tool":"sample","type":"tool_call","args":{"value":"<think>X</think>"}}'
    const delegated = '{"name":"sample","value":"<think>example</think>"}'
    const invoke = (name, value) =>
      '<invoke name="' + name + '"><parameter name="value">' + value + "</parameter></invoke>"
    const first = invoke("read", "A")
    const last = invoke("sample", "start </invoke > <think>X</think> end")
    const quoted = "<think>" + invoke("preview", "EXAMPLE") + "</think>"
    const fence = "\x60".repeat(3)
    const fixtures = [
      ["argument containing a literal tag", write],
      ["reordered keys", sample],
      ["delegated call", delegated],
      ["complete array", "[" + read + "," + sample + "]"],
      ["truncated array", "[" + write],
      ["delegated object with a final type in an array", '[{"name":"publish","type":"final","filePath":"report.md"}]'],
      ["leading JSON", read + "\nI will review what I find."],
      ["trailing JSON after prose", 'I will add the "{" delimiter. ' + write],
      ["embedded JSON", "I will inspect the file.\n" + read + "\nThen I will review it."],
      ["fenced JSON", [fence + "json", write, fence].join("\n")],
      ["thought before JSON", "<think>Private plan.</think>\n" + read],
      ["thought between JSON calls", read + "\n<think>Example: " + delegated + "</think>\n" + sample],
      ["two JSON calls with different key orders", read + "\n" + sample],
      ["unclosed thought quoting typed JSON", "<think>Example: " + sample],
      ["unclosed thought quoting delegated JSON", "<think>Example: " + delegated],
      ["bare XML with a literal closing tag in an argument", last],
      ["wrapped XML after a thought", "<think>Private plan.</think>\n<function_calls>" + first + "</function_calls>"],
      ["XML example inside a thought between calls", "<function_calls>" + first + quoted + last + "</function_calls>"],
      ["unclosed thought quoting XML", "<think>Example: " + last],
      ["final envelope with inline reasoning", '{"type":"final","message":"<think>Private plan.</think>Done."}'],
      ["final envelope quoting XML in reasoning", JSON.stringify({ type: "final", message: quoted + "Done." })],
    ]
    // The normalizer generates IDs for calls without a wire ID.
    const uuid = spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001")
    try {
      await withNoRunLogs(async () => {
        const replies = fixtures.flatMap(([label, raw]) => [
          [label, raw],
          [label + " after a thought", "<think>Private plan.</think>\n" + raw],
          [label + " after an unclosed thought", "<think>Example: " + raw],
          [label + " before a thought and another call", raw + "\n<think>Private plan.</think>\n" + read],
        ])
        replies.push(
          ["raw alternate text", "I will inspect the file.", {}, [quoted]],
          [
            "raw recorder parts",
            "I will inspect the file.",
            {
              recorded: { id: "recorded", name: "sample", arguments: '{"value":"<think>X</think>"}' },
            },
          ],
        )
        for (const [label, raw, toolCallParts = {}, alternateAssistantTexts = []] of replies) {
          const expected = chooseAssistantResponse(raw, toolCallParts, alternateAssistantTexts).tool_calls ?? []
          for (const stream of [false, true]) {
            const response = fakeResponse()
            const bridge = {
              hasSession: () => false,
              run: async (_prompt, options) => {
                for (let end = 1; end <= raw.length; end++) {
                  options.onProgress?.({ seq: end, finalText: raw.slice(0, end) })
                }
                return bridgeRun(raw, { toolCallParts, alternateAssistantTexts })
              },
            }
            await handleChatCompletions(
              { headers: {} },
              response,
              { ...body(user("Handle this.")), stream },
              { bridge },
            )
            expect(response.statusCode, label).toBe(200)
            const calls = stream
              ? streamedToolCalls(response)
              : (JSON.parse(response.body).choices[0].message.tool_calls ?? [])
            expect(calls, label + " stream=" + stream).toEqual(expected)
          }
        }
      })
    } finally {
      uuid.mockRestore()
    }
  })

  test.each([
    { raw: "<think>plan</think>\n\nAnswer.", content: "Answer.", reasoning: "plan" },
    { raw: "<think>one</think>\n<thinking>two</thinking>Answer.", content: "Answer.", reasoning: "one\n\ntwo" },
    {
      raw: "  <THINKING>Plan.</THINKING>\n    The answer is Paris, the capital of France.",
      content: "    The answer is Paris, the capital of France.",
      reasoning: "Plan.",
    },
    {
      raw: '<think>Plan.</think>\nInspecting now <invoke name="read"><parameter name="path">a</parameter></invoke>',
      content: "Inspecting now",
      reasoning: "Plan.",
      tools: true,
    },
  ])("matches streamed and non-streamed display for $raw", async ({ raw, content, reasoning, tools }) => {
    const plain = fakeResponse()
    const streamed = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        for (let end = 1; end <= raw.length; end++) {
          options.onProgress?.({ seq: end, finalText: raw.slice(0, end) })
        }
        if (options.onProgress && content.length > 24) {
          const live = streamDeltas(streamed)
            .map((delta) => delta.content || "")
            .join("")
          expect(live).not.toBe("")
          expect(content).toStartWith(live)
        }
        return bridgeRun(raw)
      },
    }
    const request = tools ? toolBody(user("Handle this.")) : body(user("Handle this."))
    await withNoRunLogs(async () => {
      await handleChatCompletions({ headers: {} }, plain, request, { bridge })
      await handleChatCompletions({ headers: {} }, streamed, { ...request, stream: true }, { bridge })
    })
    const message = JSON.parse(plain.body).choices[0].message
    expect(message.content).toBe(content)
    expect(message.reasoning_content).toBe(reasoning)
    const deltas = streamDeltas(streamed)
    expect(deltas.map((delta) => delta.content || "").join("")).toBe(message.content)
    expect(deltas.map((delta) => delta.reasoning_content || "").join("")).toBe(message.reasoning_content)
  })

  test.each([
    { name: "plain prose", raw: "The answer will include a  deliberate gap between words." },
    { name: "fenced example", raw: "Here is an example of XML:\n\n§§§xml\n<think>example</think>\n§§§\n\nDone." },
    { name: "thought after prose", raw: "Hello<think>plan</think> world" },
    { name: "literal backtick", raw: "Literal backtick: §. <think>plan</think> Use §§code§§ here." },
    { name: "indented example", raw: "Here is the XML example:\n\n    <think>example</think>\n\nDone." },
    { name: "HTML div", raw: "<div>This ordinary HTML reply is long enough to stream live.</div>" },
    { name: "HTML table", raw: "<table><tr><td>This ordinary HTML reply streams live.</td></tr></table>" },
    {
      name: "JSON call with preamble",
      raw: 'Inspecting now {"type":"tool_call","tool":"read","args":{}}',
      tools: true,
    },
    { name: "XML call with preamble", raw: 'Inspecting now <invoke name="read"></invoke>', tools: true },
  ])("matches dev's content and live deltas for $name", async ({ raw, tools }) => {
    // These fixtures have no completion marker, so dev's marker cleanup only trims the end.
    const content = chooseAssistantResponse(raw, {}, []).content?.trimEnd() ?? null
    const plain = fakeResponse()
    const streamed = fakeResponse()
    const request = tools ? toolBody(user("Handle this.")) : body(user("Handle this."))
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        if (options.onProgress) {
          const gate = new StreamGate({ sentenceQuarantine: Boolean(tools) })
          const expectedLive = []
          for (let end = 1; end <= raw.length; end++) {
            const frame = raw.slice(0, end)
            const { delta } = gate.update(frame)
            if (delta) expectedLive.push(delta)
            options.onProgress({ seq: end, finalText: frame })
          }
          const live = streamDeltas(streamed)
            .map((delta) => delta.content)
            .filter(Boolean)
          expect(live).toEqual(expectedLive)
          if (raw.startsWith("<")) expect(live.length).toBeGreaterThan(0)
        }
        return bridgeRun(raw)
      },
    }
    await withNoRunLogs(async () => {
      await handleChatCompletions({ headers: {} }, plain, request, { bridge })
      await handleChatCompletions({ headers: {} }, streamed, { ...request, stream: true }, { bridge })
    })
    expect(plain.statusCode).toBe(200)
    expect(JSON.parse(plain.body).choices[0].message.content).toBe(content)
    const deltas = streamDeltas(streamed)
    expect(deltas.map((delta) => delta.content || "").join("")).toBe(content ?? "")
    expect(deltas.map((delta) => delta.reasoning_content || "").join("")).toBe("")
  })

  test.each([false, true])("extracts and deduplicates JSON final reasoning (fenced=%s)", async (fenced) => {
    const json = '{"type":"final","message":"<think>Private plan.</think>Done."}'
    const text = fenced ? ["```json", json, "```"].join("\n") : json
    const plain = fakeResponse()
    const streamed = fakeResponse()
    const request = body(user("Explain this."))
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        for (let end = 1; end <= text.length; end++) options.onProgress?.({ seq: end, finalText: text.slice(0, end) })
        return bridgeRun(text, { finalThinking: "Private plan." })
      },
    }
    await withNoRunLogs(async () => {
      await handleChatCompletions({ headers: {} }, plain, request, { bridge })
      await handleChatCompletions({ headers: {} }, streamed, { ...request, stream: true }, { bridge })
    })
    const message = JSON.parse(plain.body).choices[0].message
    expect(message.content).toBe("Done.")
    expect(message.reasoning_content).toBe("Private plan.")
    expect(
      streamDeltas(streamed)
        .map((delta) => delta.content || "")
        .join(""),
    ).toBe(message.content)
    expect(
      streamDeltas(streamed)
        .map((delta) => delta.reasoning_content || "")
        .join(""),
    ).toBe(message.reasoning_content)
  })

  test("scans nested JSON in cumulative frames within 75 ms", async () => {
    const text = '{"child":'.repeat(200) + JSON.stringify("x".repeat(12_000)) + "}".repeat(200)
    const response = fakeResponse()
    let elapsed = Infinity
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        const start = performance.now()
        for (let end = 256; end < text.length + 256; end += 256) {
          options.onProgress({ seq: end, finalText: text.slice(0, end) })
        }
        elapsed = performance.now() - start
        return bridgeRun(text)
      },
    }
    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, { ...body(user("Explain this.")), stream: true }, { bridge }),
    )
    expect(
      streamDeltas(response)
        .map((delta) => delta.content || "")
        .join(""),
    ).toBe(text)
    expect(elapsed).toBeLessThan(75)
  })

  test("handles a 128 KiB JSON write in 64-character progress frames within 150 ms", async () => {
    const content = "x".repeat(128 * 1024)
    const raw = JSON.stringify({ type: "tool_call", tool: "write", args: { filePath: "a.txt", content } })
    const response = fakeResponse()
    const bridge = {
      hasSession: () => false,
      run: async (_prompt, options) => {
        for (let end = 64; end < raw.length + 64; end += 64) {
          options.onProgress({ seq: end, finalText: raw.slice(0, end) })
        }
        return bridgeRun(raw)
      },
    }
    const start = performance.now()
    await withNoRunLogs(() =>
      handleChatCompletions({ headers: {} }, response, { ...body(user("Handle this.")), stream: true }, { bridge }),
    )
    expect(performance.now() - start).toBeLessThan(150)
    const [call] = streamedToolCalls(response)
    expect(call.function.name).toBe("write")
    expect(JSON.parse(call.function.arguments).content).toBe(content)
  })

  test.each(["start </invoke > <think>X</think> end", "start </invoke > <think>X end"])(
    "preserves the invoke parameter %s before a second call",
    async (value) => {
      const invoke = (command) => `<invoke name="bash"><parameter name="command">${command}</parameter></invoke>`
      const finalText = [invoke(value), invoke("next")].join("\n")
      const response = fakeResponse()
      const bridge = { hasSession: () => false, run: async () => bridgeRun(finalText) }
      await withNoRunLogs(() =>
        handleChatCompletions({ headers: {} }, response, toolBody(user("Run both.")), { bridge }),
      )

      const message = JSON.parse(response.body).choices[0].message
      expect(message.tool_calls.map((call) => JSON.parse(call.function.arguments).command)).toEqual([value, "next"])
    },
  )

  test.each(["", "Here is some background first. "])(
    "keeps the text after an unclosed thought with prefix %j",
    async (preamble) => {
      const recovered = "I should respond briefly.\n\nFinal answer: Paris."
      const final = `${preamble}<think>${recovered}`
      const visible = preamble ? final : recovered
      expect(extractReasoningFromMessage({ content: final })).toEqual({
        content: visible,
      })

      const response = fakeResponse()
      await withNoRunLogs(() =>
        handleChatCompletions(
          { headers: {} },
          response,
          { ...body(user("explain")), stream: true },
          {
            bridge: {
              hasSession: () => false,
              run: async (_prompt, options) => {
                for (let seq = 1; seq <= final.length; seq++) {
                  options.onProgress?.({ seq, finalText: final.slice(0, seq), finalThinking: "" })
                }
                return bridgeRun(final)
              },
            },
          },
        ),
      )

      const content = response.body
        .split("\n\n")
        .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
        .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta?.content || "")
        .join("")
      expect(content).toBe(visible)
    },
  )

  test("sanitizeCompactionSummary removes leading thoughts and keeps later tags", () => {
    const tag = (name, attrs = "") => "<" + name + attrs + ">"
    const close = (name) => "</" + name + ">"
    const calls = [
      tag("function_calls"),
      tag("invoke", ' id="c1" name="bash"'),
      tag("parameter", ' name="command"') + "ls" + close("parameter"),
      close("invoke"),
      close("function_calls"),
    ].join("\n")

    expect(sanitizeCompactionSummary(`<think>secret plan</think>\n${calls}\n## Objective\n- Ship the fix`)).toBe(
      "## Objective\n- Ship the fix",
    )
    expect(
      sanitizeCompactionSummary("<think>secret plan</think>\n## Objective\n- Ship the fix\n<think>trailing note"),
    ).toBe("## Objective\n- Ship the fix\n<think>trailing note")
    expect(sanitizeCompactionSummary("<THINKING>## Objective\n- Ship the fix\nKeep this line.")).toBe(
      "## Objective\n- Ship the fix\nKeep this line.",
    )
  })

  test("sanitizeCompactionSummary keeps literal tags and the headings between them", () => {
    const summary =
      "## Objective\nDocument the opening tag `<think>`.\n\n## Next steps\nShip the fix, then document `</think>`."
    expect(sanitizeCompactionSummary(summary)).toBe(summary)
  })
})

function captureError(kind) {
  const error = new Error(kind)
  error.statusCode = 502
  error.type = "o1_code_capture_failure"
  error.kind = kind
  error.capture = { verdict: kind }
  error.diagnostics = { capture: error.capture }
  return error
}

function typedError(type) {
  const error = new Error(type)
  error.statusCode = 502
  error.type = type
  return error
}

function fakeResponse() {
  return {
    headers: {},
    statusCode: null,
    body: "",
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode
      for (const [key, value] of Object.entries(headers)) this.setHeader(key, value)
    },
    write(chunk) {
      this.body += chunk
    },
    end(chunk = "") {
      this.body += chunk
    },
  }
}

function streamDeltas(response) {
  return response.body
    .split("\n\n")
    .filter((chunk) => chunk.startsWith("data: {"))
    .map((chunk) => JSON.parse(chunk.slice(6)).choices?.[0]?.delta || {})
}

function streamedToolCalls(response) {
  const chunks = streamDeltas(response).flatMap((delta) => delta.tool_calls ?? [])
  return chunks
    .filter((chunk) => chunk.id)
    .map(({ index, id, type, function: fn }) => ({
      id,
      type,
      function: {
        name: fn.name,
        arguments: chunks
          .filter((chunk) => chunk.index === index)
          .map((chunk) => chunk.function.arguments)
          .join(""),
      },
    }))
}

async function withNoRunLogs(fn) {
  const previous = process.env.O1_CODE_PROXY_LOGS
  process.env.O1_CODE_PROXY_LOGS = "0"
  try {
    return await fn()
  } finally {
    if (previous == null) delete process.env.O1_CODE_PROXY_LOGS
    else process.env.O1_CODE_PROXY_LOGS = previous
  }
}
