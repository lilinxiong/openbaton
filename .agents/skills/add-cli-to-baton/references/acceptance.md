# Acceptance

Report evidence in separate categories so simulated checks are never conflated with real host execution:

1. **Static Contract & Gate 0 Review**:
   - Manifest conforms to `schema: 1`, `sdk_version: "1.0"`, and strict `exactKeys`.
   - Gate 0 record stating which native host tool accepts exact `model_id` values (and why any tier-only tool was not used as a silent fallback), plus single- vs multi-surface modeling rationale.
   - `runtime/SKILL.md` covers activation guardrails, exact native tool mapping, concurrency budget, delta follow-up, handle kind, and safe teardown.
2. **Isolated Package, Install, and Build Checks**:
   - `bun run check` and `bun run test` pass.
   - Isolated `HOME` tests verify manifest discovery (without `BATON_ADAPTER_PATHS`), `init`, `update`, sibling-file installation, conflict preservation, and `uninstall --clean`.
3. **Catalog and Deterministic Selection Evidence**:
   - Real host catalog output showing exact model IDs and truthful effort representation (separate vs compound-ID).
   - Fake-executable tests covering parsing/pagination, spinner/ANSI cleanup, hidden-model filtering, fail-closed missing-CLI errors, `match`, single `spawn`, and batch `spawn --briefs` (`spawned: false`, `fork_context: false`, `execution_contract`).
4. **Optional Capacity Probe Evidence (`subagent_test`)**:
   - Either report real probe output (`capacity` and `ceiling_reached`, all probe workers closed) plus unit tests for boundary/ceiling/invalid-prose/abort handling, or explicitly state that `subagent_test` is omitted/unsupported.
5. **Host-Owned Native Execution Evidence (Per Claimed Surface)**:
   - Report separately for each surface (for example CLI, IDE, desktop): runtime skill discovery/activation, `baton host detect`, live `baton spawn --json`, actual native worker launch with the exact `model_id` passed unchanged, worker completion and cleanup, and optional `baton record` / `baton status`.
   - If a surface lacks the exact-model native tool or lacks the companion CLI for catalog discovery, report that surface explicitly as unsupported or blocked—never infer cross-surface parity without live evidence.

## Non-Claims

- The fake walkthrough proves only selection, handoff shape (`spawned: false`), and the local `results.jsonl` ledger; it never proves real worker execution.
- Never claim tickets, receipts, managed sessions, schedulers, automatic routing, or prompt-enforced write sandboxing for Baton 2.0.
