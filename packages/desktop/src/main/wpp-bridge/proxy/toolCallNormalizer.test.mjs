import { describe, expect, test } from "bun:test"
import { chooseAssistantResponse, normalizeAssistantMessage } from "./toolCallNormalizer.mjs"

describe("chooseAssistantResponse", () => {
  test("accepts a parsed tool call from an alternate assistant message", () => {
    const response = chooseAssistantResponse("I'll inspect the worktree.", {}, [
      '<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status</parameter></invoke></function_calls>',
    ])

    expect(response.finish_reason).toBe("tool_calls")
    expect(response.tool_calls).toHaveLength(1)
    expect(response.tool_calls[0].function).toEqual({
      name: "bash",
      arguments: '{"command":"git status"}',
    })
  })

  test("does not replace primary prose with an alternate refusal", () => {
    expect(
      chooseAssistantResponse("I'll inspect the worktree.", {}, ["I'm not able to share internal system information."]),
    ).toEqual({
      content: "I'll inspect the worktree.",
      tool_calls: undefined,
      finish_reason: "stop",
    })
  })

  test("raises a retryable failure for an unterminated XML tool call", () => {
    expect(() =>
      normalizeAssistantMessage(
        'I’ll inspect it now.\n<function_calls><invoke id="call-1" name="bash"><parameter name="command">git status',
      ),
    ).toThrow(expect.objectContaining({ type: "o1_code_incomplete_tool_call" }))
  })
})

describe("browser site-tool arguments", () => {
  test("preserves JSON text for the browser tool while retaining object coercion for other tools", () => {
    const json = '{"headline":"Fresh start","nested":{"enabled":true}}'
    const xml = (name) =>
      `<function_calls><invoke name="${name}"><parameter name="arguments">${json}</parameter></invoke></function_calls>`
    const browser = normalizeAssistantMessage(xml("browser_execute_site_tool"))
    const args = JSON.parse(browser.tool_calls[0].function.arguments)
    expect(args.arguments).toBe(json)
    expect(JSON.parse(args.arguments)).toEqual({ headline: "Fresh start", nested: { enabled: true } })
    const other = normalizeAssistantMessage(xml("other_tool"))
    expect(JSON.parse(other.tool_calls[0].function.arguments).arguments).toEqual(JSON.parse(json))
  })
})

describe("JSON tool-call batches", () => {
  test("keeps both typed calls in a truncated array", () => {
    const response = normalizeAssistantMessage(
      '[{"type":"tool_call","tool":"read","args":{"path":"A"}},{"type":"tool_call","tool":"write","args":{"path":"B","content":"test"}}',
    )
    expect(response.tool_calls.map((call) => call.function)).toEqual([
      { name: "read", arguments: '{"path":"A"}' },
      { name: "write", arguments: '{"path":"B","content":"test"}' },
    ])
  })

  test("only groups comma-separated trailing calls inside an unclosed array", () => {
    const write = '{"type":"tool_call","tool":"write","args":{"filePath":"A","content":"test"}}'
    const read = '{"type":"tool_call","tool":"read","args":{"filePath":"B"}}'
    const cases = [
      { raw: write + ", " + read, names: ["read"] },
      { raw: write + "\n" + read, names: ["write", "read"] },
      { raw: "I will use these calls:\n[ \n" + write + ", " + read, names: ["write", "read"] },
    ]

    for (const { raw, names } of cases) {
      expect(normalizeAssistantMessage(raw).tool_calls.map((call) => call.function.name)).toEqual(names)
    }
  })

  test("keeps every delegated call in a trailing array", () => {
    const response = normalizeAssistantMessage(
      '[{"name":"read","filePath":"A"},{"name":"write","filePath":"B","content":"test"}]',
    )
    expect(response.tool_calls.map((call) => call.function)).toEqual([
      { name: "read", arguments: '{"filePath":"A"}' },
      { name: "write", arguments: '{"filePath":"B","content":"test"}' },
    ])
  })

  test.each([
    '[{"name":"Explore","prompt":"Find the tests","description":"Locate tests"}]',
    '{"name":"Explore","prompt":"Find the tests","description":"Locate tests"}',
    'I will delegate. {"name":"Explore","prompt":"Find the tests","description":"Locate tests"} Then I will review.',
  ])("maps a delegated subagent to task in %s", (raw) => {
    const response = normalizeAssistantMessage(raw)
    expect(response.tool_calls.map((call) => call.function)).toEqual([
      { name: "task", arguments: '{"subagent_type":"explore","prompt":"Find the tests","description":"Locate tests"}' },
    ])
  })

  test.each([
    '[{"name":"read","filePath":"A"},{"name":"write","filePath":"B"}] then more prose',
    '[null,{"name":"read","filePath":"A"},{"name":"write","filePath":"B"}]',
  ])("keeps the single delegated-call fallback for %s", (raw) => {
    const response = normalizeAssistantMessage(raw)
    expect(response.tool_calls.map((call) => call.function)).toEqual([{ name: "write", arguments: '{"filePath":"B"}' }])
  })
})

describe("Windows paths in JSON tool arguments", () => {
  test("repairs a Windows path with mixed escaping when plain JSON parsing fails", () => {
    const response = normalizeAssistantMessage(
      String.raw`{"type":"tool_call","tool":"read","args":{"path":"C:\\work\src\main.js"}}`,
    )
    expect(response.tool_calls?.map((call) => call.function.name)).toEqual(["read"])
    expect(JSON.parse(response.tool_calls[0].function.arguments)).toEqual({ path: "C:\\work\\src\\main.js" })
  })

  test("preserves the newline next to an escaped Windows path", () => {
    const response = normalizeAssistantMessage(
      String.raw`{"type":"tool_call","tool":"write","args":{"filePath":"a.txt","content":"C:\\work\nDone."}}`,
    )
    expect(JSON.parse(response.tool_calls[0].function.arguments)).toEqual({
      filePath: "a.txt",
      content: "C:\\work\nDone.",
    })
  })

  test("preserves newlines after words ending in a colon", () => {
    const cases = [
      { filePath: "a.txt", content: "Path:\nC:\\work\nDone." },
      { filePath: "a.md", content: "Steps:\n1. one\n2. two" },
      { filePath: "C:\\work\\a.md", content: "Steps:\n1. one\n2. two" },
    ]

    for (const args of cases) {
      const response = normalizeAssistantMessage(JSON.stringify({ type: "tool_call", tool: "write", args }))
      expect(JSON.parse(response.tool_calls[0].function.arguments)).toEqual(args)
    }
  })

  test("repairs a raw Windows path with single backslashes", () => {
    const response = normalizeAssistantMessage(
      String.raw`{"type":"tool_call","tool":"read","args":{"path":"C:\temp\new.txt"}}`,
    )
    expect(JSON.parse(response.tool_calls[0].function.arguments)).toEqual({ path: "C:\\temp\\new.txt" })
  })
})

describe("inline tool-call examples", () => {
  const invoke = '<invoke name="read"><parameter name="filePath">a.md</parameter></invoke>'
  const typed = '{"type":"tool_call","tool":"read","args":{"path":"a"}}'
  const delegated = '{"name":"read","filePath":"a.md"}'

  test.each([
    "To read a file, write `" + invoke + "` in your reply.",
    "Example: ``<function_calls>" + invoke + "</function_calls>``.",
    "Example: `" + typed + "`.",
    "Example: ``[" + delegated + "]``.",
  ])("keeps the complete example in prose: %s", (raw) => {
    expect(normalizeAssistantMessage(raw)).toEqual({ content: raw, finish_reason: "stop", tool_calls: undefined })
  })

  test.each([
    "`" + invoke + "`",
    "`" + typed + "`",
    "Example: `prefix " + invoke + "`.",
    "Example: `" + invoke + "\n`.",
    "Example: `" + typed + "``.",
  ])("preserves existing parsing outside the example rule: %s", (raw) => {
    expect(normalizeAssistantMessage(raw).tool_calls.map((call) => call.function.name)).toEqual(["read"])
  })

  test("does not hide a real call when a stray backtick pairs inside an argument", () => {
    const raw = 'I\'ll fix the ` character. <invoke name="write"><parameter name="content">a`b</parameter></invoke>'
    expect(normalizeAssistantMessage(raw).tool_calls.map((call) => call.function)).toEqual([
      { name: "write", arguments: JSON.stringify({ content: "a`b" }) },
    ])
  })

  test("preserves backticked JSON inside a real call's argument", () => {
    const content = "`" + typed + "`"
    const raw = '<invoke name="write"><parameter name="content">' + content + "</parameter></invoke>"
    expect(normalizeAssistantMessage(raw).tool_calls.map((call) => call.function)).toEqual([
      { name: "write", arguments: JSON.stringify({ content }) },
    ])
  })

  test("preserves backticked XML inside a real JSON argument", () => {
    const content = "`<invoke name='read'></invoke>`"
    const raw = JSON.stringify({ type: "tool_call", tool: "write", args: { content } })
    expect(normalizeAssistantMessage(raw).tool_calls.map((call) => call.function)).toEqual([
      { name: "write", arguments: JSON.stringify({ content }) },
    ])
  })

  test("ignores a complete inline example after a real call", () => {
    const raw = invoke + ' Example: `<invoke name="sample"></invoke>`.'
    expect(normalizeAssistantMessage(raw).tool_calls.map((call) => call.function.name)).toEqual(["read"])
  })

  test("keeps an example in the prose before a real XML call", () => {
    const preamble = "Example: `" + invoke + "`. I will write the result."
    const response = normalizeAssistantMessage(preamble + '\n<invoke name="write"></invoke>')
    expect(response.content).toBe(preamble)
    expect(response.tool_calls.map((call) => call.function.name)).toEqual(["write"])
  })
})
