import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))

export function resolveBundledSkillsDir(input: {
  isPackaged: boolean
  resourcesPath: string
  devBaseDir?: string
  exists?: (path: string) => boolean
}): string | undefined {
  const dir = input.isPackaged
    ? join(input.resourcesPath, "bundled-skills")
    : join(input.devBaseDir ?? root, "../../resources/bundled-skills")
  return (input.exists ?? existsSync)(dir) ? dir : undefined
}
