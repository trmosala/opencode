import type { ListView, NavigationKey, Row, Section } from "./model"
import { sessionWorkflowState, type SessionWorkflow } from "@/context/session-workflow"

const shelves = ["inbox", "working", "snoozed", "settled"] as const

export function cmWorkflowView(
  view: ListView,
  workflow: Record<NavigationKey, SessionWorkflow>,
  collapsed: Record<string, boolean>,
  expanded: Record<string, number>,
  now: number,
): ListView {
  const fixed = view.sections.filter((section) => section.kind === "pinned" || section.kind === "drafts")
  const archived = view.sections.filter((section) => section.kind === "archived")
  const chatRows = view.sections
    .filter((section) => section.kind === "main" || section.kind === "group")
    .flatMap((section) => section.rows)
  const rowsByShelf = Map.groupBy(chatRows, (row) => {
    if (row.kind === "draft") return "inbox"
    return sessionWorkflowState(workflow[row.key], now, {
      working: row.status === "working",
      attention: !!row.request || row.status === "question" || row.status === "approval" || row.status === "failed",
      prompt: Math.max(row.session.lastPrompt ?? 0, row.session.runSince ?? 0),
    })
  })
  const workflowSections = shelves.flatMap((shelf): Section[] => {
    const rows = rowsByShelf.get(shelf) ?? []
    if (!rows.length) return []
    const id = `cm-workflow-${shelf}`
    const limit = 10 + (expanded[id] ?? 0)
    const visible: Row[] = collapsed[id]
      ? rows.filter((row) => row.selected)
      : rows.filter((row, index) => index < limit || row.selected)
    return [
      {
        id,
        kind: shelf === "inbox" ? "main" : "working",
        heading: { type: "cm-workflow", shelf },
        collapsible: true,
        collapsed: !!collapsed[id],
        rows: visible,
        total: rows.length,
        more: collapsed[id] ? 0 : rows.length - visible.length,
        hiddenMark: undefined,
      },
    ]
  })
  const sections = [
    ...fixed,
    ...workflowSections.filter((section) => section.kind === "main"),
    ...archived,
    ...workflowSections.filter((section) => section.kind === "working"),
  ]
  return { ...view, sections, order: sections.flatMap((section) => section.rows.map((row) => row.key)) }
}
