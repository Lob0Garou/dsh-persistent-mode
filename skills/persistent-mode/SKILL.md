---
name: persistent-mode
description: Multi-round autonomous execution with operator-only verification gates (`/persistent verify <cmd>`), parallel read-only specialists (`persistent_team`), interruptible waits (`persistent_wait`), and strict budget guardrails. Activate only when the user explicitly requests persistent mode or runs `/persistent`.
---

# Persistent Mode (`persistent_*` & `/persistent`)

Use persistent mode **only** when the user explicitly asks to run continuously across rounds (or starts it via `/persistent start`). Never start or resume persistent mode autonomously on a non-human turn.

## Operator Controls (`/persistent`)

- `/persistent status` — show objective, rounds, remaining wall clock, team budget, and verification gate.
- `/persistent verify <command>` — configure a fixed verification command (e.g. `npm.cmd test`, `dotnet test`, `pytest -q`) that `persistent_finish` runs automatically. Only `exit 0` completes the run; no model tool can edit or bypass it.
- `/persistent start [--rounds N] [--minutes M] [--agents K] <objective>` — start a persistent run directly.
- `/persistent pause [reason]` / `/persistent resume` / `/persistent stop [reason]` — lifecycle control.

## Lead Workflow

1. **Start (human turn only):** `persistent_start({ objective, max_rounds?, max_minutes?, max_agents? })`. Omit `max_agents` (or `0`) for solo work; set `max_agents` only when parallel read-only inspection or independent review was requested.
2. **Each round:** make concrete, verifiable progress (edit files, run tests/checks). Never treat earlier narration as proof; inspect live state.
3. **Read-only team (`persistent_team`):** dispatch concurrent specialists strictly locked to `read`, `read_image`, `glob`, and `grep` for codebase analysis or fresh independent code review before finishing.
4. **Waiting (`persistent_wait`):** when waiting on CI, builds, or external scans, sleep inside `persistent_wait` instead of polling across model turns; wakes immediately if the user sends a message.
5. **Finishing (`persistent_finish`):** call only when the entire objective is achieved and verified with evidence. If an operator verification gate is set, `persistent_finish` executes it automatically and keeps the run active if it fails so you can fix the root cause.
6. **Stopping (`persistent_stop`):** call if blocked on a human decision and state the exact question in your final message.
