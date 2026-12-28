# Swarm implementation and verification

[Planning](PLAN.md) · [Evaluation](README.md) · [Worked example](WORKFLOW.md) · [Role profiles](PROFILES.md)

## Using the swarm

The `swarm` flag enables the built-in skill and dashboard by default in development. Releases default to off. Explicitly request delegation, then open the subagent count in the primary session's composer to inspect children, read reports, open a child or interrupt running work. Reports come from loaded parent transcript pages. An unloaded report is different from an explicit “No report”.

The planner and evaluator run offline. They do not launch workers, lock files or enforce team-wide quotas. The lead assigns work through `subagent` and checks the results. Keep a decision record with the disputed claim, deciding check, outcome and remaining uncertainty.

## Assignment boundaries

- `maxToolCalls` limits top-level local calls for one child assignment to 1–100. Parallel, failed and interrupted attempts count. Compaction does not reset the allowance. A newly delivered user prompt replaces it.
- `reportOnly: true` requires an existing child `sessionID` and excludes `maxToolCalls`. Ask for findings in the follow-up prompt. The runner requests text and blocks local calls for that assignment. In-flight work can still finish. An ordinary assignment restores normal permission checks.
- The optional controls work independently of the dashboard flag. The sample profiles are opt-in. Denying edit tools alone does not prevent a shell from modifying files.

## Recovery and attribution

A failed or stopped child can return up to 2,000 characters of persisted visible output, labelled partial and unverified. Recovery stops at the current assignment boundary. Unsaved streaming deltas cannot be reconstructed. Settlement writes the outbox and releases the claim together. Redelivery reuses the notification ID and checks the parent-child relationship.

The dashboard separates configured routing from the agent, model and variant recorded on the producing message. This metadata describes the runner's selection; missing evidence is unknown. Independent verification still matters.

## Historical comparison

The offline desktop replay simulates ten follow-ups against the bridge and provider error classifier. The baseline is `90b4c4dfe3`. Each row uses the same fixture.

| Configuration | Clean reports | Stream errors | Mock bridge runs | Thread keys |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 6 | 44 | 94 | 1 |
| Updated classifier alone | 6 | 4 | 14 | 1 |
| Updated bridge alone | 10 | 0 | 10 | 10 |
| Both changes | 10 | 0 | 10 | 10 |

Using the actual child session ID keeps each conversation on its own thread. Tool and completion checks share one repair. Eligible pre-submit failures have a separate retry. Terminal errors in a successful HTTP stream no longer restart the whole step.

A bridge run is not an upstream request count. `witnessedRequests` sums observed counts, including observed zeroes, and is `null` without observations. A positive `unwitnessedRuns` means coverage is incomplete. The replay cannot establish live throughput, cost or savings.

## Verification

Use the pinned Bun version. The repository checks, `packages/script` tests and `test/swarm-profiles.test.ts` run on #129 alone.
For the combined checks below, use a checkout containing the companion changes:

- Desktop replay, bridge, AI and Core terminal-error tests: #126.
- Core report recovery: #127. Core assignment controls, live skill and server flag: #128.
- App dashboard unit and Playwright tests: #130 with #127 and #128 for report attribution and the flag.

Run each command from the indicated directory.

| Directory | Command |
| --- | --- |
| Repository root | `bun run check` and `bun run lint:changed origin/dev` |
| `packages/script` | `bun run test` |
| `packages/desktop` | `bun --preload ./test/preload.ts ./script/swarm-replay.mjs` |
| `packages/desktop` | `bun test --timeout 30000 --only-failures ./src/main/wpp-bridge` |
| `packages/ai` | `bun test test/provider-error.test.ts` |
| `packages/core` | `bun run script/test.ts test/session-runner.test.ts test/subagent-report.test.ts test/subagent-completion.test.ts test/session-store.test.ts test/session-step-bridge-terminal-error.test.ts test/tool-subagent.test.ts test/plugin/skill.test.ts test/job.test.ts test/swarm-profiles.test.ts test/session-runner-retry.test.ts test/session-execution.test.ts --only-failures` |
| `packages/server` | `bun test test/flag.test.ts` |
| `packages/app` | `bun test --conditions=browser --isolate --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts ./src/session/swarm` |
| `packages/app` | `bunx playwright test timeline-stream.spec.ts --grep 'opens the swarm dashboard'` |

The combined changes passed the repository checks, focused package suites, offline replay and keyboard/interrupt regression in Chrome. The timeline benchmark was inconclusive. No live provider evaluation was used.
