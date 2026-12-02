# OpenBaton 2.0 Contract

## Manifest Schema (`adapter.json`)

`validateAdapterManifest` in `src/adapters/sdk.ts` enforces `schema: 1`, `sdk_version: "1.0"` (major match), and strict `exactKeys` at every object level:

- `adapter`: `{ id, display_name, package_name, package_version, sdk_version }`. `id` must be stable lowercase matching `/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/`.
- `catalog`: `{ command, args, protocol, timeout_ms? }`. `protocol` is `"json"` or `"json-lines"`; `command` is relative to the adapter directory or absolute; `{cwd}` in `args` is replaced with the working directory.
- `invocation`: `{ signal, environment? }`. `src/adapters/registry.ts` detects invoking hosts solely via `Boolean(String(env[signal] || "").trim())` (no value matching). Multi-surface hosts sharing a signal and global skill path must use a single adapter ID to avoid `HOST_MISMATCH`.
- `native`: `{ execution_handle_kind }`. Names the opaque handle returned by the host's native worker API (for example `task_name`, `conversation_id`, or `swarm_worker_name`).
- `runtime_skill`: `{ source, destination }`. Both paths must be relative and traversal-free; `destination` is resolved under `$HOME`. `hostSkillPackageFiles` copies `SKILL.md` and every sibling file under `dirname(source)` and records fingerprints in `install-manifest` for safe `update` and `uninstall --clean`.
- `quota`: `{ max_concurrent_subagents?, max_depth?, backpressure? }`. `max_concurrent_subagents` excludes the root agent.
- `subagent_test` (optional): `{ command, args, timeout_ms? }`. Runs in its own process group, supports cancellation/timeout, and must output JSON `{ adapter_id, capacity, ceiling_reached }` where `capacity` is an integer `1..20` and `ceiling_reached === (capacity === 20)`. Evidence must come from real native spawn/close lifecycle events, never model prose alone.

## Catalog Output and Effort Representation

Catalog output is JSON `{ adapter_id, version, models, capabilities? }` with `adapter_id === manifest.adapter.id`.

- Preserve exact picker-visible `id` values (including provider-prefixed or non-GPT IDs) and filter `hidden: true` models during selection.
- Match the host's real effort representation:
  - **Separate-effort hosts** (for example Codex): base model IDs plus `reasoning_efforts` (and optional `default_reasoning_effort`).
  - **Compound-ID hosts** (for example Antigravity, where effort is encoded in `model.id` such as `gemini-4-neon-high` or `claude-sonnet-5-5-low`): expose each real ID directly and omit `reasoning_efforts`.
- Omitting `--effort` leaves `reasoning_effort` absent from `match` and `spawn` so the host default applies; Baton never substitutes catalog defaults.

## CLI Surface, Config Schema 4, and Handoff Payload

- **Commands**: `init`, `update`, `config`, `host detect`, `uninstall`, `models`, `match`, `spawn`, `observe`, `record`, and `status`.
- **Config schema 4** (`~/.baton/config.toml`): `[cli.<id>]` stores `enabled`, `max_concurrent_subagents` (default `3`, ceiling `20`), and three independent ordered pools: `execution_models`, `implementation_models`, and `investigation_models`. Selection never falls back across modes.
- **Worker brief**: `goal`, `decisions`, `scope`, `acceptance`, `context`, `constraints`, `mode` (`read-only` | `write`), and optional `handoff` (`existingChanges`, `checks`, `unresolvedIssues`).
- **`spawn` output**: returns `host`, `max_concurrent_subagents`, `model_id`, `execution_contract`, optional `reasoning_effort` / `service_tier`, `prompt`, `fork_context: false`, `scope`, `mode`, `spawned: false`, `work_mode`, optional `context_tokens` / `context_capacity` / `disclosures` / `brief_diagnostics`. `spawn --briefs FILE` accepts 1–128 briefs or `{ brief, selection }` envelopes and returns `{ handoffs }` from a single catalog discovery.
- **`execution_contract` (`next_action: "start_native_worker"`, `model_id_policy: "pass_through_exactly"`)**: caller-only advisory metadata; never forward it into native tool parameters or worker prompts. Attempt native launch before reporting model unavailability, cite tool name + exact requested `model_id` + original error on failure, and treat missing launch tools as host capability blockers (not unavailable models). Capacity, network, or effort errors do not establish model unavailability.

## Runtime Skill Host-Binding Checklist

Every adapter's `runtime/SKILL.md` must explicitly specify:

1. Explicit user-only activation (note whether the host supports `disable-model-invocation` or relies on `description` + body instructions).
2. Exact native tool name and argument mapping for `model_id`, `prompt`, `scope`, `mode`, `fork_context: false`, and optional `reasoning_effort` / `service_tier`. If the exact-model native tool is skill-gated (such as Antigravity `swarm`), explicitly instruct and authorize calling it when Baton is invoked.
3. Enforcement of `max_concurrent_subagents` (user budget, not a live host guarantee; host capacity errors take precedence).
4. Delta follow-up mechanism on an existing handle versus fresh worker creation when scope, model, or context changes.
5. Safe teardown/cleanup rules (for example landing or merging isolated workspace changes before a permanent `kill`).
6. Optional `baton record` / `baton status` ledger usage (recorded history only, never live state).
