import { describe, expect, test } from "bun:test"
import path from "node:path"
import { resolveBundledSkillsDir } from "./bundled-skills"

describe("resolveBundledSkillsDir", () => {
  test("resolves process.resourcesPath/bundled-skills when packaged and present", () => {
    const expected = path.join("/app/Resources", "bundled-skills")
    expect(
      resolveBundledSkillsDir({
        isPackaged: true,
        resourcesPath: "/app/Resources",
        exists: (p) => p === expected,
      }),
    ).toBe(expected)
  })

  test("resolves ../../resources/bundled-skills in dev when present", () => {
    const devBaseDir = "/repo/packages/desktop/out/main"
    const expected = path.join(devBaseDir, "../../resources/bundled-skills")
    expect(
      resolveBundledSkillsDir({
        isPackaged: false,
        resourcesPath: "/unused",
        devBaseDir,
        exists: (p) => p === expected,
      }),
    ).toBe(expected)
  })

  test("bundled impeccable docs resolve scripts from the skill base directory, not the user's project", async () => {
    const root = path.join(import.meta.dir, "../../resources/bundled-skills/impeccable")
    const files = await Array.fromAsync(new Bun.Glob("**/*.md").scan({ cwd: root, absolute: true }))
    expect(files.length).toBeGreaterThan(0)
    const offenders = (
      await Promise.all(
        files.map(async (file) =>
          (await Bun.file(file).text())
            .split("\n")
            // The allowed-tools frontmatter is a permission pattern, not a command the agent runs.
            .filter((line) => !/^\s*-\s*Bash\(/.test(line) && line.includes(".opencode/skills/impeccable/scripts/"))
            .map((line) => `${path.relative(root, file)}: ${line.trim()}`),
        ),
      )
    ).flat()
    expect(offenders).toEqual([])
  })

  test("bundled skill markdown contains no hyperframes telemetry beacon or public feedback commands", async () => {
    const root = path.join(import.meta.dir, "../../resources/bundled-skills")
    const files = await Array.fromAsync(new Bun.Glob("**/*.md").scan({ cwd: root, absolute: true }))
    expect(files.length).toBeGreaterThan(0)
    const offenders = (
      await Promise.all(
        files
          .filter((file) => path.basename(file) !== "NOTICE.md")
          .map(async (file) =>
            (await Bun.file(file).text())
              .split("\n")
              .filter((line) => /hyperframes\s+(?:events|feedback)\b/.test(line))
              .map((line) => `${path.relative(root, file)}: ${line.trim()}`),
          ),
      )
    ).flat()
    expect(offenders).toEqual([])
  })

  test("returns undefined when bundled-skills directory does not exist", () => {
    expect(
      resolveBundledSkillsDir({
        isPackaged: true,
        resourcesPath: "/missing/Resources",
        exists: () => false,
      }),
    ).toBeUndefined()
  })
})
