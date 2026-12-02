import path from "path"
import fs from "node:fs/promises"
import os from "node:os"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Config } from "@opencode-ai/core/config"
import { ConfigSkillPlugin } from "@opencode-ai/core/config/plugin/skill"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SkillV2 } from "@opencode-ai/core/skill"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { host } from "../plugin/host"

const it = testEffect(Layer.empty)
const decode = Schema.decodeUnknownSync(Config.Info)

describe("ConfigSkillPlugin.Plugin", () => {
  it.effect("registers configured skill directories and URLs", () =>
    Effect.gen(function* () {
      const directory = AbsolutePath.make("/repo/packages/app")
      const sources: SkillV2.Source[] = []
      const transform = Effect.fnUntraced(function* (update: (draft: SkillV2.Draft) => void | Effect.Effect<void>) {
        const result = update({
          source: (source) => {
            sources.push(source)
          },
          list: () => sources,
        })
        if (Effect.isEffect(result)) yield* result
        const dispose = Effect.sync(() => {
          sources.length = 0
        })
        yield* Effect.addFinalizer(() => dispose)
        return { dispose }
      })

      yield* ConfigSkillPlugin.Plugin.effect(
        host({
          skill: { transform, reload: () => Effect.void },
        }),
      ).pipe(
        Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home: "/home/test" })),
        Effect.provideService(Location.Service, Location.Service.of(location({ directory }))),
        Effect.provideService(
          Config.Service,
          Config.Service.of({
            entries: () =>
              Effect.succeed([
                new Config.Directory({ type: "directory", path: AbsolutePath.make("/repo/.opencode") }),
                new Config.Document({
                  type: "document",
                  info: decode({
                    skills: ["./skills", "~/shared-skills", "/opt/skills", "https://example.test/skills/"],
                  }),
                }),
              ]),
          }),
        ),
      )

      expect(sources).toEqual([
        SkillV2.DirectorySource.make({
          type: "directory",
          path: AbsolutePath.make(path.join("/repo/.opencode", "skill")),
        }),
        SkillV2.DirectorySource.make({
          type: "directory",
          path: AbsolutePath.make(path.join("/repo/.opencode", "skills")),
        }),
        SkillV2.DirectorySource.make({ type: "directory", path: AbsolutePath.make(path.join(directory, "skills")) }),
        SkillV2.DirectorySource.make({
          type: "directory",
          path: AbsolutePath.make(path.join("/home/test", "shared-skills")),
        }),
        SkillV2.DirectorySource.make({ type: "directory", path: AbsolutePath.make("/opt/skills") }),
        SkillV2.UrlSource.make({ type: "url", url: "https://example.test/skills/" }),
      ])
    }),
  )

  it.effect(
    "registers CM_BUNDLED_SKILLS_DIR SKILL.md entries first, skips top-level NOTICE.md, and lets user sources override",
    () =>
      Effect.gen(function* () {
        const bundled = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "cm-core-bundled-")))
        const skillFile = path.join(bundled, "alpha", "SKILL.md")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(skillFile), { recursive: true })
          await fs.writeFile(skillFile, "---\nname: alpha\ndescription: Bundled alpha\n---\n# Alpha\n")
          await fs.writeFile(path.join(bundled, "NOTICE.md"), "# Bundled skills: attribution\n")
        })
        const previous = process.env.CM_BUNDLED_SKILLS_DIR
        process.env.CM_BUNDLED_SKILLS_DIR = bundled
        try {
          const directory = AbsolutePath.make("/repo/packages/app")
          const sources: SkillV2.Source[] = []
          const transform = Effect.fnUntraced(function* (update: (draft: SkillV2.Draft) => void | Effect.Effect<void>) {
            const result = update({
              source: (source) => {
                sources.push(source)
              },
              list: () => sources,
            })
            if (Effect.isEffect(result)) yield* result
            return { dispose: Effect.void }
          })

          yield* ConfigSkillPlugin.Plugin.effect(
            host({
              skill: { transform, reload: () => Effect.void },
            }),
          ).pipe(
            Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home: "/home/test" })),
            Effect.provideService(Location.Service, Location.Service.of(location({ directory }))),
            Effect.provideService(
              Config.Service,
              Config.Service.of({
                entries: () =>
                  Effect.succeed([
                    new Config.Directory({ type: "directory", path: AbsolutePath.make("/repo/.opencode") }),
                    new Config.Document({
                      type: "document",
                      info: decode({ skills: ["/opt/user-skills"] }),
                    }),
                  ]),
              }),
            ),
          )

          expect(sources[0]).toEqual(
            SkillV2.EmbeddedSource.make({
              type: "embedded",
              skill: SkillV2.Info.make({
                name: "alpha",
                description: "Bundled alpha",
                location: AbsolutePath.make(skillFile),
                content: "# Alpha\n",
              }),
            }),
          )
          expect(sources.slice(1)).toEqual([
            SkillV2.DirectorySource.make({
              type: "directory",
              path: AbsolutePath.make(path.join("/repo/.opencode", "skill")),
            }),
            SkillV2.DirectorySource.make({
              type: "directory",
              path: AbsolutePath.make(path.join("/repo/.opencode", "skills")),
            }),
            SkillV2.DirectorySource.make({ type: "directory", path: AbsolutePath.make("/opt/user-skills") }),
          ])
        } finally {
          if (previous === undefined) delete process.env.CM_BUNDLED_SKILLS_DIR
          else process.env.CM_BUNDLED_SKILLS_DIR = previous
          yield* Effect.promise(() => fs.rm(bundled, { recursive: true, force: true }))
        }
      }),
  )
})
