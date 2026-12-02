import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { SkillFile } from "@opencode/core/config/plugin/skill-file"
import featuresPlugin from "./features-plugin"
import { ManagedSkills } from "./skills"

type FakeSkill = {
  id: string
  name: string
  description?: string
  path: string
  content: string
}

function createFakePluginHost(input: {
  directory: string
  configDirectory: string
  bundledSkillsDirectory?: string
  externalSkills?: FakeSkill[]
}) {
  const transforms: Array<
    (editor: {
      list: () => FakeSkill[]
      get: (id: string) => FakeSkill | undefined
      add: (skill: FakeSkill) => void
      remove: (id: string) => void
    }) => void
  > = []
  let skills = new Map<string, FakeSkill>()
  let refreshHandler:
    | ((input: { selected?: Array<{ name: string; source: string; revision: string }> }) => Promise<{
        skills: Array<{
          id: string
          name: string
          description?: string
          content: string
          text: string
          location: string
          source: string
          revision: string
        }>
      }>)
    | undefined

  const reload = async () => {
    skills = new Map()
    // Simulate OpenCode core built-in & external skill transforms (~/.agents, ~/.claude, opencode.json skills)
    for (const external of input.externalSkills ?? []) {
      skills.set(external.id, { ...external })
    }
    const editor = {
      list: () => Array.from(skills.values()),
      get: (id: string) => skills.get(id),
      add: (skill: FakeSkill) => {
        skills.set(skill.id, { ...skill })
      },
      remove: (id: string) => {
        skills.delete(id)
      },
    }
    for (const transform of transforms) {
      transform(editor)
    }
  }

  const ctx = {
    location: { directory: input.directory },
    options: {
      configDirectory: input.configDirectory,
      project: true,
      ...(input.bundledSkillsDirectory ? { bundledSkillsDirectory: input.bundledSkillsDirectory } : {}),
    },
    skill: {
      list: async () => ({ data: Array.from(skills.values()) }),
      transform: async (fn: (editor: any) => void) => {
        transforms.push(fn)
        return {
          dispose: async () => {
            const index = transforms.indexOf(fn)
            if (index >= 0) transforms.splice(index, 1)
          },
        }
      },
      reload,
    },
    rpc: {
      register: async (_def: unknown, handlers: any) => {
        if (typeof handlers.refresh === "function") refreshHandler = handlers.refresh
        return { events: { emit: async () => {} } }
      },
    },
    agent: { list: async () => ({ data: [{ id: "build", permissions: [] }] }) },
    model: {
      transform: async () => ({ dispose: async () => {} }),
      list: async () => ({ data: [] }),
    },
    tool: { transform: async () => ({ dispose: async () => {} }) },
    permission: { assert: async () => {} },
    session: { get: async () => ({}) },
  }

  const client = {
    rpc: () => ({
      refresh: async (payload: any) => refreshHandler!(payload),
    }),
    agent: {
      list: async () => ({ data: [{ id: "build", permissions: [] }] }),
    },
  }

  return {
    ctx,
    client,
    getSkills: () => Array.from(skills.values()),
    setExternalSkills: (next: FakeSkill[]) => {
      input.externalSkills = next
    },
  }
}

async function writeSkill(root: string, folder: string, name: string, description: string, body: string) {
  const dir = path.join(root, folder)
  await mkdir(dir, { recursive: true })
  const filepath = path.join(dir, "SKILL.md")
  const text = `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`
  await writeFile(filepath, text)
  const parsed = SkillFile.parse(root, filepath, text)
  if (parsed._tag !== "Parsed") throw new Error(`Failed to parse test skill ${name}`)
  return parsed.skill as FakeSkill
}

describe("cm-v2 bundled skills in features-plugin and ManagedSkills", () => {
  test("discovers bundled skills, lets user copies win with no duplicates, keeps user config skills, and enforces read-only", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cm-v2-bundled-"))
    try {
      const workspace = path.join(root, "workspace")
      const configDir = path.join(root, "config")
      const bundledDir = path.join(root, "bundled-skills")
      const agentsDir = path.join(root, "home-agents-skills")
      const userConfigSkillsDir = path.join(root, "user-opencode-json-skills")
      await mkdir(workspace, { recursive: true })
      await mkdir(configDir, { recursive: true })

      // Bundled skills
      await writeSkill(bundledDir, "alpha", "alpha", "Bundled alpha", "# Bundled Alpha")
      await writeSkill(bundledDir, "beta", "beta", "Bundled beta", "# Bundled Beta")
      await writeSkill(bundledDir, "gamma", "gamma", "Bundled gamma", "# Bundled Gamma")

      // User override in ~/.agents/skills AND user custom opencode.json skills path
      const userAlpha = await writeSkill(agentsDir, "alpha", "alpha", "User ~/.agents alpha", "# User Alpha")
      const userDelta = await writeSkill(
        userConfigSkillsDir,
        "delta",
        "delta",
        "User opencode.json delta",
        "# User Delta",
      )

      // User override in workspace .opencode/skills
      await writeSkill(
        path.join(workspace, ".opencode/skills"),
        "gamma",
        "gamma",
        "Workspace gamma",
        "# Workspace Gamma",
      )

      const host = createFakePluginHost({
        directory: workspace,
        configDirectory: configDir,
        bundledSkillsDirectory: bundledDir,
        externalSkills: [userAlpha, userDelta],
      })

      await featuresPlugin.setup(host.ctx as any)

      // 1. Native skill list after initial startup has all 4 skills with zero duplicates and user copies winning
      const initial = host.getSkills()
      expect(initial.map((s) => s.name).toSorted()).toEqual(["alpha", "beta", "delta", "gamma"])
      expect(initial.find((s) => s.name === "alpha")?.description).toBe("User ~/.agents alpha")
      expect(initial.find((s) => s.name === "beta")?.description).toBe("Bundled beta")
      expect(initial.find((s) => s.name === "gamma")?.description).toBe("Workspace gamma")
      expect(initial.find((s) => s.name === "delta")?.description).toBe("User opencode.json delta")

      // 2. ManagedSkills catalog returns all 4 skills cleanly with zero duplicates
      const managed = new ManagedSkills(host.client as any, configDir, true)
      const catalog = await managed.catalog(workspace)
      expect(catalog.map((s) => s.name).toSorted()).toEqual(["alpha", "beta", "delta", "gamma"])
      expect(catalog.filter((s) => s.name === "alpha")).toHaveLength(1)
      expect(catalog.filter((s) => s.name === "gamma")).toHaveLength(1)

      // 3. Bundled skill beta is read-only external in ManagedSkills.manage()
      const beta = catalog.find((s) => s.name === "beta")!
      const betaRead = await managed.manage(workspace, { action: "read", selected: beta })
      expect(betaRead.scope).toBe("external")
      expect(betaRead.editable).toBe(false)
      expect(betaRead.location).toContain(path.join("bundled-skills", "beta", "SKILL.md"))

      await expect(
        managed.manage(workspace, {
          action: "review",
          selected: beta,
          operation: "edit",
          draft: { name: "beta", description: "Mutated", instructions: "Mutated", scope: "global" },
        }),
      ).rejects.toThrow("read-only")

      await expect(
        managed.manage(workspace, {
          action: "review",
          selected: beta,
          operation: "delete",
        }),
      ).rejects.toThrow("read-only")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("a skill.use deny registered after the plugin still removes bundled skills after a refresh", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cm-v2-bundled-policy-"))
    try {
      const workspace = path.join(root, "workspace")
      const configDir = path.join(root, "config")
      const bundledDir = path.join(root, "bundled-skills")
      await mkdir(workspace, { recursive: true })
      await mkdir(configDir, { recursive: true })
      await writeSkill(bundledDir, "alpha", "alpha", "Bundled alpha", "# Bundled Alpha")
      const beta = await writeSkill(bundledDir, "beta", "beta", "Bundled beta", "# Bundled Beta")

      const host = createFakePluginHost({
        directory: workspace,
        configDirectory: configDir,
        bundledSkillsDirectory: bundledDir,
      })
      await featuresPlugin.setup(host.ctx as any)
      // Core activates opencode.config.policy after user plugins, so its transform registers later.
      await host.ctx.skill.transform((editor: any) => editor.remove(beta.id))
      await host.ctx.skill.reload()
      expect(host.getSkills().map((s) => s.name)).toEqual(["alpha"])

      // A refresh re-registers the plugin's late transform after the policy transform.
      await host.client.rpc().refresh({})
      expect(host.getSkills().map((s) => s.name)).toEqual(["alpha"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("discovers all 42 staged bundled skills in packages/desktop/resources/bundled-skills", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cm-v2-bundled-42-"))
    try {
      const workspace = path.join(root, "workspace")
      const configDir = path.join(root, "config")
      await mkdir(workspace, { recursive: true })
      await mkdir(configDir, { recursive: true })
      const bundledDir = path.resolve(import.meta.dir, "../../desktop/resources/bundled-skills")

      const host = createFakePluginHost({
        directory: workspace,
        configDirectory: configDir,
        bundledSkillsDirectory: bundledDir,
      })

      await featuresPlugin.setup(host.ctx as any)
      const managed = new ManagedSkills(host.client as any, configDir, true)
      const catalog = await managed.catalog(workspace)
      expect(catalog).toHaveLength(42)
      expect(catalog.some((s) => s.name === "apple-hig")).toBe(false)
      expect(catalog.some((s) => s.name === "impeccable")).toBe(true)
      expect(catalog.some((s) => s.name === "brag")).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
