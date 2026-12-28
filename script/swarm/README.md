# Swarm evaluator

[Planner](PLAN.md) · [Worked example](WORKFLOW.md) · [Role profiles](PROFILES.md) · [Implementation and verification](HANDOVER.md)

## Reporting replay

Requires the desktop bridge and replay script from [#126](https://github.com/trmosala/opencode/pull/126).
Run from the worktree root. This command uses the desktop test preload for Electron and an in-memory WPP worker.

```sh
cd packages/desktop
bun --preload ./test/preload.ts ./script/swarm-replay.mjs
```

Ten simulated children use one parent and the same model. Seven prompts come from the incident and three are
additional reporting controls. The replay drives the streaming bridge, feeds its error frames through the AI
classifier and consumes Core's retry decisions without sleeping. It checks the full text of every successful report,
the finish signal, selected route, worker call count and distinct thread keys. It makes no provider requests.
The [checkpoint](HANDOVER.md#historical-comparison) records the comparison with the original code.

## Evaluator

Offline, dependency-free evaluator for multi-worker (swarm) runs. It reads sanitized per-worker JSON on stdin and
prints aggregate metrics. It makes no network calls and reads no sessions, transcripts or services.

```sh
bun script/swarm/evaluate.ts < script/swarm/fixture.json
```

## Input

```jsonc
{
  "provenance": "measured" | "simulated", // optional; echoed, otherwise "unknown"
  "workers": [
    {
      "id": "opaque-worker-id", // unique
      "assignment": {
        "id": "opaque",
        "route": "explore", // optional; compared with assistant `agent`
        "model": "providerID/modelID#variant", // optional; `#variant` optional, parsed like V2 Model.Ref.parse
        "budget": { "toolCalls": 4 }, // optional; non-negative integer
      },
      "report": { "status": "complete" | "partial" | "failed" }, // optional; absent = missing
      "labels": { "<tool call id>": "evidence" | "verification" }, // optional
      "messages": [/* V2 Session.Message entries; only type "assistant" is read */],
    },
  ],
}
```

Assistant messages may carry V2 `model` (`Model.Ref`: `providerID`, `id`, optional `variant`). Tool calls are V2
`Session.Message.Assistant.Tool` parts. Sanitize before use: replace text and tool output with placeholders.

Input is rejected, naming the field but never its value, for: duplicate worker IDs; invalid budgets; malformed tool
records (non-string `id`/`name`, unknown `state.status`, `input` not a string when streaming or not an object
otherwise, `error` missing on `error` or present on another status, non-numeric `time.created`); duplicate tool call
IDs within a worker; a non-string assistant `agent`; an assistant `model` that is not a `Model.Ref`; an
unparsable `assignment.model`.

## Metrics

- `toolCalls`: totals by status and built-in tool name (others are `other`).
- `fileReads`: completed `read` calls only. `duplicateRate` divides cross-worker duplicates by assessed reads
  (including independent checks), rounded to three decimals or `null` with no assessed reads. Completed reads
  missing either a usable path or a valid returned range are unassessed. Before redacting the output, add
  `"returned": { "start": 4, "end": 5 }` to the tool part alongside `state` for lines 4–5 (inclusive, one-based).
  Omit it if unknown. Requested offsets and limits can differ from the result after EOF or byte truncation.
- `repeatReads`: completed `read` calls whose line range overlaps, and `grep`/`glob` calls with the same parameters
  (ignoring `limit`), made earlier by a different worker. Groups are candidates for one owner sharing findings.
- `verification`: completed checks that overlap a different worker's primary investigation count as `corroborating`
  in either order. Checks never make a primary investigation redundant. Overlap does not prove agreement.
- `errors`: transient (408, 429, 5xx or timeout, rate-limit, network and overload types), deterministic
  (`permission.rejected`, `tool.input-json`, `provider.unsupported-operation`, `NotFound`, `InvalidInput`,
  `InvalidArgument`, `ValidationError`, `PermissionDenied`) or unclassified (including generic `tool.execution`).
  A repeated deterministic error requires the same tool, input, error type and status.
  `tool.input-json` failures with an empty input count toward the deterministic total only:
  Core stores `{}` when it cannot parse the original arguments.
- `reports`, `contribution` (evidence-labelled workers; assignments with a complete report), `budget` (local calls
  per assignment vs `budget.toolCalls`). Preserve the optional boolean `executed` on tool parts: `true` means
  provider-run, included in totals but excluded from budgets. Workers sharing an assignment share one budget. Conflicting explicit
  limits are rejected, including conflicts with a zero limit. Labels must reference that worker's own tool calls.
- `routing.agent`: assignment `route` vs assistant `agent`. A known mismatch wins. Missing agent or model
  evidence on any assistant message prevents a confirmed match for that field.
- `routing.model`: assignment `model` vs each assistant `model`. Provider or model ID differs: `mismatched`. Both
  name a variant and they differ: `variantMismatched`. Assignment names a variant the message omits: `unknown`. An
  assignment without a variant accepts any. A worker takes its worst message outcome.

Absent evidence is `unknown` or `null`, never inferred.

## Output IDs

IDs are report-local and sequential: `w<n>` is the n-th input worker, `a<n>` the n-th distinct assignment, `g<n>`
the duplicate groups ordered by duplicate count, then first occurrence. They are deterministic for the same input,
reveal nothing about input values, and are not comparable across reports.

## Measured vs simulated

`fixture.json` is synthetic (`"provenance": "simulated"`). Its numbers prove the arithmetic, not swarm behaviour.
Only input exported from real runs and marked `measured` yields measured results.

## Repeatable benchmark

Run `bun script/swarm/benchmark.ts` from the worktree root. It passes synthetic assignments through the planner
and evaluates only the workers scheduled in each wave. It does not launch workers or contact providers.

| Scenario               | Check                                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Single investigator    | One wave, one completed read                                                                                                           |
| Parallel investigation | Three reads: one original, one duplicate and one independent check                                                                     |
| Three implementers     | Two waves (2 + 1); independent work proceeds while the second writer waits                                                             |
| Disputed ownership     | Ask the planner whether both writers may start on the same file                                                                        |
| Ten reviewers          | Waves of 3 + 3 + 3 + 1; six complete reports and four partials leave the plan unfinished                                               |
| Fault injection        | A failed predecessor blocks its dependent. Repeated deterministic errors, a timeout, a budget overrun and variant drift remain visible |

The tools, outcomes and routes are fixtures. The planner and evaluator run real code. A repeated read after
an edit may be necessary; inspect the evidence before counting it as waste. A separate core test in
`packages/core/test/subagent-report.test.ts` exercises ten siblings and four follow-ups through persisted
settlement and inbox delivery. Neither check measures remote reliability or cost.

## Tests

```sh
cd script/swarm && bun test
```

## Limitations

- Order uses `time.created`, then input order. Overlap only applies to `read`; renamed paths are not linked.
- Error classification is heuristic on `error.type` and `error.status`.
- Validation mirrors the V2 shapes by hand; it does not import `@opencode/schema`.
