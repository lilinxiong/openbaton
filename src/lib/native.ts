import fs from "node:fs";
import path from "node:path";
import type {
  CliAdapter,
  CliAdapterProvider,
  CliId,
  CliModel,
  CliModelCatalog,
} from "../adapters/contract.js";
import {
  createCliAdapterRegistrySnapshot,
  getCliAdapter,
  type CliAdapterRegistrySnapshot,
} from "../adapters/registry.js";
import {
  cliProfileForHost,
  effectiveWatchdogIntervalSec,
  loadConfig,
  DEFAULT_SUBAGENTS,
  type WatchdogIntervalSec,
} from "./config.js";
import { parseHostId } from "./hosts.js";
import { loadUiModelCache, trySaveUiModelCacheEntry } from "./model-cache.js";
import { batonHomeDir } from "./paths.js";
import {
  applyProxyEnv,
  resolveEffectiveProxy,
  type EffectiveProxy,
  type ProxySettings,
} from "./proxy.js";

export const WORK_MODES = ["execution", "implementation", "investigation", "review"] as const;
export type WorkMode = (typeof WORK_MODES)[number];
export const NATIVE_RESULT_STATUSES = [
  "completed",
  "checkpoint",
  "needs_decision",
  "stalled",
  "blocked",
  "failed",
] as const;
export type NativeResultStatus = (typeof NATIVE_RESULT_STATUSES)[number];

export interface NativeModelRequirements {
  workMode?: WorkMode;
  model?: string | null;
  effort?: string | null;
  contextTokens?: number;
  unavailableModels?: string[];
  serviceTier?: string | null;
}

export interface NativeSelectionOptions extends NativeModelRequirements {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  host?: string | null;
  adapterProvider?: CliAdapterProvider;
  liveCatalog?: boolean;
}

export interface NativeSelection {
  host: CliId;
  max_concurrent_subagents?: number;
  model_id: string;
  work_mode: WorkMode;
  reasoning_effort?: string;
  service_tier?: string;
  context_tokens?: number;
  context_capacity: number | "unknown";
  fallback_used?: boolean;
  fallback_to_root: boolean;
  watchdog_interval_sec: WatchdogIntervalSec;
  disclosures: string[];
}

export interface NativeResultRecord {
  cwd: string;
  host: CliId;
  model: string;
  native_handle: string;
  status: NativeResultStatus;
  result: string;
  timestamp: string;
}

function nativeSnapshot(
  env: NodeJS.ProcessEnv,
  snapshot?: CliAdapterRegistrySnapshot,
): CliAdapterRegistrySnapshot {
  return snapshot || createCliAdapterRegistrySnapshot(env);
}

export function resolveNativeHost(
  explicitHost: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): CliId {
  const registry = nativeSnapshot(env, snapshot);
  const explicit = explicitHost ? parseHostId(explicitHost, env, registry) : null;
  const declared = String(env.BATON_HOST || "").trim();
  const batonHost = declared ? parseHostId(declared, env, registry) : null;
  const signals = registry.adapters
    .filter((adapter) => adapter.host.isInvoking?.(env))
    .map((adapter) => adapter.host.id);
  const observed = [...new Set([...(batonHost ? [batonHost] : []), ...signals])];
  if (observed.length > 1) {
    throw new Error(`HOST_MISMATCH: invocation signals disagree (${observed.join(", ")})`);
  }
  if (explicit && observed[0] && explicit !== observed[0]) {
    throw new Error(`HOST_MISMATCH: --host ${explicit} cannot run inside ${observed[0]}`);
  }
  const host = explicit || observed[0];
  if (!host) throw new Error("HOST_REQUIRED: pass --host or set BATON_HOST");
  return host;
}

function positiveContext(model: CliModel): number | null {
  const raw = model as CliModel & Record<string, unknown>;
  const fields = [
    raw.context_tokens, raw.contextTokens, raw.context_window, raw.contextWindow,
    raw.max_input_tokens, raw.maxInputTokens,
  ];
  for (const value of fields) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  }
  return null;
}

function modePriority(profile: ReturnType<typeof cliProfileForHost>, mode: WorkMode): string[] {
  switch (mode) {
    case "execution":
      return profile.execution_models || [];
    case "implementation":
      return profile.implementation_models || [];
    case "investigation":
      return profile.investigation_models || [];
    case "review":
      return profile.review_models || [];
  }
}

function supportedEfforts(model: CliModel): string[] {
  return Array.isArray(model.reasoning_efforts)
    ? model.reasoning_efforts.map((item) => item.id)
    : [];
}

function supportedTiers(model: CliModel): string[] {
  return Array.isArray(model.service_tiers)
    ? model.service_tiers.map((item) => item.id)
    : [];
}

export async function selectNativeModel(options: NativeSelectionOptions): Promise<NativeSelection> {
  return (await selectNativeModels(options, [options]))[0];
}

/**
 * Select models for one or more requests.
 * Defaults to config-first selection (using configured mode priority pools and optional
 * locally cached catalog metadata without live CLI discovery). Pass `liveCatalog: true`
 * to perform one command-scoped live catalog discovery and validate against it.
 */
interface FallbackPolicy {
  fallbackModels: string[];
  fallbackToRoot: boolean;
  watchdogIntervalSec: WatchdogIntervalSec;
}

function noEligibleModelError(reason: string, fallbackToRoot: boolean): Error {
  const status = fallbackToRoot
    ? "[fallback_to_root=enabled: root may take over only with explicit user disclosure]"
    : "[fallback_to_root=disabled: do not silently fall back to root; ask user]";
  return new Error(`NO_ELIGIBLE_MODEL: ${reason} ${status}`);
}

export interface DiscoverLiveCatalogOptions {
  host: CliId;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  snapshot?: CliAdapterRegistrySnapshot;
  adapterProvider?: CliAdapterProvider;
  adapter?: Pick<CliAdapter, "discoverModels">;
  effectiveProxy?: EffectiveProxy | ProxySettings | null;
  persistCache?: boolean;
}

export interface LiveCatalogResult {
  catalog: CliModelCatalog;
  fetchedAt: string;
}

/** Discover a host's live model catalog with proxy env applied and optionally persist to the UI model cache. */
export async function discoverLiveCatalog(
  options: DiscoverLiveCatalogOptions,
): Promise<LiveCatalogResult> {
  const env = options.env || process.env;
  const adapter =
    options.adapter ||
    (options.adapterProvider || ((id: CliId) => getCliAdapter(id, env, options.snapshot)))(
      options.host,
    );
  const discoveryEnv = applyProxyEnv(env, options.effectiveProxy);
  const catalog = await adapter.discoverModels({ cwd: options.cwd, env: discoveryEnv });
  if (
    (catalog.cli && catalog.cli !== options.host) ||
    (catalog.adapter_id && catalog.adapter_id !== options.host)
  ) {
    throw new Error(
      `CATALOG_HOST_MISMATCH: requested ${options.host}, received ${catalog.cli || catalog.adapter_id}`,
    );
  }
  const fetchedAt = new Date().toISOString();
  if (options.persistCache !== false) {
    trySaveUiModelCacheEntry(env, options.host, {
      version: catalog.version ?? null,
      models: catalog.models,
      fetchedAt,
    });
  }
  return { catalog, fetchedAt };
}

export async function selectNativeModels(
  options: NativeSelectionOptions,
  requests: readonly NativeModelRequirements[],
): Promise<NativeSelection[]> {
  if (!requests.length) return [];
  const env = options.env || process.env;
  const snapshot = createCliAdapterRegistrySnapshot(env);
  const host = resolveNativeHost(options.host, env, snapshot);
  const config = loadConfig(options.cwd, { env });
  const profile = cliProfileForHost(config, host);
  if (!profile.enabled) throw new Error(`HOST_PROFILE_DISABLED: ${host}`);
  const policy: FallbackPolicy = {
    fallbackModels: [...new Set(profile.fallback_models || [])],
    fallbackToRoot: profile.fallback_to_root === true,
    watchdogIntervalSec: effectiveWatchdogIntervalSec(profile),
  };
  const priorities = requests.map((request) => {
    const mode = request.workMode || "execution";
    if (!(WORK_MODES as readonly string[]).includes(mode)) {
      throw new Error(`INVALID_WORK_MODE: ${mode}`);
    }
    if (request.contextTokens !== undefined && (!Number.isSafeInteger(request.contextTokens) || request.contextTokens < 1)) {
      throw new Error("INVALID_CONTEXT_TOKENS: expected a positive integer");
    }
    const priority = [...new Set(modePriority(profile, mode))];
    if (!priority.length) throw new Error(`NO_MODE_MODELS: ${host} has no ${mode} models configured`);
    if (request.model && !priority.includes(request.model)) throw new Error(`MODEL_NOT_ALLOWED: ${request.model}`);
    return priority;
  });

  if (options.liveCatalog) {
    const { catalog, fetchedAt } = await discoverLiveCatalog({
      host,
      cwd: options.cwd,
      env,
      snapshot,
      adapterProvider: options.adapterProvider,
      effectiveProxy: resolveEffectiveProxy(config, host),
      persistCache: false,
    });
    const visible = new Map(catalog.models.filter((item) => !item.hidden).map((item) => [item.id, item]));
    const selections = requests.map((request, index) => ({
      ...selectModelFromPool(host, visible, priorities[index], request, policy, true),
      max_concurrent_subagents: profile.max_concurrent_subagents ?? DEFAULT_SUBAGENTS,
    }));
    trySaveUiModelCacheEntry(env, host, {
      version: catalog.version ?? null,
      models: catalog.models,
      fetchedAt,
    });
    return selections;
  }

  const cachedEntry = loadUiModelCache(env)[host];
  const cachedModels = new Map<string, CliModel>(
    (cachedEntry?.models || []).map((item) => [item.id, item]),
  );
  return requests.map((request, index) => ({
    ...selectModelFromPool(host, cachedModels, priorities[index], request, policy, false),
    max_concurrent_subagents: profile.max_concurrent_subagents ?? DEFAULT_SUBAGENTS,
  }));
}

function isCandidateEligible(
  id: string,
  models: ReadonlyMap<string, CliModel>,
  unavailable: ReadonlySet<string>,
  options: NativeModelRequirements,
  requireInCatalog: boolean,
): boolean {
  if (unavailable.has(id)) return false;
  const model = models.get(id);
  if (!model) return !requireInCatalog;
  if (options.effort && !supportedEfforts(model).includes(options.effort)) return false;
  if (options.serviceTier && !supportedTiers(model).includes(options.serviceTier)) return false;
  const capacity = positiveContext(model);
  return options.contextTokens === undefined || capacity === null || capacity >= options.contextTokens;
}

function selectModelFromPool(
  host: CliId,
  models: ReadonlyMap<string, CliModel>,
  priority: string[],
  options: NativeModelRequirements,
  policy: FallbackPolicy,
  requireInCatalog: boolean,
): NativeSelection {
  const mode = options.workMode || "execution";
  const allowed = new Set(priority);
  const unavailable = new Set(options.unavailableModels || []);

  if (options.model) {
    if (!allowed.has(options.model)) throw new Error(`MODEL_NOT_ALLOWED: ${options.model}`);
    if (requireInCatalog && !models.has(options.model)) {
      throw new Error(`MODEL_NOT_IN_CATALOG: ${options.model}`);
    }
    if (unavailable.has(options.model)) throw new Error(`MODEL_UNAVAILABLE: ${options.model}`);
  }

  const modeCandidates = (options.model ? [options.model] : priority)
    .filter((id) => allowed.has(id))
    .filter((id) => isCandidateEligible(id, models, unavailable, options, requireInCatalog));

  let selectedId = modeCandidates[0];
  let fallbackUsed = false;
  if (!selectedId && !options.model && policy.fallbackModels.length > 0) {
    const fallbackId = policy.fallbackModels.find((id) =>
      isCandidateEligible(id, models, unavailable, options, requireInCatalog),
    );
    if (fallbackId) {
      selectedId = fallbackId;
      fallbackUsed = true;
    }
  }

  if (!selectedId) {
    if (options.model) {
      const candidate = models.get(options.model);
      if (candidate && options.effort && !supportedEfforts(candidate).includes(options.effort)) {
        throw new Error(`EFFORT_UNSUPPORTED: ${options.model} does not support ${options.effort}`);
      }
      if (candidate && options.serviceTier && !supportedTiers(candidate).includes(options.serviceTier)) {
        throw new Error(`SERVICE_TIER_UNSUPPORTED: ${options.model} does not support ${options.serviceTier}`);
      }
    }
    throw noEligibleModelError(
      requireInCatalog ? "configured catalog models were excluded" : "configured models were excluded",
      policy.fallbackToRoot,
    );
  }

  const model = models.get(selectedId);
  const disclosures: string[] = [];
  if (fallbackUsed) {
    disclosures.push(`all ${mode} models were excluded; fell back to fallback_models pool`);
  }
  let effort: string | undefined;
  if (options.effort) {
    effort = options.effort;
  } else {
    disclosures.push("effort not specified by caller; host default applies");
  }

  const tier = options.serviceTier || undefined;
  const capacity = model ? positiveContext(model) : null;
  if (options.contextTokens !== undefined && capacity === null) {
    disclosures.push("context capacity unknown; request was not excluded");
  }
  if (!requireInCatalog && !model && (options.effort || options.serviceTier)) {
    disclosures.push("selected from configured models without live catalog discovery");
  }

  return {
    host,
    model_id: selectedId,
    work_mode: mode,
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(tier ? { service_tier: tier } : {}),
    ...(options.contextTokens === undefined ? {} : { context_tokens: options.contextTokens }),
    context_capacity: capacity ?? "unknown",
    ...(fallbackUsed ? { fallback_used: true } : {}),
    fallback_to_root: policy.fallbackToRoot,
    watchdog_interval_sec: policy.watchdogIntervalSec,
    disclosures,
  };
}

export function resultsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), "results.jsonl");
}

export function appendNativeResult(
  input: Omit<NativeResultRecord, "cwd" | "timestamp"> & { cwd: string },
  env: NodeJS.ProcessEnv = process.env,
): NativeResultRecord {
  if (!(NATIVE_RESULT_STATUSES as readonly string[]).includes(input.status)) {
    throw new Error(`INVALID_RESULT_STATUS: ${input.status}`);
  }
  if (!input.model.trim() || !input.native_handle.trim() || !input.result.trim()) {
    throw new Error("INVALID_RESULT: model, native handle, and result text are required");
  }
  if (input.result.length > 20_000) throw new Error("INVALID_RESULT: result text must be at most 20000 characters");
  const record: NativeResultRecord = { ...input, cwd: path.resolve(input.cwd), timestamp: new Date().toISOString() };
  const file = resultsPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  return record;
}

/** Read backwards using bytes so UTF-8 code points may safely span chunks. */
function* reverseLines(file: string): Generator<string> {
  const fd = fs.openSync(file, "r");
  try {
    let position = fs.fstatSync(fd).size;
    let pending = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(position, 64 * 1024);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const count = fs.readSync(fd, chunk, read, length - read, position + read);
        if (!count) throw new Error("RESULT_HISTORY_CHANGED: file shortened during read");
        read += count;
      }
      const bytes = Buffer.concat([chunk, pending]);
      let end = bytes.length;
      for (let index = bytes.length - 1; index >= 0; index -= 1) {
        if (bytes[index] !== 10) continue;
        if (index + 1 < end) yield bytes.toString("utf8", index + 1, end);
        end = index;
      }
      pending = Buffer.from(bytes.subarray(0, end));
    }
    if (pending.length) yield pending.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function recentNativeResults(
  cwd: string,
  host: CliId,
  env: NodeJS.ProcessEnv = process.env,
  limit = 20,
  nativeHandle?: string,
): NativeResultRecord[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("INVALID_RESULT_LIMIT: expected a positive integer");
  const file = resultsPath(env);
  if (!fs.existsSync(file)) return [];
  const resolvedCwd = path.resolve(cwd);
  const records: NativeResultRecord[] = [];
  for (const line of reverseLines(file)) {
    try {
      const item = JSON.parse(line) as NativeResultRecord;
      if (!item || item.cwd !== resolvedCwd || item.host !== host) continue;
      if (typeof item.result !== "string" || typeof item.native_handle !== "string"
        || typeof item.model !== "string" || typeof item.timestamp !== "string"
        || !(NATIVE_RESULT_STATUSES as readonly string[]).includes(item.status)) continue;
      if (nativeHandle !== undefined && item.native_handle !== nativeHandle) continue;
      records.push(item);
      if (records.length === limit) break;
    } catch { /* Ignore a partial or foreign line; append-only history remains readable. */ }
  }
  return records;
}

export function summarizeNativeResult(record: NativeResultRecord): NativeResultRecord & { result_truncated?: true } {
  let end = 0;
  let chars = 0;
  for (const char of record.result) {
    if (chars === 240) return { ...record, result: record.result.slice(0, end), result_truncated: true };
    end += char.length;
    chars += 1;
  }
  return record;
}
