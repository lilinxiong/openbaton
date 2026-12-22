import { DEFAULT_PLANNER_PROMPT } from "../../lib/mr/planner/prompt.js";
import fs from "node:fs";
import {
  CONFIG_SCHEMA_VERSION,
  defaultMrConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type Config,
  type MrConfig,
} from "../../lib/config.js";
import { MrAuthRequiredError } from "../../lib/mr/auth.js";
import {
  API_ENGINE_PRESETS,
  resolveAgyBinary,
  resolveAvailableEngines,
  resolveCodexBinary,
  resolveGeminiApiBinary,
  resolveLocalCliCommand,
  resolveLocalCliPresets,
  type ApiEnginePresetMeta,
  type CliRunnerOverride,
  type LocalCliPresetMeta,
  type ReviewFetchLike,
} from "../../lib/mr/engines.js";
import {
  getCachedMrSnapshot,
  type LoadMrSnapshotResult,
} from "../../lib/mr/export.js";
import { computeFileFingerprint } from "../../lib/mr/fingerprint.js";
import {
  getMrReviewMarkdownPath,
  syncMrReviewMarkdown,
  type MrReviewMarkdownMeta,
} from "../../lib/mr/markdown.js";
import {
  buildCurrentMrReviewConfigSnapshot,
  computeMrReviewDrift,
} from "../../lib/mr/reviewer.js";
import {
  listHostAuthSummaries,
  loadMrSecrets,
  maskSecret,
} from "../../lib/mr/secrets.js";
import {
  openMrStore,
  resolveMrStoreDbPath,
  type MrHistoryEntry,
  type MrStore,
} from "../../lib/mr/store.js";
import type {
  HostAuthSessionSummary,
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrFileDiff,
  MrLocalCliPreset,
  MrReviewConfigSnapshot,
  MrReviewEngineKind,
} from "../../lib/mr/types.js";
import { parseMrUrl, type ParsedMrUrl } from "../../lib/mr/url.js";
import { resolveCodeRabbitBinary } from "../../lib/plugins/coderabbit.js";
import { redactProxyCredentials } from "../../lib/proxy.js";
import { HttpError, isRecord, loadSavedConfigOptional } from "../ui-prefs.js";
import { jsonResponse, type UiHonoContext } from "./shared.js";

export interface ResolvedEngineSummary {
  id: string;
  name: string;
  kind: MrReviewEngineKind;
  enabled: boolean;
  cli?: string;
  cliPreset?: MrLocalCliPreset;
  command?: string;
  args?: string[];
  protocol?: MrApiEngineProtocol;
  preset?: MrApiEnginePreset;
  baseUrl?: string;
  model?: string;
  useProxy?: boolean;
  hasApiKey: boolean;
  maskedApiKey: string;
  batonReviewModels: string[];
  fallbackModels: string[];
  cliAvailable: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface MrConfigResponse {
  defaultPlannerPrompt: string;
  config: MrConfig;
  engines: ResolvedEngineSummary[];
  presets: Record<MrApiEnginePreset, ApiEnginePresetMeta>;
  localCliPresets: Record<MrLocalCliPreset, LocalCliPresetMeta>;
  authSessions: HostAuthSessionSummary[];
  history: MrHistoryEntry[];
  cloudAllowedHosts: string[];
  thirdPartyDisclaimerAcceptedAt: string | null;
  currentReviewConfigSnapshot?: MrReviewConfigSnapshot;
}

export interface CreateMrRouteHandlerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  activeAbortControllers: Set<AbortController>;
  isClosing?: () => boolean;
  fetchImpl?: typeof fetch;
  cliRunnerOverride?: CliRunnerOverride;
  reviewFetchOverride?: ReviewFetchLike;
  reviewPingIntervalMs?: number;
  loadPingIntervalMs?: number;
}

export function resolveMarkdownMeta(parsed: ParsedMrUrl, store: MrStore): MrReviewMarkdownMeta {
  const cached = getCachedMrSnapshot(parsed.canonicalUrl)?.snapshot;
  if (cached) {
    return {
      canonicalUrl: cached.canonicalUrl,
      platform: cached.platform,
      host: cached.host,
      projectPath: cached.projectPath,
      iid: cached.iid,
      title: cached.title,
      webUrl: cached.webUrl,
      baseSha: cached.base.sha,
      headSha: cached.head.sha,
    };
  }
  const history = store.getHistory(parsed.canonicalUrl);
  if (history) {
    return {
      canonicalUrl: history.canonicalUrl,
      platform: history.platform,
      host: history.host,
      projectPath: history.projectPath,
      iid: history.iid,
      title: history.title,
      webUrl: history.canonicalUrl,
      baseSha: history.baseSha,
      headSha: history.headSha,
    };
  }
  return {
    canonicalUrl: parsed.canonicalUrl,
    platform: parsed.platform,
    host: parsed.host,
    projectPath: parsed.projectPath,
    iid: parsed.iid,
    webUrl: parsed.webUrl,
  };
}

function isBuiltinCliAvailable(cliId: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!cliId) return false;
  if (cliId === "codex") return Boolean(resolveCodexBinary(env));
  if (cliId === "agy") return Boolean(resolveAgyBinary(env));
  return false;
}

export function safeParseMrUrl(rawUrl: string): ParsedMrUrl {
  try {
    return parseMrUrl(rawUrl);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}

export function authRequiredResponse(
  c: UiHonoContext,
  error: MrAuthRequiredError,
  fallbackCanonicalUrl?: string,
): Response {
  return jsonResponse(c, 401, {
    error: "AUTH_REQUIRED",
    host: error.host,
    platform: error.platform,
    loginUrl: error.loginUrl,
    canonicalUrl: error.canonicalUrl ?? fallbackCanonicalUrl ?? "",
    message: redactProxyCredentials(error.message),
  });
}

async function listHistoryOptional(env: NodeJS.ProcessEnv): Promise<MrHistoryEntry[]> {
  const dbFile = resolveMrStoreDbPath({ env });
  if (!fs.existsSync(dbFile)) {
    return [];
  }
  const store = await openMrStore({ env });
  try {
    return store.listHistory(50);
  } finally {
    store.close();
  }
}

export async function buildMrConfigPayload(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<MrConfigResponse> {
  const savedConfig = loadSavedConfigOptional(cwd, env);
  const effectiveConfig: Config = savedConfig ?? {
    schema_version: CONFIG_SCHEMA_VERSION,
    cli: {},
  };
  const mrConfig = effectiveConfig.mr ?? defaultMrConfig();
  const secrets = loadMrSecrets({ env });
  const resolvedEngines = resolveAvailableEngines(effectiveConfig, secrets);

  const engines: ResolvedEngineSummary[] = resolvedEngines.map((engine) => {
    const cliId = engine.kind === "builtin-cli" ? (engine.cli || engine.id) : undefined;
    const cliProfile = cliId ? effectiveConfig.cli?.[cliId] : undefined;
    const rawKey = engine.kind === "api-key" ? secrets.engineApiKeys[engine.id] : undefined;
    const hasApiKey = Boolean(rawKey && rawKey.trim());
    const cliAvailable =
      engine.kind === "builtin-cli"
        ? isBuiltinCliAvailable(cliId, env)
        : engine.kind === "local-cli"
          ? engine.cliPreset === "gemini-api"
            ? Boolean(resolveGeminiApiBinary(env, engine.command))
            : Boolean(engine.command && resolveLocalCliCommand(engine.command, env))
          : engine.kind === "plugin" && engine.id === "coderabbit"
            ? Boolean(resolveCodeRabbitBinary(env))
            : false;
    return {
      id: engine.id,
      name: engine.name,
      kind: engine.kind,
      enabled: engine.enabled,
      ...(cliId ? { cli: cliId } : {}),
      ...(engine.cliPreset ? { cliPreset: engine.cliPreset } : {}),
      ...(engine.command ? { command: engine.command } : {}),
      ...(engine.args?.length ? { args: engine.args } : {}),
      ...(engine.protocol ? { protocol: engine.protocol } : {}),
      ...(engine.preset ? { preset: engine.preset } : {}),
      ...(engine.baseUrl ? { baseUrl: engine.baseUrl } : {}),
      ...(engine.model ? { model: engine.model } : {}),
      ...(typeof engine.useProxy === "boolean" ? { useProxy: engine.useProxy } : {}),
      hasApiKey,
      maskedApiKey: hasApiKey ? maskSecret(rawKey) : "",
      batonReviewModels: cliProfile?.review_models ? [...cliProfile.review_models] : [],
      fallbackModels: cliProfile?.fallback_models ? [...cliProfile.fallback_models] : [],
      cliAvailable,
      available: engine.available,
      ...(engine.unavailableReason ? { unavailableReason: engine.unavailableReason } : {}),
    };
  });

  const currentReviewConfigSnapshot = buildCurrentMrReviewConfigSnapshot(
    effectiveConfig,
    secrets,
  );

  return {
    defaultPlannerPrompt: DEFAULT_PLANNER_PROMPT,
    config: mrConfig,
    engines,
    presets: API_ENGINE_PRESETS,
    localCliPresets: resolveLocalCliPresets(env),
    authSessions: listHostAuthSummaries({ env }),
    history: await listHistoryOptional(env),
    cloudAllowedHosts: getUnifiedCloudAllowedHosts(effectiveConfig),
    thirdPartyDisclaimerAcceptedAt:
      getGlobalThirdPartyDisclaimerAcceptedAt(effectiveConfig) ?? null,
    currentReviewConfigSnapshot,
  };
}

export function parseFallbackFile(raw: unknown): MrFileDiff | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.path !== "string" || !raw.path.trim()) return null;
  if (typeof raw.patch !== "string") return null;
  return {
    path: raw.path,
    oldPath: typeof raw.oldPath === "string" ? raw.oldPath : raw.path,
    status: typeof raw.status === "string" && raw.status ? raw.status : "M",
    plus: typeof raw.plus === "number" && Number.isFinite(raw.plus) ? raw.plus : 0,
    minus: typeof raw.minus === "number" && Number.isFinite(raw.minus) ? raw.minus : 0,
    patch: raw.patch,
    ...(typeof raw.isLfsPointer === "boolean" ? { isLfsPointer: raw.isLfsPointer } : {}),
    ...(raw.lfs === "expanded" ? { lfs: "expanded" as const } : {}),
  };
}

export function buildMrLoadResponsePayload(
  result: LoadMrSnapshotResult,
  store: MrStore,
  env: NodeJS.ProcessEnv,
  config?: Config | null,
) {
  const fingerprints: Record<string, string> = {};
  for (const file of result.snapshot.files) {
    fingerprints[file.path] = computeFileFingerprint(result.snapshot.canonicalUrl, file);
  }
  const mrState = store.getMrStateSnapshot(result.snapshot.canonicalUrl);
  const markdownMeta: MrReviewMarkdownMeta = {
    canonicalUrl: result.snapshot.canonicalUrl,
    platform: result.snapshot.platform,
    host: result.snapshot.host,
    projectPath: result.snapshot.projectPath,
    iid: result.snapshot.iid,
    title: result.snapshot.title,
    webUrl: result.snapshot.webUrl,
    baseSha: result.snapshot.base.sha,
    headSha: result.snapshot.head.sha,
  };
  const mdPath = getMrReviewMarkdownPath(markdownMeta, { env });
  const prunedCount = result.refreshStats?.prunedCommentsCount ?? 0;
  const markdownPath =
    mrState.comments.length > 0 || prunedCount > 0 || fs.existsSync(mdPath)
      ? syncMrReviewMarkdown(markdownMeta, mrState.comments, { env })
      : mdPath;
  const effectiveConfig: Config = config ?? {
    schema_version: CONFIG_SCHEMA_VERSION,
    cli: {},
  };
  const currentReviewConfigSnapshot = buildCurrentMrReviewConfigSnapshot(
    effectiveConfig,
    env,
  );
  const lastReviewConfigSnapshot = store.getMrReviewConfigSnapshot(
    result.snapshot.canonicalUrl,
  );
  const reviewDrift = lastReviewConfigSnapshot
    ? computeMrReviewDrift(lastReviewConfigSnapshot, currentReviewConfigSnapshot)
    : null;
  const plan = effectiveConfig.mr?.funnel?.planner_enabled && !reviewDrift?.willRerunL1
    ? store.getLatestReviewPlan(result.snapshot.canonicalUrl) : undefined;
  const sameRevision = plan?.revision?.headSha === result.snapshot.head.sha &&
    plan?.revision?.baseSha === result.snapshot.base.sha;
  return {
    ...(sameRevision && plan ? { reviewPlan: { inputHash: plan.inputHash, tasks: plan.tasks } } : {}),
    snapshot: result.snapshot,
    fingerprints,
    markdownPath,
    state: {
      readFiles: mrState.readFiles,
      engineReviews: mrState.engineReviews,
      syntheses: mrState.syntheses,
      comments: mrState.comments,
      fileTriages: mrState.fileTriages,
    },
    refreshSummary: result.refreshStats,
    repoFound: Boolean(result.repoDir),
    lastReviewConfigSnapshot,
    currentReviewConfigSnapshot,
    reviewDrift,
  };
}
