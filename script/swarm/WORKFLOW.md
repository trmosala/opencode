# Swarm workflow example

A small, offline, reproducible walk-through. It takes one versioned shared brief through `plan.ts`, which decides what may launch, and `evaluate.ts`, which reports what happened. Field references are in [README.md](README.md) and the doc comments of [plan.ts](plan.ts). A larger evaluator input is in [fixture.json](fixture.json). This page does not repeat them.

**Provenance.** Every JSON input below is synthetic and written inline. No provider, model, session or browser is involved. The CLI outputs shown were produced by actually running the block below. They show what the CLIs compute from synthetic input. They are not evidence of real swarm behaviour. The evaluator input is marked `"provenance": "simulated"`, and the report echoes that label.

## Scenario

- **Brief v1** (`brief-v1`): audit token handling in `src/auth`.
- **Three assignments.** Each one has explicit ownership:
  - `explore-auth` reads the `src/auth` subtree.
  - `verify-claim` reads `src/auth/token.ts`. It depends on `explore-auth`.
  - `fix-auth` writes `src/auth/token.ts`. It depends on `verify-claim`.
- **Disputed claim.** The explorer reports _"token refresh skips the expiry check"_. The lead disputes it. Instead of acting on it, the lead does two things:
  - bumps the brief to **v2**, adding the claim as an evidence reference;
  - has an independent reviewer re-read the cited lines before any write is allowed.

## Run it

Run from the repository root with Bun 1.4.4. Set `BUN` to the binary path if the `bun` on `PATH` is a different version.

<!-- example:start -->

```sh
BUN="${BUN:-bun}"
ASSIGNMENTS='[
  {"id":"explore-auth","role":"explore","agent":"explore","budget":{"toolCalls":10},
   "owns":[{"path":"src/auth","scope":"subtree","access":"read"}]},
  {"id":"verify-claim","role":"review","agent":"review","budget":{"toolCalls":5},"dependsOn":["explore-auth"],
   "owns":[{"path":"src/auth/token.ts","scope":"file","access":"read"}]},
  {"id":"fix-auth","role":"build","agent":"build","budget":{"toolCalls":20},"dependsOn":["verify-claim"],
   "owns":[{"path":"src/auth/token.ts","scope":"file","access":"write"}]}
]'

# 1. Wave 1 on brief v1: nothing is running yet.
"$BUN" script/swarm/plan.ts <<EOF
{"version":1,"brief":{"version":1,"ref":"brief-v1"},"concurrency":2,"assignments":$ASSIGNMENTS}
EOF

# 2. After the claim is disputed: brief v2, explorer finished, reviewer still running on v1.
"$BUN" script/swarm/plan.ts <<EOF
{"version":1,
 "brief":{"version":2,"ref":"brief-v2","evidence":["claim-1: refresh skips expiry check (disputed)"]},
 "concurrency":2,"assignments":$ASSIGNMENTS,
 "running":[{"id":"verify-claim","brief":1}],
 "finished":[{"id":"explore-auth","status":"complete"}]}
EOF

# 3. Evaluate the two workers' sanitized tool records: the explorer's evidence read and the reviewer's check.
"$BUN" script/swarm/evaluate.ts <<'EOF'
{"provenance":"simulated","workers":[
  {"id":"w-explore","assignment":{"id":"explore-auth","route":"explore","budget":{"toolCalls":10}},
   "report":{"status":"complete"},"labels":{"c1":"evidence"},
   "messages":[{"type":"assistant","agent":"explore","content":[{"type":"tool","id":"c1","name":"read",
     "returned":{"start":1,"end":80},"state":{"status":"completed","input":{"path":"src/auth/token.ts","offset":1,"limit":80}}}]}]},
  {"id":"w-review","assignment":{"id":"verify-claim","route":"review","budget":{"toolCalls":5}},
   "report":{"status":"complete"},"labels":{"c2":"verification"},
   "messages":[{"type":"assistant","agent":"review","content":[{"type":"tool","id":"c2","name":"read",
     "returned":{"start":40,"end":59},"state":{"status":"completed","input":{"path":"src/auth/token.ts","offset":40,"limit":20}}}]}]}
]}
EOF
```

<!-- example:end -->

## Results

These were recorded with Bun 1.4.4 and all three commands exited 0. Both CLIs are pure, so the same input gives the same output. Only the decisive fields are shown.

**1. Wave 1 (brief v1).** Only the explorer launches. The two waits show dependency and ownership working together. A write to `token.ts` falls inside the explorer's read of the `src/auth` subtree.

```json
"launch": [{ "id": "explore-auth", "brief": 1, ... }],
"waiting": [
  { "id": "verify-claim", "reasons": ["dependency explore-auth is pending"] },
  { "id": "fix-auth", "reasons": ["dependency verify-claim is pending",
      "conflicts with explore-auth in this wave on src/auth/token.ts"] }
]
```

**2. After the dispute (brief v2).** Nothing new launches. The writer still waits for the reviewer. `stale` flags the reviewer because it was briefed on v1, so the lead must send it the v2 delta, which is the disputed claim, by its sessionID.

```json
"brief": { "version": 2, "ref": "brief-v2", "evidence": ["claim-1: refresh skips expiry check (disputed)"] },
"launch": [],
"waiting": [{ "id": "fix-auth", "reasons": ["dependency verify-claim is running",
    "conflicts with running verify-claim on src/auth/token.ts"] }],
"stale": ["verify-claim"]
```

**3. Evaluation (simulated).** The reviewer's read of lines 40–59 overlaps the explorer's read of lines 1–80. It therefore counts as `corroborating`, not as a duplicate.

```json
"provenance": "simulated",
"repeatReads": { "assessed": 2, "duplicate": 0, "groups": [] },
"verification": { "declared": 1, "corroborating": 1 },
"contribution": { "contributing": 1, "coverage": 0.5, "assignmentsCompleted": 2, "assignmentCoverage": 1 },
"routing": { "agent": { "matched": 2 }, "model": { "unknown": 2 } },
"budget": { "within": 2, "breached": 0 }
```

How to read these numbers:

- **Corroboration.** A count of 1 means only that the check covered the cited lines. Overlap does not prove the two workers agreed. The verdict itself comes from the reviewer's report, and in this example that verdict is simulated.
- **`model: unknown`.** No assignment requested a model, and the planner never chooses one.
- **`coverage: 0.5`.** Only the explorer labelled a call as `evidence`.

## Decision record

| Field    | Value                                                                                                                                                     |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Brief    | v2 (`brief-v2`)                                                                                                                                           |
| Claim    | claim-1: "token refresh skips the expiry check". Disputed by the lead.                                                                                    |
| Check    | `verify-claim` re-read `src/auth/token.ts` lines 40–59 and corroborated the explorer's lines 1–80 (real evaluator output computed from simulated records) |
| Decision | Hold `fix-auth` until `verify-claim` reports `complete` with a verdict. Simulated: no real reviewer ran.                                                  |
| Why      | The writer's ownership overlaps both earlier claims, and acting on an unverified claim risks a wrong fix                                                  |

## Handover record

- **State:** brief v2.
  - `explore-auth`: complete.
  - `verify-claim`: running, briefed on v1, so the delta must be sent.
  - `fix-auth`: waiting.
- **Next:** when `verify-claim` finishes, rerun step 2 with it under `finished`.
  - If it reports `complete`, `fix-auth` launches alone with write ownership of `src/auth/token.ts`.
  - If it reports `partial` or `blocked`, it appears under `incomplete` and `fix-auth` keeps waiting.
- **Evidence:** the three CLI outputs above. They are measured as CLI behaviour on synthetic input. They are not swarm results.
- **Limits:** the CLIs never read files, call models or judge whether a claim is true.
