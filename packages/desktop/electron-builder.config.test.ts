import { expect, test } from "bun:test"
import type { Configuration } from "electron-builder"

const legacyDesktopEntry = "resources/linux/opencode-desktop.desktop"

test("default packaging includes AE outside asar without an environment override", async () => {
  const previous = process.env.CM_AE_ARTIFACT_DIR
  delete process.env.CM_AE_ARTIFACT_DIR
  try {
    const { default: config } = await import("./electron-builder.config.ts?default-ae")
    expect(config.files).toContain("!resources/cm-ae{,/**/*}")
    expect(config.extraResources).toContainEqual({
      from: "resources/cm-ae",
      to: "cm-ae",
      filter: [
        "plugin.mjs",
        "render-worker.mjs",
        "permissions.json",
        "ZOD-LICENSE.txt",
        "MARKED-LICENSE.txt",
        "server.js",
        "package.json",
      ],
    })
    for (const name of [
      "plugin.mjs",
      "render-worker.mjs",
      "permissions.json",
      "ZOD-LICENSE.txt",
      "MARKED-LICENSE.txt",
    ]) {
      expect(await Bun.file(`resources/cm-ae/${name}`).arrayBuffer()).toEqual(
        await Bun.file(`vendor/cm-ae/${name}`).arrayBuffer(),
      )
    }
    expect(config.extraResources).toContainEqual({
      from: "../cm-browser",
      to: "cm-browser",
      filter: ["package.json", "dist/plugin-v2.mjs"],
    })
  } finally {
    if (previous !== undefined) process.env.CM_AE_ARTIFACT_DIR = previous
  }
})

const channels = [
  { channel: "dev", appId: "ai.opencode.desktop.dev" },
  { channel: "beta", appId: "ai.opencode.desktop.beta" },
  { channel: "prod", appId: "ai.opencode.desktop" },
] as const

for (const channel of channels) {
  test(`uses one Linux desktop identity for ${channel.channel}`, async () => {
    const previous = process.env.OPENCODE_CHANNEL
    process.env.OPENCODE_CHANNEL = channel.channel

    const module = await import(`./electron-builder.config.ts?channel=${channel.channel}`)
    const config = module.default as Configuration

    if (previous === undefined) delete process.env.OPENCODE_CHANNEL
    else process.env.OPENCODE_CHANNEL = previous

    expect(config.appId).toBe(channel.appId)
    expect(config.extraMetadata?.desktopName).toBe(`${channel.appId}.desktop`)
    expect(config.linux?.executableName).toBe(channel.appId)
    expect(config.linux?.desktop?.entry?.StartupWMClass).toBe(channel.appId)
    expect(config.deb?.fpm).toContainEqual(expect.stringContaining(`/usr/share/metainfo/${channel.appId}.metainfo.xml`))
    expect(config.rpm?.fpm).toContainEqual(expect.stringContaining(`/usr/share/metainfo/${channel.appId}.metainfo.xml`))
  })
}

test("keeps a hidden prod launcher for old Linux pins", async () => {
  const previous = process.env.OPENCODE_CHANNEL
  process.env.OPENCODE_CHANNEL = "prod"

  const module = await import("./electron-builder.config.ts?compat=prod")
  const config = module.default as Configuration

  if (previous === undefined) delete process.env.OPENCODE_CHANNEL
  else process.env.OPENCODE_CHANNEL = previous

  expect(
    config.deb?.fpm?.some((entry) =>
      entry.endsWith("opencode-desktop.desktop=/usr/share/applications/opencode-desktop.desktop"),
    ),
  ).toBe(true)
  expect(
    config.rpm?.fpm?.some((entry) =>
      entry.endsWith("opencode-desktop.desktop=/usr/share/applications/opencode-desktop.desktop"),
    ),
  ).toBe(true)

  const desktop = await Bun.file(legacyDesktopEntry).text()
  expect(desktop).toContain("Exec=/opt/OpenCode/ai.opencode.desktop %U")
  expect(desktop).toContain("Icon=ai.opencode.desktop")
  expect(desktop).toContain("StartupWMClass=ai.opencode.desktop")
  expect(desktop).toContain("NoDisplay=true")
})

test("copies runtime icons outside the app archive for windows and tray", async () => {
  const module = await import("./electron-builder.config.ts?runtime-icons")
  const config = module.default as Configuration

  expect(config.extraResources).toContainEqual({
    from: "resources/icons",
    to: "icons",
  })
})

test("skips the native source rebuild because packaged modules ship N-API prebuilts", async () => {
  const module = await import("./electron-builder.config.ts?npm-rebuild")
  const config = module.default as Configuration

  expect(config.npmRebuild).toBe(false)
})

test("bundles the CLI outside the dev app archive", async () => {
  const previous = process.env.OPENCODE_CHANNEL
  process.env.OPENCODE_CHANNEL = "dev"
  const module = await import("./electron-builder.config.ts?cli-resource")
  const config = module.default as Configuration
  if (previous === undefined) delete process.env.OPENCODE_CHANNEL
  else process.env.OPENCODE_CHANNEL = previous

  expect(config.files).toContain("!resources/opencode-cli*")
  expect(config.extraResources).toContainEqual({
    from: "resources/",
    to: "",
    filter: ["opencode-cli*"],
  })
})

test("bundles the CLI in branded prod builds", async () => {
  const previousChannel = process.env.OPENCODE_CHANNEL
  const previousBrand = process.env.CM_BRAND
  const previousVersion = process.env.CM_VERSION
  process.env.OPENCODE_CHANNEL = "prod"
  process.env.CM_BRAND = "1"
  process.env.CM_VERSION = "1.18.34-cm.2"
  const module = await import("./electron-builder.config.ts?branded-prod-cli-resource")
  const config = module.default as Configuration
  if (previousChannel === undefined) delete process.env.OPENCODE_CHANNEL
  else process.env.OPENCODE_CHANNEL = previousChannel
  if (previousBrand === undefined) delete process.env.CM_BRAND
  else process.env.CM_BRAND = previousBrand
  if (previousVersion === undefined) delete process.env.CM_VERSION
  else process.env.CM_VERSION = previousVersion

  expect(config.appId).toBe("com.ogilvy.cookiemonster")
  expect(config.productName).toBe("CookieMonster")
  expect(config.extraMetadata?.version).toBe("1.18.34-cm.2")
  expect(config.publish).toEqual({ provider: "github", owner: "trmosala", repo: "opencode", channel: "latest" })
  expect(config.extraResources).toContainEqual({
    from: "resources/",
    to: "",
    filter: ["opencode-cli*"],
  })
  expect(config.files).toContain("!resources/cli{,/**/*}")
  expect(config.extraMetadata?.cmUserInstall).toBe(true)
  expect(config.extraMetadata?.cmSystemCli).toBe(process.platform === "win32")
  if (process.platform === "win32") {
    expect(config.extraResources).toContainEqual({
      from: "resources/cli",
      to: "cli",
      filter: ["opencode.exe"],
    })
  } else {
    expect(config.extraResources).not.toContainEqual(expect.objectContaining({ from: "resources/cli" }))
  }
  if (process.platform === "win32") {
    expect(config.extraResources).toContainEqual({
      from: "resources/windows/cli-path.ps1",
      to: "cli/register-path.ps1",
    })
  }
  expect(config.nsis?.include).toBe("resources/windows/cli-install.nsh")
  expect(config.mac?.target).toEqual(["dmg", "zip"])
  expect(config.pkg).toBeUndefined()
  expect(config.dmg?.contents).toEqual([
    { x: 160, y: 160, type: "file" },
    { x: 380, y: 160, type: "file", path: expect.stringContaining("Install CookieMonster.txt") },
  ])
  if (process.platform === "darwin") {
    expect(config.files).toContain("!resources/macos/pkg-scripts{,/**/*}")
    expect(config.files).toContain("!resources/macos/pkg-conclusion.txt")
  }
})

test("CM_UNSIGNED strips every signing and notarization step", async () => {
  const previousChannel = process.env.OPENCODE_CHANNEL
  const previousUnsigned = process.env.CM_UNSIGNED
  process.env.OPENCODE_CHANNEL = "dev"
  process.env.CM_UNSIGNED = "1"

  const module = await import("./electron-builder.config.ts?unsigned")
  const config = module.default as Configuration

  if (previousChannel === undefined) delete process.env.OPENCODE_CHANNEL
  else process.env.OPENCODE_CHANNEL = previousChannel
  if (previousUnsigned === undefined) delete process.env.CM_UNSIGNED
  else process.env.CM_UNSIGNED = previousUnsigned

  expect(config.mac?.identity).toBeNull()
  expect(config.mac?.hardenedRuntime).toBe(false)
  expect(config.mac?.notarize).toBe(false)
  expect(config.dmg?.sign).toBe(false)
  expect(config.win?.signtoolOptions).toBeUndefined()
  // The installer formats the workflow uploads must survive the unsigned rewrite.
  expect(config.mac?.target).toContain("dmg")
  expect(config.win?.target).toContain("nsis")
})

test("keeps signing enabled by default", async () => {
  const previousChannel = process.env.OPENCODE_CHANNEL
  const previousUnsigned = process.env.CM_UNSIGNED
  process.env.OPENCODE_CHANNEL = "dev"
  delete process.env.CM_UNSIGNED

  const module = await import("./electron-builder.config.ts?signed")
  const config = module.default as Configuration

  if (previousChannel === undefined) delete process.env.OPENCODE_CHANNEL
  else process.env.OPENCODE_CHANNEL = previousChannel
  if (previousUnsigned !== undefined) process.env.CM_UNSIGNED = previousUnsigned

  expect(config.mac?.hardenedRuntime).toBe(true)
  expect(config.mac?.notarize).toBe(true)
  expect(config.dmg?.sign).toBe(true)
  expect(config.win?.signtoolOptions?.sign).toBeDefined()
})

for (const channel of ["beta", "prod"] as const) {
  test(`does not bundle the CLI in unbranded ${channel} builds`, async () => {
    const previous = process.env.OPENCODE_CHANNEL
    const previousBrand = process.env.CM_BRAND
    process.env.OPENCODE_CHANNEL = channel
    delete process.env.CM_BRAND
    const module = await import(`./electron-builder.config.ts?no-cli-resource=${channel}`)
    const config = module.default as Configuration
    if (previous === undefined) delete process.env.OPENCODE_CHANNEL
    else process.env.OPENCODE_CHANNEL = previous
    if (previousBrand !== undefined) process.env.CM_BRAND = previousBrand

    expect(config.extraResources).not.toContainEqual({
      from: "resources/",
      to: "",
      filter: ["opencode-cli*"],
    })
    expect(config.extraResources).not.toContainEqual(expect.objectContaining({ from: "resources/cli" }))
    expect(config.nsis?.include).toBeUndefined()
    expect(config.mac?.target).not.toContain("pkg")
    expect(config.pkg).toBeUndefined()
  })
}

test("packages bundled skills outside app.asar via extraResources", async () => {
  const { default: config } = await import("./electron-builder.config.ts?bundled-skills")
  expect(config.files).toContain("!resources/bundled-skills{,/**/*}")
  expect(config.extraResources).toContainEqual({
    from: "resources/bundled-skills",
    to: "bundled-skills",
  })
})
