import type { Part as PartType } from "@opencode-ai/sdk/v2"

const HIDDEN_THOUGHT_TOOLS = new Set(["todowrite", "todoread"])

export function thoughtPreviewText(text: string): string {
  const normalized = String(text || "").replace(/\r\n?/g, "\n").trim()
  if (!normalized) return ""

  // Prefer an explicit heading or leading bold topic line if present.
  const heading = normalized.match(/^#{1,6}\s+(.+)$/m)
  if (heading?.[1]) {
    return cleanThoughtPreview(heading[1])
  }
  const bold = normalized.match(/^\*\*(.+?)\*\*/m)
  if (bold?.[1]) {
    return cleanThoughtPreview(bold[1])
  }

  const firstLine = normalized
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("```"))
  return cleanThoughtPreview(firstLine ?? "")
}

function cleanThoughtPreview(value: string): string {
  const cleaned = value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~>#]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (cleaned.length <= 90) return cleaned
  return `${cleaned.slice(0, 87).trimEnd()}…`
}

// Identifies intermediate assistant commentary TextParts (narration emitted before a tool call or
// an earlier step in a multi-step turn) so they collapse into a closed-by-default Thought process
// accordion while keeping the final assistant response clean and unobstructed.
export function collectIntermediateAssistantTextPartIDs(
  steps: ReadonlyArray<{ messageID: string; parts: ReadonlyArray<PartType> }>,
): Set<string> {
  const intermediate = new Set<string>()
  const visibleEntries: Array<{ stepIndex: number; kind: "text" | "tool"; partID: string }> = []

  steps.forEach((step, stepIndex) => {
    for (const part of step.parts) {
      if (part.type === "text" && part.text?.trim()) {
        visibleEntries.push({ stepIndex, kind: "text", partID: part.id })
        continue
      }
      if (part.type === "tool" && !HIDDEN_THOUGHT_TOOLS.has(part.tool)) {
        if (part.tool === "question" && (part.state.status === "pending" || part.state.status === "running")) continue
        visibleEntries.push({ stepIndex, kind: "tool", partID: part.id })
      }
    }
  })

  for (let i = 0; i < visibleEntries.length; i++) {
    const entry = visibleEntries[i]!
    if (entry.kind !== "text") continue
    let followedByToolOrLaterStep = false
    for (let j = i + 1; j < visibleEntries.length; j++) {
      const next = visibleEntries[j]!
      if (next.kind === "tool" || next.stepIndex > entry.stepIndex) {
        followedByToolOrLaterStep = true
        break
      }
    }
    if (followedByToolOrLaterStep) {
      intermediate.add(entry.partID)
    }
  }

  return intermediate
}
