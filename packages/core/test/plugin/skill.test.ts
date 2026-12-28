import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Workspace } from "@opencode/core/workspace"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Bus } from "@opencode/core/bus"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { drain } from "../lib/clock"
import { Effect, Layer, Stream } from "effect"
import { SkillPlugin } from "@opencode/core/plugin/skill"
import { Skill } from "@opencode/core/skill"
import { Flag } from "@opencode/core/flag"
import { testEffect } from "../lib/effect"
import { host } from "./host"

const it = testEffect(AppNodeBuilder.build(Skill.node))
/** The tool and skill plugins read the environment to decide what only the server's host may offer. */
const localEnvironment = Layer.succeed(
  Environment.Service,
  Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true }),
)
const sandboxEnvironment = Layer.succeed(
  Environment.Service,
  Environment.workspace(Workspace.ID.make("wrk_skill"), Environment.makeMemoryDriver()),
)
const config = (plugins: Info["plugins"] = []) =>
  Layer.succeed(
    Config.Service,
    Config.Service.of({
      entries: () => Effect.succeed([new Document({ type: "document", info: new Info({ plugins }) })]),
      changes: () => Stream.never,
    }),
  )

describe("SkillPlugin.Plugin", () => {
  it.effect("registers built-in skills", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          app: { name: "test", version: "1.2.3", channel: "beta" },
          skill: {
            list: () => Effect.die("unused skill.list"),
            transform: skill.transform,
            reload: skill.reload,
          },
        }),
      ).pipe(Effect.provide(config()), Effect.provide(Flag.testLayer()), Effect.provide(localEnvironment))
      const skills = yield* skill.list()
      const report = skills.find((item) => item.id === "report")

      expect(skills).toContainEqual(
        expect.objectContaining({
          id: "opencode",
          name: "OpenCode",
          path: "skill://opencode/SKILL.md",
          description: expect.stringContaining("any question about OpenCode itself"),
        }),
      )
      expect(skills).toContainEqual(
        expect.objectContaining({
          id: "report",
          name: "Report",
          path: "skill://report/SKILL.md",
          description: expect.stringContaining("opencode issue"),
        }),
      )
      expect(report?.content).toContain("- opencode version: 1.2.3")
      expect(report?.content).toContain("- install/channel: beta")
    }),
  )

  it.effect("reports canonical configured plugin sources with existing labels and ordering", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: {
            list: () => Effect.die("unused skill.list"),
            transform: skill.transform,
            reload: skill.reload,
          },
        }),
      )
      const report = (yield* skill.list()).find((item) => item.id === "report")
      expect(report?.content).toContain("- Active plugins: -disabled, local.ts, package-plugin, package-plugin")
    }).pipe(
      Effect.provide(
        config(["package-plugin", "-disabled", "local.ts", { package: "package-plugin", options: { enabled: true } }]),
      ),
      Effect.provide(Flag.testLayer()),
      Effect.provide(localEnvironment),
    ),
  )

  it.effect("leaves opencode:// fetch out of the opencode skill in a confined workspace environment", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "local" } })),
        Effect.provide(sandboxEnvironment),
      )
      const opencode = (yield* skill.list()).find((item) => item.id === "opencode")
      expect(opencode?.content).toBe(SkillPlugin.OpencodeContent)
      expect(opencode?.content).not.toContain("opencode://")
    }),
  )

  it.effect("advertises opencode:// fetch in the opencode skill on the server's own environment", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "local" } })),
        Effect.provide(localEnvironment),
      )
      const opencode = (yield* skill.list()).find((item) => item.id === "opencode")
      expect(opencode?.content).toContain("opencode://")
    }),
  )

  const document = (swarm: boolean) =>
    new Document({ type: "document", info: new Info({ experimental: new ConfigExperimental.Info({ swarm }) }) })
  const liveConfig = Config.testLayer([document(false)])
  const live = testEffect(
    AppNodeBuilder.build(LayerNode.group([Skill.node, Flag.node, Bus.node]), [Config.node.replace(liveConfig)]).pipe(
      Layer.provideMerge(liveConfig),
      Layer.provide(Layer.succeed(Flag.Overrides, undefined)),
    ),
  )

  live.effect("adds and removes the swarm skill while the plugin stays active", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      const bus = yield* Bus.Service
      const settings = yield* Config.Test
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(Effect.provide(localEnvironment))
      expect((yield* skill.list()).some((item) => item.id === "swarm")).toBe(false)
      for (const enabled of [true, false]) {
        yield* settings.setEntries([document(enabled)])
        yield* bus.publish(Event.Updated, {})
        yield* drain
        expect((yield* skill.list()).some((item) => item.id === "swarm")).toBe(enabled)
      }
    }),
  )

  it.effect("registers the swarm skill when the swarm flag is enabled", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "latest" }, overrides: "swarm" })),
        Effect.provide(localEnvironment),
      )
      const swarm = (yield* skill.list()).find((item) => item.id === "swarm")
      expect(swarm).toEqual(
        expect.objectContaining({
          name: "Swarm",
          path: "skill://swarm/SKILL.md",
          description: expect.stringContaining("explicitly asks to delegate"),
          content: SkillPlugin.SwarmContent,
        }),
      )
    }),
  )

  it.effect("leaves the swarm skill out when the swarm flag is turned off", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "dev" }, overrides: "-swarm" })),
        Effect.provide(localEnvironment),
      )
      const skills = yield* skill.list()
      expect(skills.find((item) => item.id === "report")).toBeDefined()
      expect(skills.find((item) => item.id === "swarm")).toBeUndefined()
    }),
  )

  it.effect("leaves the swarm skill out of releases by default", () =>
    Effect.gen(function* () {
      const skill = yield* Skill.Service
      yield* SkillPlugin.Plugin.effect(
        host({
          skill: { list: () => Effect.die("unused skill.list"), transform: skill.transform, reload: skill.reload },
        }),
      ).pipe(
        Effect.provide(config()),
        Effect.provide(Flag.testLayer([], { app: { channel: "latest" } })),
        Effect.provide(localEnvironment),
      )
      expect((yield* skill.list()).find((item) => item.id === "swarm")).toBeUndefined()
    }),
  )
})
