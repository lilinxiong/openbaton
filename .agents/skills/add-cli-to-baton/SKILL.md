---
name: add-cli-to-baton
description: Add a host (CLI, IDE, or desktop surface) through OpenBaton's public Adapter SDK, manifest, runtime skill, and native handoff conformance path.
---

# Add a Host through the Adapter SDK

Use this skill when adding a host-native adapter (CLI-only or multi-surface across CLI, IDE, and desktop) with live model discovery and exact-model handoffs. Baton 2.0 never launches, schedules, or manages workers itself.

## Gate 0: Verify Host Feasibility First

Before writing adapter code, verify three host constraints:

1. **Exact-model native launch**: Inspect the host's actual native subagent or worker tool schema. Confirm whether it accepts opaque **exact model IDs** (for example Codex `spawn_agent` or Antigravity `swarm`) or only fixed abstract **tier enums** (for example `inherit`, `flash_lite`, `flash`, `pro`). Never silently map exact catalog IDs to coarse tiers or fabricate an exact catalog. If only one native tool accepts exact model IDs (including a skill-gated tool such as `swarm`), bind that tool explicitly in `runtime/SKILL.md` and confirm its accepted model set aligns with the catalog. If no native channel can execute exact-model handoffs, stop and report a host capability blocker.
2. **Single adapter for shared multi-surface hosts**: When a host's CLI, IDE, and desktop surfaces share a global skill destination (for example `~/.gemini/config/skills/baton/SKILL.md`) and a common invocation environment signal (for example `ANTIGRAVITY_AGENT`), model them as **one adapter**. `src/adapters/registry.ts` detects invoking hosts by checking non-empty presence of a single env var (`invocation.signal`); two adapters sharing a signal trigger `HOST_MISMATCH` and overwrite each other's installed skill.
3. **Public, fail-closed catalog discovery**: Discover models only through a documented public CLI or protocol, with an override env var (such as `BATON_<HOST>_PATH`) when applicable. If IDE or desktop surfaces depend on a companion CLI binary for discovery, fail closed with a clear error when that binary is absent—never probe undocumented internal ports/services or ship hardcoded static model lists.

## Contract

1. Define an adapter package with `adapter.json` (`schema: 1`, `sdk_version: "1.0"`) satisfying strict `exactKeys` validation in `src/adapters/sdk.ts`: `adapter`, `catalog`, `invocation`, `native`, `runtime_skill`, `quota`, and optional `subagent_test`.
2. Make the catalog command return the matching `adapter_id` and exact picker-visible model IDs. Match the host's real effort model: either base model IDs with `reasoning_efforts` (separate-effort hosts) or compound model IDs with effort baked in and `reasoning_efforts` omitted. Never synthesize unsupported effort lists.
3. Keep executable discovery, terminal/protocol normalization, adapter-specific metadata, and optional `subagent_test` probing inside the adapter package. Native launch, delta follow-up, waiting, cancellation, and cleanup stay host-owned APIs.
4. Ship `runtime/SKILL.md` (required) plus any host-specific sibling files under the same directory (`hostSkillPackageFiles` installs and fingerprints all sibling files under `runtime_skill.destination` relative to `$HOME`). Explicitly document activation guardrails, handoff-to-native-tool parameter mapping, concurrency budget, follow-up, handle kind, and safe teardown rules.
5. Preserve opaque `model_id` pass-through. `spawn` emits caller-only `execution_contract` metadata; never forward it as native tool arguments or worker prompt. Attempt native launch before reporting model unavailability—never reject or substitute a model by family, provider, or name prefix.
6. Run SDK conformance, isolated package/install/uninstall checks, manifest discovery, catalog/selection checks, and separate live native execution evidence for each claimed surface (CLI, IDE, desktop).

## CLI Surface and Brief Summary

The Baton 2.0 CLI surface is `init`, `update`, `config`, `host detect`, `uninstall`, `models`, `match`, `spawn`, `observe`, `record`, and `status`. Config schema 4 stores independent ordered pools per work mode (`execution_models`, `implementation_models`, `investigation_models`) with no cross-mode fallback; effort is chosen per task and left unset (host default) when omitted.

`spawn --brief FILE` returns a structured payload containing `host`, `max_concurrent_subagents`, `model_id`, `execution_contract`, `prompt`, `fork_context: false`, `scope`, `mode`, `work_mode`, and `spawned: false`; `spawn --briefs FILE` prepares 1–128 briefs or `{ brief, selection }` envelopes in one catalog discovery. `--brief-budget-chars N` is advisory only. `spawn` never creates tickets, receipts, sessions, queues, or native processes. The host performs native execution and may later call `record` with its opaque handle.

A worker brief contains `goal`, `decisions`, `scope`, `acceptance`, `context`, `constraints`, `mode` (`read-only` or `write`), and optional `handoff` (`existingChanges`, `checks`, `unresolvedIssues`). Keep live execution and paid-model acceptance outside the sample walkthrough; use the fake adapter for deterministic checks.

Read [references/openbaton-contract.md](references/openbaton-contract.md), [references/capability-probes.md](references/capability-probes.md), and [references/acceptance.md](references/acceptance.md) for manifest fields, probes, and evidence requirements.
