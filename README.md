# dsh-persistent-mode

[![tests](https://github.com/Lob0Garou/dsh-persistent-mode/actions/workflows/tests.yml/badge.svg)](https://github.com/Lob0Garou/dsh-persistent-mode/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Multi-round autonomous execution for DeepSeek Harness (DSH) with an operator-only
verification gate, restart-safe per-session state, read-only specialist teams, and
interruptible waits.

A DSH Cordis plugin. Zero external runtime dependencies. Node.js >= 22.

## What it adds

- **Operator-only verification gate.** `/persistent verify <command>` fixes a completion
  check that `persistent_finish` runs automatically. The run completes only on exit 0, and
  no model-callable tool can change, clear, or bypass the command.
- **A persistent loop with budgets.** Rounds continue until the objective is verified,
  the operator stops the run, the round/time budget is spent, or consecutive errors trip
  the limit. Defaults: 50 rounds, 120 minutes, 3 consecutive errors.
- **Read-only parallel specialists.** `persistent_team` dispatches workers restricted to
  `read`, `read_image`, `glob`, and `grep`. `--agents K` bounds total worker attempts;
  the host config bounds parallel workers.
- **Interruptible waits.** `persistent_wait` sleeps inside a run instead of polling across
  turns and wakes early on a user message.
- **Restart-safe state.** Active runs persist to JSON. After a restart they restore as
  `paused (restarted)` and never auto-resume.
- **Native controls in the composer.** `/persistent` exposes status, start, verify, pause,
  resume, stop, and help. A `/goal` run owns the mode: starting persistent mode while a
  goal run is active is refused.
- **Bundled skill.** The plugin ships `skills/persistent-mode/SKILL.md` so the agent knows
  the loop and its operator controls.

## Install

Requirements: DSH (`dsh --version` tested with `0.2.2-rc.5`) and Node.js >= 22.

Install into a DSH profile from GitHub:

```powershell
dsh plugin --profile web add github:Lob0Garou/dsh-persistent-mode
```

The package ships `cordis.patch.yml` and points DSH at it through `dsh.bundle.patch`, so
the host plugin row is inserted with the default configuration. Start a new session with
the profile after installing.

For local plugin development, use this checkout directly and run the test suite below.
The `dsh plugin` command forwards to the profile's `pnpm`, so any package spec pnpm accepts
works (GitHub, a local path with `file:`, or a registry version if one is published).

## Quick start

Set the operator gate before starting a long task:

```text
/persistent verify npm test
/persistent start --rounds 5 --minutes 30 "Fix the failing tests in src/ and keep the build green"
```

With a read-only review team:

```text
/persistent start --rounds 10 --minutes 60 --agents 8 "Implement X, then get a fresh independent read-only review"
```

While the run is active:

```text
/persistent verify            # show the gate
/persistent verify clear      # remove the gate (operator action)
/persistent status
/persistent pause reason
/persistent resume
/persistent stop reason
```

The model-facing tools are `persistent_start`, `persistent_status`, `persistent_pause`,
`persistent_resume`, `persistent_stop`, `persistent_finish`, `persistent_team`, and
`persistent_wait`.

## Configuration

`cordis.patch.yml` inserts the plugin row with these defaults:

| key | default | meaning |
|---|---:|---|
| `defaultMaxRounds` | 50 | default round cap |
| `defaultMaxMinutes` | 120 | default wall-clock budget |
| `maxConsecutiveErrors` | 3 | pause after this many consecutive errors |
| `maxParallelAgents` | 4 | parallel worker limit for `persistent_team` |
| `verifyTimeoutSeconds` | 60 | timeout for the operator verification command |

Additional plugin settings:

- `stateDir` — overrides the state directory.
- `persistState` — set `false` to disable JSON persistence.
- `verifyRunner` — embed-time override used by tests; the default runner executes the
  operator command through the host shell.

The state directory defaults to `${DSH_HOME || ~/.dsh}/state/persistent-mode`.

## State and limits

- Snapshots are written atomically per session and include the objective, counters,
  budgets, verify gate, and a bounded tail of the last verification output. Keep the state
  directory private if objectives or command output are sensitive.
- The verification gate is a completion check, not a sandbox. The operator supplies the
  command; it runs with the host process's privileges.
- The read-only team is enforced by the tools exposed to workers, not by OS isolation.
- This plugin coordinates DSH agents; it does not make an unverified objective true.
  `persistent_finish` is deliberately fail-closed when the operator gate fails.

## Development

```powershell
npm test
npm run check
```

The suite has 15 tests covering plugin registration, state transitions, budgets,
restart-safe persistence, the verification gate, and timeout handling. CI runs it on
Node.js 22 and 24, on Ubuntu and Windows.

## Project layout

```text
lib/index.js       plugin registration, tools, and /persistent command
lib/state.mjs      pure state machine, prompt rendering, status, snapshots
lib/store.mjs      atomic per-session JSON persistence
lib/verify.mjs     operator verification runner and output bounds
lib/team.mjs       read-only specialist dispatch
lib/activity.mjs   wall-clock activity guard and interruptible wait
lib/commands.mjs   /persistent parser and human status formatter
skills/            bundled persistent-mode skill
test/              node:test suite
cordis.patch.yml   host plugin row and default configuration
```

## License

MIT © 2026 Yuri Queiroz. See [LICENSE](LICENSE).
