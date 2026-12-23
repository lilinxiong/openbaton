import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createCliAdapterRegistrySnapshot, type CliAdapterProvider } from "./adapters/registry.js";
import { runApp, type AppCommandOptions } from "./commands/app.js";
import { runConfig } from "./commands/config.js";
import { runHost } from "./commands/host.js";
import { initProject } from "./commands/init.js";
import { runMr } from "./commands/mr.js";
import { runTrace } from "./commands/trace.js";
import { runUi, type UiCommandOptions } from "./commands/ui.js";
import { runUninstall } from "./commands/uninstall.js";
import { runUpdate, type UpdateCommandOptions } from "./commands/update.js";
import { many, one, parseFlags, required, type Flags } from "./lib/args.js";
import { prepareBrief, type WorkerBrief } from "./lib/brief.js";
import { loadConfig } from "./lib/config.js";
import { tryAppendDispatches } from "./lib/dispatch-log.js";
import { evaluateGuard } from "./lib/guard.js";
import {
  NATIVE_RESULT_STATUSES,
  WORK_MODES,
  appendNativeResult,
  discoverLiveCatalog,
  recentNativeResults,
  summarizeNativeResult,
  resolveNativeHost,
  selectNativeModel,
  selectNativeModels,
  type NativeResultStatus,
  type WorkMode,
} from "./lib/native.js";
import { summarizeObservations } from "./lib/observation.js";
import { redactProxyCredentials, resolveEffectiveProxy, type EffectiveProxy } from "./lib/proxy.js";
import { mergeSelection, parseSpawnRequest, type SpawnRequest } from "./lib/spawn-request.js";
import type { SelectPrompt } from "./lib/prompt.js";
import type { CodedError, WritableLike } from "./types.js";

interface RunOptions {
  cwd?: string;
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: NodeJS.ReadableStream | string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  adapterProvider?: CliAdapterProvider;
  prompt?: SelectPrompt;
  launchAppWindow?: UiCommandOptions["launchAppWindow"];
  openAppImpl?: AppCommandOptions["openImpl"];
  updateFetchImpl?: UpdateCommandOptions["fetchImpl"];
  updateSpawnImpl?: UpdateCommandOptions["spawnImpl"];
  updatePackageRoot?: string;
  updateBinPath?: string;
  updateNewBatonPath?: string;
  updateRegistryUrl?: string;
  updateNow?: UpdateCommandOptions["now"];
  idleGraceMs?: number;
  startupGraceMs?: number;
}

export const VERSION = "3.5.0";

const HELP = `baton — host-native subagent selection

Usage:
  baton init [--force] [--cli HOST]
  baton update [--check] [--sync-only] [--version TAG|SEMVER] [--force] [--json]
  baton config [configuration flags] [--auto-trigger | --no-auto-trigger] [--test-subagents] [--max-subagents N]
               [--fallback-model ID ...] [--fallback-to-root | --no-fallback-to-root]
               [--watchdog-interval <0|60|90|120|180|300>]
  baton config --ui [--browser PATH] [--port PORT]
  baton ui [--browser PATH] [--port PORT] [--tab TAB] [--mr URL] [--foreground] [--server-only] [--auto-shutdown]
  baton mr [URL] [--browser PATH] [--port PORT] [--foreground]
  baton app install [--dir PATH] [--open] [--json]
  baton app uninstall [--dir PATH] [--json]
  baton app open [--dir PATH] [--json]
  baton host detect [--json]
  baton uninstall [--host HOST] [--dry-run] [--clean]
  baton models [--host HOST] [--json]
  baton match [--host HOST] [--work-mode execution|implementation|investigation|review]
              [--model ID] [--effort LEVEL] [--context-tokens N]
              [--unavailable-model ID ...] [--service-tier T] [--live-catalog] [--json]
  baton spawn (--brief FILE | --briefs FILE) [same selection flags]
              [--brief-budget-chars N] [--live-catalog] [--json]
  baton guard --brief FILE [--cwd DIR] [--base REF] [--json]
  baton record --host HOST --handle H --model ID
               --status completed|checkpoint|needs_decision|stalled|blocked|failed --text TEXT [--json]
  baton status [--host HOST] [--limit N | --handle H] [--full] [--json]
  baton observe --file FILE [--file FILE ...] [--json]
  baton trace list [--json]
  baton trace export ID [--format jsonl|perfetto] [--output FILE]
  baton help | --help | -h
  baton version | --version | -v
`;

function parseWorkMode(value: string | undefined): WorkMode | undefined {
  if (value === undefined) return undefined;
  if ((WORK_MODES as readonly string[]).includes(value)) return value as WorkMode;
  throw new Error(`--work-mode must be ${WORK_MODES.slice(0, -1).join(", ")}, or ${WORK_MODES.at(-1)}`);
}

function parseContextTokens(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("--context-tokens must be a positive integer");
  return parsed;
}

function parseBriefBudgetChars(value: string | undefined): number {
  if (value === undefined) return 12_000;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("--brief-budget-chars must be a positive integer");
  return parsed;
}

const SELECTION_VALUES = ["host", "work-mode", "model", "effort", "context-tokens", "unavailable-model", "service-tier"];

function selectionInput(flags: Flags, cwd: string, env: NodeJS.ProcessEnv, adapterProvider?: CliAdapterProvider) {
  return {
    cwd,
    env,
    host: one(flags, "host"),
    workMode: parseWorkMode(one(flags, "work-mode")),
    model: one(flags, "model"),
    effort: one(flags, "effort"),
    contextTokens: parseContextTokens(one(flags, "context-tokens")),
    unavailableModels: many(flags, "unavailable-model"),
    serviceTier: one(flags, "service-tier"),
    liveCatalog: Boolean(flags["live-catalog"]),
    adapterProvider,
  };
}

function output(stdout: WritableLike, value: unknown, json: boolean, lines: string[]): void {
  stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${lines.join("\n")}\n`);
}

function readSpawnBriefs(flags: Flags): SpawnRequest[] {
  const briefFile = one(flags, "brief");
  const briefsFile = one(flags, "briefs");
  if (briefFile && briefsFile) throw new Error("--brief and --briefs are mutually exclusive");
  if (!briefFile && !briefsFile) throw new Error("--brief or --briefs is required");
  const parsed = JSON.parse(fs.readFileSync(briefFile || briefsFile!, "utf8"));
  if (briefFile) return [parseSpawnRequest(parsed)];
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("WORKER_BRIEFS_INVALID: briefs must be a non-empty JSON array");
  }
  if (parsed.length > 128) throw new Error("WORKER_BRIEFS_INVALID: briefs must contain at most 128 items");
  return parsed.map(parseSpawnRequest);
}

/**
 * Advisory metadata for the host caller that executes this handoff.
 * Caller-only: never forward it as native tool arguments or worker prompt.
 */
const EXECUTION_CONTRACT = {
  next_action: "start_native_worker",
  model_id_policy: "pass_through_exactly",
  instructions: [
    "Attempt the native start before reporting model-unavailable feedback.",
    "Never infer model incompatibility from family, provider, or name.",
    "A missing launch tool is a host capability failure.",
    "Concurrency, network, or effort failures do not establish model unavailability.",
    "Exclude a model as unavailable only on explicit user constraint or a failure that proves the model unavailable in this host context.",
    "Preserve the tool name, the exact requested model ID, and the original runtime error.",
    "This contract is advisory caller-only metadata; never forward it as native tool arguments or worker prompt.",
  ],
} as const;

function handoffPayload(
  brief: WorkerBrief,
  selected: Awaited<ReturnType<typeof selectNativeModel>>,
  prepared: ReturnType<typeof prepareBrief>,
) {
  return {
    host: selected.host,
    max_concurrent_subagents: selected.max_concurrent_subagents,
    model_id: selected.model_id,
    execution_contract: {
      ...EXECUTION_CONTRACT,
      watchdog_interval_sec: selected.watchdog_interval_sec,
      fallback_to_root: selected.fallback_to_root,
    },
    ...(selected.reasoning_effort ? { reasoning_effort: selected.reasoning_effort } : {}),
    ...(selected.service_tier ? { service_tier: selected.service_tier } : {}),
    prompt: prepared.prompt,
    fork_context: false,
    scope: brief.scope,
    mode: brief.mode,
    spawned: false,
    work_mode: selected.work_mode,
    ...(selected.fallback_used ? { fallback_used: true } : {}),
    ...(selected.context_tokens === undefined ? {} : { context_tokens: selected.context_tokens, context_capacity: selected.context_capacity }),
    ...(selected.disclosures.length ? { disclosures: selected.disclosures } : {}),
    ...(prepared.diagnostics ? { brief_diagnostics: prepared.diagnostics } : {}),
  };
}

export async function run(argv: string[], options: RunOptions = {}): Promise<number> {
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const env = options.env || process.env;
  const stdin = typeof options.stdin === "string" ? process.stdin : options.stdin || process.stdin;
  const [command = "help", ...args] = argv;
  try {
    if (["help", "--help", "-h"].includes(command)) {
      if (args.length) throw new Error(`unknown argument: ${args[0]}`);
      stdout.write(HELP);
      return 0;
    }
    if (["version", "--version", "-v"].includes(command)) {
      if (args.length) throw new Error(`unknown argument: ${args[0]}`);
      stdout.write(`baton ${VERSION}\n`);
      return 0;
    }
    if (command === "init") {
      const flags = parseFlags(args, ["cli"], ["force"]);
      const result = await initProject(cwd, { force: Boolean(flags.force), cli: one(flags, "cli"), env });
      stdout.write(`initialized ${result.dir}\n`);
      for (const file of result.created) stdout.write(`  wrote ${file}\n`);
      for (const file of result.skipped) stdout.write(`  kept ${file}\n`);
      return 0;
    }
    if (command === "update") {
      return await runUpdate(args, {
        cwd,
        stdout,
        stderr,
        env,
        platform: options.platform,
        currentVersion: VERSION,
        packageRoot: options.updatePackageRoot,
        binPath: options.updateBinPath,
        registryUrl: options.updateRegistryUrl,
        fetchImpl: options.updateFetchImpl,
        spawnImpl: options.updateSpawnImpl,
        newBatonPath: options.updateNewBatonPath,
        now: options.updateNow,
      });
    }
    if (command === "config") {
      return await runConfig(args, {
        cwd,
        stdout,
        stderr,
        stdin,
        env,
        adapterProvider: options.adapterProvider,
        prompt: options.prompt,
        launchAppWindow: options.launchAppWindow,
        idleGraceMs: options.idleGraceMs,
        startupGraceMs: options.startupGraceMs,
      });
    }
    if (command === "ui") {
      return await runUi(args, {
        cwd,
        stdout,
        stderr,
        stdin,
        env,
        version: VERSION,
        adapterProvider: options.adapterProvider,
        launchAppWindow: options.launchAppWindow,
        idleGraceMs: options.idleGraceMs,
        startupGraceMs: options.startupGraceMs,
      });
    }
    if (command === "mr") {
      return await runMr(args, {
        cwd,
        stdout,
        stderr,
        stdin,
        env,
        version: VERSION,
        adapterProvider: options.adapterProvider,
        launchAppWindow: options.launchAppWindow,
        idleGraceMs: options.idleGraceMs,
        startupGraceMs: options.startupGraceMs,
      });
    }
    if (command === "app") {
      return await runApp(args, {
        cwd,
        stdout,
        env,
        platform: options.platform,
        version: VERSION,
        openImpl: options.openAppImpl,
      });
    }
    if (command === "trace") return runTrace(args, { stdout, env });
    if (command === "host") return runHost(args, { cwd, stdout, env });
    if (command === "uninstall") {
      return await runUninstall(args, { cwd, stdout, env });
    }
    if (command === "models") {
      const flags = parseFlags(args, ["host"], ["json"]);
      const snapshot = createCliAdapterRegistrySnapshot(env);
      const host = resolveNativeHost(one(flags, "host"), env, snapshot);
      let effectiveProxy: EffectiveProxy | null = null;
      try {
        const config = loadConfig(cwd, { env });
        effectiveProxy = resolveEffectiveProxy(config, host);
      } catch (error) {
        if ((error as CodedError)?.code !== "BATON_NOT_INITIALIZED") throw error;
      }
      const { catalog } = await discoverLiveCatalog({
        host,
        cwd,
        env,
        snapshot,
        adapterProvider: options.adapterProvider,
        effectiveProxy,
      });
      output(stdout, catalog, Boolean(flags.json), [
        `${host} models:`,
        ...catalog.models.filter((model) => !model.hidden).map((model) => `  ${model.id}`),
      ]);
      return 0;
    }
    if (command === "match") {
      const flags = parseFlags(args, SELECTION_VALUES, ["json", "live-catalog"]);
      const selected = await selectNativeModel(selectionInput(flags, cwd, env, options.adapterProvider));
      output(stdout, selected, Boolean(flags.json), [
        `host: ${selected.host}`,
        `model: ${selected.model_id}`,
        `effort: ${selected.reasoning_effort || "unspecified (host default)"}`,
        `service tier: ${selected.service_tier || "catalog default"}`,
        `context capacity: ${selected.context_capacity}`,
        ...selected.disclosures.map((item) => `note: ${item}`),
      ]);
      return 0;
    }
    if (command === "spawn") {
      const flags = parseFlags(args, ["brief", "briefs", "brief-budget-chars", ...SELECTION_VALUES], ["json", "live-catalog"]);
      const briefs = readSpawnBriefs(flags);
      const briefBudgetChars = parseBriefBudgetChars(one(flags, "brief-budget-chars"));
      const prepared = briefs.map(({ brief }) => prepareBrief(brief, briefBudgetChars));
      const input = selectionInput(flags, cwd, env, options.adapterProvider);
      const selected = await selectNativeModels(input, briefs.map(({ selection }) => mergeSelection(input, selection)));
      const handoffs = briefs.map(({ brief }, index) => handoffPayload(brief, selected[index], prepared[index]));
      const payload = one(flags, "briefs") ? { handoffs } : handoffs[0];
      const dispatchedAt = new Date().toISOString();
      tryAppendDispatches(
        briefs.map(({ brief }, index) => ({
          id: crypto.randomUUID(),
          timestamp: dispatchedAt,
          cwd: path.resolve(cwd),
          host: selected[index].host,
          work_mode: selected[index].work_mode,
          model_id: selected[index].model_id,
          reasoning_effort: selected[index].reasoning_effort ?? null,
          brief_chars: prepared[index].prompt.length,
          goal: brief.goal.slice(0, 200),
          batch_size: briefs.length,
        })),
        env,
      );
      stdout.write(`${JSON.stringify(payload, null, flags.json ? undefined : 2)}\n`);
      return 0;
    }
    if (command === "guard") {
      const flags = parseFlags(args, ["brief", "cwd", "base"], ["json"]);
      const briefFile = path.resolve(cwd, required(flags, "brief"));
      const { brief } = parseSpawnRequest(JSON.parse(fs.readFileSync(briefFile, "utf8")));
      const targetCwd = one(flags, "cwd") ? path.resolve(cwd, one(flags, "cwd")!) : cwd;
      const evaluation = evaluateGuard({ brief, cwd: targetCwd, baseRef: one(flags, "base") });
      output(stdout, evaluation, Boolean(flags.json), [
        evaluation.ok ? "guard: ok" : `guard: ${evaluation.violations.length} violation(s)`,
        `changed files: ${evaluation.changed_files.length} (+${evaluation.added_lines} / -${evaluation.deleted_lines})`,
        ...evaluation.violations.map((item) => `  [${item.type}] ${item.message}`),
      ]);
      return evaluation.ok ? 0 : 2;
    }
    if (command === "observe") {
      const flags = parseFlags(args, ["file"], ["json"]);
      required(flags, "file");
      const report = summarizeObservations(many(flags, "file").map((file) => JSON.parse(fs.readFileSync(path.resolve(cwd, file), "utf8"))));
      output(stdout, report, Boolean(flags.json), report.groups.map((group) =>
        `${group.candidate_identifier} / ${group.workload_id || "unspecified workload"}: accepted ${group.accepted_runs}/${group.run_count}; median ${group.median_elapsed_ms ?? "unknown"} ms (${group.elapsed_samples} samples); tokens ${group.total_tokens ?? "unknown"}`));
      return 0;
    }
    if (command === "record") {
      const flags = parseFlags(args, ["host", "handle", "model", "status", "text"], ["json"]);
      const host = resolveNativeHost(required(flags, "host"), env);
      const status = required(flags, "status");
      if (!(NATIVE_RESULT_STATUSES as readonly string[]).includes(status)) {
        throw new Error(`--status must be ${NATIVE_RESULT_STATUSES.join(", ")}`);
      }
      const result = appendNativeResult({
        cwd,
        host,
        model: required(flags, "model"),
        native_handle: required(flags, "handle"),
        status: status as NativeResultStatus,
        result: required(flags, "text"),
      }, env);
      output(stdout, result, Boolean(flags.json), [`recorded ${result.native_handle}: ${result.status}`]);
      return 0;
    }
    if (command === "status") {
      const flags = parseFlags(args, ["host", "limit", "handle"], ["full", "json"]);
      const host = resolveNativeHost(one(flags, "host"), env);
      const handle = one(flags, "handle");
      if (handle !== undefined && !handle.trim()) throw new Error("--handle must not be empty");
      if (handle !== undefined && one(flags, "limit") !== undefined) throw new Error("--handle and --limit are mutually exclusive");
      const limit = one(flags, "limit") === undefined ? (handle === undefined ? 20 : 1) : Number(one(flags, "limit"));
      const records = recentNativeResults(cwd, host, env, limit, handle);
      const results = flags.full || handle !== undefined ? records : records.map(summarizeNativeResult);
      const payload = { cwd: path.resolve(cwd), host, results };
      output(stdout, payload, Boolean(flags.json), [
        `recent results for ${host}: ${results.length}`,
        ...results.map((item) => `  ${item.status} ${item.model} ${item.native_handle}: ${item.result}${"result_truncated" in item ? "… (use --handle for full result)" : ""}`),
      ]);
      return 0;
    }
    stderr.write(`unknown command: ${command}\n\n${HELP}`);
    return 2;
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    stderr.write(`${redactProxyCredentials(rawMessage)}\n`);
    return 1;
  }
}
