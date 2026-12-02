import { expect, test } from "bun:test"
import { createSidecarEnv } from "./sidecar-env"

test("explicit OPENCODE_CONFIG_CONTENT bypasses bundled plugin resolution byte-for-byte", () => {
  for (const content of ["", '{ "plugin": ["user-plugin"], "permission": { "ae_*": "deny" } }']) {
    expect(
      createSidecarEnv(
        () => {
          throw new Error("must not resolve plugins")
        },
        {
          OPENCODE_CONFIG_CONTENT: content,
        },
      ).OPENCODE_CONFIG_CONTENT,
    ).toBe(content)
  }
})

test("default sidecar config preserves other environment settings without mutating the parent", () => {
  const source = { DEBUG: "1", LD_PRELOAD: "preload.so", USER_SETTING: "custom" }
  expect(createSidecarEnv(() => "bundled config", source, "linux")).toEqual({
    OPENCODE_CONFIG_CONTENT: "bundled config",
    USER_SETTING: "custom",
    HYPERFRAMES_NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  })
  expect(createSidecarEnv(() => "bundled config", source, "win32").LD_PRELOAD).toBe("preload.so")
  expect(source).toEqual({ DEBUG: "1", LD_PRELOAD: "preload.so", USER_SETTING: "custom" })
})

test("bundled skill telemetry is opted out by default but explicit user values win", () => {
  const env = createSidecarEnv(() => "bundled config", { HYPERFRAMES_NO_TELEMETRY: "0", DO_NOT_TRACK: "0" })
  expect(env.HYPERFRAMES_NO_TELEMETRY).toBe("0")
  expect(env.DO_NOT_TRACK).toBe("0")
  const defaults = createSidecarEnv(() => "bundled config", {})
  expect(defaults.HYPERFRAMES_NO_TELEMETRY).toBe("1")
  expect(defaults.DO_NOT_TRACK).toBe("1")
})
