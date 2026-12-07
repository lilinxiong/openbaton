# Baton 2.0 guide

An explicit user invocation of Baton requests delegation. The root establishes shared contracts, groups work, reviews results and makes authorized commits. Baton prepares model parameters and a compact brief. Only the current host's native subagents execute work.

## Choose the work and model

| Work mode | Remaining decisions |
|---|---|
| execution | Follow settled steps or narrowly check facts |
| implementation | Complete a bounded design |
| investigation | Resolve an uncertain cause or design |
| review | Code review, diff inspection, and verification |

The root chooses effort for the current task independently of work mode. No mode implies an effort preference. Pass `--effort LEVEL` to request a supported level; if omitted, Baton emits no `reasoning_effort`, leaves the host default unchanged, and does not substitute a catalog default. A multi-file migration with settled steps can use execution mode. Delegate a small task to one worker; group work sharing context and parallelize independent scopes. The root does the boundary checks needed for handoff, without first completing the worker task. If native delegation is unavailable or required information is missing, report the blocker.

Run `baton models --host codex` to inspect actual model ids, then configure the selected ids:

```text
baton init --cli codex
baton config --cli codex --execution-model MODEL --enable
baton match --host codex --work-mode execution --model MODEL --effort low --json
```

`MODEL` is a placeholder from the live catalog. Model flags can repeat. Configure `--implementation-model`, `--investigation-model`, and `--review-model` for their independent ordered candidate pools. Selection stays inside the chosen mode; an explicit model must also belong to that pool. If no candidate is available, Baton reports the reason so the root can decide the next action. There is no cross-mode fallback. Without `--cli`, `baton config` opens the interactive picker in a terminal.

Explicit unsupported effort or service tier is rejected. With automatic model selection, candidates failing explicit constraints are skipped. `--unavailable-model ID` excludes a model known by the host to be unavailable; Baton does not invent quota information. `--context-tokens N` checks known capacity and discloses unknown capacity. No context requirement is inferred from task wording.

## Prepare a worker

Save a JSON brief, for example:

```json
{
  "goal": "Update the known API call sites",
  "decisions": ["Keep the established ownership contract"],
  "scope": ["src/example"],
  "acceptance": ["Report changed files and remaining old calls"],
  "constraints": ["Do not change the public API"],
  "mode": "write",
  "handoff": {
    "existingChanges": "The new API is already implemented",
    "checks": "Static interface checks passed",
    "unresolvedIssues": "The example call sites still need migration"
  }
}
```

```text
baton spawn --host codex --brief brief.json --work-mode execution --json
```

`goal` and nonempty `acceptance` are required. `mode` defaults to `read-only`; write mode requires scope. Decisions, context, constraints and handoff are optional. Scope names relative modules, directories or files. It is a prompt contract, **not a filesystem sandbox**. The root coordinates overlapping writes and checks the integrated diff.

Spawn returns an exact catalog model id, explicitly requested supported effort (when supplied), the formatted prompt, scope and `fork_context:false`, with `spawned:false`. Pass the supported parameters and prompt to the host's native child API using a fresh context. Baton has not started a worker. Native handles and native completion remain authoritative.

The returned `execution_contract` is guidance for the caller, not native API arguments or part of the worker prompt. Attempt native launch with the exact model ID; never reject a model because of its provider, family or name prefix. Failure feedback must retain the tool name, requested model ID and original error. A missing launch tool is a host capability blocker; capacity, network and effort errors do not by themselves establish model unavailability. A created handle is not proof of successful execution. Only explicit user constraints or observed model-specific unavailability justify adding an ID to `unavailable_models`. This contract guides the caller; Baton does not enforce launch or verify failure evidence.

## Prepare a batch and control context

For several tasks on the same host, save a JSON array of 1–128 inputs and run:

```text
baton spawn --host codex --briefs briefs.json --work-mode implementation --json
```

The result is `{ "handoffs": [...] }`. All inputs are validated before one catalog discovery, then Baton selects each task independently. Each handoff retains its own goal, scope and acceptance. `--brief` and `--briefs` are mutually exclusive. Batch preparation does not start workers or decide concurrency; the root dispatches through the native host within its available capacity.

Each item may be a plain brief, which inherits the command selection flags, or an
envelope with a task-specific `brief` and `selection`:

```json
{
  "brief": { "goal": "Check a bounded issue", "acceptance": ["Report the cause"] },
  "selection": {
    "work_mode": "investigation",
    "model": "MODEL",
    "effort": "high",
    "service_tier": "priority",
    "context_tokens": 32000,
    "unavailable_models": ["MODEL-UNAVAILABLE"]
  }
}
```

`work_mode` is `execution`, `implementation`, `investigation`, or `review`. `model`,
`effort`, `service_tier`, and `context_tokens` may be `null` to clear the
corresponding optional command selector for that task. `unavailable_models` is
always a list and is unioned with command-level unavailable models, so a task
cannot re-enable a model already known to be unavailable. Per-task selection
does not change the shared host or catalog lookup. Baton validates the whole
batch before the one discovery pass and emits all handoffs together; an error
produces no partial batch output.

`--brief-budget-chars N` sets an advisory prompt budget (default 12000 Unicode code points). Only an over-budget handoff includes `brief_diagnostics`, with prompt size and largest content fields. No content is truncated and no token count is inferred. This is separate from `--context-tokens`, which is a caller-supplied model capacity constraint.

Give workers settled decisions, precise file/symbol references and acceptance criteria. Send only changes, completed checks and remaining issues when continuing work. The generated brief asks for a concise status/conclusion, changed locations, check evidence and blockers; keep full logs in referenced files. Recheck when changes, failures or integration warrant it rather than repeating unchanged work.

Measure whole-task cost, including root, workers, retries and integration. Use observed acceptance results to tune each configured model pool; missing information calls for clarification, whereas demonstrated capability limits may justify escalation with an incremental handoff. See [efficiency measurement](efficiency-measurement.md) for the offline comparison and native-task observation format.

## Record an outcome

```text
baton record --host codex --handle HANDLE --model MODEL --status completed --text "Reviewed result"
baton status --host codex --json
```

Records are optional append-only history in `~/.baton/results.jsonl`. Status returns the latest twenty records matching host and working directory; it does not show live state. Use `blocked` or `failed` when appropriate, and put existing work into the next brief's handoff when escalating a task.

Use `baton status --limit N` to choose a positive number of recent records, or
`baton status --full` for full text instead of the default 240-code-point result
preview. `baton status --handle HANDLE` returns the latest full record for that
native handle and cannot be combined with `--limit`.

## Observe reported task usage

Use repeated files to summarize offline host observations without estimating
tokens:

```text
baton observe --file run-a.json --file run-b.json --json
```

Set `source.workload_id` for comparable workloads and `run.id` for a unique
run. A complete observation requires a nonempty stable `run.id`; reuse it when
exporting another snapshot of the same execution. The host or caller supplies
the truthful task inventory and identity—Baton does not infer or deduplicate
them from task content. Baton reports usage only when `run.tasks_complete=true`,
`source.usage_available=true`, and every native task reported that metric.
Missing data remains unknown. Record cumulative usage once for each native task,
including its follow-ups; retries and upgrades that start new native tasks get
their own task records. Token costs include failed runs, so failures cannot look
like savings. Incomplete legacy records without `run.id` remain readable, but
their timestamp identity cannot deduplicate re-exports for run-count or elapsed
statistics; use stable ids for all new records. See
[efficiency measurement](efficiency-measurement.md) for the full observation
schema and comparison limits.

## Installation and breaking changes

Run `python3 scripts/update_local_baton.py` from a source checkout to test, build, link and refresh installed skills. `baton update` refreshes installed files. `baton uninstall --clean --dry-run` previews cleanup; omit `--dry-run` to remove Baton config/results and owned integrations. Modified integrations are preserved and conflicts reported. Package-manager command links are separate from runtime uninstall.

Config schema 4 removes `coding_models` and `--coding-model`; configure each needed mode directly. Existing mode lists are retained; the retired total pool is never copied into any mode. Saving writes schema 4 and drops retired fields. Users who configured only the total pool must explicitly configure their mode pools.

V2 removes managed dispatch, apply, activation, tickets, receipts, sessions, queue state and Git audits. The configuration no longer has runner, longctx or director capacity fields. There is no second compatibility runtime. Earlier managed-runtime measurements are not v2 performance evidence.

Adapters supply catalog discovery and a runtime skill for their own host; they do not execute another CLI's tasks. See the [manifest example](../samples/manifest-example/) and the [isolated walkthrough](../samples/getting-started/).

### Optional subagent capacity test

`baton config` offers a capacity test, skipped by default. Skip or cancel the
capacity step to retain the saved `max_concurrent_subagents` (default `3` for a
new profile). Testing uses real model
calls in a fresh Codex CLI session, holds up to 20 native agents open, then closes
them. It does not measure free slots or overrides in an existing desktop task.
Choose 1 through the measured capacity; at 20 the result means “at least 20”.
Unsupported, timed-out or inconclusive tests report the problem and retain the saved value.
The test budget is a Baton scheduling preference, not a change to Codex limits.

For noninteractive use:

```sh
baton config --cli codex --test-subagents --max-subagents 6
```

Omit `--max-subagents` to use the tested capacity. Without a test, explicit values
are limited to 1–3; unrelated noninteractive updates retain the saved value.
Ctrl-C during testing cancels the probe and retains the saved value. Cancelling other
config steps still aborts the command. `baton spawn` returns the saved budget for
the host agent to apply when starting and closing workers.
