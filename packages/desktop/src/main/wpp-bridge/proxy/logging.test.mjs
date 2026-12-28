import { describe, expect, test } from "bun:test"
import { runLogRecord } from "./logging.mjs"

describe("runLogRecord", () => {
  const record = {
    id: "run-1",
    request: {
      model: "CM_Opus 5 - Extra High",
      stream: true,
      messages: [
        { role: "system", content: "private runtime instruction" },
        { role: "user", content: "private user text" },
      ],
      tools: [{ function: { name: "read" } }],
    },
    prompt: "serialized private prompt",
    o1Code: {
      prompt: "nested private prompt",
      chatContext: { textareas: [{ value: "private composer value", valuePreview: "private composer preview" }] },
      diagnostics: { domMessage: { text: "private DOM response" } },
      response: {
        finalText: "private assistant text",
        toolCallParts: { call1: { name: "read", arguments: "private tool arguments" } },
        chunks: [{ text: "private streamed chunk" }],
        events: [{ text: "private event text" }],
        unparsed: ["private unparsed payload"],
      },
    },
    response: {
      content: "private normalized response",
      tool_calls: [{ function: { name: "read", arguments: "private normalized arguments" } }],
    },
  }

  test("omits transcript payloads by default", () => {
    const out = runLogRecord(record, false)
    expect(out.request).toEqual({
      model: "CM_Opus 5 - Extra High",
      stream: true,
      messageCount: 2,
      messageRoles: ["system", "user"],
      toolCount: 1,
    })
    expect(out.prompt).toContain("omitted by default")
    expect(out.o1Code.prompt).toContain("omitted by default")
    expect(out.o1Code.response.finalText).toContain("omitted by default")
    expect(out.o1Code.response.chunks).toEqual({ omittedByDefault: true, count: 1 })
    expect(out.o1Code.response.events).toEqual({ omittedByDefault: true, count: 1 })
    expect(out.o1Code.response.unparsed).toEqual({ omittedByDefault: true, count: 1 })
    expect(out.response.content).toContain("omitted by default")
    expect(out.response.tool_calls[0].function.arguments).toContain("omitted by default")
    expect(JSON.stringify(out)).not.toContain("private runtime instruction")
    expect(JSON.stringify(out)).not.toContain("private user text")
    expect(JSON.stringify(out)).not.toContain("private assistant text")
    expect(JSON.stringify(out)).not.toContain("private tool arguments")
    expect(JSON.stringify(out)).not.toContain("private streamed chunk")
    expect(JSON.stringify(out)).not.toContain("private event text")
    expect(JSON.stringify(out)).not.toContain("private unparsed payload")
    expect(JSON.stringify(out)).not.toContain("private normalized response")
    expect(JSON.stringify(out)).not.toContain("private composer value")
    expect(JSON.stringify(out)).not.toContain("private composer preview")
    expect(JSON.stringify(out)).not.toContain("private DOM response")
  })

  test("omits model reasoning by default", () => {
    const out = runLogRecord(
      {
        ...record,
        o1Code: { ...record.o1Code, response: { ...record.o1Code.response, finalThinking: "private model reasoning" } },
        response: { ...record.response, reasoning_content: "private normalized reasoning" },
      },
      false,
    )

    expect(JSON.stringify(out)).not.toContain("private model reasoning")
    expect(JSON.stringify(out)).not.toContain("private normalized reasoning")
  })

  test.each([
    { type: undefined, statusCode: undefined, witnessedRequests: 1 },
    { type: "o1_code_task_incomplete", statusCode: 502, witnessedRequests: 0 },
    { type: "o1_code_agent_chat_timeout", statusCode: 504, witnessedRequests: null },
  ])("limits default logs to structured evidence for $type", ({ type, statusCode, witnessedRequests }) => {
    const attempts = { bridgeRuns: 2, witnessedRequests, unwitnessedRuns: 1 }
    const privateData = { reason: "private explanation", stack: "private path" }
    const metrics = { chars: 120, estimatedTokens: 40 }

    const out = runLogRecord(
      {
        ...record,
        prompt: "[omitted by default: private prompt]",
        context: { prompt: metrics },
        worker: { title: "private page" },
        o1Code: { diagnostics: privateData, response: { other: "private answer" } },
        response: { content: { chars: "private message", estimatedTokens: 1 } },
        error: type
          ? { type, statusCode, message: "private detail", diagnostics: privateData, capture: privateData }
          : undefined,
        bridgeResult: { error: "private upstream error" },
        attempts,
      },
      false,
    )

    if (type) expect(out.error).toMatchObject({ type, statusCode })
    expect(out.context.prompt).toEqual(metrics)
    expect(out.attempts).toEqual(attempts)
    expect(JSON.stringify(out)).not.toContain("private")
  })

  test("does not persist arbitrary error text disguised as a failure code", () => {
    const out = runLogRecord({ error: { type: "o1_code_private_report_text", statusCode: 502 } }, false)

    expect(out.error).toMatchObject({ type: "unknown", statusCode: 502 })
  })

  test("retains payloads only when explicitly enabled", () => {
    expect(runLogRecord(record, true)).toBe(record)
  })
})
