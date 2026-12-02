import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk/v2"
import { collectIntermediateAssistantTextPartIDs, thoughtPreviewText } from "./thought-process"

const textPart = (id: string, text: string) => ({ id, type: "text", text }) as unknown as Part
const toolPart = (id: string, tool: string, status = "completed") =>
  ({ id, type: "tool", tool, state: { status, input: {} } }) as unknown as Part

describe("thoughtPreviewText", () => {
  test("prefers markdown headings and bold topic lines", () => {
    expect(thoughtPreviewText("## Checking compaction anchors\nMore details")).toBe("Checking compaction anchors")
    expect(thoughtPreviewText("**Inspecting proxy routing**\nLet me read the file")).toBe("Inspecting proxy routing")
  })

  test("falls back to first non-empty line and truncates cleanly", () => {
    expect(thoughtPreviewText("\nLet me check `openaiCompat.mjs` first.\nSecond line")).toBe(
      "Let me check openaiCompat.mjs first.",
    )
    const long = "a".repeat(120)
    expect(thoughtPreviewText(long).length).toBeLessThanOrEqual(90)
    expect(thoughtPreviewText(long).endsWith("…")).toBe(true)
  })
})

describe("collectIntermediateAssistantTextPartIDs", () => {
  test("collapses intermediate pre-tool commentary while keeping the final response open", () => {
    const result = collectIntermediateAssistantTextPartIDs([
      {
        messageID: "m1",
        parts: [textPart("t1", "Let me read the file first."), toolPart("tool1", "read")],
      },
      {
        messageID: "m2",
        parts: [textPart("t2", "Now let me patch it."), toolPart("tool2", "edit")],
      },
      {
        messageID: "m3",
        parts: [textPart("t3", "All done! Here is the summary of changes.")],
      },
    ])

    expect(result.has("t1")).toBe(true)
    expect(result.has("t2")).toBe(true)
    expect(result.has("t3")).toBe(false)
  })

  test("never collapses a plain single-step response or trailing text with only hidden tools", () => {
    const single = collectIntermediateAssistantTextPartIDs([
      {
        messageID: "m1",
        parts: [textPart("t1", "First paragraph."), textPart("t2", "Second paragraph.")],
      },
    ])
    expect(single.size).toBe(0)

    const withTodo = collectIntermediateAssistantTextPartIDs([
      {
        messageID: "m1",
        parts: [textPart("t1", "Here is my response."), toolPart("todo1", "todowrite")],
      },
    ])
    expect(withTodo.size).toBe(0)
  })
})

describe("Part collapsedThought wiring", () => {
  test("Part forwards collapsedThought to Dynamic so TextPartDisplay renders ThoughtAccordion", async () => {
    const source = await Bun.file(new URL("./message-part.tsx", import.meta.url)).text()
    const match = source.match(/export function Part\(props: MessagePartProps\)[\s\S]*?<Dynamic([\s\S]*?)\/>/)
    expect(match).not.toBeNull()
    expect(match![1]).toContain("collapsedThought={props.collapsedThought}")
  })
})
