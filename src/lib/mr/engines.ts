import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliId } from "../../adapters/contract.js";
import { isRecord } from "../../types.js";
import type { Config } from "../config.js";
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
  MrLocalCliPreset,
  MrReviewEngineConfig,
} from "./types.js";

export const DEFAULT_ENGINE_TIMEOUT_MS = 90_000;
const VERSION_PROBE_TIMEOUT_MS = 2_000;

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
}

export interface CliRunRequest {
  cli: string;
  command: string;
  args: string[];
  stdin: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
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

  return results;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function pathExecutableCandidates(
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

function defaultCliRunner(req: CliRunRequest): Promise<CliRunResult> {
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

    let child: ReturnType<typeof spawn>;
    try {
      tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-cli-"));
      child = spawn(req.command, req.args, {
        cwd: tmpCwd,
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

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const killChild = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 1_000);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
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

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, req.timeoutMs);

    if (req.signal) {
      req.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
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
      if (timedOut) {
        reject(new Error(`${req.cli} timed out after ${req.timeoutMs}ms`));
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

function isRetryableModelOrCapacityError(message: string): boolean {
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
    lower.includes("iteration failed") ||
    lower.includes("model_not_found") ||
    lower.includes("model not found") ||
    lower.includes("unknown model") ||
    lower.includes("unsupported model") ||
    lower.includes("model is not supported") ||
    lower.includes("unavailable")
  );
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

  let lastError: Error | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const model = candidates[i];
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-codex-"), );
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

      const args = [
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "-c",
        'approval_policy="never"',
        "-m",
        model,
        "--output-schema",
        schemaFile,
        "-o",
        outputFile,
        "-",
      ];

      const runResult = await runCli({
        cli: "codex",
        command,
        args,
        stdin: combinedPrompt,
        env: childEnv,
        timeoutMs,
        signal: options.signal,
        outputFile,
        schemaFile,
        model,
      });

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

      const rawText = fileText || agentText || runResult.stdout.trim();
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
    "IMPORTANT: Perform this review directly in-process. Do NOT call baton, baton spawn, or delegate to any Baton subagents.";
  const combinedPrompt = `${agySystemPrompt}\n\n---\n\n${options.userPrompt}`;
  const schemaJson = JSON.stringify(options.jsonSchema);
  const timeoutMs =
    options.timeoutMs ??
    (options.config.mr?.timeout_sec
      ? options.config.mr.timeout_sec * 1000
      : DEFAULT_ENGINE_TIMEOUT_MS);

  let lastError: Error | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const model = candidates[i];
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const args = [
      "--output-format",
      "json",
      "--json-schema",
      schemaJson,
      "--model",
      model,
      "--disable-slash-commands",
      "--sandbox",
      "--print",
      combinedPrompt,
    ];

    try {
      const runResult = await runCli({
        cli: "agy",
        command,
        args,
        stdin: "",
        env: childEnv,
        timeoutMs,
        signal: options.signal,
        model,
      });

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

async function postJsonViaCurl(options: {
  url: string;
  headers: Record<string, string>;
  body: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ status: number; text: string }> {
  const curlBin = resolveCurlBinary(options.env);
  if (!curlBin) {
    throw new Error("Proxy HTTP request requires curl in PATH");
  }
  if (options.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-curl-"));
  const cfgFile = path.join(tmpDir, "curl.cfg");
  const lines = [
    `url = "${escapeCurlConfigValue(options.url)}"`,
    'request = "POST"',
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

  try {
    return await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const child = spawn(
        curlBin,
        [
          "-sS",
          "--max-time",
          String(Math.max(1, Math.ceil(options.timeoutMs / 1000))),
          "--config",
          cfgFile,
          "--data-binary",
          "@-",
          "--write-out",
          "\n%{http_code}",
        ],
        {
          env: options.env,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let aborted = false;

      const cleanup = () => {
        clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        aborted = true;
        if (!child.killed) child.kill("SIGTERM");
      };

      const timer = setTimeout(() => {
        if (!child.killed) child.kill("SIGTERM");
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`API request timed out after ${options.timeoutMs}ms`));
        }
      }, options.timeoutMs);

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", (c: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      });
      child.stderr?.on("data", (c: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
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

      child.stdin?.on("error", () => {});
      child.stdin?.end(options.body, "utf8");
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function postJsonRequest(options: {
  url: string;
  headers: Record<string, string>;
  body: string;
  effectiveProxy: EffectiveProxy | null;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchOverride?: ReviewFetchLike;
}): Promise<{ status: number; text: string }> {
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
    return postJsonViaCurl({
      url: options.url,
      headers: options.headers,
      body: options.body,
      env: proxyEnv,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  }

  const doFetch = options.fetchOverride ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`API request timed out after ${options.timeoutMs}ms`));
  }, options.timeoutMs);

  const onExternalAbort = () => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw makeAbortError(options.signal.reason);
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await doFetch(options.url, {
      method: "POST",
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    });
    const text = await response.text();
    return { status: response.status, text };
  } catch (error) {
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }
    if (timedOut) {
      throw new Error(`API request timed out after ${options.timeoutMs}ms`);
    }
    throw new Error(
      redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    clearTimeout(timer);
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

  let url: string;
  let headers: Record<string, string>;
  let bodyObj: Record<string, unknown>;

  if (protocol === "openai-compatible") {
    url = `${baseUrl}/chat/completions`;
    headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    };
    bodyObj = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      response_format: { type: "json_object" },
      temperature: 0.1,
    };
  } else if (protocol === "gemini") {
    url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    headers = {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    };
    bodyObj = {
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
        responseMimeType: "application/json",
        responseSchema: stripAdditionalPropertiesForGemini(jsonSchema),
        temperature: 0.1,
      },
    };
  } else {
    url = `${baseUrl}/messages`;
    headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
    bodyObj = {
      model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
      temperature: 0.1,
    };
  }

  const { status, text } = await postJsonRequest({
    url,
    headers,
    body: JSON.stringify(bodyObj),
    effectiveProxy,
    baseEnv: options.env ?? process.env,
    timeoutMs,
    signal: options.signal,
    fetchOverride: options.fetchOverride,
  });

  if (status < 200 || status >= 300) {
    const snippet = redactSecret(text.trim().slice(0, 400), apiKey);
    throw new Error(
      `Engine "${engine.id}" (${protocol}) HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
    );
  }

  const rawText = extractApiResponseText(protocol, text);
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

  const jsonBody = JSON.stringify({
    store: false,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: stripAdditionalPropertiesForGemini(options.jsonSchema),
    },
  });

  const args = [
    "generate",
    "--stdin",
    "--stream=false",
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

  const runResult = await runCli({
    cli: engine.id,
    command,
    args,
    stdin: options.userPrompt,
    env: childEnv,
    timeoutMs,
    signal: options.signal,
    model,
  });

  if (runResult.exitCode !== 0) {
    const detail = redactProxyCredentials(
      runResult.stderr.trim() || runResult.stdout.trim(),
    );
    throw new Error(
      `gemini-api CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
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

  const runResult = await runCli({
    cli: engine.id,
    command,
    args,
    stdin: combinedPrompt,
    env: childEnv,
    timeoutMs,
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

  return invokeApiKeyEngine(options);
}
