---
name: baton
description: "Prepare current-host native subagents after an explicit user request."
---

# Baton for Codex

Apply only after an explicit request to use Baton, including `$baton`; never
activate from ordinary conversation, implementation requests, or implication.

Root makes only needed decomposition, shared contracts, integration and commits.
After manual activation, delegate by default; do not do worker tasks first.
Use one worker for a small bounded task. Group work sharing context in one
worker; parallelize independent, disjoint scopes. Do not fill slots just to use capacity.

Use current-host native subagents only. Discovery is read-only; Baton never uses
another CLI for task execution. Treat the selected model ID as an opaque value:
pass it unchanged to the native launch tool. Never reject or substitute it based
on provider, name prefix, model family (including non-GPT models), or prior knowledge.
Attempt native launch before reporting model unavailability. If the launch tool
is missing, report a host capability blocker, not an unavailable model.
Failure feedback must cite the actual tool, requested model ID and original error.
Capacity limits, network errors and unsupported effort do not by themselves prove
the model unavailable. For capacity limits, wait or close finished workers before
retrying. A handle proves creation only; inspect subsequent execution failures too.

Choose mode from remaining decisions: execution (settled steps/facts),
implementation (bounded design), investigation (uncertain cause/design),
review (code review, diff inspection, and verification).

Select models from the selected mode's candidate pool in list order: no
cross-mode fallback, and explicit models belong there. Root chooses effort
independently; pass `--effort <level>` only when chosen, else keep host—not
catalog—default. Do not infer context from migration/monorepo or invent quotas;
pass unavailable models only for explicit user constraints or observed failures
that establish model unavailability in the current host/context, never guesses.

Brief JSON has goal, decisions, scope, acceptance, context, constraints and mode
(read-only/write). Optional guardrails (`checkpoint: 'before-write'`,
`maxRetries`, `maxFiles`, `maxDiffLines`, `stopOnScopeDrift`, `stopConditions`)
use tiered policy: skip `before-write` checkpoint on small execution or
read-only tasks; use it on medium/high-risk writes. Scope is
files/modules/dirs, a prompt contract, never a sandbox.
Inspect dependencies; writes are disjoint or root coordinates overlap. Handoff:
existingChanges, checks, unresolvedIssues. Use precise file/symbol refs and
settled conclusions, not full source/history; logs are file refs, and repeat
checks only after changes, failure or integration. `--brief-budget-chars N` is
advisory: warn only above N, never truncate/reject. For ordinary feedback on the
same task, reuse its existing native worker and send only the delta; start fresh
when scope, model, or context changes. Reuse settled evidence with source/version refs.

`baton spawn --host <host> --brief <file> --work-mode <mode> --json` prepares
native parameters, never starts agents. Its `execution_contract` guides the caller;
do not forward that metadata as native tool arguments or as the worker prompt.
When host and selection are configured,
call `baton spawn` directly (it selects from `~/.baton/config.toml` and local
cache without live catalog discovery; pass `--live-catalog` only to force a live
refresh); use `baton models` or `baton match` only for setup or selection
diagnosis. For a batch, use `baton spawn --briefs FILE --host HOST --work-mode MODE
--json`; `FILE` is a JSON array of 1–128 plain briefs or `{brief,selection}`
envelopes. Each task is selected independently from configured mode pools. Start independent
workers in parallel through the native host API with returned parameters in fresh
context. Native handles/activity/completion are authority; no tickets, receipts,
queues, scheduler, automatic routing, or another state machine.

On finish review concise status
(`completed|checkpoint|needs_decision|stalled|blocked|failed`), conclusion,
changed locations, check evidence and blockers; for `checkpoint`,
`needs_decision`, or `stalled`, review before approving a delta follow-up or
stopping the worker. Run `baton guard --brief FILE [--cwd DIR] [--base REF] --json`
for zero-token deterministic scope/diff drift checks. Optionally record:
`baton record --host <host> --handle <handle> --model <model> --status <status> --text <result>`.
`baton status` is recorded, never live state.

Root preserves user changes, checks integration and makes authorized commits.
Report static review, build, tests and native execution separately; never claim
prompt contracts enforce write isolation.

Do not pre-cap batch decomposition to 3 before checking config or running
`baton spawn`: either read `[cli.<host>].max_concurrent_subagents` from
`~/.baton/config.toml` first, or pass all independent disjoint briefs to
`baton spawn --briefs` in one call and launch up to the returned
`max_concurrent_subagents` (default 3 if unset, maximum 20) in parallel. It is
not a live host-capacity guarantee. Keep no more than this many native workers
open; close finished workers before starting queued work. Host capacity errors
still take precedence.

## Worker Watchdog, 503/Error Auto-Recovery, and Fallback

1. **Watchdog check timeout**: After launching native subagents, use `execution_contract.watchdog_interval_sec` (default `90`; disabled if `0`) as the wait/check timeout before inspecting stalled workers.
2. **Auto-recovery on stall or 503/Error**: On timeout with no progress, `failed`/`errored` state, or repeated `503 No capacity` / `429` / `iteration failed`, accumulate every model that has already failed during this recovery sequence and automatically retry via `baton spawn --host codex --unavailable-model <m1> --unavailable-model <m2> ...` (repeating `--unavailable-model` for all prior failures so retries never cycle back) to select the next candidate (target mode pool first, then configured `fallback_models`; never cross-workmode), close the failed worker, and relaunch with the next candidate.
3. **Exhausted candidates (`NO_ELIGIBLE_MODEL`)**: Obey the strict `fallback_to_root` rule—NEVER silently take over as root. Only take over when `fallback_to_root=enabled` AND after explicitly disclosing to the user which models failed and why; when `fallback_to_root=disabled` (default), stop and ask the user.
