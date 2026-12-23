# Baton

**English** | [中文](README.zh.md)

[![npm version](https://img.shields.io/npm/v/%40zhouliuya%2Fopenbaton)](https://www.npmjs.com/package/@zhouliuya/openbaton)
[![CI](https://github.com/lilinxiong/openbaton/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lilinxiong/openbaton/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Baton helps your coding agent select models, prepare focused tasks, and delegate
work through the current host's native subagents.

## Why Baton?

- **Focused context:** send workers a compact brief with scope, settled decisions,
  and acceptance criteria instead of the full conversation.
- **Batch preparation:** prepare independent tasks with one shared model catalog
  lookup, while keeping model choices and constraints specific to each task.
- **Incremental follow-ups:** reuse the existing native worker for feedback on the
  same task and send only what changed.
- **Early-stop guardrails & drift checks:** attach optional `guardrails` to worker
  briefs (`checkpoint: "before-write"`, retry/file/diff limits, custom stop
  conditions) so workers pause early instead of burning tokens on drift, and run
  zero-token workspace checks with `baton guard --brief FILE --json`.
- **Local UI & usage visibility:** run `baton ui` for visual model-pool routing,
  proxy setup, concurrency probing, an Insights usage dashboard, centralized
  **Providers** and **Plugins** management, and an About diagnostics view;
  summarize host-reported observations with `observe`. Actual savings depend on
  the workload, selected models, and context supplied by the host.
- **Built-in MR/PR Code Review:** run `baton mr [url]` to review GitLab MRs and
  GitHub PRs through a 4-stage multi-engine CR funnel, local git exact diffs,
  and Markdown review-doc export.

## Install

Requires Node.js **22.5+** and a supported host with native subagent execution.
Bundled hosts are **Codex** and **Antigravity** (`agy` CLI and Antigravity App; exact-model handoffs use native `swarm`, and model discovery requires `agy` on `PATH` or `BATON_AGY_PATH`).

```bash
npm install -g @zhouliuya/openbaton@latest
baton --version
```

### Upgrade

```bash
npm install -g @zhouliuya/openbaton@latest
baton update
baton --version
```

`baton update` refreshes Baton-owned skills and bundled adapter files, preserving
configured model pools. It does not upgrade the npm package itself.

Stable versions are published automatically to npm through GitHub Actions with
build provenance. See the [npm package](https://www.npmjs.com/package/@zhouliuya/openbaton)
and [publish workflow](https://github.com/lilinxiong/openbaton/actions/workflows/publish.yml).

## Quick start

For Codex, initialize Baton and inspect the available models:

```bash
baton init --cli codex
baton models --host codex
```

Choose an actual model ID from that catalog and configure the implementation pool:

```bash
baton config --cli codex --implementation-model MODEL_ID --enable
```

Replace `MODEL_ID` with your chosen ID. Configure `--execution-model` for settled
steps, `--investigation-model` for open questions, and `--review-model` for
code review and verification as needed. Each work mode has
its own ordered pool; selection stays within that pool. Run `baton config` without
`--cli` in a terminal to use the interactive picker.

Then explicitly invoke Baton in your Codex conversation, for example:

```text
$baton Implement the agreed input validation in src/parser.ts.
Keep the public API unchanged and verify malformed-input handling.
```

Use a task and file path from your own project. The host prepares a bounded brief,
starts a native worker, and reviews its result.

## How it works

Baton selects an exact model route and produces a structured handoff. The current
host executes it through its native subagent API. `baton spawn` prepares that
handoff and returns `spawned: false`; it does not start a worker itself.

The installed skill activates only when explicitly invoked. Small tasks use one
worker; independent tasks can be prepared together with `spawn --briefs FILE`.
The host decides concurrency and coordinates overlapping writes. Task scope is a
prompt contract, not a filesystem sandbox.

The root agent chooses reasoning effort per task with `--effort`; omitting it
keeps the host default. Workers can report early-stop outcomes (`checkpoint`,
`needs_decision`, `stalled`) alongside `completed`, `blocked`, and `failed`.
`status` shows recorded results rather than live worker state, while `observe
--file FILE --json` summarizes host-reported usage.

## Execution guardrails & drift checks

To prevent workers from burning tokens on wrong assumptions, out-of-scope edits,
or repeated error loops, Baton supports two complementary safeguards:

### 1. Brief `guardrails` & early-stop statuses

Add an optional `guardrails` block to a worker brief JSON:

```json
{
  "guardrails": {
    "checkpoint": "before-write",
    "maxRetries": 2,
    "maxFiles": 8,
    "maxDiffLines": 400,
    "stopOnScopeDrift": true,
    "stopConditions": [
      "Stop immediately if existing public signatures contradict settled decisions"
    ]
  }
}
```

- **Tiered usage:** keep small `execution` or `read-only` tasks single-pass (no
  `before-write` checkpoint); enable `checkpoint: "before-write"` on medium or
  multi-file `implementation` writes so the worker reports a 3–5 line plan first
  and waits for root approval; split high-risk exploratory work into a read-only
  `investigation` pass followed by an `execution` write pass.
- **Early-stop return statuses:** `completed`, `checkpoint` (paused before
  editing for plan approval), `needs_decision` (scope drift or broken
  assumption), `stalled` (repeated fix failures), `blocked`, and `failed`.
  All 6 statuses are accepted by `baton record --status ...` and tracked in
  Insights. On Antigravity (`agy`), root can steer a waiting worker with a delta
  follow-up or terminate it immediately via `swarm kill` on severe drift.

### 2. Zero-token workspace guard (`baton guard`)

Run deterministic local git checks against a brief with zero LLM token cost:

```bash
baton guard --brief brief.json --cwd . --base HEAD --json
```

`baton guard` inspects working-tree changes, staged diffs, and untracked files
and flags 4 violation types:
- `read_only_violation` — any file modified when `mode` is `"read-only"`
- `out_of_scope` — modified files outside `brief.scope` (supports exact paths,
  directory prefixes, and globs)
- `max_files_exceeded` — changed file count exceeds `guardrails.maxFiles`
- `max_diff_lines_exceeded` — total added + deleted lines exceed
  `guardrails.maxDiffLines`

Exit code is `0` when clean and `2` when violations are found (with full JSON
details on stdout), making it easy to invoke from hooks, worker self-checks, or
coordinator spot-checks.

## Agent traces

Open **Agent traces** to inspect a Codex, Claude Agent SDK or Google ADK run. Every invocation through OpenBaton’s agent runner has its own trace, including provider tests and code reviews. Select a run and filter events by tool name, event type or status. For a timeout, check `run.end`, then compare the SDK tool round trip (`tool.*`) with local tool execution (`mcp.*`).

Browse sessions by local date, provider and model. Session titles combine the task stage with available context such as the merge request or file name. Search by title, trace ID or recorded SDK session ID to expand matching groups. Open **Session details & export** to copy the full IDs.

L1 prefilter requests ask the model to name each batch in the same response. Until a title arrives, the request shows its file scope. A missing title does not affect triage. Completed traces are searchable by the generated name and file label.

In the MR review funnel, click a request row marked **Trace** to open its live timeline in a dialog. Each concurrent request has its own entry, including L1 prefilter calls. Expand the completed requests to revisit earlier calls. Press Esc to return to the funnel. The dialog and the Agent Trace page share the same viewer.

The timeline follows new events while a run is active. Select a bar or event to inspect its recorded data, then resume following to catch up. Older events load on demand. Open **Trace** from the review planner to distinguish the SDK response from validation and storage. The planner records repairs when a fresh draft omits a dependency list or assigns a file to multiple tasks. The first assignment owns the review and later tasks use the file as context. Missing files, invalid references, empty tasks and dependency cycles still fail validation.

```bash
baton ui --tab traces
baton trace list --json
baton trace export <id> --format jsonl --output run.jsonl
baton trace export <id> --format perfetto --output run.trace.json
```

Replace `<id>` with a listed UUID. Omit `--output` to print to stdout. Files are created without overwriting existing exports. JSONL contains timestamped events. Open the timeline JSON in Perfetto.

Recording defaults to on. Set `BATON_TRACE=0` before starting the process to disable it. Local files in `~/.baton/traces/` can include prompts, visible responses, tool inputs and results, usage, retries and errors exposed by the SDK. The recorder masks known credentials and excludes private reasoning blocks. **Check exports before sharing** because they can still contain source code, business data and unrecognized secrets.

Each run is limited to 256 MiB. Check `run.end` for dropped events or truncation. At the next start, cleanup targets 100 files and 1 GiB, preserving recent unfinished runs. A missing end event can also indicate an interrupted process. External host agents launched after a handoff and plain model API requests outside metered reviews bypass this recorder.

## Local Web UI

Launch the local configuration and Insights dashboard:

```bash
baton ui [--tab mr|providers|plugins|insights|traces|settings|about] [--mr <url>]
# or
baton config --ui
```

- **Insights overview:** tracks offloaded dispatches, main-context isolation,
  worker token usage and cache hit rate, estimated flagship savings, interactive
  daily trend charts (`uPlot`), model usage ranking, and expandable
  Root → Worker run trees.
- **Agent workspace:** manage bundled hosts (**Antigravity**, **Codex**) with
  live model catalog search, drag-and-drop / quick-pill ordering across all 4
  work-mode pools (`execution`, `implementation`, `investigation`, `review`),
  `max_concurrent_subagents` with live concurrency probing, and per-host or
  inherited proxy settings.
- **Providers (`--tab providers`):** configure third-party API providers
  (**DeepSeek**, **Kimi (Moonshot)**, **Xiaomi MiMo**, **OpenAI**,
  **Anthropic**, **Gemini**, and **Custom**), store API keys locally (`0o600`
  in `~/.baton/mr-secrets.json`), test connections, fetch models, assign
  priority-ordered models across 5 work modes (`execution`, `implementation`,
  `investigation`, `review`, `triage`), toggle providers globally, and check
  live balance/quota (DeepSeek, Kimi, Xiaomi MiMo). Each provider can inherit the global proxy (default), configure a custom proxy, or force a direct connection for its API requests. Custom mode requires a proxy URL matching the endpoint scheme (HTTP or HTTPS), or ALL Proxy. The optional NO_PROXY field specifies destinations that bypass the proxy.
  For Custom Anthropic gateways, include the version in the base URL (e.g. `https://example.com/anthropic/v1`). Baton appends `/models` or `/messages`. Authentication defaults to `x-api-key`. For Bearer gateways select `Authorization: Bearer` (`anthropic_auth = "bearer"`) and enter the raw token in API Key.
  **Rollback to 3.1 or earlier** — Older releases ignore provider-specific proxy settings and may drop them when saving. Stop the current UI and run every older-release command with a separate home (e.g. `HOME="$HOME/baton-3.1" /path/to/3.1/baton init`). Version 3.0 also drops `anthropic_auth` when saving. Resume the newer CLI with the original home.
- **Plugins (`--tab plugins`):** manage external AI code review plugins—currently
  **CodeRabbit Review** (`coderabbit --agent`)—including CLI install, update,
  doctor, uninstall, OAuth / API key sign-in and account switching, disclaimer
  acceptance, and a default-deny Git host whitelist with double confirmation.
- **Settings & About:** switch appearance (Follow System / Light / Dark),
  language (`English` / `简体中文`), and global proxy; open **About** to inspect
  version, local config/log paths (with copy & open-in-Finder actions), `baton`
  CLI `PATH` status, runtime info, discovered host adapters, and copyable
  update/uninstall commands.
- **Standalone window:** on macOS 26 or later, `baton ui` uses a native WKWebView
  window with a native Liquid Glass title bar and double-click zoom. Building the app locally
  requires Swift 6.2 or later, Swift Package Manager, and the macOS 26 SDK or later. SwiftPM downloads uncached
  dependencies from GitHub at build time using the versions in
  [Package.resolved](templates/macos-app/Package.resolved). Subsequent launches reuse
  the compiled app. If the native app is unavailable, `baton ui` looks for a
  Chromium-based browser to open an isolated `--app` window. If a native app
  refresh fails after an otherwise successful self-update, the CLI upgrade succeeds
  with a warning. Use `baton ui` to access the interface or retry the native app
  installation with `baton app install` on a supported system.

### MR/PR Code Review (`baton mr`)

Launch the built-in Code Review workspace directly:

```bash
baton mr [url] [--browser PATH] [--port PORT] [--foreground] [--server-only] [--auto-shutdown]
# or
baton ui --tab mr --mr <url>
```

- **Risk review.** New whole-MR reviews use the classic flow unless you opt into risk review in the header. Risk review requires API-key review and synthesis engines. It may miss cross-file issues. Existing preferences and checkpoints keep their original mode.
  Local rules filter the diff first. The review engines then inspect related patches together without tools. Complex changes receive smaller batches and excerpts from related patches. The reviewer also samples apparently clean files for missed state transitions. When an agent runtime is configured, groups with multiple files or questions go directly to the agent. A single question can first use up to half the group budget to check existing evidence. Unresolved questions go to the agent with any identified evidence gaps. The agent has read-only snapshot tools such as `collect_evidence`. Cited lines are checked against the original diff. Synthesis groups candidate findings by topic and checks their IDs. This mode skips the separate AI prefilter and planner requests.
  The time budget starts at the review request and includes queueing and retries. It is 10 minutes normally and 15 minutes for at least 100 files, 3,000 changed lines, or 500 KiB of patches. The last 20% is reserved for synthesis. On expiry, saved results remain available for manual resume. Check outstanding questions and uncovered files before relying on a review. Incomplete runs do not advance the successful review baseline.
- **Benchmark.** Run the fixed [20-case code review benchmark](benchmarks/code-review-benchmark/README.md) with `bun run benchmark:review --suite quick20 --strategy risk --smoke --out /tmp/review-smoke`. Choose `classic` or `risk`. Replace `--smoke` with `--engine provider:<id>` for a billable run. The checksum-pinned public corpus needs no host-list change. Custom inputs retain the provider host check. Reports cover timing, token usage, requests, and quality. Use `--report-only` with the original output directory to apply adjudications or compare a baseline without calling the model. Use `--suite quick20 --strategy risk --replay` with an Agent-enabled provider for repository replay. The 15 public PR snapshots live in the repository as ordinary source files. Five synthetic Kotlin cases are reported separately. Add `--baseline /path/to/diff-only/report.json` for a paired comparison.
- **GitLab & GitHub workspace:** works with GitLab MRs (`gitlab.com` and
  self-hosted instances) and GitHub PRs (`github.com` and GitHub Enterprise),
  featuring progressive NDJSON loading, optional local git matching (exact
  diffs, on-demand LFS expansion, and `git pull --rebase` branch alignment),
  Tree/Flat file explorer, Split/Unified diff with intraline highlights, diff
  font size controls (`11–22px`), 12 customizable shortcuts, and SHA-256
  incremental refresh & checkpoints persisted in `~/.baton/mr-review.sqlite`.
- **Dedicated review workspace.** Set `mr.workspace_dirs` to directories reserved for reviews.
  Opening an MR checks the remote revision and displays cached or remote changes first.
  In the background, OpenBaton reuses a matching repository or clones into the first
  directory over SSH first. It switches to the source branch, fast-forwards clean branches
  without local-only commits onto the verified MR head, pulls Git LFS files, and
  renders README setup instructions with Markdown without executing scripts. Refresh to pick up new commits.
  When the checkout is ready, the viewer fills in changes omitted from the remote preview
  using the same revision. Search results show the change type and line counts.
  Leave the list empty to disable automatic preparation.
- **Expand surrounding code.** When both revisions are available locally, Split and
  Unified views show up to ten unchanged lines before and after each change block.
  Expand either end in ten-line steps using the buttons or `U` / `D` for the nearest visible upper / lower button. Copy the current or previous path from the file header.
- **Search the current diff.** Press `/` for fuzzy filenames, initials and paths.
  Separate terms with spaces to require each term in a path. Switch to Changes to
  search added and deleted lines in loaded patches. Use ↑/↓ and Enter to open
  a match, or Esc to restore the tree. At most 2,000 matching lines are displayed.
- **Risk triage, comments & resumable runs:** includes `P0`/`P1`/`P2` risk
  badges and filters (`All` / `Risky` / `No Risk`), **Next Risk** jump,
  inline/hunk/file comments and one-click AI finding adoption auto-synced to a
  local `.md` review doc with a copyable **Agent Fix Prompt**, plus true
  cancellation, resumable checkpoints, and **Update Review** (incremental
  re-review on config drift while auto-pruning fixed issues).
- **Incremental review across pushes.** The first review covers the whole MR.
  When both commits are available locally, refresh compares the last completed
  review HEAD with the current HEAD. Changed files are reviewed with their
  current MR patches. Unchanged files reuse compatible results, even when patch
  formatting changes. Without a local comparison, reuse requires matching patch
  fingerprints. Missing results and configuration changes can trigger additional
  work. The funnel separates files requiring review from fully reused files.
  Cross-review starts all available engines with pending work together. The legacy
  `mr.max_concurrency` setting no longer limits single-file or whole-MR reviews.
  If an engine fails during whole-MR cross-review, choose **Retry** on its row
  while other engines are running or after the run ends. The retry keeps successful
  file results and only sends unfinished files to that engine.
- **Authentication:** `OpenBaton.app` provides an in-app browser login window
  (`WKWebView` + `WKHTTPCookieStore`) that captures per-host SSO/session cookies
  into `~/.baton/mr-secrets.json` (`0o600`, never written to `config.toml`),
  with fallback to `gh`, `glab`, or environment tokens.
- **4-stage multi-engine CR funnel:**
  1. **Total:** full changed-file scope with a clickable 4-stage funnel and live
     engine inspector.
  2. **Pre-Filter (`L0` + `L1`):** **L0** deterministically filters pure moves,
     path/import migrations, docs/comments-only, lockfiles/generated/binaries,
     and 0-hunk diffs at zero token cost; **L1** optionally runs a lightweight
     `triage` model (with optional custom exclusion instructions) incrementally
     on L0 survivors and fails open so real code is never dropped (supports
     pre-filter-only runs when all L2 engines are disabled).
  3. **L2 Deep CR:** reviews surviving code files in **Cross-review** (parallel)
     or **Load-balance / failover** mode with a configurable **Global Review
     Prompt**, combining built-in **Antigravity** and **Codex** (`review_models`),
     **Global API Providers**, the **CodeRabbit Review** plugin, and on-demand
     **Local CLI & Skill** engines (**Gemini API CLI** preset for `gemini-api`
     or custom commands with automatic proxy inheritance). Cloud engines
     (CodeRabbit, L1 triage, and L2 API providers) share a **default-deny Git
     host whitelist** and disclaimer guardrail.
  4. **Final Synthesis:** optionally runs a configurable synthesizer (defaulting
     to **Codex**, or any enabled engine/provider) across Deep CR risky files to
     cross-check findings against diff context, filter false positives, and
     produce the final `P0`/`P1`/`P2` verdict.

### Planning a review by code relationships

With planning and L1 enabled, L1-A sends the entire patch in adaptive batches. It starts at five concurrent requests, scales up to ten when responses are fast and backs off under load. Failed segments retry independently. Missing evidence keeps the file in deep review. The progress panel shows request estimates, concurrency and remaining time.

Refreshing a saved provider’s models also records reported token limits. For missing limits, OpenBaton uses a bundled [models.dev](https://models.dev/api.json) snapshot matched by exact endpoint and model ID. Unknown models start conservatively. This lookup is local and never changes model selection. Maintainers can refresh the snapshot with `node scripts/update-model-limits.mjs`.

The L1-B settings show the built-in planning instructions. Edit them to customize grouping, or restore the default. The planner uses short file IDs for this request. OpenBaton resolves them to repository paths before saving the plan. File coverage, dependency validation and the output schema remain enforced.

OpenBaton shows output speed in tok/s during AI pre-filtering, planning, deep review, final synthesis and comment reconciliation. Timing starts with the first output. An ≈ marks estimates based on streamed UTF-8 bytes. Cached results and responses delivered in one burst have no measurable streaming speed.

The planning panel also shows the current phase, elapsed time, time since the last response, output character count and an indeterminate progress bar. You can cancel manually. OpenBaton imposes no idle or total planning deadline. If planning fails, choose **Retry planning** in the review funnel to reuse the pre-filter cache and continue deep review. If the cache is incomplete or outdated, choose **Update review** first.

In MR settings, enable L1 triage and review planning. Select the lightweight extraction model and the planning provider/model separately. L1 reads all patch segments for uncached files and keeps uncertain files for deep review. The planner groups related changes by contract, callers, priority and dependencies. L2 and synthesis share the resulting batches. Updates reuse eligible file results. Unchanged callers supply context for regressions introduced by changed lines.

Each planned batch covers at most eight primary files. When splitting a large task, OpenBaton groups symbols with callers identified by L1. Independent deep review batches run concurrently within the provider limit once their dependencies are satisfied. The plan shows all active batches. The first review after this upgrade regenerates older plans.

If a new plan omits up to three files and at most 5% of the requested files, OpenBaton schedules each missing file separately. Coverage and dependency checks still apply.

A failed batch does not block independent work. After running the ready batches, OpenBaton retries unfinished files from eligible failed batches once. Dependent batches wait for all their prerequisites to succeed. Any remaining failures and blocked batches are reported together.

The review page also shows an active review of the same commit started by another local process sharing the Baton data directory. It refreshes saved results when that review ends. Only one full review can run per MR at a time.

Deep review follows related calls across a batch and saves results per file. Within one process, later batches can reuse relevant source lines, paths and line numbers from successful queries on the same MR, repository, base and head commits. Each request adds up to 14 lines and 4 KiB of evidence. The model still checks the current changes.

Review agents start with the assigned changes and supporting evidence. OpenBaton suggests module paths, shares committed file contents across line ranges, and groups compatible repository-wide literal searches over a 250 ms window. A single unscoped literal query also waits for that window. Identical read-only Git queries can share results within the same process, MR, repository and revision pair. Complete, valid per-file results can be saved before the agent finishes. Resuming reuses eligible results and revisits unfinished files. Codex can continue after its built-in resource or template listing returns an empty list for a no-argument request. When the isolated Codex SDK rejects an unsupported call before execution, the model can correct its request. The rejected call appears in Trace and contributes no review results. Actual MCP operations must still use the approved server and tools.

Set **Maximum concurrent requests** (`max_concurrency`, default 3) under Providers. Processes sharing a Baton home share a limit per provider ID across models, MRs, review stages, probes, model discovery, balance and quota requests. With Kimi set to 5 and MiMo to 3, Kimi can run five calls while MiMo runs three. An agent occupies one slot for its entire invocation, including its tool calls. Queued requests can be cancelled. Lowering the limit lets existing calls finish.

Review agents can continue beyond 24 tool calls. The review panel shows the count, active tools and elapsed times. Cumulative tool time sums individual durations and may exceed wall time for parallel calls. OpenBaton logs local review tool starts and completions, identifiers, engine, stage, duration and success or failure to `~/.baton/logs/review-tools.jsonl`. It rotates at 1 MiB and keeps one backup. Logs exclude arguments, source code, model output and credentials.

Under Providers, optionally select `agent_runtime` for planning and deep review. Use `codex` for Responses, `claude` for Anthropic Messages or `google` for Gemini. The gateway must support the selected SDK and tool calls over a direct connection. **Test Agent** saves the provider and checks a read from a temporary Git repository using the chosen model. It may incur API charges. Ordinary API and CLI paths remain available. Extraction uses the regular model connection.

With a local repository and pinned commits, read-only MCP tools let agents inspect tracked source, diffs and history. Related source outside the MR may be sent to approved review providers. Without a local snapshot, the agent works from supplied evidence. Planning is opt-in and requires an explicit model. A planning failure is surfaced in the review panel.

## Documentation

- [User guide](docs/guide.md): work modes, briefs, batch selection, and observations.
- [Getting-started walkthrough](samples/getting-started/README.md): an isolated fake-adapter example.
- [Adapter contract](samples/manifest-example/): integrate another host.

## Local development

From a source checkout, install Bun, then run:

```bash
bun install --frozen-lockfile
bun run check        # TypeScript check for both src/ and ui/
bun run build        # Compile CLI/lib (tsc) + Web UI bundle (vite build -> dist/ui/)
bun run test         # Typecheck + full test suite
bun run baton -- --help
bun samples/getting-started/walkthrough.mjs
```

Use `bun run build:ui` to rebuild only the Preact + uPlot frontend bundle. The
walkthrough runs `init`, `config`, `models`, `match`, `spawn`, `record`, and
`status` in a temporary HOME and performs no paid model execution.

## License

[MIT](LICENSE)
