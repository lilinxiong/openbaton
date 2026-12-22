# AGENTS.md — OpenBaton Contributor Guide

This file guides **contributors and coding agents** working in the `@zhouliuya/openbaton` repository.
It is **not** a distributed user-facing runtime skill:
- `SKILL.md` (root), `adapters/agy/runtime/SKILL.md`, `adapters/codex/runtime/SKILL.md`, and `samples/manifest-example/runtime/SKILL.md` are packaged/runtime skills for end-user hosts.
- `.agents/skills/*/SKILL.md` are repo-local contributor workflows (linked in Section 5).

---

## 1. Scope & Core Boundaries

- **Baton 2.0 spawn-only handoff boundary**: Baton prepares bounded work, selects models, and formats native handoff payloads (`baton spawn`). The host CLI/IDE executes subagents natively; Baton does not run its own agent loop or proxy model inference.
- **Provider-agnostic Adapter SDK**: All host integrations implement the public contract in `src/adapters/sdk.ts` (exported as `@zhouliuya/openbaton/adapters` and `@zhouliuya/openbaton/adapters/sdk`). Host-specific logic belongs in `adapters/<host>/` or external adapter packages, never leaked into core scheduling.
- **4 independent work-mode pools**: `execution`, `implementation`, `investigation`, and `review` each maintain separate model pools and routing rules. **No cross-mode fallback** is allowed—if a mode's pool cannot satisfy a request, fail explicitly rather than silently falling back to another mode.
- **Opaque `model_id` pass-through**: Core treats `model_id` as an opaque string owned by the host/adapter. Never parse, rewrite, or infer capabilities from `model_id` strings in core.
- **Fail-closed live catalog**: Model selection and validation must fail closed when the live adapter catalog is unavailable or unverified—never invent or hardcode fallback model lists.

---

## 2. Repository Layout

| Path | Purpose |
| :--- | :--- |
| `bin/baton.ts` | CLI entrypoint (`baton` binary, compiled to `dist/bin/baton.js`). |
| `src/cli.ts` | CLI argument parsing, command dispatch, and `VERSION` constant. |
| `src/index.ts` | Public library entrypoint. |
| `src/commands/` | Subcommand implementations (`init`, `update`, `config`, `ui`, `app`, `host`, `uninstall`, etc.). |
| `src/lib/` | Core scheduling, config/state loading, catalog validation, and helpers. |
| `src/adapters/` | Public Adapter SDK (`sdk.ts`) and adapter registry/discovery (`registry.ts`). |
| `src/ui/page.ts` | Reads `dist/ui/index.html` and injects `window.__BATON_BOOTSTRAP__` for the local web UI. |
| `ui/` | Frontend Preact + Vite + uPlot application (`ui/tsconfig.json`). |
| `adapters/agy/`, `adapters/codex/` | Built-in host adapters and their `runtime/SKILL.md` files. |
| `samples/manifest-example/` | Reference adapter manifest and `runtime/SKILL.md`. |
| `templates/` | Init/config templates packaged with the CLI. |
| `test/` | Bun test suite (`test/*.test.ts`) and shared test helpers (`test/home.ts`). |
| `scripts/` | Repo maintenance scripts (`measure_efficiency.mjs`, `update_local_baton.py`). |
| `docs/` | Bilingual documentation (`README.md` / `README.zh.md` at root + `docs/`). |
| `.agents/skills/` | Repo-local contributor skills (see Section 5). |

---

## 3. Toolchain & Verification Commands

- **Runtimes**: Node.js `>=22.5` (ESM + `NodeNext`) and Bun (test runner, direct TS execution, and `bun install --frozen-lockfile` per `bun.lock` / `.github/workflows/ci.yml`).
- **Exact `package.json` scripts** (prefer `bun run ...`):
  - `bun run check` — Type-check both `tsconfig.json` and `ui/tsconfig.json` (`--noEmit`).
  - `bun run build:ui` — Build the Preact frontend with Vite (`vite build`).
  - `bun run build` — Clean `dist/`, compile `tsconfig.json`, run `vite build`, and `chmod 755 dist/bin/baton.js`.
  - `bun run test` — Full verification: `npm run check && npm run build:ui && bun test --timeout 30000 test/*.test.ts`.
  - `bun run baton` — Run the CLI directly from source via `bun bin/baton.ts`.
  - `bun run measure:efficiency` — Run `bun scripts/measure_efficiency.mjs`.
  - `bun run clean` — Remove `dist/`.
  - `bun samples/getting-started/walkthrough.mjs` — Run the getting-started walkthrough script.

---

## 4. Key Invariants & Gotchas

1. **Dual `tsconfig` setup**:
   - Root `tsconfig.json` uses `NodeNext` module resolution with `strict: false`: **all relative imports in `src/` and `bin/` must use `.js` extensions** (e.g. `./cli.js`).
   - `ui/tsconfig.json` targets Preact + Vite with `strict: true`; `tsconfig.test.json` covers `test/`. Always run `bun run check` to verify both `tsconfig.json` and `ui/tsconfig.json`.
2. **UI build before UI tests**: `npm test` runs `npm run build:ui` before `bun test`. If you run `bun test` directly after editing `ui/`, run `npm run build:ui` first or UI-serving tests will test stale assets.
3. **Version alignment**: `package.json` `"version"` **must** match `VERSION` in `src/cli.ts`.
4. **Test isolation**: Never read or mutate the developer's real `~/.baton` or `$HOME` in tests. Use a temporary `HOME` and `fixtureAdapterEnv` from `test/home.ts`.
5. **Unique `invocation.signal`**: Each adapter manifest's `invocation.signal` is the host-detection environment variable (`src/adapters/registry.ts`); duplicate `invocation.signal` values across adapters cause `HOST_MISMATCH`.
6. **Bilingual docs parity**: Keep `README.md` and `README.zh.md` (and corresponding `docs/` pages) in sync when changing user-facing behavior or CLI flags.
7. **Efficiency report sanitization**: Outputs from `bun run measure:efficiency` (`scripts/measure_efficiency.mjs`) must be sanitized before sharing or committing—specifically strip `sources.*.path` and `original_command` (per `docs/efficiency-measurement.md`).
8. **Git & publishing discipline**: Never push directly to `main` and never run local `npm publish`. Use PRs and CI trusted publishing (see `.agents/skills/openbaton-pr` and `.agents/skills/openbaton-release`).
9. **Code file size limit**: Any single code file (e.g., `.ts`, `.tsx`, `.js`, `.mjs`, `.css`) must not exceed 800 lines; split into cohesive, single-responsibility modules before exceeding the limit.
10. **Use mature third-party libraries**: Check existing dependencies first, and use a suitable, mature, well-maintained third-party library whenever one is available. Do not write alternative implementations for capabilities provided by such libraries, including Markdown parsing and rendering. Limit custom code to integration; if no library fits, explain the concrete constraints that prevent its use.

11. **Local app restarts**: Before relaunching OpenBaton, stop the previous app instance and verify it exited. Keep unrelated CLI tasks and review sessions running. Use a separate background browser for UI verification.

---

## 5. Repo-Local Skills Routing Table

Follow these `.agents/skills/*/SKILL.md` workflows instead of duplicating their steps:

| Task | Skill Path |
| :--- | :--- |
| Add a new CLI, IDE, or host adapter | `.agents/skills/add-cli-to-baton/SKILL.md` |
| Install or update Baton locally from this checkout | `.agents/skills/install-local-baton/SKILL.md` |
| Push branch, run pre-PR checks, open/merge PR | `.agents/skills/openbaton-pr/SKILL.md` |
| Bump version, tag `main`, trigger npm/GitHub release | `.agents/skills/openbaton-release/SKILL.md` |
