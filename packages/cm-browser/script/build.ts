const outdir = new URL("../dist/", import.meta.url)
const result = await Bun.build({
  target: "bun",
  entrypoints: [Bun.fileURLToPath(new URL("../src/v2.ts", import.meta.url))],
  outdir: Bun.fileURLToPath(outdir),
  naming: "server.js",
  format: "esm",
})
if (!result.success) throw new AggregateError(result.logs, "Failed to build CookieMonster browser tools")
await Bun.write(
  new URL("package.json", outdir),
  JSON.stringify({
    name: "@cookiemonster/cm-browser",
    type: "module",
    exports: { "./server": "./server.js" },
  }),
)
