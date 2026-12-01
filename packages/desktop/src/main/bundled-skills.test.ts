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
