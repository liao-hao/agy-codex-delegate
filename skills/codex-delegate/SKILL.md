---
name: codex-delegate
description: >-
  Delegates command-heavy investigation, code edits, testing, independent
  adversarial reviews, or multi-turn design debates to the local Codex CLI
  with automatic session reuse. Use when the user asks to collaborate with,
  review via, resume, or stop Codex ("叫 codex", "让 codex 排查/干活/挑刺/对抗审查",
  "和 codex 讨论/开会", "继续/停掉 codex"), or to save Antigravity quota on heavy work.
---

# Codex Delegate (Stateful Codex CLI Bridge)

Run all local Codex tasks through [codex-delegate](./scripts/codex-delegate) (`~/.gemini/config/skills/codex-delegate/scripts/codex-delegate`). Never run raw `codex exec` loops or `codex exec resume --last`.

## Division of Labor & GPT Calibration

- **AGY owns**: goal clarification, risk/authorization checks before state mutation, critical evaluation, and final acceptance. Never duplicate heavy shell exploration in AGY when delegating.
- **Codex owns**: bulk inspection, log/DB/network/SSH diagnostics, multi-file edits, test execution, and concise structured reports.
- **Multi-turn debate**: On complex trade-offs, design choices, or stalled debugging, state AGY's own assessment first, challenge Codex's assumptions, invite pushback, and reuse the same thread before concluding.
- **Calibrate against GPT over-defense**: Codex/GPT tends to **inflate severity** (flagging local single-user or theoretical edge cases as P0/P1) and **over-engineer defenses** (adding unnecessary locks/CAS, complex retry state machines, broad regexes, or speculative fallbacks). Verify claims against actual code and blast radius, push back on inflated ratings, and favor minimal surgical fixes over defensive bloat.

## Invocation & Session Commands

Invoke via `run_command` with `WaitMsBeforeAsync=500`, `NotificationTimeoutSeconds=300`, and a single-quoted heredoc (`<<'PROMPT'`). Stdout returns a header + inline report (≤ 6 KiB); read `report_path` only if truncated.

```bash
~/.gemini/config/skills/codex-delegate/scripts/codex-delegate run \
  --cwd "$PWD" \
  --title "简短任务名" <<'PROMPT'
<明确目标、边界约束与验收要求>

输出要求：极简中文结论（≤ 1500 字），含结论、关键证据、改动/验证、阻塞项。
PROMPT
```

- Omit `-m` and `--effort` to use the delegation defaults unless the user explicitly requests a model or effort for this turn. View or change defaults with `codex-delegate config show|set|clear` or the live panel.
- **Sandbox**: Defaults to `danger-full-access` (YOLO, omit `--sandbox`). Pass `--sandbox read-only` or `workspace-write` only when restriction is required (e.g. read-only discussion or explicit user constraint).
- **`run` (auto-resume)**: Creates a thread bound to `(conversation_id, slot, cwd)` (`slot=main` by default) on first call and resumes it on follow-ups. Send **only delta context** on follow-ups.
- **`fork`**: Branches history without polluting `main` (`codex-delegate fork --slot alt --cwd "$PWD" <<'PROMPT' ...`). Defaults source to destination slot if bound, otherwise `main` (or pass `--from-slot` / `<THREAD_UUID>`).
- **`new`**: Starts a fresh thread for unrelated tasks or degraded sessions (request a short handoff first if helpful).
- **Cross-chat continuity**: Run `codex-delegate list --cwd "$PWD"`, confirm with the user if ambiguous, bind via `attach <THREAD_UUID> --cwd "$PWD"` (or `fork <THREAD_UUID>`), then `run`.

## Live Panel, Review, Health & Cancellation

- **Live panel**: When `codex-monitor` is enabled, include `[Codex 实况](sidecar://codex-monitor/codex_board/)` once after launching a background run.
- **Progress & health**: On timeout wakeup, run `codex-delegate status --cwd "$PWD"`. `health_hint` (>24h idle, >5 MiB rollout, or >5M turn input; overrides: `AGY_CODEX_MAX_IDLE_HOURS`, `AGY_CODEX_MAX_ROLLOUT_MB`, `AGY_CODEX_MAX_TURN_TOKENS`) is advisory—offer handoff + `new`, never silently reset.
- **Adversarial review**: `codex-delegate review --cwd "$PWD" --focus '风险与边界'` runs an independent **read-only** review in slot `review` (PASS / CONCERNS / BLOCK + P0–P3 findings; pipe extra context via stdin or `--prompt`). Scope defaults to `auto` (`--scope working-tree|none`, `--base <ref>`, `--commit <sha>`); add `--fork-from main` only when history is needed, or `--mode native` for raw Codex Git review (no fork).
- **Cancel**: Only on explicit stop request, run `codex-delegate cancel --run <RUN_ID>` (or `--slot <NAME> --cwd "$PWD"`) and verify with `status --run <RUN_ID>`. Stopping does not undo completed edits.

## Guardrails

- One active run per `(slot, cwd)` (conflicts return `status: busy`); use distinct `--slot` names for parallel runs.
- On `status: error`, inspect `error:` first and read only the tail of `stderr_path` or `events_path` if needed.
