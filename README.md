# dsh-budget-guard

A Cordis bundle for DeepSeek Harness: a per-turn budget fuse with tiered soft/hard limits and schema-aware handoff hints. It has no client bundle and no runtime dependencies beyond Node built-ins.

## Install from GitHub

```sh
dsh plugin --profile desktop add github:GarinZ/dsh-budget-guard#v1.3.0
```

Restart DSH after installing so the profile loader picks up the new bundle. `dsh plugin` forwards its arguments to pnpm in the profile directory; a public GitHub tag therefore installs without an npm release.

To remove it:

```sh
dsh plugin --profile desktop remove @garinz/dsh-budget-guard
```

### Updating

Re-add the new tag (or commit) and restart:

```sh
dsh plugin --profile desktop add github:GarinZ/dsh-budget-guard#v1.3.1
```

A git dependency is resolved when it is added. If you deliberately track a branch instead of a tag, `dsh plugin --profile desktop update @garinz/dsh-budget-guard` refreshes it through pnpm. Pinned tags are the reproducible choice.

## Behaviour

Measured per turn (the loop's 1-based step counter, reset at each `turn/start`) and the `inputTokens` of the most recent `assistant/message`:

| tier | soft | hard |
| --- | --- | --- |
| root | 60 steps / 120_000 tokens | 140 steps / 165_000 tokens |
| long-run root (`[LONG-RUN]`) | 100 / 135_000 | 200 / 180_000 |
| child / subagent | 50 / 110_000 | 80 / 140_000 |

- **soft** — inject ONE `[BUDGET-SOFT]` notice into the next model step. The notice is a durable `user/message` with source `{kind:'budget-guard', form:'notice'}`, so it is persisted and reaches the model once.
- **hard** — deny write-capable tools and bash with the reason `[BUDGET-HARD]`. Denied tool calls surface to the model as an error tool result. Read-only tools keep working.

## Automatic handoff

The guard does not hardcode handoff's modes or arguments. When it builds a soft notice or a root hard deny reason, it reads the live `handoff_session` definition from the DSH tools registry and appends the capabilities it finds: the `mode` enum, the `history` enum, and the remaining parameter names. The model then chooses the call from that list and handoff's own parameter descriptions.

This keeps the two plugins decoupled: handoff can add or rename a mode (for example `takeover`) without a guard release, and the guard can run against any mounted handoff version. If no `handoff_session` tool is registered, the root hard reason degrades to "write the brief and stop" instead of naming a mode that does not exist.

The guard does not inspect goals or validate the `mode` argument. It only injects text; the model chooses the mode from the discovered list and the tool description. This is a prompt constraint, not a hard guarantee: an explicit `copy` remains legal for manual forks. The guard never calls handoff, never reads its state, and never shares a service with it.

## Hard-mode allowlist

Allowed while hard is active (read-only paths only):

| tool | condition |
| --- | --- |
| `bash` | read-only `git status` with whitelisted flags only (see below) |
| `write` / `edit` | relative path ending `refactor/handoffs/<single-file>.md`, or a path under `~/.dsh/bus` / `.agent-bus` |
| `apply_patch` | every `*** Update/Add/Delete File:` target satisfies that handoff rule |
| `run_code` / `handoff_session` | always allowed so the model can wrap up and hand off |
| everything else | not a write tool (read/grep/glob/read_image/...) |

Hard-mode `bash` accepts only `git status`, an optional `-C <plain-dir>`, and the read-only flags `-s`, `--short`, `-b`, `--branch`, `--porcelain[=v1]`, `-u`, `--untracked-files=no|normal|all`, `-uno|-unormal|-uall`. Any `;`, `&`, `|`, `>`, `<`, backtick, `$`, CR, LF or NUL in the command refuses it, so `git status && ...` and `git status; ...` are denied. Handoff paths must be relative and end with `refactor/handoffs/<single-file>.md`; absolute paths, Windows drive letters and any `..` segment are refused.

Denied while hard: `bash` (other commands), `write`, `edit`, `apply_patch`, and any `terminal*` / `job*` execution tool. If a `tools/pre-execute` call carries no `exec.agent.session.id`, the guard does not guess a session: write-capable tools are refused (`missing-session-id`) while read-only tools still pass, so one missing id neither bypasses nor leaks across concurrent sessions.

## Escape hatches

- Launch env `DSH_BUDGET_GUARD=off` — plugin loads but registers nothing.
- A message prefixed `!nobudget` disarms the guard for that whole session (logged as `disarmed`).

## Configuration

The bundle patch sets a `budget-guard` row with an empty config; the tier defaults above apply. A profile patch targeting row id `budget-guard` replaces that config wholesale.

Optional `logFile` (or env `DSH_BUDGET_GUARD_LOG`) writes JSONL evidence:

```yaml
- id: budget-guard
  config:
    logFile: /absolute/path/to/budget-guard.jsonl
```

Events: `plugin-loaded`, `soft-reminder`, `hard-armed`, `hard-deny`, `missing-session-id`, `disarmed`.

Flat fields `softSteps`, `softTokens`, `hardSteps`, `hardTokens` apply to every tier; `root`, `longRunRoot`, and `child` override one tier. Env overrides use `DSH_BUDGET_GUARD_SOFT_STEPS`, `_SOFT_TOKENS`, `_HARD_STEPS`, `_HARD_TOKENS`.

## Tests

```sh
node --test budget-guard.test.mjs
```

No install step is required; the test file imports `index.js` directly.

## License

MIT
