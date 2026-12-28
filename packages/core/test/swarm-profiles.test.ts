import { expect, test } from "bun:test"
import path from "path"
import { Effect, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { Document, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node])))
const decode = Schema.decodeUnknownSync(Info)
const example = await Bun.file(path.join(import.meta.dir, "../../../script/swarm/profiles.example.json")).json()

test("example profiles decode, inherit the model and only add deny rules", () => {
  const agents = decode(example).agents ?? {}
  expect(Object.keys(agents)).toEqual(["swarm-investigate", "swarm-implement", "swarm-verify"])
  for (const agent of Object.values(agents)) {
    expect(agent.mode).toBe("subagent")
    expect(agent.model).toBeUndefined()
    expect(agent.system).toBeUndefined()
    expect(agent.steps).toBeGreaterThan(0)
    expect(agent.permissions?.length).toBeGreaterThan(0)
    expect(agent.permissions?.every((rule) => rule.effect === "deny")).toBe(true)
  }
})

it.effect("loads role profiles with step budgets and scoped tools", () =>
  Effect.gen(function* () {
    const agents = yield* load(example)
    const investigate = yield* required(agents, "swarm-investigate")
    const implement = yield* required(agents, "swarm-implement")
    const verify = yield* required(agents, "swarm-verify")

    expect([investigate.steps, implement.steps, verify.steps]).toEqual([15, 40, 20])
    expect([investigate.model, implement.model, verify.model]).toEqual([undefined, undefined, undefined])

    expect(effect("edit", "src/deep/file.ts", investigate)).toBe("deny")
    expect(effect("shell", "bun test", investigate)).toBe("deny")
    expect(effect("read", "src/index.ts", investigate)).toBe("allow")
    expect(effect("read", ".env", investigate)).toBe("ask")
    expect(effect("websearch", "retry", investigate)).toBe("allow")

    expect(effect("edit", "src/index.ts", implement)).toBe("allow")
    expect(effect("shell", "bun test", implement)).toBe("allow")
    expect(effect("webfetch", "https://example.com", implement)).toBe("deny")

    expect(effect("edit", "src/index.ts", verify)).toBe("deny")
    expect(effect("shell", "bun test", verify)).toBe("allow")
    expect(effect("read", "src/index.ts", verify)).toBe("allow")

    for (const agent of [investigate, implement, verify]) {
      expect(effect("subagent", "general", agent)).toBe("deny")
      expect(effect("question", "*", agent)).toBe("deny")
    }
  }),
)

it.effect("keeps stricter global rules", () =>
  Effect.gen(function* () {
    const agents = yield* load(example, {
      permissions: [
        { action: "shell", resource: "*", effect: "ask" },
        { action: "edit", resource: "*", effect: "ask" },
        { action: "read", resource: "secret/**", effect: "deny" },
      ],
    })
    const implement = yield* required(agents, "swarm-implement")
    const verify = yield* required(agents, "swarm-verify")
    const investigate = yield* required(agents, "swarm-investigate")
    expect(effect("shell", "bun test", implement)).toBe("ask")
    expect(effect("edit", "src/index.ts", implement)).toBe("ask")
    expect(effect("shell", "bun test", verify)).toBe("ask")
    expect(effect("read", "secret/key.txt", investigate)).toBe("deny")
    expect(effect("read", ".env", investigate)).toBe("ask")
  }),
)

it.effect("pins an explicit model and variant for one role", () =>
  Effect.gen(function* () {
    const agents = yield* load(example, { agents: { "swarm-verify": { model: "example/chat#high" } } })
    const verify = yield* required(agents, "swarm-verify")
    expect(verify.model).toEqual(Model.Ref.parse("example/chat#high"))
    expect(verify.steps).toBe(20)
    expect(effect("edit", "src/index.ts", verify)).toBe("deny")
    expect((yield* required(agents, "swarm-implement")).model).toBeUndefined()
  }),
)

function load(...infos: unknown[]) {
  return Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer(infos.map((info) => new Document({ type: "document", info: decode(info) })))),
    )
    return agents
  })
}

function required(agents: Agent.Interface, id: string) {
  return agents.get(Agent.ID.make(id)).pipe(
    Effect.map((agent) => {
      if (!agent) throw new Error(`expected configured agent ${id}`)
      return agent
    }),
  )
}

function effect(action: string, resource: string, agent: Agent.Info) {
  return Permission.evaluate(action, resource, agent.permissions).effect
}
