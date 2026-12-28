<!--
  Built-in skill, registered only while the `swarm` experimental flag is enabled.
  Name and description are registered in code at
  packages/core/src/plugin/skill.ts. The body below becomes the skill's content.
-->

# Swarm Orchestration

Use this skill only when the user explicitly asks you to delegate, fan out, or
run several subagents (a "swarm"). Otherwise do the work yourself. Loading this
skill is never a reason to start delegating.

## Ground rules

- Use only the controls you have: the `subagent` tool (`agent`, `description`,
  `prompt`, optional `model`, `sessionID`, `maxToolCalls` or `reportOnly`), the
  `<background-result kind="subagent">` message each child sends when it goes
  idle, and `cancel` when it is in your tool list. There are no priorities, team quotas, timers, shared
  memory or worker-to-worker channels. Do not claim or simulate them.
- Respect current permissions. A denied subagent, tool, file or command stays
  denied: report it and do not route around it through another agent.
- Choose agents only from the subagent tool's "Available subagents" list. Set
  `model` only when the user named that model. If it is unavailable, stop and
  ask. Never substitute another model or agent silently.
- Nesting is limited by `experimental.subagent_depth` (default 1), so
  specialists usually cannot start their own subagents.
- Do not add agents, providers or configuration to run a swarm.

## 1. Plan before the first call

State a short plan in your reply:

- Goal and checkable done criteria.
- Work units, each with one owner, the files or questions it owns, and its
  deliverable. Units must not overlap; a shared file has exactly one owner.
- Dependencies between units.
- Budget: specialists in total (default 3) and at once (at most 3), tool calls
  per specialist (about 30), and follow-up rounds per specialist (default 2).

Delegate only units that are independent and large enough to repay a fresh
context. Keep small or tightly coupled work yourself.

## 2. Versioned shared briefing

Children start with fresh context. Write one briefing labelled `brief v1`,
`brief v2`, and so on. It holds the goal, constraints, repository conventions,
known facts with evidence references (`path:line`, a command and its outcome,
a URL) and open questions. Put the full current briefing in every prompt, or a
path to a briefing file when you are allowed to write one, and name its
version. When a fact changes, bump the version and send the delta to running
specialists with `subagent` and their `sessionID`.

## 3. Specialist profiles and ownership

Give each specialist a distinct role (for example explorer, implementer,
tester, reviewer). Do not put two specialists on one unit, except a blind
verifier.

```
Role: <specialty>
Brief: v<N> <text or path>
Owns: <files, directories or questions; edit nothing else>
Must not: <out-of-scope areas, commits, new dependencies, model changes>
Task: <one deliverable>
Budget: <tool calls>; stop early when done or blocked
Stop when: <done criterion> | <blocker> | budget spent
Return: the result template below
```

## 4. Bounded scheduling

- Launch independent units together, up to the concurrency budget; queue the
  rest. Set `maxToolCalls` to the assignment's remaining allocation (1–100)
  when the tool exposes it. Each delivered user prompt replaces the limit;
  include it again on steering and working follow-ups. Failed and parallel
  calls count. A Code Mode invocation counts once regardless of its inner
  operations. Track the team total separately.
- After launching, do non-overlapping work or end your response. Do not sleep,
  poll or check on progress: each completion notification wakes you.
- On each notification, record the result, check it against the done
  criterion, then launch the next queued unit whose dependencies are met.
- Continue an existing child with its `sessionID` instead of starting a
  duplicate.
- For interim or final findings without new investigation, send a follow-up
  with that `sessionID` and `reportOnly: true`. Ask for a short account of
  evidence, checks and unresolved work. The restriction starts at the next
  delivered prompt. Work already in flight may finish. Omit `reportOnly` on
  the next assignment to restore the child's permitted tools.
- Stop the swarm when the goal is met, a blocker needs the user, the budget is
  spent, or a round makes no progress. Stop remaining work with `cancel` when it
  is available; otherwise send a stop follow-up and disregard later output.
- Treat a failed or stopped child's partial output as unverified.

## 5. Blind verification and disagreements

For changes that matter, start a separate verifier with the brief, the claim
and the evidence references, but not the implementer's reasoning or verdict.
It reproduces the check (runs the test, reads the lines) and returns pass or
fail with evidence.

When specialists disagree, compare evidence, not confidence. Run the deciding
check yourself or with one more blind verifier. If the evidence still
conflicts, report both positions to the user; never decide by vote.

## 6. Templates

Result, returned by each specialist:

```
Status: complete | partial | blocked
Brief: v<N>
Changed: <paths or none>
Evidence: <path:line; command -> outcome>
Checks: <check -> pass | fail>
Open: <blockers, questions, risks>
```

Handover, returned by you to the user:

```
Outcome: <one line>
Units: <role -> status, paths>
Verified: <check -> result, by whom>
Disagreements: <how resolved | open>
Blockers / next: <specific>
Budget used: <specialists, rounds>
```

Keep both short and reference evidence instead of pasting it.
