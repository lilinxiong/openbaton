# Capability Probes

Run these probes in order before claiming adapter readiness.

## 1. Gate 0: Native Launch Model-Acceptance Probe

Inspect every native subagent/worker tool available in the target host across its supported surfaces (CLI, IDE, desktop):

- Confirm whether the launch tool schema accepts arbitrary exact `model_id` strings or only fixed tier enums (`inherit`, `flash_lite`, `flash`, `pro`).
- If multiple native tools exist, confirm which tool accepts exact model IDs, whether it requires explicit skill authorization (for example `swarm`), and whether its accepted model set aligns with the catalog command's output.
- Confirm runtime execution uses only host-native APIs—never a child CLI subprocess (such as `agy -p` or `codex exec`) as a runtime worker runner.

## 2. Invocation Signal and Multi-Surface Detection Probe

- Inspect live runtime environment variables on each claimed surface (CLI, IDE, desktop) and choose a stable `invocation.signal`.
- Verify `baton host detect --json` identifies the host when `signal` is set, fails closed when absent, and does not collide (`HOST_MISMATCH`) with other installed adapters.

## 3. Manifest, Install/Uninstall, and Isolated Catalog Probe

- Probe manifest discovery in an isolated `HOME` (without `BATON_ADAPTER_PATHS`).
- Verify `init`, `update`, and `uninstall --clean` track `runtime/SKILL.md` and all sibling files in `install-manifest`, and preserve user-modified skill files on conflict.
- Test the catalog command against both a deterministic fake executable and the real host CLI:
  - `adapter_id` matches `manifest.adapter.id`;
  - exact model IDs are preserved (including provider-prefixed/non-GPT IDs and cleaned terminal spinner/ANSI output);
  - hidden rows are excluded from selection;
  - effort representation matches reality (separate `reasoning_efforts` vs omitted for compound model IDs);
  - missing companion CLI fails closed with a clear, actionable error (no undocumented local-port probing or static model fallback).

## 4. Selection, Batch Spawn, and Constraint Probe

- Confirm `match` and `spawn` select identical routes from the live catalog.
- Confirm work-mode pools (`execution`, `implementation`, `investigation`) never fall back across modes and reject foreign-pool explicit models.
- Confirm unsupported explicit model, effort, or service tier fails clearly; omitted `--effort` leaves `reasoning_effort` unset and emits host-default disclosure.
- Confirm `spawn` returns `spawned: false`, `fork_context: false`, `max_concurrent_subagents`, and caller-only `execution_contract`.
- Confirm `spawn --briefs FILE` executes a single catalog discovery for multiple tasks while preserving independent per-task selections.

## 5. Optional Subagent Capacity Probe (`subagent_test`)

Only implement `subagent_test` when the host provides a verifiable non-interactive event stream:

- Confirm the probe script requires real native spawn/close lifecycle events, stops at the capacity boundary or ceiling `20`, and closes all probe workers before exiting.
- Confirm auth, network, or model errors are rejected as inconclusive rather than reported as capacity.
- Confirm timeout and `SIGINT`/`SIGTERM` cancellation terminate the isolated process group cleanly without leaving orphan processes.
