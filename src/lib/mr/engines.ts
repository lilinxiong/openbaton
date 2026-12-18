import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliId } from "../../adapters/contract.js";
import { isRecord } from "../../types.js";
import {
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type Config,
} from "../config.js";
import { assertProviderHostAllowed } from "../providers/registry.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
  resolveEffectiveProxy,
  resolveEffectiveProxyFromParts,
  type EffectiveProxy,
  type ProxySettings,
} from "../proxy.js";
import {
  getEngineApiKey,
  loadMrSecrets,
  type MrSecretsData,
  type MrSecretsTarget,
} from "./secrets.js";
import type {
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCommentSide,
  MrLocalCliPreset,
  MrReviewEngineConfig,
  ReviewRisk,
} from "./types.js";

export const DEFAULT_ENGINE_TIMEOUT_MS = 90_000;
const VERSION_PROBE_TIMEOUT_MS = 2_000;
const MAX_OPENAI_TEMP_COMPAT_CACHE_SIZE = 256;

type OpenAiTemperatureCompatMode = { kind: "fixed"; value: number } | { kind: "omit" };
const openAiTempCompatCache = new Map<string, OpenAiTemperatureCompatMode>();

/** Clear the in-memory OpenAI-compatible temperature compatibility cache (intended for tests). */
export function clearOpenAiTemperatureCompatCache(): void {
  openAiTempCompatCache.clear();
}

function getOpenAiTemperatureCompatKey(baseUrl: string, model: string): string {
  return `${baseUrl}\0${model}`;
}

function setOpenAiTemperatureCompatMode(
  key: string,
  mode: OpenAiTemperatureCompatMode,
): void {
  if (!openAiTempCompatCache.has(key) && openAiTempCompatCache.size >= MAX_OPENAI_TEMP_COMPAT_CACHE_SIZE) {
    const oldestKey = openAiTempCompatCache.keys().next().value;
    if (oldestKey !== undefined) {
      openAiTempCompatCache.delete(oldestKey);
    }
  }
  openAiTempCompatCache.set(key, mode);
}

function resolveOpenAiTemperatureRetryMode(
  errorText: string,
  sentTemperature: number,
): OpenAiTemperatureCompatMode | null {
  if (!/temperature/i.test(errorText)) {
    return null;
  }
  const match =
    /only\s+(?:the\s+default\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)(?:\s*\)\s*(?:value\s*)?)?\s*(?:is|are)\s+(?:allowed|supported)/i.exec(
      errorText,
    );
  if (match) {
    const allowed = Number(match[1]);
    if (Number.isFinite(allowed) && allowed !== sentTemperature) {
      return { kind: "fixed", value: allowed };
    }
  }
  return { kind: "omit" };
}

export const MR_AUTH_ENV_KEYS = [
  "GITLAB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GLAB_TOKEN",
  "GITLAB_PRIVATE_TOKEN",
  "CI_JOB_TOKEN",
  "MR_GITLAB_TOKEN",
  "MR_GITHUB_TOKEN",
] as const;

export interface ApiEnginePresetMeta {
  preset: MrApiEnginePreset;
  label: string;
  protocol: MrApiEngineProtocol;
  baseUrl: string;
  defaultModel: string;
}

export const API_ENGINE_PRESETS: Record<MrApiEnginePreset, ApiEnginePresetMeta> = {
  deepseek: {
    preset: "deepseek",
    label: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  kimi: {
    preset: "kimi",
    label: "Kimi (Moonshot)",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-auto",
  },
  mimo: {
    preset: "mimo",
    label: "Xiaomi MiMo",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    defaultModel: "mimo-v2-flash",
  },
  gemini: {
    preset: "gemini",
    label: "Gemini API",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
  },
  openai: {
    preset: "openai",
    label: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
  },
  anthropic: {
    preset: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
  },
  custom: {
    preset: "custom",
    label: "Custom",
    protocol: "openai-compatible",
    baseUrl: "",
    defaultModel: "",
  },
};

export interface LocalCliPresetMeta {
  preset: MrLocalCliPreset;
  label: string;
  command: string;
  defaultModel: string;
  suggestedModels: string[];
  detectedAvailable: boolean;
}

export const LOCAL_CLI_PRESETS: Record<MrLocalCliPreset, LocalCliPresetMeta> = {
  "gemini-api": {
    preset: "gemini-api",
    label: "Gemini API CLI",
    command: "gemini-api",
    defaultModel: "gemini-4-hydrogen",
    suggestedModels: [
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
    ],
    detectedAvailable: false,
  },
  custom: {
    preset: "custom",
    label: "Custom CLI / Skill",
    command: "",
    defaultModel: "",
    suggestedModels: [],
    detectedAvailable: false,
  },
};

export function resolveLocalCliPresets(
  env: NodeJS.ProcessEnv = process.env,
): Record<MrLocalCliPreset, LocalCliPresetMeta> {
  return {
    "gemini-api": {
      ...LOCAL_CLI_PRESETS["gemini-api"],
      suggestedModels: [...LOCAL_CLI_PRESETS["gemini-api"].suggestedModels],
      detectedAvailable: Boolean(resolveGeminiApiBinary(env)),
    },
    custom: {
      ...LOCAL_CLI_PRESETS.custom,
      suggestedModels: [],
      detectedAvailable: false,
    },
  };
}

export interface ResolvedReviewEngine extends MrReviewEngineConfig {
  candidateModels: string[];
  hasApiKey?: boolean;
  available: boolean;
  unavailableReason?: string;
  providerId?: string;
}

export interface CliRunRequest {
  cli: string;
  command: string;
  args: string[];
  stdin: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  cwd?: string;
  onStdoutChunk?: (chunk: string) => void;
  signal?: AbortSignal;
  outputFile?: string;
  schemaFile?: string;
  model: string;
}

export interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputFileText?: string;
}

export type CliRunnerOverride = (req: CliRunRequest) => Promise<CliRunResult>;

export type ReviewFetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface InvokeReviewEngineOptions {
  engine: MrReviewEngineConfig | ResolvedReviewEngine;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  cwd?: string;
  repoDir?: string;
  canonicalUrl?: string;
  outputMode?: "json" | "ndjson";
  onTextChunk?: (chunk: string) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cliRunnerOverride?: CliRunnerOverride;
  fetchOverride?: ReviewFetchLike;
}

export interface InvokeReviewEngineResult {
  model: string;
  rawText: string;
  parsed: unknown;
}

interface BuiltinCliDefault {
  id: "codex" | "agy";
  name: string;
  cli: "codex" | "agy";
}

const BUILTIN_CLI_DEFAULTS: readonly BuiltinCliDefault[] = [
  { id: "codex", name: "Codex CLI", cli: "codex" },
  { id: "agy", name: "Antigravity CLI", cli: "agy" },
];

function dedupeStrings(values: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const trimmed = typeof val === "string" ? val.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isSecretsData(value: unknown): value is MrSecretsData {
  return (
    isRecord(value) &&
    isRecord(value.engineApiKeys) &&
    isRecord(value.hostCookies) &&
    isRecord(value.hostTokens)
  );
}

function resolveApiKeyForEngine(
  engineId: string,
  secrets?: MrSecretsData | MrSecretsTarget,
): string | undefined {
  if (isSecretsData(secrets)) {
    const key = secrets.engineApiKeys[engineId];
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  }
  return getEngineApiKey(engineId, secrets);
}

function loadSecretsData(
  secrets?: MrSecretsData | MrSecretsTarget,
): MrSecretsData | null {
  if (isSecretsData(secrets)) return secrets;
  try {
    return loadMrSecrets(secrets);
  } catch {
    return null;
  }
}

function resolveBuiltinCandidateModels(
  config: Config,
  cliId: string,
  explicitModel?: string,
): string[] {
  const profile = config.cli?.[cliId as CliId];
  return dedupeStrings([
    explicitModel,
    ...(profile?.review_models ?? []),
    ...(profile?.fallback_models ?? []),
  ]);
}

function resolveApiEngineFields(engine: MrReviewEngineConfig): {
  protocol: MrApiEngineProtocol;
  baseUrl: string;
  model: string;
  preset?: MrApiEnginePreset;
} {
  const presetMeta = engine.preset ? API_ENGINE_PRESETS[engine.preset] : undefined;
  const protocol: MrApiEngineProtocol =
    engine.protocol ?? presetMeta?.protocol ?? "openai-compatible";
  const baseUrl = (engine.baseUrl ?? presetMeta?.baseUrl ?? "").trim().replace(/\/+$/, "");
  const model = (engine.model ?? presetMeta?.defaultModel ?? "").trim();
  return {
    protocol,
    baseUrl,
    model,
    ...(engine.preset ? { preset: engine.preset } : {}),
  };
}

function resolveLocalCliPreset(engine: MrReviewEngineConfig): MrLocalCliPreset {
  if (engine.cliPreset === "gemini-api" || engine.cliPreset === "custom") {
    return engine.cliPreset;
  }
  return engine.command?.trim() === "gemini-api" ? "gemini-api" : "custom";
}

export function resolveAvailableEngines(
  config: Config,
  secrets?: MrSecretsData | MrSecretsTarget,
): ResolvedReviewEngine[] {
  const secretsData = loadSecretsData(secrets);
  const configured = config.mr?.engines ?? [];
  const results: ResolvedReviewEngine[] = [];
  const coveredBuiltinClis = new Set<string>();

  for (const engine of configured) {
    if (engine.kind === "plugin") {
      continue;
    }

    if (engine.kind === "builtin-cli") {
      const cliId = (engine.cli || engine.id).trim();
      coveredBuiltinClis.add(cliId);
      const candidateModels = resolveBuiltinCandidateModels(
        config,
        cliId,
        engine.model,
      );
      const available = engine.enabled && candidateModels.length > 0;
      const unavailableReason = !engine.enabled
        ? "Engine is disabled"
        : candidateModels.length === 0
          ? `No review_models or fallback_models configured for cli.${cliId}`
          : undefined;
      results.push({
        ...engine,
        cli: cliId,
        candidateModels,
        available,
        ...(unavailableReason ? { unavailableReason } : {}),
      });
      continue;
    }

    if (engine.kind === "local-cli") {
      const cliPreset = resolveLocalCliPreset(engine);
      const command = (
        engine.command ??
        (cliPreset === "gemini-api" ? LOCAL_CLI_PRESETS["gemini-api"].command : "")
      ).trim();
      const model = (
        engine.model ??
        (cliPreset === "gemini-api" ? LOCAL_CLI_PRESETS["gemini-api"].defaultModel : "")
      ).trim();
      const candidateModels = model ? [model] : [];
      const missingParts: string[] = [];
      if (!engine.enabled) missingParts.push("Engine is disabled");
      if (cliPreset !== "gemini-api" && !command) missingParts.push("Missing command");

      results.push({
        ...engine,
        cliPreset,
        ...(command ? { command } : {}),
        ...(model ? { model } : {}),
        candidateModels,
        available: engine.enabled && (cliPreset === "gemini-api" || Boolean(command)),
        ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
      });
      continue;
    }

    const resolved = resolveApiEngineFields(engine);
    const hasApiKey = Boolean(
      secretsData
        ? secretsData.engineApiKeys[engine.id]?.trim()
        : resolveApiKeyForEngine(engine.id, secrets),
    );
    const candidateModels = resolved.model ? [resolved.model] : [];
    const missingParts: string[] = [];
    if (!engine.enabled) missingParts.push("Engine is disabled");
    if (!hasApiKey) missingParts.push("Missing API key");
    if (!resolved.baseUrl) missingParts.push("Missing baseUrl");
    if (!resolved.model) missingParts.push("Missing model");

    results.push({
      ...engine,
      protocol: resolved.protocol,
      baseUrl: resolved.baseUrl,
      model: resolved.model,
      candidateModels,
      hasApiKey,
      available: engine.enabled && hasApiKey && Boolean(resolved.baseUrl) && Boolean(resolved.model),
      ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
    });
  }

  for (const def of BUILTIN_CLI_DEFAULTS) {
    if (coveredBuiltinClis.has(def.cli)) continue;
    const profile = config.cli?.[def.cli];
    const enabled = profile?.enabled === true;
    const candidateModels = resolveBuiltinCandidateModels(config, def.cli);
    const available = enabled && candidateModels.length > 0;
    const unavailableReason = !enabled
      ? `cli.${def.cli} is disabled`
      : candidateModels.length === 0
        ? `No review_models or fallback_models configured for cli.${def.cli}`
        : undefined;
    results.push({
      id: def.id,
      name: def.name,
      kind: "builtin-cli",
      cli: def.cli,
      enabled,
      candidateModels,
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
    });
  }

  const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(config);
  const unifiedHosts = getUnifiedCloudAllowedHosts(config);

  if (config.plugins?.coderabbit !== undefined) {
    const cr = config.plugins.coderabbit;
    const effectiveDisclaimer = Boolean(cr.disclaimer_accepted_at?.trim() || globalDisclaimer);
    const hasAllowedHosts = cr.allowed_hosts.length > 0 || unifiedHosts.length > 0;
    const enabled = Boolean(cr.enabled && effectiveDisclaimer && hasAllowedHosts);
    const missingParts: string[] = [];
    if (!cr.enabled) missingParts.push("CodeRabbit plugin is disabled");
    if (!effectiveDisclaimer) {
      missingParts.push("CodeRabbit disclaimer has not been accepted");
    }
    if (!hasAllowedHosts) {
      missingParts.push("No allowed Git hosts configured");
    }
    results.push({
      id: "coderabbit",
      name: "CodeRabbit Review",
      kind: "plugin",
      enabled,
      model: "coderabbit-cli",
      candidateModels: ["coderabbit-cli"],
      available: enabled,
      ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
    });
  }

  for (const provider of Object.values(config.providers ?? {})) {
    if (!provider || provider.mr_enabled !== true) continue;
    const engineId = `provider:${provider.id}`;
    const hasApiKey = Boolean(
      secretsData
        ? secretsData.engineApiKeys[engineId]?.trim()
        : resolveApiKeyForEngine(engineId, secrets),
    );
    const effectiveDisclaimer = Boolean(
      provider.disclaimer_accepted_at?.trim() || globalDisclaimer,
    );
    const hasAllowedHosts = provider.allowed_hosts.length > 0 || unifiedHosts.length > 0;
    const candidateModels = [...provider.review_models];
    const model = candidateModels[0] ?? "";
    const missingParts: string[] = [];
    if (!effectiveDisclaimer) {
      missingParts.push("Provider disclaimer has not been accepted");
    }
    if (!hasAllowedHosts) {
      missingParts.push("No allowed Git hosts configured");
    }
    if (!hasApiKey) missingParts.push("Missing API key");
    if (!provider.base_url) missingParts.push("Missing base_url");
    if (!model) missingParts.push("No review_models configured");

    results.push({
      id: engineId,
      providerId: provider.id,
      name: provider.name,
      kind: "api-key",
      enabled: true,
      protocol: provider.protocol,
      preset: provider.preset as MrApiEnginePreset,
      baseUrl: provider.base_url,
      ...(model ? { model } : {}),
      candidateModels,
      hasApiKey,
      available:
        effectiveDisclaimer &&
        hasAllowedHosts &&
        hasApiKey &&
        Boolean(provider.base_url) &&
        Boolean(model),
      ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
    });
  }

  return results;
}

export function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function pathExecutableCandidates(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
): string[] {
  const rawPath = (env.PATH || "").trim();
  if (!rawPath) return [];
  return rawPath
    .split(path.delimiter)
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => path.resolve(dir, name)));
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(value: string): ParsedSemver | null {
  const match = value
    .trim()
    .match(/\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?\b/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) - Number(right);
    if (leftNum) return -1;
    if (rightNum) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

function probeCodexVersion(executablePath: string, env: NodeJS.ProcessEnv): ParsedSemver | null {
  try {
    const res = spawnSync(executablePath, ["--version"], {
      env,
      encoding: "utf8",
      timeout: VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) return null;
    return parseSemver((res.stdout || "").trim() || (res.stderr || "").trim());
  } catch {
    return null;
  }
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = (env.BATON_CODEX_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"];
  const home = (env.HOME || env.USERPROFILE || "").trim();
  const bundleCandidates = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    ...(home
      ? [
          path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
          path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
          path.join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"),
        ]
      : []),
  ];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const raw of [...pathExecutableCandidates(env, names), ...bundleCandidates]) {
    const candidate = path.resolve(raw);
    if (!isExecutableFile(candidate)) continue;
    const key = canonicalPath(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  let best = candidates[0];
  let bestVersion = probeCodexVersion(best, env);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const version = probeCodexVersion(candidate, env);
    if (version && (!bestVersion || compareSemver(version, bestVersion) > 0)) {
      best = candidate;
      bestVersion = version;
    }
  }
  return best;
}

export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = (env.BATON_AGY_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = (env.HOME || env.USERPROFILE || "").trim();
  if (!home) return null;
  const fallbackDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "antigravity", "bin"),
  ];
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function expandHomePrefix(rawPath: string, env: NodeJS.ProcessEnv): string {
  const home = (env.HOME || env.USERPROFILE || os.homedir() || "").trim();
  if (!home) return rawPath;
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(home, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveLocalCliCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const expanded = expandHomePrefix(trimmed, env);
  if (
    path.isAbsolute(expanded) ||
    expanded.includes("/") ||
    expanded.includes("\\")
  ) {
    const resolved = path.resolve(expanded);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names =
    process.platform === "win32" && !path.extname(expanded)
      ? [expanded, `${expanded}.exe`, `${expanded}.cmd`, `${expanded}.bat`]
      : [expanded];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = (env.HOME || env.USERPROFILE || "").trim();
  const fallbackDirs = [
    ...(home ? [path.join(home, ".local", "bin")] : []),
    ...(process.platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ];
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveGeminiApiBinary(
  env: NodeJS.ProcessEnv = process.env,
  explicitCommand?: string,
): string | null {
  const customCmd = explicitCommand?.trim();
  if (
    customCmd &&
    customCmd !== "gemini-api" &&
    customCmd !== "gemini-api.exe" &&
    customCmd !== "gemini-api.cmd"
  ) {
    return resolveLocalCliCommand(customCmd, env);
  }

  const override = (env.BATON_GEMINI_API_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(expandHomePrefix(override, env));
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names =
    process.platform === "win32"
      ? ["gemini-api.exe", "gemini-api.cmd", "gemini-api"]
      : ["gemini-api"];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = (env.HOME || env.USERPROFILE || "").trim();
  const fallbackDirs = [
    ...(home ? [path.join(home, ".local", "bin")] : []),
    ...(process.platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ];
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

const MACOS_PROXY_CACHE_TTL_MS = 30_000;
let macOsProxyCache: { expiresAt: number; value: ProxySettings | null } | null = null;

export function clearMacOsSystemProxyCache(): void {
  macOsProxyCache = null;
}

function formatProxyHostPort(
  host: string,
  port: string,
  scheme: "http" | "socks5",
): string | undefined {
  const cleanHost = host.trim();
  const portNum = Number.parseInt(port.trim(), 10);
  if (!cleanHost || !Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
    return undefined;
  }
  const formattedHost =
    cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  return `${scheme}://${formattedHost}:${portNum}`;
}

export function parseScutilProxyOutput(stdout: string): ProxySettings | null {
  if (!stdout.trim()) return null;
  const scalar = (key: string): string | undefined => {
    const match = stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)\\s*$`, "m"));
    return match?.[1]?.trim();
  };

  const settings: ProxySettings = {};
  if (scalar("HTTPEnable") === "1") {
    const host = scalar("HTTPProxy");
    const port = scalar("HTTPPort");
    if (host && port) {
      const url = formatProxyHostPort(host, port, "http");
      if (url) settings.http_proxy = url;
    }
  }
  if (scalar("HTTPSEnable") === "1") {
    const host = scalar("HTTPSProxy");
    const port = scalar("HTTPSPort");
    if (host && port) {
      const url = formatProxyHostPort(host, port, "http");
      if (url) settings.https_proxy = url;
    }
  }
  if (scalar("SOCKSEnable") === "1") {
    const host = scalar("SOCKSProxy");
    const port = scalar("SOCKSPort");
    if (host && port) {
      const url = formatProxyHostPort(host, port, "socks5");
      if (url) settings.all_proxy = url;
    }
  }

  if (!hasProxyUrlFields(settings)) return null;

  const exceptionsMatch = stdout.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m);
  if (exceptionsMatch?.[1]) {
    const entries: string[] = [];
    for (const line of exceptionsMatch[1].split(/\r?\n/)) {
      const itemMatch = line.match(/^\s*\d+\s*:\s*(\S+)\s*$/);
      const item = itemMatch?.[1]?.trim();
      if (item && item !== "<local>") {
        entries.push(item);
      }
    }
    if (entries.length > 0) {
      settings.no_proxy = entries.join(",");
    }
  }

  return settings;
}

export function resolveMacOsSystemProxy(options?: {
  now?: number;
  scutilRunner?: () => string | null;
}): ProxySettings | null {
  if (options?.scutilRunner) {
    const raw = options.scutilRunner();
    return raw ? parseScutilProxyOutput(raw) : null;
  }
  if (process.platform !== "darwin") return null;

  const now = options?.now ?? Date.now();
  if (macOsProxyCache && now < macOsProxyCache.expiresAt) {
    return macOsProxyCache.value;
  }

  let parsed: ProxySettings | null = null;
  try {
    const res = spawnSync("/usr/sbin/scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!res.error && res.status === 0 && typeof res.stdout === "string") {
      parsed = parseScutilProxyOutput(res.stdout);
    }
  } catch {
    parsed = null;
  }

  macOsProxyCache = {
    expiresAt: now + MACOS_PROXY_CACHE_TTL_MS,
    value: parsed,
  };
  return parsed;
}

function hasEnvProxyConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.HTTP_PROXY?.trim() ||
      env.http_proxy?.trim() ||
      env.HTTPS_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.ALL_PROXY?.trim() ||
      env.all_proxy?.trim(),
  );
}

export function buildLocalCliEnv(
  engine: MrReviewEngineConfig,
  config: Config,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: { macOsProxyResolver?: () => ProxySettings | null },
): NodeJS.ProcessEnv {
  const stripped = stripMrAuthEnv(baseEnv);
  if (engine.useProxy === false) {
    return applyProxyEnv(stripped, { source: "direct" });
  }
  const globalProxy = resolveEffectiveProxyFromParts(config.proxy, undefined);
  if (globalProxy && hasProxyUrlFields(globalProxy)) {
    return applyProxyEnv(stripped, globalProxy);
  }
  if (hasEnvProxyConfigured(stripped)) {
    return stripped;
  }
  const sysProxy = (options?.macOsProxyResolver ?? resolveMacOsSystemProxy)();
  if (sysProxy && hasProxyUrlFields(sysProxy)) {
    return applyProxyEnv(stripped, sysProxy);
  }
  return stripped;
}

export function stripMrAuthEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cloned: NodeJS.ProcessEnv = { ...baseEnv };
  const blockedLower = new Set(MR_AUTH_ENV_KEYS.map((k) => k.toLowerCase()));
  for (const key of Object.keys(cloned)) {
    if (blockedLower.has(key.toLowerCase())) {
      delete cloned[key];
    }
  }
  return cloned;
}

export function buildCliReviewEnv(
  config: Config,
  cliId: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const stripped = stripMrAuthEnv(baseEnv);
  const effectiveProxy = resolveEffectiveProxy(config, cliId as CliId);
  return applyProxyEnv(stripped, effectiveProxy);
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "Review request aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function resolveEffectiveIdleTimeoutMs(
  timeoutMs: number,
  explicitIdleMs?: number,
): number {
  if (explicitIdleMs !== undefined) return Math.max(1, explicitIdleMs);
  return timeoutMs < 10_000 ? Math.max(1, timeoutMs) : Math.max(timeoutMs, 120_000);
}

function resolveEffectiveTotalTimeoutMs(
  timeoutMs: number,
  explicitTotalMs?: number,
  explicitIdleMs?: number,
): number {
  if (explicitTotalMs !== undefined) return Math.max(1, explicitTotalMs);
  if (timeoutMs < 10_000 && explicitIdleMs === undefined) {
    return Math.max(1, timeoutMs);
  }
  return Math.max(timeoutMs * 4, 360_000);
}

export function defaultCliRunner(req: CliRunRequest): Promise<CliRunResult> {
  if (req.signal?.aborted) {
    return Promise.reject(makeAbortError(req.signal.reason));
  }

  return new Promise((resolve, reject) => {
    let tmpCwd: string | null = null;
    const cleanupTmpCwd = () => {
      if (!tmpCwd) return;
      const dir = tmpCwd;
      tmpCwd = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cwd cleanup errors
      }
    };

    const spawnCwd =
      req.cwd && fs.existsSync(req.cwd)
        ? req.cwd
        : (tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-cli-")));

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(req.command, req.args, {
        cwd: spawnCwd,
        env: req.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      cleanupTmpCwd();
      reject(
        new Error(
          `Failed to spawn ${req.cli}: ${redactProxyCredentials(
            error instanceof Error ? error.message : String(error),
          )}`,
        ),
      );
      return;
    }

    const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(req.timeoutMs, req.idleTimeoutMs);
    const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(
      req.timeoutMs,
      req.totalTimeoutMs,
      req.idleTimeoutMs,
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOutMessage: string | null = null;
    let aborted = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const killChild = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 1_000);
      }
    };

    const resetIdleTimer = () => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (timedOutMessage) return;
        timedOutMessage = `${req.cli} timed out after ${idleTimeoutMs}ms (idle)`;
        killChild();
      }, idleTimeoutMs);
    };

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (req.signal) {
        req.signal.removeEventListener("abort", onAbort);
      }
      cleanupTmpCwd();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    resetIdleTimer();
    totalTimer = setTimeout(() => {
      if (timedOutMessage) return;
      timedOutMessage = `${req.cli} timed out after ${totalTimeoutMs}ms`;
      killChild();
    }, totalTimeoutMs);

    if (req.signal) {
      req.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutChunks.push(buf);
      resetIdleTimer();
      if (req.onStdoutChunk) {
        try {
          req.onStdoutChunk(buf.toString("utf8"));
        } catch {
          // ignore streaming callback errors
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      resetIdleTimer();
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `${req.cli} process error: ${redactProxyCredentials(error.message)}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (aborted) {
        reject(makeAbortError(req.signal?.reason));
        return;
      }
      if (timedOutMessage) {
        reject(new Error(timedOutMessage));
        return;
      }

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      let outputFileText: string | undefined;
      if (req.outputFile && fs.existsSync(req.outputFile)) {
        try {
          outputFileText = fs.readFileSync(req.outputFile, "utf8");
        } catch {
          outputFileText = undefined;
        }
      }
      resolve({ exitCode: code, stdout, stderr, outputFileText });
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE if child exits before consuming all stdin.
    });
    child.stdin?.end(req.stdin, "utf8");
  });
}

export function parseJsonResponseText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Engine returned empty output");
  }

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `Engine returned invalid JSON: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

export function isRetryableModelOrCapacityError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    /\b429\b/.test(lower) ||
    /\b503\b/.test(lower) ||
    /\b529\b/.test(lower) ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("resource_exhausted") ||
    lower.includes("no capacity") ||
    lower.includes("capacity") ||
    lower.includes("overloaded") ||
    lower.includes("timed out after") ||
    lower.includes("iteration failed") ||
    lower.includes("model_not_found") ||
    lower.includes("model not found") ||
    lower.includes("unknown model") ||
    lower.includes("unsupported model") ||
    lower.includes("model is not supported") ||
    lower.includes("unavailable")
  );
}

export interface ParsedNdjsonFindingEvent {
  type: "finding";
  path?: string;
  hunk?: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  endOldLine?: number;
  endNewLine?: number;
  codeSnippet?: string;
  title?: string;
  risk?: ReviewRisk | string;
  reason?: string;
  suggestion?: string;
}

export interface ParsedNdjsonFileReviewedEvent {
  type: "file_reviewed";
  path: string;
  risk?: ReviewRisk | string;
  summary?: string;
}

export interface ParsedNdjsonSummaryEvent {
  type: "summary";
  summary: string;
  overallRisk?: ReviewRisk | string;
}

export type ParsedNdjsonStreamEvent =
  | ParsedNdjsonFindingEvent
  | ParsedNdjsonFileReviewedEvent
  | ParsedNdjsonSummaryEvent;

function parseOptionalInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isSafeInteger(val) ? val : undefined;
}

function parseOptionalSide(val: unknown): MrCommentSide | undefined {
  return val === "old" || val === "new" || val === "file" ? val : undefined;
}

function parseOptionalString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function normalizeFindingObject(
  raw: Record<string, unknown>,
  fallbackPath?: string,
): ParsedNdjsonFindingEvent {
  const source = isRecord(raw.finding) ? raw.finding : raw;
  const pathStr = parseOptionalString(source.path ?? raw.path) ?? fallbackPath;
  const hunk = parseOptionalInt(source.hunk);
  const side = parseOptionalSide(source.side);
  const oldLine = parseOptionalInt(source.oldLine ?? source.old_line);
  const newLine = parseOptionalInt(source.newLine ?? source.new_line);
  const endOldLine = parseOptionalInt(source.endOldLine ?? source.end_old_line);
  const endNewLine = parseOptionalInt(source.endNewLine ?? source.end_new_line);
  const codeSnippet =
    typeof (source.codeSnippet ?? source.code_snippet) === "string"
      ? String(source.codeSnippet ?? source.code_snippet)
      : undefined;
  const title = parseOptionalString(source.title);
  const risk = parseOptionalString(source.risk);
  const reason = parseOptionalString(source.reason ?? source.message);
  const suggestion = parseOptionalString(source.suggestion);

  return {
    type: "finding",
    ...(pathStr ? { path: pathStr } : {}),
    ...(hunk !== undefined ? { hunk } : {}),
    ...(side ? { side } : {}),
    ...(oldLine !== undefined ? { oldLine } : {}),
    ...(newLine !== undefined ? { newLine } : {}),
    ...(endOldLine !== undefined ? { endOldLine } : {}),
    ...(endNewLine !== undefined ? { endNewLine } : {}),
    ...(codeSnippet !== undefined ? { codeSnippet } : {}),
    ...(title ? { title } : {}),
    ...(risk ? { risk } : {}),
    ...(reason ? { reason } : {}),
    ...(suggestion ? { suggestion } : {}),
  };
}

/**
 * Incremental parser for NDJSON code review streams (`finding`, `file_reviewed`, `summary`)
 * with end-of-stream full-JSON fallback when an engine emits a single JSON envelope instead of NDJSON.
 */
export class NdjsonFindingStreamParser {
  private lineBuffer = "";
  private rawText = "";
  private emittedCount = 0;

  push(chunk: string): ParsedNdjsonStreamEvent[] {
    if (!chunk) return [];
    this.rawText += chunk;
    this.lineBuffer += chunk;
    const events: ParsedNdjsonStreamEvent[] = [];

    let idx = this.lineBuffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.lineBuffer.slice(0, idx);
      this.lineBuffer = this.lineBuffer.slice(idx + 1);
      const parsed = this.parseLine(line);
      if (parsed) {
        this.emittedCount += 1;
        events.push(parsed);
      }
      idx = this.lineBuffer.indexOf("\n");
    }

    return events;
  }

  flush(): ParsedNdjsonStreamEvent[] {
    const events: ParsedNdjsonStreamEvent[] = [];
    if (this.lineBuffer.trim()) {
      const parsed = this.parseLine(this.lineBuffer);
      this.lineBuffer = "";
      if (parsed) {
        this.emittedCount += 1;
        events.push(parsed);
      }
    } else {
      this.lineBuffer = "";
    }

    if (this.emittedCount === 0 && this.rawText.trim()) {
      const fallback = this.parseFallbackJson(this.rawText);
      for (const ev of fallback) {
        this.emittedCount += 1;
        events.push(ev);
      }
    }
    return events;
  }

  private parseLine(rawLine: string): ParsedNdjsonStreamEvent | null {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (!trimmed || trimmed.startsWith("```")) return null;

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const first = trimmed.indexOf("{");
      const last = trimmed.lastIndexOf("}");
      if (first !== -1 && last > first) {
        try {
          parsed = JSON.parse(trimmed.slice(first, last + 1));
        } catch {
          return null;
        }
      }
    }

    if (!isRecord(parsed)) return null;
    return this.interpretObject(parsed);
  }

  private interpretObject(obj: Record<string, unknown>): ParsedNdjsonStreamEvent | null {
    const type = typeof obj.type === "string" ? obj.type.trim() : "";
    if (type === "finding") {
      return normalizeFindingObject(obj);
    }
    if (type === "file_reviewed" || type === "file_done") {
      const filePath = parseOptionalString(obj.path);
      if (!filePath) return null;
      const risk = parseOptionalString(obj.risk);
      const summary = parseOptionalString(obj.summary);
      return {
        type: "file_reviewed",
        path: filePath,
        ...(risk ? { risk } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    if (type === "summary") {
      const summary = parseOptionalString(obj.summary) ?? "";
      const overallRisk = parseOptionalString(obj.overallRisk ?? obj.overall_risk ?? obj.risk);
      return {
        type: "summary",
        summary,
        ...(overallRisk ? { overallRisk } : {}),
      };
    }
    return null;
  }

  private parseFallbackJson(raw: string): ParsedNdjsonStreamEvent[] {
    let parsed: unknown;
    try {
      parsed = parseJsonResponseText(raw);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];

    const direct = this.interpretObject(parsed);
    if (direct) return [direct];

    const out: ParsedNdjsonStreamEvent[] = [];

    if (Array.isArray(parsed.findings)) {
      for (const entry of parsed.findings) {
        if (isRecord(entry)) {
          out.push(normalizeFindingObject(entry));
        }
      }
    }

    if (Array.isArray(parsed.items)) {
      for (const entry of parsed.items) {
        if (isRecord(entry)) {
          out.push(normalizeFindingObject(entry));
        }
      }
    }

    if (Array.isArray(parsed.files)) {
      for (const fileEntry of parsed.files) {
        if (!isRecord(fileEntry)) continue;
        const filePath = parseOptionalString(fileEntry.path);
        const list = Array.isArray(fileEntry.findings)
          ? fileEntry.findings
          : Array.isArray(fileEntry.items)
            ? fileEntry.items
            : [];
        for (const item of list) {
          if (isRecord(item)) {
            out.push(normalizeFindingObject(item, filePath));
          }
        }
        if (filePath) {
          const risk = parseOptionalString(fileEntry.risk);
          const summary = parseOptionalString(fileEntry.summary);
          out.push({
            type: "file_reviewed",
            path: filePath,
            ...(risk ? { risk } : {}),
            ...(summary ? { summary } : {}),
          });
        }
      }
    }

    if (Array.isArray(parsed.files_reviewed)) {
      for (const entry of parsed.files_reviewed) {
        if (typeof entry === "string" && entry.trim()) {
          out.push({ type: "file_reviewed", path: entry.trim() });
        } else if (isRecord(entry)) {
          const filePath = parseOptionalString(entry.path);
          if (filePath) {
            const risk = parseOptionalString(entry.risk);
            const summary = parseOptionalString(entry.summary);
            out.push({
              type: "file_reviewed",
              path: filePath,
              ...(risk ? { risk } : {}),
              ...(summary ? { summary } : {}),
            });
          }
        }
      }
    }

    if (typeof parsed.summary === "string" && parsed.summary.trim()) {
      const overallRisk = parseOptionalString(parsed.overallRisk ?? parsed.overall_risk);
      out.push({
        type: "summary",
        summary: parsed.summary.trim(),
        ...(overallRisk ? { overallRisk } : {}),
      });
    }

    return out;
  }
}

function extractCodexNdjsonOutput(stdout: string): {
  agentText: string | null;
  ndjsonError: string | null;
} {
  let agentText: string | null = null;
  let ndjsonError: string | null = null;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === "error" || event.type === "turn.failed") {
      const msg =
        (typeof event.message === "string" && event.message) ||
        (isRecord(event.error) && typeof event.error.message === "string"
          ? event.error.message
          : "") ||
        JSON.stringify(event);
      ndjsonError = msg;
    } else if (
      event.type === "item.completed" &&
      isRecord(event.item) &&
      event.item.type === "agent_message" &&
      typeof event.item.text === "string"
    ) {
      agentText = event.item.text;
    }
  }

  return { agentText, ndjsonError };
}

function parseAgyJsonEnvelope(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fall back to scanning trailing JSON lines (e.g. if a CLI warning precedes the JSON envelope).
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // keep scanning
    }
  }
  return null;
}

function unwrapAgyOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return trimmed;
  const parsed = parseAgyJsonEnvelope(trimmed);
  if (parsed) {
    if (Array.isArray(parsed.items)) {
      return JSON.stringify(parsed);
    }
    for (const key of [
      "structured_output",
      "result",
      "response",
      "text",
      "content",
      "message",
    ]) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim()) {
        return val;
      }
      if (isRecord(val)) {
        if (Array.isArray(val.items)) {
          return JSON.stringify(val);
        }
        if (typeof val.response === "string" && val.response.trim()) {
          return val.response;
        }
        if (typeof val.text === "string" && val.text.trim()) {
          return val.text;
        }
        if (typeof val.content === "string" && val.content.trim()) {
          return val.content;
        }
      }
    }
    if (
      parsed.status === "ERROR" ||
      (typeof parsed.error === "string" && parsed.error.trim())
    ) {
      throw new Error(
        `Agy CLI error: ${redactProxyCredentials(
          typeof parsed.error === "string" && parsed.error.trim()
            ? parsed.error.trim()
            : JSON.stringify(parsed),
        )}`,
      );
    }
  }
  return trimmed;
}

export function createLineBuffer(onLine: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buf = "";
  return {
    push(chunk: string) {
      if (!chunk) return;
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        onLine(line);
        idx = buf.indexOf("\n");
      }
    },
    flush() {
      if (buf) {
        const rest = buf;
        buf = "";
        onLine(rest);
      }
    },
  };
}

function unwrapStreamingEventText(
  event: Record<string, unknown>,
): { delta?: string; full?: string; directLine?: boolean } {
  if (
    event.event === "step_update" &&
    isRecord(event.step_update) &&
    event.step_update.step_type === "agent_response" &&
    typeof event.step_update.text_delta === "string"
  ) {
    return { delta: event.step_update.text_delta };
  }
  if (
    event.event === "result" &&
    isRecord(event.result) &&
    typeof event.result.response === "string"
  ) {
    return { full: event.result.response };
  }
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "finding" || type === "file_reviewed" || type === "file_done" || type === "summary") {
    return { directLine: true };
  }
  if (type === "content_block_delta" && isRecord(event.delta) && typeof event.delta.text === "string") {
    return { delta: event.delta.text };
  }
  if (
    (type === "item.agent_message.delta" ||
      type === "agent_message.delta" ||
      type === "response.output_text.delta") &&
    typeof event.delta === "string"
  ) {
    return { delta: event.delta };
  }
  if (isRecord(event.delta) && typeof event.delta.text === "string") {
    return { delta: event.delta.text };
  }
  if (typeof event.delta === "string") {
    return { delta: event.delta };
  }
  if (type === "assistant" && isRecord(event.message) && Array.isArray(event.message.content)) {
    const joined = event.message.content
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
    if (joined) return { full: joined };
  }
  if (
    (type === "item.completed" || type === "item.updated") &&
    isRecord(event.item) &&
    event.item.type === "agent_message" &&
    typeof event.item.text === "string"
  ) {
    return { full: event.item.text };
  }
  if (type === "text" && typeof event.text === "string") {
    return { delta: event.text };
  }
  if (typeof event.result === "string" && event.result) {
    return { full: event.result };
  }
  if (Array.isArray(event.steps)) {
    const parts: string[] = [];
    for (const step of event.steps) {
      if (!isRecord(step) || step.type !== "model_output") continue;
      const content = Array.isArray(step.content) ? step.content : [];
      for (const part of content) {
        if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
          parts.push(part.text);
        }
      }
    }
    if (parts.length > 0) return { full: parts.join("") };
  }
  return {};
}

async function invokeCodexCli(
  options: InvokeReviewEngineOptions,
  candidates: string[],
): Promise<InvokeReviewEngineResult> {
  const baseEnv = options.env ?? process.env;
  const childEnv = buildCliReviewEnv(options.config, "codex", baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command: string | null = null;
  if (!options.cliRunnerOverride) {
    command = resolveCodexBinary(baseEnv);
    if (!command) {
      throw new Error(
        "CODEX_CLI_NOT_AVAILABLE: install Codex or set BATON_CODEX_PATH",
      );
    }
  } else {
    command = resolveCodexBinary(baseEnv) ?? "codex";
  }

  const combinedPrompt = `${options.systemPrompt}\n\n---\n\n${options.userPrompt}`;
  const timeoutMs =
    options.timeoutMs ??
    (options.config.mr?.timeout_sec
      ? options.config.mr.timeout_sec * 1000
      : DEFAULT_ENGINE_TIMEOUT_MS);
  const isNdjson = options.outputMode === "ndjson";

  let lastError: Error | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const model = candidates[i];
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-codex-"));
    try {
      if (process.platform !== "win32") {
        fs.chmodSync(tmpDir, 0o700);
      }
      const schemaFile = path.join(tmpDir, "schema.json");
      const outputFile = path.join(tmpDir, "output.json");
      fs.writeFileSync(schemaFile, JSON.stringify(options.jsonSchema), {
        encoding: "utf8",
        mode: 0o600,
      });

      const workDir = options.cwd && fs.existsSync(options.cwd) ? options.cwd : undefined;
      const args = [
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "-c",
        'approval_policy="never"',
        ...(workDir ? ["-C", workDir] : []),
        ...(options.repoDir && fs.existsSync(options.repoDir) ? ["--add-dir", options.repoDir] : []),
        "-m",
        model,
        ...(!isNdjson ? ["--output-schema", schemaFile] : []),
        "-o",
        outputFile,
        "-",
      ];

      let streamedText = "";
      let lastFullText = "";
      const emitDelta = (chunk: string) => {
        if (!chunk) return;
        streamedText += chunk;
        options.onTextChunk?.(chunk);
      };
      const lineBuf = createLineBuffer((rawLine) => {
        const trimmed = rawLine.replace(/\r$/, "").trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (!isRecord(parsed)) return;
          const info = unwrapStreamingEventText(parsed);
          if (info.directLine) {
            emitDelta(`${trimmed}\n`);
          } else if (info.delta) {
            emitDelta(info.delta);
          } else if (info.full) {
            if (streamedText && info.full.trim() === streamedText.trim()) {
              lastFullText = info.full;
            } else if (info.full.startsWith(lastFullText)) {
              const suffix = info.full.slice(lastFullText.length);
              lastFullText = info.full;
              if (suffix && !streamedText.endsWith(suffix)) {
                emitDelta(suffix);
              }
            } else if (!streamedText) {
              lastFullText = info.full;
              emitDelta(info.full);
            }
          }
        } catch {
          // ignore non-JSON stdout lines during live streaming
        }
      });

      const runResult = await runCli({
        cli: "codex",
        command,
        args,
        stdin: combinedPrompt,
        env: childEnv,
        timeoutMs,
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        ...(workDir ? { cwd: workDir } : {}),
        ...(options.onTextChunk ? { onStdoutChunk: (chunk) => lineBuf.push(chunk) } : {}),
        signal: options.signal,
        outputFile,
        ...(!isNdjson ? { schemaFile } : {}),
        model,
      });
      lineBuf.flush();

      const fileText =
        runResult.outputFileText?.trim() ||
        (fs.existsSync(outputFile)
          ? fs.readFileSync(outputFile, "utf8").trim()
          : "");
      const { agentText, ndjsonError } = extractCodexNdjsonOutput(runResult.stdout);

      if (runResult.exitCode !== 0) {
        const detail = redactProxyCredentials(
          ndjsonError || runResult.stderr.trim() || runResult.stdout.trim(),
        );
        const err = new Error(
          `Codex CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
        );
        if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
          lastError = err;
          continue;
        }
        throw err;
      }

      const rawText = fileText || agentText || streamedText || runResult.stdout.trim();
      if (!rawText) {
        const detail = ndjsonError ? `: ${redactProxyCredentials(ndjsonError)}` : "";
        const err = new Error(`Codex CLI returned no review output${detail}`);
        if (
          ndjsonError &&
          i + 1 < candidates.length &&
          isRetryableModelOrCapacityError(ndjsonError)
        ) {
          lastError = err;
          continue;
        }
        throw err;
      }

      if (isNdjson) {
        if (!streamedText && rawText) {
          options.onTextChunk?.(rawText);
        }
        return { model, rawText, parsed: { rawText } };
      }

      const parsed = parseJsonResponseText(rawText);
      return { model, rawText, parsed };
    } catch (error) {
      if (isAbortError(error)) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
        lastError = err;
        continue;
      }
      throw err;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  throw lastError ?? new Error("Codex CLI review failed for all candidate models");
}

async function invokeAgyCli(
  options: InvokeReviewEngineOptions,
  candidates: string[],
): Promise<InvokeReviewEngineResult> {
  const baseEnv = options.env ?? process.env;
  const childEnv = buildCliReviewEnv(options.config, "agy", baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command: string | null = null;
  if (!options.cliRunnerOverride) {
    command = resolveAgyBinary(baseEnv);
    if (!command) {
      throw new Error(
        "AGY_CLI_NOT_AVAILABLE: install Antigravity CLI (agy) or set BATON_AGY_PATH",
      );
    }
  } else {
    command = resolveAgyBinary(baseEnv) ?? "agy";
  }

  const agySystemPrompt =
    `${options.systemPrompt}\n\n` +
    "IMPORTANT: Perform this review directly in-process in read-only mode. Do NOT call baton, baton spawn, modify files, or delegate to any Baton subagents.";
  const combinedPrompt = `${agySystemPrompt}\n\n---\n\n${options.userPrompt}`;
  const schemaJson = JSON.stringify(options.jsonSchema);
  const timeoutMs =
    options.timeoutMs ??
    (options.config.mr?.timeout_sec
      ? options.config.mr.timeout_sec * 1000
      : DEFAULT_ENGINE_TIMEOUT_MS);
  const isNdjson = options.outputMode === "ndjson";

  let lastError: Error | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const model = candidates[i];
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const workDir = options.cwd && fs.existsSync(options.cwd) ? options.cwd : undefined;
    const args = [
      "--output-format",
      isNdjson ? "stream-json" : "json",
      ...(!isNdjson ? ["--json-schema", schemaJson] : []),
      ...(workDir ? ["--add-dir", workDir] : []),
      ...(options.repoDir && fs.existsSync(options.repoDir) ? ["--add-dir", options.repoDir] : []),
      "--model",
      model,
      "--disable-slash-commands",
      "--sandbox",
      "--print",
      combinedPrompt,
    ];

    try {
      let streamedText = "";
      let lastFullText = "";
      const emitDelta = (chunk: string) => {
        if (!chunk) return;
        streamedText += chunk;
        options.onTextChunk?.(chunk);
      };
      const lineBuf = createLineBuffer((rawLine) => {
        const trimmed = rawLine.replace(/\r$/, "").trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (!isRecord(parsed)) return;
          const info = unwrapStreamingEventText(parsed);
          if (info.directLine) {
            emitDelta(`${trimmed}\n`);
          } else if (info.delta) {
            emitDelta(info.delta);
          } else if (info.full) {
            if (streamedText && info.full.trim() === streamedText.trim()) {
              lastFullText = info.full;
            } else if (info.full.startsWith(lastFullText)) {
              const suffix = info.full.slice(lastFullText.length);
              lastFullText = info.full;
              if (suffix && !streamedText.endsWith(suffix)) {
                emitDelta(suffix);
              }
            } else if (!streamedText) {
              lastFullText = info.full;
              emitDelta(info.full);
            }
          }
        } catch {
          // ignore non-JSON stdout lines during live streaming
        }
      });

      const runResult = await runCli({
        cli: "agy",
        command,
        args,
        stdin: "",
        env: childEnv,
        timeoutMs,
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        ...(workDir ? { cwd: workDir } : {}),
        ...(options.onTextChunk ? { onStdoutChunk: (chunk) => lineBuf.push(chunk) } : {}),
        signal: options.signal,
        model,
      });
      lineBuf.flush();

      if (runResult.exitCode !== 0) {
        const detail = redactProxyCredentials(
          runResult.stderr.trim() || runResult.stdout.trim(),
        );
        const err = new Error(
          `Agy CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
        );
        if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
          lastError = err;
          continue;
        }
        throw err;
      }

      if (isNdjson) {
        const rawText = streamedText || unwrapAgyOutput(runResult.stdout);
        if (!streamedText && rawText) {
          options.onTextChunk?.(rawText);
        }
        return { model, rawText, parsed: { rawText } };
      }

      const rawText = unwrapAgyOutput(runResult.stdout);
      const parsed = parseJsonResponseText(rawText);
      return { model, rawText, parsed };
    } catch (error) {
      if (isAbortError(error)) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new Error("Agy CLI review failed for all candidate models");
}

function stripAdditionalPropertiesForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(stripAdditionalPropertiesForGemini);
  }
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties") continue;
    out[key] = stripAdditionalPropertiesForGemini(value);
  }
  return out;
}

function escapeCurlConfigValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll(/[\r\n]/g, " ");
}

function resolveCurlBinary(env: NodeJS.ProcessEnv): string | null {
  const names = process.platform === "win32" ? ["curl.exe", "curl"] : ["curl"];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  if (process.platform !== "win32") {
    for (const fallback of ["/usr/bin/curl", "/bin/curl"]) {
      if (isExecutableFile(fallback)) return fallback;
    }
  }
  return null;
}

function extractSseDeltaText(
  protocol: MrApiEngineProtocol,
  dataLine: string,
): string {
  const trimmed = dataLine.trim();
  if (!trimmed || trimmed === "[DONE]") return "";
  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return "";
  }
  if (!isRecord(payload)) return "";

  if (protocol === "openai-compatible") {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    const delta = first && isRecord(first.delta) ? first.delta : null;
    if (typeof delta?.content === "string") {
      return delta.content;
    }
    const message = first && isRecord(first.message) ? first.message : null;
    if (typeof message?.content === "string") {
      return message.content;
    }
    return "";
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const first = isRecord(candidates[0]) ? candidates[0] : null;
    const content = first && isRecord(first.content) ? first.content : null;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    return parts
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
  }

  if (payload.type === "content_block_delta" && isRecord(payload.delta) && typeof payload.delta.text === "string") {
    return payload.delta.text;
  }
  if (isRecord(payload.delta) && typeof payload.delta.text === "string") {
    return payload.delta.text;
  }
  return "";
}

async function postJsonViaCurl(options: {
  method?: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  onRawChunk?: (chunk: string) => void;
}): Promise<{ status: number; text: string }> {
  const curlBin = resolveCurlBinary(options.env);
  if (!curlBin) {
    throw new Error("Proxy HTTP request requires curl in PATH");
  }
  if (options.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const method = options.method ?? "POST";
  const hasBody = method !== "GET" && options.body !== undefined;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-curl-"));
  const cfgFile = path.join(tmpDir, "curl.cfg");
  const lines = [
    `url = "${escapeCurlConfigValue(options.url)}"`,
    `request = "${method}"`,
    ...Object.entries(options.headers).map(
      ([k, v]) => `header = "${escapeCurlConfigValue(`${k}: ${v}`)}"`,
    ),
  ];
  if (process.platform !== "win32") {
    fs.chmodSync(tmpDir, 0o700);
  }
  fs.writeFileSync(cfgFile, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(options.timeoutMs, options.idleTimeoutMs);
  const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(
    options.timeoutMs,
    options.totalTimeoutMs,
    options.idleTimeoutMs,
  );

  try {
    return await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const curlArgs = [
        "-sS",
        ...(options.onRawChunk ? ["-N"] : []),
        "--max-time",
        String(Math.max(1, Math.ceil(totalTimeoutMs / 1000))),
        "--config",
        cfgFile,
        ...(hasBody ? ["--data-binary", "@-"] : []),
        "--write-out",
        "\n%{http_code}",
      ];
      const child = spawn(
        curlBin,
        curlArgs,
        {
          env: options.env,
          stdio: [hasBody ? "pipe" : "ignore", "pipe", "pipe"],
        },
      );

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let aborted = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let totalTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const resetIdle = () => {
        if (settled) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!child.killed) child.kill("SIGTERM");
          if (!settled) {
            settled = true;
            cleanup();
            reject(new Error(`API request timed out after ${idleTimeoutMs}ms`));
          }
        }, idleTimeoutMs);
      };

      const onAbort = () => {
        aborted = true;
        if (!child.killed) child.kill("SIGTERM");
      };

      resetIdle();
      totalTimer = setTimeout(() => {
        if (!child.killed) child.kill("SIGTERM");
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`API request timed out after ${totalTimeoutMs}ms`));
        }
      }, totalTimeoutMs);

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", (c: Buffer | string) => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        stdoutChunks.push(buf);
        resetIdle();
        options.onRawChunk?.(buf.toString("utf8"));
      });
      child.stderr?.on("data", (c: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        resetIdle();
      });

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(redactProxyCredentials(err.message)));
      });

      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (aborted) {
          reject(makeAbortError(options.signal?.reason));
          return;
        }
        const rawOut = Buffer.concat(stdoutChunks).toString("utf8");
        const lastNewline = rawOut.lastIndexOf("\n");
        const statusStr = lastNewline >= 0 ? rawOut.slice(lastNewline + 1).trim() : "";
        const bodyText = lastNewline >= 0 ? rawOut.slice(0, lastNewline) : rawOut;
        const status = Number.parseInt(statusStr, 10);
        if (code !== 0 || !Number.isFinite(status)) {
          const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
          reject(
            new Error(
              redactProxyCredentials(
                stderrText || `curl failed with exit code ${code ?? "unknown"}`,
              ),
            ),
          );
          return;
        }
        resolve({ status, text: bodyText });
      });

      if (hasBody) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(options.body ?? "", "utf8");
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function httpJsonRequest(options: {
  method?: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  effectiveProxy: EffectiveProxy | null;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  fetchOverride?: ReviewFetchLike;
  onRawChunk?: (chunk: string) => void;
}): Promise<{ status: number; text: string; contentType: string }> {
  const method = options.method ?? "POST";
  if (
    !options.fetchOverride &&
    options.effectiveProxy &&
    options.effectiveProxy.source === "global" &&
    hasProxyUrlFields(options.effectiveProxy)
  ) {
    const proxyEnv = applyProxyEnv(
      stripMrAuthEnv(options.baseEnv),
      options.effectiveProxy,
    );
    const res = await postJsonViaCurl({
      method,
      url: options.url,
      headers: options.headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      env: proxyEnv,
      timeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      totalTimeoutMs: options.totalTimeoutMs,
      signal: options.signal,
      onRawChunk: options.onRawChunk,
    });
    return { ...res, contentType: "" };
  }

  const doFetch = options.fetchOverride ?? fetch;
  const controller = new AbortController();
  const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(options.timeoutMs, options.idleTimeoutMs);
  const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(
    options.timeoutMs,
    options.totalTimeoutMs,
    options.idleTimeoutMs,
  );
  let timedOutMessage: string | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOutMessage = `API request timed out after ${idleTimeoutMs}ms`;
      controller.abort(new Error(timedOutMessage));
    }, idleTimeoutMs);
  };

  resetIdle();
  const totalTimer = setTimeout(() => {
    timedOutMessage = `API request timed out after ${totalTimeoutMs}ms`;
    controller.abort(new Error(timedOutMessage));
  }, totalTimeoutMs);

  const onExternalAbort = () => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      throw makeAbortError(options.signal.reason);
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await doFetch(options.url, {
      method,
      headers: options.headers,
      ...(method !== "GET" && options.body !== undefined ? { body: options.body } : {}),
      signal: controller.signal,
    });
    resetIdle();
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

    if (options.onRawChunk && response.body && response.status >= 200 && response.status < 300) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let fullText = "";
      const onStreamAbort = () => {
        reader.cancel().catch(() => {});
      };
      controller.signal.addEventListener("abort", onStreamAbort, { once: true });
      try {
        while (true) {
          if (controller.signal.aborted) {
            if (options.signal?.aborted) {
              throw makeAbortError(options.signal.reason);
            }
            throw new Error(timedOutMessage ?? `API request timed out after ${idleTimeoutMs}ms`);
          }
          const { value, done } = await reader.read();
          if (done) {
            if (controller.signal.aborted) {
              if (options.signal?.aborted) {
                throw makeAbortError(options.signal.reason);
              }
              throw new Error(timedOutMessage ?? `API request timed out after ${idleTimeoutMs}ms`);
            }
            break;
          }
          resetIdle();
          const chunk = decoder.decode(value, { stream: true });
          if (chunk) {
            fullText += chunk;
            if (contentType.includes("text/event-stream") || fullText.trimStart().startsWith("data:")) {
              options.onRawChunk(chunk);
            }
          }
        }
      } finally {
        controller.signal.removeEventListener("abort", onStreamAbort);
      }
      const tail = decoder.decode();
      if (tail) {
        fullText += tail;
        if (contentType.includes("text/event-stream") || fullText.trimStart().startsWith("data:")) {
          options.onRawChunk(tail);
        }
      }
      return { status: response.status, text: fullText, contentType };
    }

    const text = await response.text();
    return { status: response.status, text, contentType };
  } catch (error) {
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }
    if (timedOutMessage) {
      throw new Error(timedOutMessage);
    }
    throw new Error(
      redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function extractApiResponseText(
  protocol: MrApiEngineProtocol,
  payloadText: string,
): string {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadText);
  } catch (error) {
    throw new Error(
      `API returned non-JSON HTTP response: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isRecord(payload)) {
    throw new Error("API returned invalid response object");
  }

  if (protocol === "openai-compatible") {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    const message = first && isRecord(first.message) ? first.message : null;
    const content = message?.content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      const joined = content
        .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .join("");
      if (joined) return joined;
    }
    throw new Error("OpenAI-compatible response missing choices[0].message.content");
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const first = isRecord(candidates[0]) ? candidates[0] : null;
    const content = first && isRecord(first.content) ? first.content : null;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    const text = parts
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
    if (text) return text;
    throw new Error("Gemini response missing candidates[0].content.parts");
  }

  const contentBlocks = Array.isArray(payload.content) ? payload.content : [];
  const text = contentBlocks
    .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => (block as Record<string, unknown>).text as string)
    .join("");
  if (text) return text;
  throw new Error("Anthropic response missing text content blocks");
}

function redactSecret(text: string, secret: string): string {
  const safe = redactProxyCredentials(text);
  return secret ? safe.split(secret).join("***") : safe;
}

async function invokeApiKeyEngine(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config, secrets, systemPrompt, userPrompt, jsonSchema } = options;
  const providerId =
    "providerId" in engine && typeof engine.providerId === "string" && engine.providerId.trim()
      ? engine.providerId.trim()
      : engine.id.startsWith("provider:")
        ? engine.id.slice("provider:".length)
        : undefined;
  if (providerId) {
    const provider = config.providers?.[providerId];
    if (!provider) {
      throw new Error(`Global provider "${providerId}" was not found in config`);
    }
    if (!options.canonicalUrl) {
      throw new Error(
        `Missing MR canonicalUrl for global provider "${providerId}" host whitelist check`,
      );
    }
    assertProviderHostAllowed({
      provider,
      canonicalUrl: options.canonicalUrl,
      repoDir: options.repoDir,
      config,
    });
  }

  const apiKey = resolveApiKeyForEngine(engine.id, secrets);
  if (!apiKey) {
    throw new Error(`Missing API key for MR review engine "${engine.id}"`);
  }

  const { protocol, baseUrl, model } = resolveApiEngineFields(engine);
  if (!baseUrl) {
    throw new Error(`Missing baseUrl for MR review engine "${engine.id}"`);
  }
  if (!model) {
    throw new Error(`Missing model for MR review engine "${engine.id}"`);
  }

  const timeoutMs =
    options.timeoutMs ??
    (config.mr?.timeout_sec ? config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);
  const effectiveProxy =
    engine.useProxy === false
      ? ({ source: "direct" } satisfies EffectiveProxy)
      : resolveEffectiveProxyFromParts(config.proxy, undefined);

  const isNdjson = options.outputMode === "ndjson";
  const wantsStream = isNdjson || Boolean(options.onTextChunk);

  let url: string;
  let headers: Record<string, string>;

  const buildRequestBody = (
    tempMode?: OpenAiTemperatureCompatMode,
  ): Record<string, unknown> => {
    if (protocol === "openai-compatible") {
      const body: Record<string, unknown> = {
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        ...(!isNdjson ? { response_format: { type: "json_object" } } : {}),
        ...(wantsStream ? { stream: true } : {}),
      };
      if (!tempMode) {
        body.temperature = 0.1;
      } else if (tempMode.kind === "fixed") {
        body.temperature = tempMode.value;
      }
      return body;
    }
    if (protocol === "gemini") {
      return {
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: userPrompt }],
          },
        ],
        generationConfig: {
          ...(!isNdjson
            ? {
                responseMimeType: "application/json",
                responseSchema: stripAdditionalPropertiesForGemini(jsonSchema),
              }
            : {}),
          temperature: 0.1,
        },
      };
    }
    return {
      model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
      ...(wantsStream ? { stream: true } : {}),
      temperature: 0.1,
    };
  };

  if (protocol === "openai-compatible") {
    url = `${baseUrl}/chat/completions`;
    headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    };
  } else if (protocol === "gemini") {
    url = wantsStream
      ? `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      : `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    headers = {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    };
  } else {
    url = `${baseUrl}/messages`;
    headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
  }

  const executeApiAttempt = async (payloadObj: Record<string, unknown>) => {
    let attemptSseAccumulated = "";
    const attemptSseLineBuf = createLineBuffer((rawLine) => {
      const trimmed = rawLine.replace(/\r$/, "");
      if (!trimmed.startsWith("data:")) return;
      const dataPayload = trimmed.slice(5).trim();
      const delta = extractSseDeltaText(protocol, dataPayload);
      if (delta) {
        attemptSseAccumulated += delta;
        options.onTextChunk?.(delta);
      }
    });

    const response = await httpJsonRequest({
      method: "POST",
      url,
      headers,
      body: JSON.stringify(payloadObj),
      effectiveProxy,
      baseEnv: options.env ?? process.env,
      timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      totalTimeoutMs: options.totalTimeoutMs,
      signal: options.signal,
      fetchOverride: options.fetchOverride,
      ...(wantsStream ? { onRawChunk: (chunk) => attemptSseLineBuf.push(chunk) } : {}),
    });
    attemptSseLineBuf.flush();
    return { ...response, sseAccumulated: attemptSseAccumulated };
  };

  const tempCacheKey =
    protocol === "openai-compatible"
      ? getOpenAiTemperatureCompatKey(baseUrl, model)
      : "";
  const cachedTempMode =
    protocol === "openai-compatible"
      ? openAiTempCompatCache.get(tempCacheKey)
      : undefined;

  let bodyObj = buildRequestBody(cachedTempMode);
  let attempt = await executeApiAttempt(bodyObj);

  if (
    protocol === "openai-compatible" &&
    attempt.status === 400 &&
    typeof bodyObj.temperature === "number"
  ) {
    const retryMode = resolveOpenAiTemperatureRetryMode(
      attempt.text,
      bodyObj.temperature,
    );
    if (retryMode) {
      bodyObj = buildRequestBody(retryMode);
      attempt = await executeApiAttempt(bodyObj);
      if (attempt.status >= 200 && attempt.status < 300) {
        setOpenAiTemperatureCompatMode(tempCacheKey, retryMode);
      }
    }
  }

  const { status, text, contentType } = attempt;
  let sseAccumulated = attempt.sseAccumulated;

  if (status < 200 || status >= 300) {
    const snippet = redactSecret(text.trim().slice(0, 400), apiKey);
    throw new Error(
      `Engine "${engine.id}" (${protocol}) HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
    );
  }

  const looksLikeSse =
    contentType.includes("text/event-stream") ||
    text.trimStart().startsWith("data:");

  let rawText: string;
  if (sseAccumulated) {
    rawText = sseAccumulated;
  } else if (looksLikeSse) {
    // Parse SSE lines if response was buffered without onRawChunk (e.g. proxy curl without streaming)
    const fallbackBuf = createLineBuffer((rawLine) => {
      const trimmed = rawLine.replace(/\r$/, "");
      if (!trimmed.startsWith("data:")) return;
      const delta = extractSseDeltaText(protocol, trimmed.slice(5).trim());
      if (delta) {
        sseAccumulated += delta;
        options.onTextChunk?.(delta);
      }
    });
    fallbackBuf.push(text);
    fallbackBuf.flush();
    rawText = sseAccumulated;
    if (!rawText) {
      throw new Error(`Engine "${engine.id}" (${protocol}) returned empty SSE stream`);
    }
  } else {
    rawText = extractApiResponseText(protocol, text);
    if (wantsStream && rawText) {
      options.onTextChunk?.(rawText);
    }
  }

  if (isNdjson) {
    return { model, rawText, parsed: { rawText } };
  }

  const parsed = parseJsonResponseText(rawText);
  return { model, rawText, parsed };
}

function extractGeminiApiCliOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("gemini-api CLI returned empty output");
  }
  const payload = parseAgyJsonEnvelope(trimmed);
  if (!payload) {
    throw new Error("gemini-api CLI returned non-JSON output");
  }

  const status = typeof payload.status === "string" ? payload.status.trim() : "";
  const statusLower = status.toLowerCase();
  if (
    statusLower === "failed" ||
    statusLower === "incomplete" ||
    statusLower === "error" ||
    statusLower === "cancelled" ||
    statusLower === "budget_exceeded"
  ) {
    const errDetail =
      typeof payload.error === "string" && payload.error.trim()
        ? `: ${redactProxyCredentials(payload.error.trim())}`
        : isRecord(payload.error) && typeof payload.error.message === "string"
          ? `: ${redactProxyCredentials(payload.error.message)}`
          : "";
    throw new Error(`gemini-api CLI run ${status}${errDetail}`);
  }

  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const chunks: string[] = [];
  for (const step of steps) {
    if (!isRecord(step) || step.type !== "model_output") continue;
    const content = Array.isArray(step.content) ? step.content : [];
    for (const part of content) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        chunks.push(part.text);
      }
    }
  }
  const extracted = chunks.join("").trim();
  if (!extracted) {
    throw new Error(
      `gemini-api CLI response missing .steps[].model_output text (status=${status || "unknown"})`,
    );
  }
  return extracted;
}

function unwrapCustomCliOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return trimmed;
  const parsed = parseAgyJsonEnvelope(trimmed);
  if (parsed) {
    if (Array.isArray(parsed.items)) {
      return JSON.stringify(parsed);
    }
    for (const key of [
      "structured_output",
      "response",
      "text",
      "result",
      "content",
      "message",
    ]) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim()) {
        return val;
      }
      if (isRecord(val)) {
        if (Array.isArray(val.items)) {
          return JSON.stringify(val);
        }
        for (const innerKey of ["text", "content", "response", "result"]) {
          const inner = val[innerKey];
          if (typeof inner === "string" && inner.trim()) {
            return inner;
          }
        }
      }
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      throw new Error(`Local CLI error: ${redactProxyCredentials(parsed.error.trim())}`);
    }
  }
  return trimmed;
}

async function invokeGeminiApiCli(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;
  const baseEnv = options.env ?? process.env;
  const childEnv = buildLocalCliEnv(engine, config, baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command = resolveGeminiApiBinary(baseEnv, engine.command);
  if (!options.cliRunnerOverride && !command) {
    throw new Error(
      "GEMINI_API_CLI_NOT_AVAILABLE: install gemini-api or set BATON_GEMINI_API_PATH",
    );
  }
  if (!command) {
    command = engine.command?.trim() || "gemini-api";
  }

  const model =
    (engine.model ?? LOCAL_CLI_PRESETS["gemini-api"].defaultModel).trim() ||
    "gemini-4-hydrogen";
  const timeoutMs =
    options.timeoutMs ??
    (config.mr?.timeout_sec ? config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);
  const isNdjson = options.outputMode === "ndjson";
  const wantsStream = isNdjson || Boolean(options.onTextChunk);

  const jsonBody = JSON.stringify({
    store: false,
    ...(!isNdjson
      ? {
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: stripAdditionalPropertiesForGemini(options.jsonSchema),
          },
        }
      : {}),
  });

  const args = [
    "generate",
    "--stdin",
    wantsStream ? "--stream" : "--stream=false",
    "-o",
    "json",
    "--no-interactive",
    "--model",
    model,
    "--system",
    options.systemPrompt,
    "--body",
    jsonBody,
  ];

  let streamedText = "";
  let lastFullText = "";
  const emitDelta = (chunk: string) => {
    if (!chunk) return;
    streamedText += chunk;
    options.onTextChunk?.(chunk);
  };
  const lineBuf = createLineBuffer((rawLine) => {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) return;
      const info = unwrapStreamingEventText(parsed);
      if (info.directLine) {
        emitDelta(`${trimmed}\n`);
      } else if (info.delta) {
        emitDelta(info.delta);
      } else if (info.full) {
        if (info.full.startsWith(lastFullText)) {
          const suffix = info.full.slice(lastFullText.length);
          lastFullText = info.full;
          if (suffix && !streamedText.endsWith(suffix)) {
            emitDelta(suffix);
          }
        } else if (!streamedText) {
          lastFullText = info.full;
          emitDelta(info.full);
        }
      }
    } catch {
      // ignore non-JSON stdout lines during live streaming
    }
  });

  const runResult = await runCli({
    cli: engine.id,
    command,
    args,
    stdin: options.userPrompt,
    env: childEnv,
    timeoutMs,
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.cwd && fs.existsSync(options.cwd) ? { cwd: options.cwd } : {}),
    ...(wantsStream ? { onStdoutChunk: (chunk) => lineBuf.push(chunk) } : {}),
    signal: options.signal,
    model,
  });
  lineBuf.flush();

  if (runResult.exitCode !== 0) {
    const detail = redactProxyCredentials(
      runResult.stderr.trim() || runResult.stdout.trim(),
    );
    throw new Error(
      `gemini-api CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
  }

  if (isNdjson) {
    let rawText = streamedText;
    if (!rawText) {
      try {
        rawText = extractGeminiApiCliOutput(runResult.stdout);
      } catch {
        rawText = runResult.stdout.trim();
      }
      if (rawText) {
        options.onTextChunk?.(rawText);
      }
    }
    return { model, rawText, parsed: { rawText } };
  }

  const rawText = extractGeminiApiCliOutput(runResult.stdout);
  const parsed = parseJsonResponseText(rawText);
  return { model, rawText, parsed };
}

async function invokeCustomLocalCli(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;
  const rawCommand = (engine.command ?? "").trim();
  if (!rawCommand) {
    throw new Error(`Missing command for local CLI engine "${engine.id}"`);
  }

  const baseEnv = options.env ?? process.env;
  const childEnv = buildLocalCliEnv(engine, config, baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command = resolveLocalCliCommand(rawCommand, baseEnv);
  if (!options.cliRunnerOverride && !command) {
    throw new Error(
      `LOCAL_CLI_NOT_AVAILABLE: command "${rawCommand}" not found for engine "${engine.id}"`,
    );
  }
  if (!command) {
    command = rawCommand;
  }

  const model = (engine.model ?? "").trim();
  const args = (engine.args ?? []).map((arg) => arg.replaceAll("{{model}}", model));
  const combinedPrompt = `${options.systemPrompt}\n\n---\n\n${options.userPrompt}`;
  const timeoutMs =
    options.timeoutMs ??
    (config.mr?.timeout_sec ? config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);

  const isNdjson = options.outputMode === "ndjson";
  let streamedText = "";
  const runResult = await runCli({
    cli: engine.id,
    command,
    args,
    stdin: combinedPrompt,
    env: childEnv,
    timeoutMs,
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.cwd && fs.existsSync(options.cwd) ? { cwd: options.cwd } : {}),
    ...(options.onTextChunk
      ? {
          onStdoutChunk: (chunk) => {
            streamedText += chunk;
            options.onTextChunk?.(chunk);
          },
        }
      : {}),
    signal: options.signal,
    model,
  });

  if (runResult.exitCode !== 0) {
    const detail = redactProxyCredentials(
      runResult.stderr.trim() || runResult.stdout.trim(),
    );
    throw new Error(
      `Local CLI "${engine.name || engine.id}" exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
  }

  const rawText = unwrapCustomCliOutput(runResult.stdout);
  if (isNdjson) {
    if (!streamedText && rawText) {
      options.onTextChunk?.(rawText);
    }
    return { model, rawText, parsed: { rawText } };
  }
  const parsed = parseJsonResponseText(rawText);
  return { model, rawText, parsed };
}

export async function invokeReviewEngine(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;

  if (engine.kind === "builtin-cli") {
    const cliId = (engine.cli || engine.id).trim();
    const candidates = resolveBuiltinCandidateModels(config, cliId, engine.model);
    if (candidates.length === 0) {
      throw new Error(
        `No review_models or fallback_models configured for built-in CLI "${cliId}"`,
      );
    }
    if (cliId === "codex") {
      return invokeCodexCli(options, candidates);
    }
    if (cliId === "agy") {
      return invokeAgyCli(options, candidates);
    }
    throw new Error(`Unsupported built-in review CLI "${cliId}"`);
  }

  if (engine.kind === "local-cli") {
    if (resolveLocalCliPreset(engine) === "gemini-api") {
      return invokeGeminiApiCli(options);
    }
    return invokeCustomLocalCli(options);
  }

  if (engine.kind === "plugin") {
    throw new Error(
      `Plugin review engine "${engine.id}" must be invoked through the plugin runner`,
    );
  }

  return invokeApiKeyEngine(options);
}
