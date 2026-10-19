- After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client`. Do not edit generated client files directly.
- Keep runtime dependencies directed from Schema to Core and Protocol, then from Core and Protocol to Server. Client runtime code may depend on Schema and Protocol but never Core or Server; `sdk` composes Client, Core, and Server.
- This repository does not use Changesets. Do not add `.changeset` files; follow the existing release workflow instead.
- The default branch is `dev`. Base branches and worktrees on `origin/dev`, target PRs at `dev`, and diff against `origin/dev` unless told otherwise.

## Live TUI Testing

- Run `bun run dev:live` from a development worktree to test its TUI against the currently elected `opencode` background server and live sessions.
- Pass a directory after the script when needed, for example `bun run dev:live /path/to/project`.
- The script discovers the server with `opencode service status`, injects its private local credential from `opencode service get password`, and uses the `dev` TUI storage channel so tabs and other client-local state match the installed client.
- Prefer `dev:live` over plain `bun run dev` for this workflow. An implicit managed-service connection may replace the live server when the worktree client version differs; explicit `--server` warns and continues without replacing it.

## Live Desktop Diagnostics

- When attaching Playwright to a running desktop app, use `chromium.connectOverCDP(endpoint, { noDefaults: true })`.
- Without `noDefaults`, Playwright applies light-mode media emulation during attachment. An app following the system theme then flashes light until the connection closes. The option also preserves the existing focus and other media preferences.
- Do not emulate a color scheme or reduced-motion preference on the user's live window unless explicitly requested; use an isolated test context for those scenarios.

## TUI Stories

- When a user asks for a TUI story, add a fixture-driven story under `packages/tui/src/feature-plugins/system/storybook` and register it in `index.tsx`.
- Render the real production component rather than a visual copy. Keep submissions and other side effects local to the story so it is safe to explore repeatedly.
- Expose the meaningful state dimensions through story keybindings and list them in `StoryFooter`; include a reset command when combinations can leave the fixture in a confusing state.
- Run a specific story with `OPENCODE_STORY=<story-id> bun run dev:live` from the development worktree, and exercise narrow and wide terminal sizes when layout is relevant.

## TUI Theme Tokens

- Choose theme tokens by semantic role, not by their current color. Do not use raw `theme.hue` values or borrow an unrelated semantic token to achieve a preferred appearance.
- Use `text.feedback` and `background.feedback` only for outcome or status feedback such as errors, warnings, success messages, and informational messages. Use `formfield` states for form-control text, ordinals, and selection markers, and `action` states for actions.
- If the theme does not expose a token for the required semantic role, extend the theme schema, defaults, resolution, and types with that role before using it in a component. Do not repurpose the nearest-looking existing token.
- When changing the public theme token surface, verify the built-in light and dark defaults and the custom-theme fallback path in addition to the affected TUI component.

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `regenerate-sdk`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional and must be a single `[a-zA-Z0-9-]+` package or area name (for example `core`, `opencode`, `tui`, `app`, `desktop`, `sdk`, or `plugin`). Do not use comma-separated or multi-package scopes such as `feat(app,desktop):` — pick the primary package or omit the scope.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `chore(sdk): regenerate types`.

## Pull Requests

- Before opening or updating a PR, load the `pull-request` skill in `.opencode/skills/pull-request`.
- Always use `.github/pull_request_template.md` verbatim, keeping all five required `###` headings (`### Issue for this PR`, `### Type of change`, `### What does this PR do?`, `### How did you verify your code works?`, `### Checklist`), checking at least one `Type of change` box and both `Checklist` boxes. Keep the write-up brief.
- `fix`, `chore`, and `test` PRs must reference an existing issue (`Closes #<number>` or `Fixes #<number>`) under `### Issue for this PR`; `feat`, `docs`, and `refactor` PRs are exempt.
- Keep each PR focused on one logical change. Split large or multi-feature diffs before opening; review automation closes oversized multi-feature PRs.
- For UI changes, include before/after screenshots or a short recording when practical.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Validate unknown values once at the boundary that owns them. Pass typed values inward instead of repeating `typeof value === "object"` and property-existence checks. Do not defensively revalidate values already guaranteed by a schema, constructor, or internal type.
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Avoid `try`/`catch` where possible
- Avoid using the `any` type
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent.js"`) when adding a new config module.
- In Effect generators, bind services to named variables before calling methods. Do not use nested service yields such as `yield* (yield* Foo.Service).bar()`.

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use type-position `import("...")` references such as `Schema.declare<import("@opencode/plugin/effect/plugin").Plugin["effect"]>`. Only when two imports genuinely collide on a name and no other option exists, an aliased type import (`import type { Plugin as PluginDefinition } from "..."`) is permitted as a last resort — still strongly preferred not to.
- Never use star imports. Do not use `import * as Foo from "..."` or `import type * as Foo from "..."`.
- If a namespace-style value is needed, import the module's own exported namespace by name, for example `import { Project } from "@opencode/core/project"`, then reference `Project.ID`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Avoid inline chains such as `await import("./module").then((mod) => mod.value())` or `(await import("./module")).value()`. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```ts
// Good
export function loadThing(input: unknown) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input: unknown) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Do not return `Effect` from helpers unless they actually perform effectful work. Synchronous parsing, validation, and option building should stay synchronous.
- Prefer Effect schema helpers such as `Schema.UnknownFromJsonString` and `Schema.decodeUnknownOption` over manual `JSON.parse` wrapped in `Effect.try` when parsing untrusted JSON strings.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

### Schema Definitions (Drizzle)

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

### Experimental API

- An experimental endpoint lives at `/api/experimental/<group>/...`, its OpenAPI identifier is `experimental.<group>.<method>`, and it lands in the SDK as `client.experimental.<group>.<method>`. Its description says "Experimental: may change without compatibility guarantees."
- `packages/protocol/test/experimental-identifiers.test.ts` enforces the path and identifier match in both directions; the SDK namespace follows from the path.
- An experimental field or parameter on a stable endpoint goes under an `experimental` key (`experimental.<name>`), the same way config does (`config.experimental.*`).
- New endpoints and new default behaviors start experimental.
- To graduate one, move the route out of `/api/experimental`, drop the `experimental.` prefix, and note it in `CHANGELOG.md`.
- Experimental HTTP routes change without aliases: rename or remove the route, then update the callers.
- A breaking move of shipped SDK or plugin API (including moving it under `experimental`) keeps the old path and type names as deprecated aliases of the new ones until the next minor, each marked `@deprecated` with the replacement and "Removed in the next minor". Generated SDK moves get them from the codegen (`compile(..., { aliases: true })` in `packages/client/script/generate.ts`), not by hand.
- Experimental plugin hooks are named `experimental.*` (`experimental.ws.handshake`).

### Feature Flags

- When you open a PR, decide whether the change needs a flag: new user-visible behavior, risky core changes, and anything not ready to release get one; fixes, refactors, docs and tests do not.
- Gate risky behavior, or behavior that lands over several PRs, with a key and a description in `packages/schema/src/config/flag.ts`, and read it with `Flag.enabled("<key>")` from `@opencode/core/flag`.
- Flags default to on in local and dev builds and off in releases, except `optInOnly` flags (such as `todo`), which require an explicit `OPENCODE_FLAGS=<key>` or `experimental.<key>: true` in every build.
- Say in the PR body which flag guards the change. The reserved switches `OPENCODE_FLAGS=all` and `experimental.all_flags: true` skip opt-in-only flags; use `all,-<key>` or `experimental.<key>: false` to opt out within the respective source.
- Ship a feature by deleting its flag and the checks that read it.

## Testing

- Avoid mocks as much as possible, you shouldn't be using globalThis.\* at all unless it's the only option.
- Test actual implementation, do not duplicate logic into tests
- Tests cannot run from repo root (guard: `do-not-run-tests-from-root`); run from package directories such as `packages/core`.
- Before writing or changing tests, read the matching skill in `.opencode/skills`: `unit-tests` (bun test), `tui-tests` (OpenTUI renderer tests), `app-e2e-tests` (Playwright in `packages/app/e2e`) or `component-tests` (Playwright on Lab pages, `packages/lab`). They cover what has made tests slow or flaky in CI.

## Checks

- Run `bun run check` from the repository root as the canonical full lint and type-check verification.
- When changing files in GUI packages (`packages/app`, `packages/desktop`, `packages/gui-plugins`, `packages/plugin/src/gui`, `packages/ui`, `packages/session-ui`), also run `bun run lint:changed`. `bun run check` does not run it, while CI's `typecheck` job runs `bun run lint:changed HEAD^1` and fails on warn-level `anti-slop` oxlint diagnostics.
- During focused iteration, run `bun typecheck` from the affected package directory (for example, `packages/core`). Never run `tsc` directly.
- Local `typecheck` scripts use `bun check`. CI and package publishing run `typecheck:tsc`, which uses the official TypeScript compiler (`@typescript/native`). When the two disagree, `tsc` is the source of truth; reproduce with `bun run typecheck:tsc` from the package directory.
- `bun check` aims to match TypeScript 7.1, not the `7.0.2` that `process.versions.typescript` reports (oven-sh/bun#46536). When `bun check` and `tsc` from the pinned `@typescript/native` report different errors, file a minimal, dependency-free repro at https://github.com/oven-sh/bun/issues, with the output of both. `bun check` writes no declaration files, so declaration-emit errors such as TS5088 or TS2883 are expected to appear only in `tsc`; do not report those.

## Plugin Loading

- Plugins load asynchronously. Server handlers never wait for them (`Plugin.awaitActivation`), never retry until something appears, and never turn slow plugins into a timeout or 503. This applies to reads and to actions such as `generate.*`, `rpc.call`, `vcs.init` and `websearch.query`.
- The server answers with what is loaded now: lists may be empty or partial on a cold Location, and an action whose model, provider or RPC hasn't loaded yet fails with not-found. That is expected, not a bug to fix on the server.
- Clients are responsible for making sure what they need is loaded before they call. Long-lived clients refresh on the matching `*.updated` event (`model.updated`, `agent.updated`, `skill.updated`, `integration.updated`, `plugin.updated`, ...). One-shot clients (CLI commands, ACP, SDK callers) wait on their side, for example by polling `plugin.list` or the entry they need. See `packages/cli/src/services/plugin-startup.ts`.
- Running the hooks that are registered and waiting for their result is fine (for example `hooks.trigger("session", "http.request", ...)`). What is not allowed is waiting for plugins to load first: if the plugin that adds a hook hasn't loaded yet, the call runs without that hook.

## Session Core

- Keep durable events minimal: record irreducible new facts and do not repeat state derivable by folding the ordered aggregate history. Enrich projections and read models with previous or derived state when consumers need self-contained views.
- Keep durable prompt admission separate from model execution. `Session.prompt(...)` publishes `session.inbox.enqueued`, whose projection inserts one durable `session_inbox` row, before scheduling advisory `SessionExecution.wake(sessionID)` unless `resume: false` requests admit-only behavior. Delivery publishes `session.inbox.delivered`; its projection consumes the inbox row and inserts the visible message in the same transaction. `session_inbox` stores only unconsumed work.
- Reusing a Session ID adopts the existing Session. Reusing a user or synthetic inbox item ID is idempotent when Session and type match: the first admission wins and the retried payload, metadata, and delivery mode are ignored, whether the item is still pending or already delivered (reconciled from the projected message without retained enqueue history). Cross-Session or cross-type reuse fails. Control items keep their operation-specific conflict behavior.
- Keep `SessionExecution` process-global and Session-ID based. Its local implementation owns the process-local Session coordinator and discovers placement through `SessionStore` plus `LocationServiceMap.get(session.location)` only when a drain starts; no layer should take a Session ID. Interruption targets the active process-local ownership chain for that Session; interruption of a known but idle or locally unowned Session is a no-op, while the public API rejects an unknown Session.
- Keep `SessionRunner`, model resolution, tool registry, permissions, and filesystem Location-scoped. Omitted `Location.workspaceID` means implicit-local placement; explicit workspace identity remains reserved for future placement semantics.
- Each step is one explicit `llm.stream` call that continues from reloaded history. Do not add an in-memory tool loop.
- Keep local Session drains process-local until clustering is implemented. `SessionRunCoordinator` joins explicit same-Session resumes, coalesces prompt wakeups, and allows different Sessions to run concurrently. A write-ahead execution claim marks a process-local busy period for restart recovery: terminal completion, failure, or user interruption releases it, while shutdown interruption and process death preserve it. Startup recovery resumes claimed Sessions with durable per-execution attempt accounting. Running subagent Jobs own recovery of the children they represent. The claim is a recovery marker, not clustered ownership, fencing, or an exactly-once guarantee.
- Keep delivery vocabulary explicit. Prompts steer by default. At safe step boundaries, steered compaction takes priority up to the first steered move control; other steers retain enqueue order. At an idle boundary, steers take priority; otherwise exactly one queued item delivers before the runner reevaluates continuation. Inbox items may be cancelled or changed between queue and steer before delivery. Promoting new user input resets the selected agent's step allowance; a batch of steers resets it once.
- One step is one logical LLM call; its durable record covers only the model-visible span. Do not write "provider turn", and do not use bare "turn" for a single call: "turn" is reserved for the future assistant-turn unit containing all steps from prompt promotion until the session would go idle.
- Keep event replay ownership separate from clustered Session execution ownership.

## CookieMonster Desktop (this fork)

This repo adds an Electron desktop shell ("CookieMonster") on top of upstream OpenCode. Bun 1.4.4 workspaces + Turborepo; lockfile `bun.lock`; lint = oxlint, format = Prettier (no semicolons, 120 cols).

**Distribution:** CookieMonster is internal Ogilvy One tooling built on WPP's own AI platform with employees' own SSO. Builds ship to the public `trmosala/opencode` repo only.

**Release tags:** `cookiemonster-v<upstream>_<cm-rev>` — everything before the `_` is the canonical upstream OpenCode version; the CookieMonster revision lives after it (e.g. `cookiemonster-v1.17.11_01`). The `_NN` suffix is not valid semver, so it lives only in the git tag / release name — `packages/desktop/package.json` keeps the plain upstream version. To bake a CM revision into the app itself, set `CM_VERSION=<upstream>-cm.<N>` at package time (e.g. `1.17.11-cm.1`). It must be a prerelease, not `+build` metadata, because electron-updater ignores build metadata and would treat the revision as already installed.

Key packages beyond the upstream core:

- `packages/desktop` — Electron shell: `src/main`, `src/preload`, `src/renderer`. Hosts the WPP bridge.
- `packages/app` — shared Solid.js UI (session layout, prompt input, browser panel) used by web and desktop.
- `packages/cm-browser` — `@cookiemonster/cm-browser`, a CookieMonster-only OpenCode **plugin** that exposes the embedded browser panel to the agent as tools. Private workspace package, bundled to `dist/server.js`. It runs inside the OpenCode sidecar, not the WPP bridge — see "Agent browser tools" below.

Common commands:

```bash
bun dev                 # OpenCode CLI (packages/cli); `bun dev <dir>`, `bun dev serve` (:4096)
CM_BRAND=1 bun run dev:desktop   # CookieMonster desktop
bun run dev:web         # web UI (needs a server running)
bun run lint            # oxlint (root only)

CM_BRAND=1 O1_CODE_SHOW_WORKERS=1 bun run dev:desktop            # same, with the hidden WPP worker tabs visible
cd packages/desktop && bun test src/main/wpp-bridge/  # the WPP bridge test suite
```

Desktop packaging targets macOS only (from `packages/desktop`): `CM_BRAND=1 bun run build` then `CM_BRAND=1 bun run package:mac`. **Always set `CM_BRAND=1`** so the artifact ships as `CookieMonster` (appId `com.ogilvy.cookiemonster`, auto-updating from `trmosala/opencode` GitHub releases) rather than an unbranded OpenCode build. Releases are built manually, not in CI. The updater only runs in packaged builds with `OPENCODE_CHANNEL=prod`, and macOS only accepts signed updates (`CM_UNSIGNED=0`). Set `CM_VERSION=<base>-cm.<N>` (for example `1.18.34-cm.3` for `_03`) at package time, because electron-updater ignores `+build` metadata. Example: `OPENCODE_CHANNEL=prod CM_BRAND=1 CM_UNSIGNED=0 bun run build && OPENCODE_CHANNEL=prod CM_BRAND=1 CM_UNSIGNED=0 CM_VERSION=1.18.34-cm.3 bun run package:mac`, then `gh release create cookiemonster-v1.18.34_03 --latest dist/latest-mac.yml dist/*.zip dist/*.blockmap dist/*.dmg`. Installed apps read the release marked Latest, so it must include `latest-mac.yml`. Branded macOS packaging emits app-only `.dmg` and `.zip` artifacts for `~/Applications/CookieMonster.app`, with no PKG or public CLI registration. The DMG uses the existing **Install for My User** flow; internal sidecars remain bundled. Set `CM_UNSIGNED=0` for signed local builds with Developer ID and notarization credentials configured. Windows installers use the separate workflow described below. See `packages/desktop/SYSTEM_CLI.md`.

### First hour on this fork

1. `bun install` at the repo root (Bun 1.4.4, per `packageManager`). Default branch is `dev`; local `main` may not exist.
2. `CM_BRAND=1 O1_CODE_SHOW_WORKERS=1 bun run dev:desktop`. Seeing the worker tabs is the difference between debugging this bridge and guessing at it — without the flag every WPP window is hidden. The same toggle lives in the View menu.
3. First launch pops a _visible_ WPP SSO window. Log in once; the `persist:wpp` partition keeps the session for every later headless worker.
4. Send one prompt, then open `http://127.0.0.1:8787/status` for the bridge diagnostic page, and confirm the response carried `x-o1-code-response-source: network`. Anything else means the page recorder missed and a lower-fidelity path served the turn.
5. `cd packages/desktop && bun test src/main/wpp-bridge/`. Tests cannot run from the repo root (guard: `do-not-run-tests-from-root`).
6. Read `HANDOVER-wpp-dual-capture.md` and `HANDOVER-wpp-token-counter.md` before touching capture or token accounting.

### CI

GitHub Actions is mostly disabled on `trmosala/opencode` (`disabled_manually`) and `dev` has no required status checks. Verify locally with `bun run typecheck` and `GITHUB_ACTIONS=false bun turbo test --concurrency=3` from the repo root. Core's ripgrep tests use a system `rg` when present, otherwise they download it from GitHub. Re-enable a workflow with `gh workflow enable <name> -R trmosala/opencode`.

`.github/workflows/cookiemonster-desktop.yml` (currently disabled) is the macOS-only CookieMonster installer pipeline: manual dispatch only (private repo on the Actions Free plan, and macOS minutes bill at 10x), with `CM_BRAND=1`, `CM_UNSIGNED=1`, and `OPENCODE_CHANNEL=prod`. Branded builds retain the private desktop sidecar without a public CLI, run non-root DMG copy/reinstall/removal checks, set `CM_VERSION=<base>-cm.<N>` from the `revision` input, upload the validated DMG plus the zip, zip blockmap and `latest-mac.yml` that auto-update reads (the DMG checksum in `latest-mac.yml` is refreshed after stapling), and disable upstream publishing. These checks do not cover Electron startup or WPP authentication. The default `publish=false` validates and uploads private workflow artifacts only; explicit `publish=true` publishes a `cookiemonster-v<version>_<revision>` release. Unsigned builds trigger Gatekeeper warnings. Every other workflow is inherited from upstream and unmodified.

`.github/workflows/cookiemonster-windows.yml` is the Windows NSIS release path: manual dispatch only, `windows-2022`, `CM_BRAND=1`, `CM_UNSIGNED=1`, `OPENCODE_CHANNEL=prod`. It checks out an **existing** `cookiemonster-v<version>_<revision>` tag (must already exist as a GitHub release), packages `bun run package:win --x64`, checks the bundled CLI and resources in the unpacked app, and uploads `cookiemonster-win-x64.exe`, `.blockmap`, and `latest.yml` onto that release. Enable with `gh workflow enable cookiemonster-windows -R trmosala/opencode`, then `gh workflow run cookiemonster-windows -R trmosala/opencode -f tag=cookiemonster-v2.4.5_01`. Unsigned only (no Windows code-signing secrets in this fork).

### The WPP bridge (read multiple files to understand)

Everything custom lives in `packages/desktop/src/main/wpp-bridge/`. It turns authenticated **WPP Open** browser sessions (`ogilvy.os.wpp.com` — Ogilvy/WPP's AI platform, NOT WhatsApp) into an OpenAI-compatible model backend.

1. `proxy/server.mjs` — HTTP server (default :8787, override with `O1_CODE_PROXY_HOST`/`O1_CODE_PROXY_PORT`): `POST /v1/chat/completions`, `GET /v1/models`, `POST /bridge/login`, `GET /bridge/health`, `GET /health`, and `GET /` + `/status` (diagnostic HTML from `proxy/statusPage.mjs`). Model ids are the `CM_*` roster in `proxy/modelProfiles.mjs` — **not** the retired `o1-code`. A Host check admits only `localhost`, IP literals and the configured bind host, which blocks DNS rebinding. An origin guard then rejects cross-site and browser-extension callers; the sidecar's server-to-server fetch sends no `Origin`, which is allowed. `proxy/openaiCompat.mjs` adapts OpenAI request/response shapes.
2. `proxy/extensionBridge.mjs` queues jobs onto a `WorkerPool` (`worker-pool.ts`).
3. Each worker is a hidden Electron BrowserWindow (`session.ts`) on the persistent `persist:wpp` partition (SSO cookies survive restarts — log in once). `controller-injection.ts` injects a job handler (`injected/content.js`) via CDP into the page's main world; `recorder-injection.ts` injects the main-world `injected/pageRecorder.js` (the SSE/JSON parser) at document-start.
4. `WorkerPool.run(job, onProgress)` is the single entry point: `acquire(agent)` (soft per-agent affinity) → `spawn()` if needed → `controller.runJob()` → stream progress → `release()`.

Capture pipeline (three layers, arbitrated — see `HANDOVER-wpp-dual-capture.md`): `pageRecorder.js` parses the model response (`responseSource:"network"`); `cdp-network-recorder.ts` is an independent main-process CDP witness (metadata only) that says whether the POST to the assistant origin actually happened/finished/failed; DOM scraping in `content.js` is a last-resort, whitespace-lossy `lowFidelity` fallback.

**Arbitration.** `WorkerPool.run` calls `capture-verdict.ts`: a non-network result that the witness can't corroborate throws a typed `o1_code_capture_failure` (`wpp_request_failed` | `recorder_parser_miss` | `submit_or_ui_failure`), the worker is discarded, and `openaiCompat.mjs` retries once as a fresh replay before surfacing a 502.

**Pre-submit recovery.** Two _pre-submit_ worker failures share this discard-and-replay-once recovery: `o1_code_recorder_not_armed` (the page recorder never acked its reset within `waitForRecorderReset`) and `o1_code_thread_desync` (a pinned tab whose thread was lost). Both are raised before `submitPrompt`, so no model request was sent and replaying is duplicate-safe; `WorkerPool.run` must `discard()` the dead tab (a merely-released worker stays eligible and `acquire()` could re-select it), and `openaiCompat.shouldRetryFreshReplay` gates the single fresh replay for all three types (skipping compaction and any turn that already streamed prose).

**Auth reclassification.** Once the fresh replay is also exhausted, `openaiCompat.loginRequiredFailure` probes the live session via `bridge.checkAuthState()` (best-effort: `WorkerPool.checkAuthState` reads an already-live worker's page through `classifyWppAuthState` and never spawns one); a logged-out verdict reclassifies the failure as `wpp_auth_required` (401) and calls `markAuthRequired` to pop the SSO window, so a stale-session failure reads as "log in" instead of a bare capture/recorder error.

**Invariants.** Never treat DOM-fallback output as byte-exact. The model-request predicate is duplicated (TS `isWppModelRequest` + injected `MODEL_REQUEST_FILTER_SOURCE` string) in `model-request-filter.ts` and must be kept in sync.

Concurrency: `SpawnGate` serializes heavy spawns through `O1_CODE_MAX_SPAWNS` (default 3). Idle pruning runs every 60 seconds. Unpinned scratch workers use 10 minutes; desktop-owned pinned tabs use the 4-hour `O1_CODE_PINNED_TTL_MS` backstop; non-desktop runtime-pinned tabs and subagents use the 5-minute `O1_CODE_SUBAGENT_TTL_MS` timeout. Busy workers are never idle-reaped. A CLI that resumes after idle pruning replays its full saved transcript into a fresh WPP chat. Discard, pruning and shutdown clear the retired workers' thread mirrors; late responses cannot recreate them. Another runtime opening the same Session never by itself causes a live worker to be retired.

Auth: a job hitting auth-required calls `markAuthRequired` → fire-once `openWppLogin()` shows a _visible_ BrowserWindow for interactive SSO; the `persist:wpp` partition then keeps the session for subsequent headless workers. The login callback is wired from `main/wpp-bridge/desktop.ts` at boot.

Serializer contract: `openaiCompat.mjs` translates the OpenCode session into the versioned `CM_REQUEST_V1` envelope defined by `proxy/protocol.mjs`. Preserve its instruction/tool/message structure; free-form `[system]` or tool-result framing makes the WPP backend treat the relay as prompt injection. The matching WPP-side instruction is versioned in `wpp-bridge/WPP_AGENT_SYSTEM_PROMPT.md` and must be installed on every routed agent before removing its legacy compatibility paragraph.

The `*.mjs` files in `wpp-bridge/proxy/` are plain ESM (not TS-compiled) and run in the Electron main process — edit them directly.

### Bridge module map

The four numbered files above are the spine. These carry the rest of the behaviour, and nearly every one has a sibling `*.test.*` covered by `bun test src/main/wpp-bridge/`.

**Request in — serialization**

- `proxy/protocol.mjs` — the versioned vocabulary: `CM_REQUEST_V1`, `CM_XML_TOOL_CALL_V1` / `CM_JSON_TOOL_CALL_V1`, `CM_TASK_COMPLETE_V1`, and the `CM_CAPABILITY_PROBE_V1` handshake. `assertCapabilityResponse` fails a routed agent with `409 o1_code_protocol_incompatible` when it does not answer `CM_CAPABILITY_V1_OK` (or `CM_CAPABILITY_V1_PHASES_OK`) — that is, when `WPP_AGENT_SYSTEM_PROMPT.md` was never installed on that agent.
- `proxy/modelProfiles.mjs` — **the model roster.** Maps each `CM_*` model id to its WPP agent name, `toolFormat` (`xml` | `json`), and `commentaryPhase`. `DEFAULT_MODEL_ID` absorbs unknown ids. Adding or renaming a WPP agent starts here; `providerConfig.mjs` derives the advertised provider models from it.
- `proxy/messageSerializer.mjs` — builds the envelope. Fresh vs `continue` (delta) mode, folds the tool instructions into the last delegated instruction, tags assistant messages `commentary`/`final_answer` for phase-aware agents, and owns two recovery variants: `serializeIncompleteTaskContinuationRequest` for a turn that stopped early, and `serializeToolRecoveryRequest` for a turn that answered in prose when a tool call was required.
- `proxy/toolCallReminder.mjs` — the injected instruction text: XML, JSON, and phased tool-call reminders plus the task-completion contract, and the compact tool-router prompt used by the recovery turn.
- `proxy/imageInputs.mjs` + `imageDimensions.mjs` — image input validation: `data:` URLs only, PNG/JPEG/WebP, header magic bytes must match the declared type, at most 12 images, 10 MB each and 40 MB total, 8192x8192 and 32 MP. Rejects with `400 invalid_image_input`. Only the latest user turn is pasted into WPP, so every image placeholder also saves a content-addressed copy under `<tmp>/opencode/cm-attachments` (inside OpenCode's pre-approved `Global.Path.tmp`) and names its path; the agent can `read` an earlier image back into the next turn.
- `proxy/sessionThreads.mjs` — the session-to-WPP-thread mirror behind `continue` mode. Hashes instructions, tools, protocol, and every non-system message; a `continue` requires a live pinned tab, an unchanged context hash, the prior request as an exact prefix, and the WPP assistant echo at the expected boundary. Any mismatch degrades silently to a fresh replay, which is safe because the body still holds the full logical conversation. `acquireThreadTurn` serializes the whole decide → submit → commit lifecycle per session, because the worker pool locks the tab but deltas are computed before a worker is acquired. `resetThread` runs on any failure. Disable with `O1_CODE_THREAD_CONTINUITY=0`.
  WPP ownership keys include client, runtime UUID, Session and agent. V1 and V2 emit runtime identity only for the `cookiemonster` provider. V1 strips configured/plugin case variants of identity headers before applying its own values; V2 request headers take precedence over route defaults. Original opencode-provider client headers remain. Clients missing runtime identity use unpinned fresh replay on every turn. Explicit CLI `--attach` uses the receiving backend's runtime and existing same-process execution coordinator.

**Response out — parsing**

- `proxy/toolCallNormalizer.mjs` — the largest module in the bridge: turns model prose back into OpenAI `tool_calls`. It parses only _unfenced_ XML so that code fences inside a `content` parameter survive intact, and `chooseAssistantResponse` falls back through recorder tool-call parts and alternate assistant texts. Anyone touching model output lands here.
- `proxy/anthropicToolFormat.mjs` / `jsonToolFormat.mjs` — render prior tool calls back out in the format the agent itself emits, so a continued thread reads its own history. Selected by `toolFormat`.
- `proxy/streamGate.mjs` — decides from cumulative text whether a turn is prose (stream it live) or a tool call (suppress until normalized). Buffers the first `DECISION_THRESHOLD` (24) non-whitespace characters, holds back a trailing fragment that could be a marker split across frames, and flips to suppressed on a mid-stream marker. This is why prose starts a beat late; do not "fix" it by streaming raw deltas, or a tool-calling turn will spray XML into the UI and then be retroactively replaced.
- `proxy/streamAdapter.mjs` — SSE chunk shaping for the streamed OpenAI response.
- `artifact-capture.ts` + `artifact-resolver.ts` — generated-media (image, video) capture, a **separate channel** from model-response capture. WPP fetches the finished bytes over a direct presigned S3 GET that `isWppModelRequest` deliberately excludes, so this cannot perturb capture-verdict arbitration. Keyed on the `/resource/` path prefix, because agent avatars sit on the same bucket under `/agents/`. Persisted to `<project>/wpp-artifacts` or `O1_CODE_ARTIFACT_DIR`; presigns expire in about 24h, so fetch promptly.

**Cross-cutting**

- `proxy/providerConfig.mjs` — seeds the `cookiemonster` provider, Figma MCP, a disabled Chrome DevTools debugging integration, and `lsp: true`. OpenCode’s built-in browser is the default; `CM_CHROME_DEVTOOLS=1` explicitly enables Chrome debugging in the desktop sidecar. Existing MCP definitions, including explicit Chrome opt-ins, remain intact. Two delivery paths: an additive, idempotent merge into the user's `~/.config/opencode/opencode.json` (it refuses to rewrite a file it cannot parse, and strips the retired `o1-code` and `wpp` seeds), and `o1CodeConfigContent()` injected as `OPENCODE_CONFIG_CONTENT` into the bundled sidecar so a clean install sees the roster on its very first start. The advertised context limit (200k) is deliberately kept under `O1_CODE_MAX_PROMPT_CHARS` so OpenCode auto-compacts before the proxy hard-rejects a serialized prompt.
- `proxy/tokenEstimate.mjs` + `contextMetrics.mjs` — the context-window gauge. `CHARS_PER_TOKEN = 3` is a deliberate over-estimate, because no tokenizer is reachable over an authenticated browser session; images are costed by real 28 px-patch visual tokens when header dimensions are readable, else a flat fallback. WPP's own conversation pill supersedes the heuristic where available — see `HANDOVER-wpp-token-counter.md`.
- `proxy/logging.mjs` — per-run JSON logs (`O1_CODE_PROXY_LOG_DIR`, default `<cwd>/logs`; `O1_CODE_PROXY_LOGS=0` disables; payloads omitted unless `O1_CODE_PROXY_LOG_PAYLOADS=1`; rotation via `O1_CODE_PROXY_LOG_KEEP`). The log path and capture source come back as response headers `x-o1-code-proxy-log`, `x-o1-code-proxy-run-id`, and `x-o1-code-response-source` — read those first when triaging a bad turn.
- `proxy/policy.mjs` — `redact()`, applied to every logged request and bridge result. `AGENT_CONTRACT` and `HARNESS_CONTRACT` in the same file are dead legacy prompt text with no importer; do not treat them as the live contract. The live contract is `WPP_AGENT_SYSTEM_PROMPT.md` plus `toolCallReminder.mjs`.
- `proxy/wppProject.mjs` — the single pinned WPP project URL every worker loads, overridable with `O1_CODE_TARGET_URL`.

### Bridge environment variables

All optional; effective default in parentheses.

| Variable                                                          | Effect                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| `O1_CODE_SHOW_WORKERS`                                            | `1` shows worker tabs at launch (hidden); also a View menu toggle  |
| `O1_CODE_PROXY_HOST` / `O1_CODE_PROXY_PORT`                       | proxy bind (`127.0.0.1` / `8787`)                                  |
| `O1_CODE_TARGET_URL`                                              | override the WPP project URL workers load                          |
| `O1_CODE_MAX_SPAWNS`                                              | concurrent heavy spawns (`3`)                                      |
| `O1_CODE_PINNED_TTL_MS` / `O1_CODE_SUBAGENT_TTL_MS`               | worker TTL tiers (`4h` / `5min`)                                   |
| `O1_CODE_SESSION_WAIT_MS`                                         | wait for a busy pinned session's tab (`16min`)                     |
| `O1_CODE_MAX_PROMPT_CHARS`                                        | hard-reject a serialized prompt above this size                    |
| `O1_CODE_THREAD_CONTINUITY`                                       | `0` disables delta `continue` turns (always replay fresh)          |
| `O1_CODE_ARTIFACT_DIR`                                            | absolute override for generated-media output                       |
| `O1_CODE_ATTACHMENT_DIR`                                          | input-image copies (`<tmp>/opencode/cm-attachments`)               |
| `O1_CODE_PROXY_LOGS` / `_LOG_DIR` / `_LOG_PAYLOADS` / `_LOG_KEEP` | run logging                                                        |
| `O1_CODE_VERBOSE_RECORDER`                                        | `1` adds recorder diagnostics for non-recordable requests          |
| `CM_BRAND` / `CM_UNSIGNED`                                        | packaging: brand as CookieMonster / strip signing and notarization |

### billion-context (optional, opt-in)

CM does not bundle [billion-context](https://github.com/ranxianglei/billion-context). Users who want its context compression install it globally, and the CM sidecar picks it up from the global OpenCode config.

- Install: `npm i -g billion-context`. OpenCode 2.x needs a shim directory that re-exports `billion-context/dist/agent/opencode-native.js`, listed under `plugins` in `~/.config/opencode/opencode.jsonc`.
- Set `"compaction": { "auto": false }` in the same config. Otherwise OpenCode's own compaction and billion-context both compact the session.
- Do not run `bili start` with its default port. It binds 8787, which collides with the WPP bridge proxy. The plugin's self-spawned proxies use the 18787+ range.
- billion-context reads each CM model's `limit.context` from the disk `opencode.json` seed. `ensureO1CodeProvider` refreshes windows earlier CM releases seeded (250k/160k/140k with 128k output) to `O1_CODE_CONTEXT_LIMIT`, and keeps custom limits. A stale seeded window makes it nudge, fold and clamp output too late against WPP's real limit.
- Do not also load it from `OPENCODE_CONFIG_CONTENT`: a global copy plus a bundled copy compresses twice.
- Check routing in `~/.local/state/billion-context/bili.log`: `[window] model=CM_... source=plugin native=200000` means it sees the current window.

### Desktop service and browser

Branded builds launch the upstream 2.4.5 CLI as a private loopback service. Its service registration is under the desktop profile, and it reopens the existing `.cm-v2.db` database. `src/main/service/cm-sidecar.ts` passes the WPP, browser, and After Effects plugins and provider configuration to that service. The WPP SSO BrowserWindow and its `persist:wpp` partition stay separate from the built-in browser used for general websites.

OpenCode owns browser panes, link opening, session attachments, and website permission prompts. `packages/cm-browser` provides top-level aliases for supported operations and dispatches through the same browser tools. The legacy CookieMonster browser window, tab store, password UI and IPC transport are retired. The existing encrypted WPP Okta account store stays available from the WPP login window.
