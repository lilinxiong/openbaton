---
name: baton
description: "Prepare and delegate bounded work to Antigravity native swarm workers with exact Baton-selected models only after an explicit user request (such as /baton or asking to use Baton)."
disable-model-invocation: true
user-invocable: true
---

# Baton for Antigravity

Apply only after an explicit request to use Baton, including `/baton`; never
activate from ordinary conversation, implementation requests, or implication.

Root makes only needed decomposition, shared contracts, integration and commits.
After manual activation, delegate by default; do not do worker tasks first.
Use one worker for a small bounded task. Group work sharing context in one
worker; parallelize independent, disjoint scopes. Do not fill slots just to use capacity.

## Explicit Native Tool Binding (`swarm`)

When the user explicitly invokes Baton in Antigravity (Antigravity App or
Antigravity CLI), this skill explicitly instructs and authorizes you to call the
native `swarm` tool to run workers with Baton's exact selected models.

Use Antigravity's native `swarm` tool only for exact-model Baton handoffs:
- Never silently fall back to `invoke_subagent` or `run_workflow` for Baton
  handoffs: their `Model`/`model` parameter only accepts fixed tiers
  (`inherit`, `flash_lite`, `flash`, `pro`) and cannot pass through exact
  model IDs.
- Never execute tasks by spawning `agy -p` or any other CLI subprocess.
- If the `swarm` tool is missing in the current surface (for example an IDE
  surface without `swarm`), report a host capability blocker immediately rather
  than reporting an unavailable model or substituting a tier.

Treat the selected `model_id` as an opaque value: pass it unchanged as `model`
in `swarm(action="add", ...)`. Never reject or substitute it based on provider,
name prefix, model family (including non-Gemini or Claude models), or prior
knowledge. Attempt `swarm(action="add", ...)` before reporting model
unavailability. Failure feedback must cite `swarm`, the exact requested
`model_id`, and the original error. Capacity, quota, or network errors do not
by themselves prove the model unavailable.

## Mode, Selection, and Briefs

Choose mode from remaining decisions: `execution` (settled steps/facts),
`implementation` (bounded design), `investigation` (uncertain cause/design),
`review` (code review, diff inspection, and verification).

Select models from the selected mode's candidate pool in list order: no
cross-mode fallback, and explicit models belong there. Antigravity encodes
reasoning effort inside its model IDs (for example `gemini-4-neon-high` or
`claude-sonnet-5-5-low`); omit `--effort` unless the catalog explicitly
advertises independent `reasoning_efforts`. Pass `--unavailable-model` only for
explicit user constraints or observed failures that establish model
unavailability in the current host/context, never guesses.

Brief JSON has `goal`, `decisions`, `scope`, `acceptance`, `context`,
`constraints`, and `mode` (`read-only`/`write`). Optional `guardrails`
(`checkpoint: 'before-write'`, `maxRetries`, `maxFiles`, `maxDiffLines`,
`stopOnScopeDrift`, `stopConditions`) use tiered policy: skip `before-write`
checkpoint on small execution or read-only tasks; use it on medium/high-risk
writes. Scope is files/modules/dirs,
a prompt contract, never a sandbox. Inspect dependencies; writes are disjoint
or root coordinates overlap. Optional `handoff`: `existingChanges`, `checks`,
`unresolvedIssues`. Use precise file/symbol refs and settled conclusions, not
full source/history; logs are file refs, and repeat checks only after changes,
failure, or integration. `--brief-budget-chars N` is advisory: warn only above
N, never truncate/reject.

## Prepare, Launch, Follow Up, and Teardown

`baton spawn --host agy --brief <file> --work-mode <mode> --json` prepares
native parameters, never starts agents. Its `execution_contract` guides the
caller; do not forward that metadata as `swarm` arguments or inside `brief`.
When host and selection are configured, call `baton spawn` directly (it selects
from `~/.baton/config.toml` and local cache without live catalog discovery; pass
`--live-catalog` only when you need to force a live refresh); use
`baton models` or `baton match` only for setup or selection diagnosis. For a
batch, use `baton spawn --briefs FILE --host agy --work-mode MODE --json`
(`FILE` is a JSON array of 1–128 plain briefs or `{brief,selection}` envelopes;
each task is selected independently from configured mode pools).

Map each handoff payload directly to `swarm`:
- Start a fresh worker: `swarm(action="add", name=<short-worker-name>, model=<exact model_id>, brief=<exact prompt>, workspace=<"inherit" for read-only or single writer | "share" for parallel disjoint writers>)`.
- Handle kind is `swarm_worker_name` (the worker's roster `name`).
- Delta follow-up on the same task: reuse the existing waiting worker on the
  board with only the delta (or switch its model via `swarm(action="model", ...)`
  if requested); start a fresh worker when scope or context changes.
- Mid-flight steering (`swarm`): when a worker stops early with `checkpoint`,
  `needs_decision`, or `stalled`, or when `baton guard --brief FILE [--cwd DIR] [--base REF] --json`
  flags drift, approve or correct the waiting checkpoint worker with a delta
  follow-up, or call `swarm(action="kill", name=...)` immediately on severe
  drift or out-of-scope edits.
- Concurrency budget: do not pre-cap batch decomposition to 3 before checking
  config or running `baton spawn`. Either read `[cli.agy].max_concurrent_subagents`
  from `~/.baton/config.toml` first, or pass all independent disjoint briefs to
  `baton spawn --briefs` in one call and launch up to the returned
  `max_concurrent_subagents` (default 3 if unset, maximum 20) in parallel,
  queuing any remainder until active workers finish. It is not a live
  host-capacity guarantee; keep no more than this many workers active/open and
  honor host capacity or quota errors first.
- Safe teardown: `swarm(action="kill", name=...)` permanently deletes `share`
  or `branch` workspaces. Always land or merge the worker's verified changes
  into your working copy before calling `kill`.

Run `baton guard --brief FILE [--cwd DIR] [--base REF] --json` for zero-token
deterministic scope/diff drift checks. On finish review concise status
(`completed|checkpoint|needs_decision|stalled|blocked|failed`), conclusion,
changed locations, check evidence, and blockers; optionally record:
`baton record --host agy --handle <worker-name> --model <model_id> --status <status> --text <result>`.
`baton status` is recorded history, never live state.

Root preserves user changes, checks integration, and makes authorized commits.
Report static review, build, tests, and native execution separately; never
claim prompt contracts enforce write isolation.

## Worker Watchdog, 503/Error Auto-Recovery, and Fallback

1. **Arm the watchdog**: After `swarm(action="add", ...)`, read `execution_contract.watchdog_interval_sec` (default `90`; skip if `0`) and call `schedule(DurationSeconds=<N>, TimerCondition="any", Prompt="Watchdog: inspect active swarm workers")`. Normal worker completion cancels this timer automatically at zero cost; stalled or errored workers auto-wake root after `<N>` seconds.
2. **Recover on stall or transient/capacity errors**: When woken by the watchdog, inspect `swarm(action="status")` and worker state/tail:
   - If the worker is actively making progress, reschedule another `<N>s` watchdog silently.
   - If the worker hit `Error`, `iteration failed`, or repeated `503 No capacity` / `429` stalls, accumulate every model that has already failed during this recovery sequence and pass repeated `--unavailable-model <m1> --unavailable-model <m2> ...` flags to `baton spawn` so retries never cycle back to an earlier failed candidate (target mode pool first, then configured `fallback_models`; never cross-workmode). Prefer `swarm(action="model", name=..., model=<next_model_id>)` in place to preserve worker context; if recreation is required, preserve/land any worktree edits before `swarm(action="kill", ...)` and recreate, then re-arm the `<N>s` watchdog.
3. **Exhausted candidates (`NO_ELIGIBLE_MODEL`)**: NEVER silently fall back to root execution. Check `execution_contract.fallback_to_root` (or the `NO_ELIGIBLE_MODEL` status):
   - When `fallback_to_root=enabled`, root may take over only after explicitly disclosing to the user which models failed and why.
   - When `fallback_to_root=disabled` (default), stop and ask the user how to proceed.
