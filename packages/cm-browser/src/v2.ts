import type { Plugin } from "@opencode/plugin/promise/plugin"
import { z } from "zod"

const aliases = {
  browser_create_tab: "browser_tabs_open",
  browser_select_tab: "browser_tabs_focus",
  browser_close_tab: "browser_tabs_close",
  browser_press_key: "browser_press",
  browser_wait_for_element: "browser_wait",
  browser_wait_for_navigation: "browser_wait",
  browser_select_option: "browser_select",
} as const

export default {
  id: "cm-browser",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      for (const [name, target] of Object.entries(aliases)) {
        const tool = editor.get(target)
        if (!tool) continue
        editor.add({
          ...tool,
          name,
          options: { ...tool.options, namespace: undefined, codemode: false },
        })
      }
      const list = editor.get("browser_tabs_list")
      const snapshot = editor.get("browser_snapshot")
      if (!list || !snapshot) return
      editor.add({
        name: "browser_read_state",
        description:
          "List this session's available browser tabs, or read the current page in an explicit tab. Use the returned refs and tab ID with OpenCode's browser tools.",
        input: z.object({ tabID: z.string().min(1).optional(), frameID: z.string().min(1).optional() }).strict(),
        options: { permission: "browser", codemode: false },
        async execute(input, context) {
          if (input.tabID) {
            return snapshot.execute({ tabID: input.tabID, frameID: input.frameID }, context)
          }
          if (input.frameID) throw new Error("A tab ID is required when reading a frame")
          return list.execute({}, context)
        },
      })
    })
  },
} satisfies Plugin
