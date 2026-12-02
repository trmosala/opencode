export function createSidecarEnv(
  config: () => string,
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(source).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])),
  )
  delete env.DEBUG
  if (platform === "linux") delete env.LD_PRELOAD
  env.OPENCODE_CONFIG_CONTENT = source.OPENCODE_CONFIG_CONTENT ?? config()
  // Bundled HyperFrames skills send usage beacons to HeyGen/PostHog unless opted out. Keep this
  // internal tooling quiet by default; an explicit user value still wins.
  env.HYPERFRAMES_NO_TELEMETRY = source.HYPERFRAMES_NO_TELEMETRY ?? "1"
  env.DO_NOT_TRACK = source.DO_NOT_TRACK ?? "1"
  return env
}
