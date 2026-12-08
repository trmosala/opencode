for (const [entry, name] of [
  ["wpp-plugin", "wpp-runtime"],
  ["ae-plugin", "cm-ae"],
] as const) {
  const outdir = new URL(`../dist/${entry}/`, import.meta.url)
  const result = await Bun.build({
    target: "bun",
    entrypoints: [Bun.fileURLToPath(new URL(`../src/${entry}.ts`, import.meta.url))],
    outdir: Bun.fileURLToPath(outdir),
    naming: "server.js",
    format: "esm",
  })
  if (!result.success) throw new AggregateError(result.logs, `Failed to build CookieMonster ${entry}`)
  await Bun.write(
    new URL("package.json", outdir),
    JSON.stringify({
      name: `@cookiemonster/${name}`,
      type: "module",
      exports: { "./server": "./server.js" },
    }),
  )
}
