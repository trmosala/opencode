export * as ConfigSkillPlugin from "./skill"

import { existsSync, statSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { define } from "../../plugin/internal"
import path from "path"
import { Effect, Schema } from "effect"
import { Config } from "../../config"
import { ConfigMarkdown } from "../markdown"
import { AbsolutePath } from "../../schema"
import { SkillV2 } from "../../skill"
import { Global } from "../../global"
import { Location } from "../../location"

const BundledFrontmatter = Schema.Struct({
  name: Schema.String,
  description: Schema.String.pipe(Schema.optional),
  slash: Schema.Boolean.pipe(Schema.optional),
})
const decodeBundledFrontmatter = Schema.decodeUnknownOption(BundledFrontmatter)

async function scanBundledSkillFiles(root: string): Promise<string[]> {
  const results: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const candidate = path.join(root, entry.name, "SKILL.md")
    if (existsSync(candidate)) results.push(candidate)
  }
  return results.toSorted()
}

function bundledSkillsDirectory() {
  const dir = process.env.CM_BUNDLED_SKILLS_DIR
  if (!dir) return
  const resolved = path.resolve(dir)
  if (!existsSync(resolved)) return
  try {
    if (!statSync(resolved).isDirectory()) return
  } catch {
    return
  }
  return resolved
}

export const Plugin = define({
  id: "config-skill",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    yield* ctx.skill.transform(
      Effect.fn(function* (draft) {
        const bundled = bundledSkillsDirectory()
        if (bundled) {
          // Register only <skill>/SKILL.md entries from bundled skills (never top-level NOTICE.md)
          // and register them first so every user/project/config skill source overrides them.
          const files = yield* Effect.promise(() => scanBundledSkillFiles(bundled))
          for (const filepath of files) {
            const content = yield* Effect.promise(() => readFile(filepath, "utf8").catch(() => undefined))
            if (!content) continue
            const markdown = ConfigMarkdown.parseOption(content)
            if (!markdown) continue
            const frontmatter = decodeBundledFrontmatter(markdown.data).valueOrUndefined
            if (!frontmatter) continue
            draft.source(
              SkillV2.EmbeddedSource.make({
                type: "embedded",
                skill: SkillV2.Info.make({
                  name: frontmatter.name,
                  description: frontmatter.description,
                  slash: frontmatter.slash,
                  location: AbsolutePath.make(filepath),
                  content: markdown.content,
                }),
              }),
            )
          }
        }
        const entries = yield* config.entries()
        const directories = entries.flatMap((entry) => (entry.type === "directory" ? [entry.path] : []))
        const items = entries.flatMap((entry) => (entry.type === "document" ? (entry.info.skills ?? []) : []))
        for (const directory of directories) {
          draft.source(
            SkillV2.DirectorySource.make({ type: "directory", path: AbsolutePath.make(path.join(directory, "skill")) }),
          )
          draft.source(
            SkillV2.DirectorySource.make({
              type: "directory",
              path: AbsolutePath.make(path.join(directory, "skills")),
            }),
          )
        }
        for (const item of items) {
          if (URL.canParse(item) && /^(https?:)$/.test(new URL(item).protocol)) {
            draft.source(SkillV2.UrlSource.make({ type: "url", url: item }))
            continue
          }
          const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
          draft.source(
            SkillV2.DirectorySource.make({
              type: "directory",
              path: AbsolutePath.make(path.isAbsolute(expanded) ? expanded : path.join(location.directory, expanded)),
            }),
          )
        }
      }),
    )
  }),
})
