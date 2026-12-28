# Swarm role profiles (example, opt-in)

[Planner](PLAN.md) · [Evaluator](README.md) · [Implementation and verification](HANDOVER.md)

`profiles.example.json` defines three V2 subagents for a swarm lead. It contains one investigation profile, one
implementation profile and one independent verification profile. Nothing loads this file. OpenCode reads agents only
from configuration files such as `opencode.jsonc` and from `agent(s)/*.md` in config directories, so the example
changes nothing until you copy it.

| Agent               | `steps` | Adds `deny` for                                              | Keeps inherited                |
| ------------------- | ------- | ------------------------------------------------------------ | ------------------------------ |
| `swarm-investigate` | 15      | `edit` (edit, write, patch), `shell`, `subagent`, `question` | read, grep, glob, web tools    |
| `swarm-implement`   | 40      | `webfetch`, `websearch`, `subagent`, `question`              | read, search, edit, shell      |
| `swarm-verify`      | 20      | `edit`, `subagent`, `question`                               | read, search, shell, web tools |

## Enable in one project

Copy the `agents` object into the project's `.opencode/opencode.jsonc` (or `opencode.jsonc`), merging it with any
existing `agents` entry. Do not add it to `~/.config/opencode`, which would enable it for every project. Then ask the
lead to delegate, for example: "Use swarm-investigate to map the retry path, then swarm-implement, then swarm-verify."
The lead's `subagent` permission must allow these IDs. The built-in `build` agent allows them.

To disable the profiles, remove the entries or set `"disabled": true` on each one.

## Rules the profiles follow

- **No permission escalation.** Agent rules apply after global `permissions`, and the last matching rule wins. A
  profile `allow` could therefore override a stricter user rule, such as `read` on `*.env` set to `ask`. For that
  reason the profiles add only `deny` rules. Each role can do at most what the user's existing rules already allow.
- **Inherited model.** No profile sets `model`, so each child uses the model of the parent session.
- **Base prompt kept.** No profile sets `system`. A non-empty `system` would replace the provider's base prompt. The
  lead's brief carries the role instructions, and `description` tells the lead which profile to choose.

## Explicit model and variant

To pin one role, add a later entry for the same ID. Scalar fields replace earlier values, and permission rules are
appended:

```jsonc
{
  "agents": {
    "swarm-verify": { "model": "anthropic/claude-sonnet-5-5#high" },
  },
}
```

The expanded form is equivalent:

```jsonc
{
  "agents": {
    "swarm-verify": {
      "model": { "providerID": "anthropic", "model": "claude-sonnet-5-5", "variant": "high" },
    },
  },
}
```

Use a provider, model and variant that exist in your model list. Omit `#variant` to use the model's default
variant. A pinned model removes inheritance for that role only. Using a different model for verification gives a more
independent check, but adds a separate cost and availability dependency.

## Limitations

- `steps` counts model steps, not tool calls. One step may make several parallel tool calls. On the last step,
  OpenCode disables local tools and asks for a text summary. New user input resets the step allowance.
- For a separate per-prompt limit, pass the remaining [planned allocation](PLAN.md) as `maxToolCalls` to
  `subagent` (1–100). The runner charges parallel and failed local calls. A new user prompt replaces the limit;
  omitting it restores ordinary tool access subject to permissions. Use `reportOnly: true` on an existing child
  for a text-only follow-up, without `maxToolCalls`.
- Deny-only scoping cannot express "only these tools". MCP, plugin and Code Mode tools that the profiles do not name
  keep their inherited effect. To lock a role down fully, add your own `deny` rules for those actions.
- `shell` is command text, not a sandbox. The verifier and implementer can still change files through shell commands
  if your rules allow shell. Deny `shell` or set it to `ask` for stricter control.
- Model routing is runner metadata. It is not independent proof of the remote model. Check reported routes with
  [the evaluator](README.md).
- The profiles do not launch workers, choose teams or enforce ownership. The lead still decides assignments.

## Tests

```sh
cd packages/core && bun run script/test.ts test/swarm-profiles.test.ts
```

The test decodes the example with the config schema and loads it through the real agent config loader in an
in-memory fixture. It checks step budgets, scoped permissions, inherited models, a stricter global rule that is not
escalated, and an explicit model with a variant.
