# Swarm planner

Offline, dependency-free wave planner for a swarm lead. It uses the vocabulary of
`packages/core/src/plugin/skill/swarm.md`: a versioned brief, one owner per unit, dependencies and bounded scheduling.
It reads JSON on stdin and prints the next wave. It is pure, with no network, model calls, sessions or files. It never
chooses an agent, model or provider.

```sh
bun script/swarm/plan.ts < input.json
```

## Input

- `version`: `1`.
- `brief`: `{ version, ref, evidence? }`. `ref` names the current brief, and `evidence` holds references such as
  `path:line` or a command and its outcome. Both are echoed unchanged.
- `concurrency`: specialists at once, from 1 to 3.
- `assignments`: units in priority order. Each has an `id` (lowercase letters, digits and hyphens), `role`, `agent`,
  an optional `model`, `owns`, an optional `dependsOn` and `budget.toolCalls` (1 to 100).
- `owns`: claims of the form `{ path, scope: "file" | "subtree", access: "read" | "write" }`. Paths are relative POSIX
  paths without `.`/`..` segments, globs, backslashes or a leading `/` or `~`.
- `running`: `[{ id, brief }]`, the units already launched and the brief version each received.
- `finished`: `[{ id, status }]`, where `status` comes from the result template: `complete`, `partial` or `blocked`.
- `teamBudget`: optional `{ toolCalls }`, a positive integer ceiling for the whole team. Input is rejected when the
  `budget.toolCalls` of all assignments, whether pending, running or finished, add up to more than the ceiling.
  Without it, input and output are unchanged.

## Rules

- Pending units, which are neither running nor finished, are considered in input order. Free slots are `concurrency`
  minus the number of running units.
- A dependency releases a dependent only when it finished `complete`. `partial` and `blocked` units keep their dependents
  waiting and are listed in `incomplete` for the lead to resolve.
- A file claim covers its path. A subtree claim covers its path and every descendant. Two claims conflict when one
  covers the other's path and either one writes. A unit waits while it conflicts with a running unit or with an earlier
  unit in the same wave.
- `launch` copies `agent` and `model` verbatim and adds the current brief version. `stale` lists running units briefed on
  an older version, which need the delta. `done` is true when every assignment finished `complete`.
- Invalid input is rejected: unknown or duplicate IDs, self or unknown dependencies, cycles, invalid paths, missing
  agents, out-of-range budgets or concurrency, and IDs listed as both running and finished.

## Applying a wave

For a new child, pass `launch[i].budget.toolCalls` as `maxToolCalls` on the `subagent` call. On a working
follow-up, pass only the remaining allocation. The latest delivered user prompt replaces the allowance;
enqueuing a prompt does not change in-flight work. At zero, use `reportOnly: true` with the existing `sessionID`
instead of supplying a numeric limit.

The runner reserves local calls in stream order, including failed attempts, and checks persisted calls after
compaction. A Code Mode invocation counts once. Provider-executed tools, operations inside a tool and calls in
other sessions are outside that limit. The planner does not launch workers or automatically apply its allocations.

`teamBudget` is a reservation check made before any wave launches, not enforcement. It adds up allocations, not calls
spent. A running or finished unit keeps its full reservation even when it used fewer calls, so a re-plan cannot
reclaim unused calls. Each child is still limited only by its own `maxToolCalls`. Nothing tracks a team-wide total
while children run or stops one child because of another's usage. Extra follow-up allowances the lead grants beyond
`budget.toolCalls` and calls outside the per-child limit are not counted either. Dynamic team-wide enforcement would
need support in the runner.

## Example

`explore` is running on brief v1 and reads `packages/core/src/session`. With one free slot, `test` launches with its
requested model. `implement` and `docs` wait on the running read, including the child path `README.md`. `verify` waits
on its dependencies.

```json
{
  "version": 1,
  "brief": {
    "version": 2,
    "ref": "notes/brief-v2.md",
    "evidence": ["packages/core/src/plugin/skill/swarm.md:70"]
  },
  "concurrency": 2,
  "assignments": [
    {
      "id": "explore",
      "role": "explorer",
      "agent": "explore",
      "owns": [{ "path": "packages/core/src/session", "scope": "subtree", "access": "read" }],
      "budget": { "toolCalls": 20 }
    },
    {
      "id": "implement",
      "role": "implementer",
      "agent": "general",
      "owns": [{ "path": "packages/core/src/session", "scope": "subtree", "access": "write" }],
      "dependsOn": ["explore"],
      "budget": { "toolCalls": 30 }
    },
    {
      "id": "docs",
      "role": "writer",
      "agent": "general",
      "owns": [{ "path": "packages/core/src/session/README.md", "scope": "file", "access": "write" }],
      "budget": { "toolCalls": 10 }
    },
    {
      "id": "test",
      "role": "tester",
      "agent": "general",
      "model": "cookiemonster/CM_Opus5.5-Medium",
      "owns": [{ "path": "packages/core/test/session.test.ts", "scope": "file", "access": "write" }],
      "budget": { "toolCalls": 30 }
    },
    {
      "id": "verify",
      "role": "verifier",
      "agent": "general",
      "owns": [{ "path": "packages/core/src/session", "scope": "subtree", "access": "read" }],
      "dependsOn": ["implement", "test"],
      "budget": { "toolCalls": 15 }
    }
  ],
  "running": [{ "id": "explore", "brief": 1 }]
}
```

Output:

```json
{
  "brief": {
    "version": 2,
    "ref": "notes/brief-v2.md",
    "evidence": ["packages/core/src/plugin/skill/swarm.md:70"]
  },
  "launch": [
    {
      "id": "test",
      "role": "tester",
      "agent": "general",
      "model": "cookiemonster/CM_Opus5.5-Medium",
      "brief": 2,
      "owns": [{ "path": "packages/core/test/session.test.ts", "scope": "file", "access": "write" }],
      "dependsOn": [],
      "budget": { "toolCalls": 30 }
    }
  ],
  "waiting": [
    {
      "id": "implement",
      "reasons": ["dependency explore is running", "conflicts with running explore on packages/core/src/session"]
    },
    { "id": "docs", "reasons": ["conflicts with running explore on packages/core/src/session/README.md"] },
    { "id": "verify", "reasons": ["dependency implement is pending", "dependency test is pending"] }
  ],
  "stale": ["explore"],
  "incomplete": [],
  "done": false
}
```

`plan.test.ts` parses both blocks and checks that the planner still produces this output.

## Tests

```sh
cd script/swarm && bun test plan.test.ts
```
