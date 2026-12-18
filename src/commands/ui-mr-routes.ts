import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CONFIG_SCHEMA_VERSION,
  defaultMrConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  normalizeAllowedGitHost,
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
  type ApiProviderConfig,
  type Config,
  type MrConfig,
} from "../lib/config.js";
import { MrAuthRequiredError, resolveHostAuth } from "../lib/mr/auth.js";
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
} from "../lib/mr/engines.js";
import {
  expandMrLfs,
  fetchFileBlob,
  getCachedMrSnapshot,
  invalidateMrCacheForHost,
  invalidateMrSnapshotCache,
  loadMrSnapshot,
  type LoadMrSnapshotResult,
  type MrLoadFilesChunkInfo,
  type MrLoadMetaInfo,
  type MrLoadProgressInfo,
} from "../lib/mr/export.js";
import { computeFileFingerprint } from "../lib/mr/fingerprint.js";
import {
  findLocalRepo,
  inspectLocalRepoAlignment,
  pullRebaseLocalBranch,
} from "../lib/mr/git-diff.js";
import { resolveCodeRabbitBinary } from "../lib/plugins/coderabbit.js";
import {
  getMrReviewMarkdownPath,
  syncMrReviewMarkdown,
  type MrReviewMarkdownMeta,
} from "../lib/mr/markdown.js";
import { reviewMr, reviewMrFile, type ReviewStreamEvent } from "../lib/mr/reviewer.js";
import {
  clearHostAuth,
  deleteEngineApiKey,
  listHostAuthSummaries,
  loadMrSecrets,
  maskSecret,
  setEngineApiKey,
  setHostCookies,
  setHostToken,
} from "../lib/mr/secrets.js";
import {
  openMrStore,
  resolveMrStoreDbPath,
  type MrHistoryEntry,
  type MrStore,
} from "../lib/mr/store.js";
import type {
  BrowserCookieEntry,
  HostAuthSessionSummary,
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCommentSide,
  MrFileDiff,
  MrLocalCliPreset,
  MrPlatform,
  MrReviewEngineKind,
  ReviewRisk,
} from "../lib/mr/types.js";
import { parseMrUrl, type ParsedMrUrl } from "../lib/mr/url.js";
import { redactProxyCredentials } from "../lib/proxy.js";
import {
  HttpError,
  isRecord,
  loadSavedConfigOptional,
  readOptionalJsonBody,
  sendJson,
} from "./ui-prefs.js";

const MAX_COOKIES_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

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
  config: MrConfig;
  engines: ResolvedEngineSummary[];
  presets: Record<MrApiEnginePreset, ApiEnginePresetMeta>;
  localCliPresets: Record<MrLocalCliPreset, LocalCliPresetMeta>;
  authSessions: HostAuthSessionSummary[];
  history: MrHistoryEntry[];
  cloudAllowedHosts: string[];
  thirdPartyDisclaimerAcceptedAt: string | null;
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

function assertMethod(method: string, expected: string): void {
  if (method !== expected) {
    throw new HttpError(405, "Method not allowed");
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, `${field} must be a positive integer`);
  }
  return value;
}

function optionalCommentSide(value: unknown): MrCommentSide | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value !== "old" && value !== "new" && value !== "file") {
    throw new HttpError(400, "side must be old, new, or file");
  }
  return value;
}

function optionalCommentRisk(value: unknown): ReviewRisk | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    value !== "none" &&
    value !== "unknown" &&
    value !== "low" &&
    value !== "medium" &&
    value !== "high"
  ) {
    throw new HttpError(400, "risk must be one of none, unknown, low, medium, high");
  }
  return value;
}

function resolveMarkdownMeta(parsed: ParsedMrUrl, store: MrStore): MrReviewMarkdownMeta {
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

function safeParseMrUrl(rawUrl: string): ReturnType<typeof parseMrUrl> {
  try {
    return parseMrUrl(rawUrl);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}

function sendAuthRequired(
  res: ServerResponse,
  error: MrAuthRequiredError,
  fallbackCanonicalUrl?: string,
): void {
  sendJson(res, 401, {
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

async function buildMrConfigPayload(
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

  return {
    config: mrConfig,
    engines,
    presets: API_ENGINE_PRESETS,
    localCliPresets: resolveLocalCliPresets(env),
    authSessions: listHostAuthSummaries({ env }),
    history: await listHistoryOptional(env),
    cloudAllowedHosts: getUnifiedCloudAllowedHosts(effectiveConfig),
    thirdPartyDisclaimerAcceptedAt:
      getGlobalThirdPartyDisclaimerAcceptedAt(effectiveConfig) ?? null,
  };
}

function parseFallbackFile(raw: unknown): MrFileDiff | null {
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

function buildMrLoadResponsePayload(
  result: LoadMrSnapshotResult,
  store: MrStore,
  env: NodeJS.ProcessEnv,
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
  return {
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
  };
}

/** Creates the HTTP route handler for all `/api/mr/*` endpoints. */
export function createMrRouteHandler(options: CreateMrRouteHandlerOptions) {
  const { cwd, env, activeAbortControllers, isClosing } = options;
  let roundRobinCounter = 0;

  return async function handleMrApiRoute(
    pathname: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (!pathname.startsWith("/api/mr")) {
      return false;
    }

    if (pathname === "/api/mr/config") {
      if (method === "GET") {
        sendJson(res, 200, await buildMrConfigPayload(cwd, env));
        return true;
      }

      assertMethod(method, "PUT");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }

      if (body.mr !== undefined && !isRecord(body.mr)) {
        throw new HttpError(400, "Invalid request body: expected mr object");
      }
      if (body.engineApiKeys !== undefined && !isRecord(body.engineApiKeys)) {
        throw new HttpError(400, "Invalid request body: expected engineApiKeys object");
      }
      if (body.mr === undefined && body.engineApiKeys === undefined) {
        throw new HttpError(400, "Invalid request body: expected mr or engineApiKeys");
      }

      const keyMutations: Array<{ id: string; value: string | null }> = [];
      if (isRecord(body.engineApiKeys)) {
        for (const [rawId, rawVal] of Object.entries(body.engineApiKeys)) {
          const id = rawId.trim();
          if (!id || id === "__proto__" || id === "constructor" || id === "prototype") {
            throw new HttpError(400, `Invalid engineApiKeys id "${rawId}"`);
          }
          if (rawVal === null) {
            keyMutations.push({ id, value: null });
          } else if (typeof rawVal === "string") {
            const trimmed = rawVal.trim();
            keyMutations.push({ id, value: trimmed ? trimmed : null });
          } else {
            throw new HttpError(
              400,
              `Invalid API key value for engine "${id}": expected string or null`,
            );
          }
        }
      }

      const savedConfig = loadSavedConfigOptional(cwd, env);
      let normalizedMr: MrConfig | undefined;
      if (isRecord(body.mr)) {
        const baseMr = savedConfig?.mr ?? defaultMrConfig();
        const mergedViewPrefs = isRecord(body.mr.view_prefs)
          ? { ...(baseMr.view_prefs ?? {}), ...body.mr.view_prefs }
          : body.mr.view_prefs === undefined
            ? baseMr.view_prefs
            : body.mr.view_prefs;
        try {
          normalizedMr = normalizeMrConfig({
            ...baseMr,
            ...body.mr,
            ...(mergedViewPrefs !== undefined ? { view_prefs: mergedViewPrefs } : {}),
          });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      }

      if (normalizedMr) {
        const nextConfig: Config = savedConfig
          ? { ...savedConfig, mr: normalizedMr }
          : { ...normalizeConfig({}), mr: normalizedMr };
        try {
          saveConfig(cwd, nextConfig, { env });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      }

      for (const mutation of keyMutations) {
        try {
          if (mutation.value === null) {
            deleteEngineApiKey(mutation.id, { env });
          } else {
            setEngineApiKey(mutation.id, mutation.value, { env });
          }
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      }

      sendJson(res, 200, await buildMrConfigPayload(cwd, env));
      return true;
    }

    if (pathname === "/api/mr/cloud-whitelist") {
      assertMethod(method, "PUT");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      if (body.acceptDisclaimer !== undefined && typeof body.acceptDisclaimer !== "boolean") {
        throw new HttpError(400, "acceptDisclaimer must be a boolean");
      }
      if (body.removeHost !== undefined && typeof body.removeHost !== "string") {
        throw new HttpError(400, "removeHost must be a string");
      }
      if (body.addHost !== undefined && !isRecord(body.addHost)) {
        throw new HttpError(400, "addHost must be an object");
      }

      const savedConfig = loadSavedConfigOptional(cwd, env);
      const baseConfig = savedConfig ?? normalizeConfig({});
      let disclaimerAcceptedAt = getGlobalThirdPartyDisclaimerAcceptedAt(baseConfig);
      if (body.acceptDisclaimer === true && !disclaimerAcceptedAt) {
        disclaimerAcceptedAt = new Date().toISOString();
      }
      if (body.acceptDisclaimer === false && body.addHost !== undefined) {
        throw new HttpError(
          400,
          "Disclaimer must be accepted before adding allowed hosts",
        );
      }
      if (body.addHost !== undefined && !disclaimerAcceptedAt) {
        throw new HttpError(
          400,
          "Disclaimer must be accepted before adding allowed hosts",
        );
      }

      let nextHosts = getUnifiedCloudAllowedHosts(baseConfig);

      if (isRecord(body.addHost)) {
        if (body.addHost.confirmRiskAccepted !== true) {
          throw new HttpError(
            400,
            "confirmRiskAccepted must be true before adding a Git host to the cloud whitelist",
          );
        }
        let normalizedHost: string;
        let normalizedConfirm: string;
        try {
          normalizedHost = normalizeAllowedGitHost(body.addHost.host);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        try {
          normalizedConfirm = normalizeAllowedGitHost(body.addHost.confirmHostMatch);
        } catch (error) {
          throw new HttpError(
            400,
            `Host confirmation mismatch: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (normalizedConfirm !== normalizedHost) {
          throw new HttpError(
            400,
            `Host confirmation mismatch: expected "${normalizedHost}"`,
          );
        }
        if (!nextHosts.includes(normalizedHost)) {
          nextHosts.push(normalizedHost);
        }
      }

      if (typeof body.removeHost === "string") {
        const rawRemove = body.removeHost.trim().toLowerCase();
        if (!rawRemove) {
          throw new HttpError(400, "removeHost must not be empty");
        }
        let normalizedRemove = rawRemove;
        try {
          normalizedRemove = normalizeAllowedGitHost(rawRemove);
        } catch {
          // Allow removing a raw host string even if it was hand-edited
        }
        nextHosts = nextHosts.filter(
          (h) => h.toLowerCase() !== normalizedRemove && h.toLowerCase() !== rawRemove,
        );
      }

      const nextProviders: Record<string, ApiProviderConfig> = {};
      for (const [pid, prov] of Object.entries(baseConfig.providers ?? {})) {
        if (!prov) continue;
        nextProviders[pid] = {
          ...prov,
          ...(disclaimerAcceptedAt && !prov.disclaimer_accepted_at
            ? { disclaimer_accepted_at: disclaimerAcceptedAt }
            : {}),
          allowed_hosts: [...nextHosts],
        };
      }

      const nextConfig: Config = {
        ...baseConfig,
        ...(disclaimerAcceptedAt
          ? { third_party_disclaimer_accepted_at: disclaimerAcceptedAt }
          : {}),
        cloud_allowed_hosts: [...nextHosts],
        ...(baseConfig.plugins?.coderabbit
          ? {
              plugins: {
                ...baseConfig.plugins,
                coderabbit: {
                  ...baseConfig.plugins.coderabbit,
                  ...(disclaimerAcceptedAt && !baseConfig.plugins.coderabbit.disclaimer_accepted_at
                    ? { disclaimer_accepted_at: disclaimerAcceptedAt }
                    : {}),
                  allowed_hosts: [...nextHosts],
                },
              },
            }
          : {}),
        ...(Object.keys(nextProviders).length > 0 ? { providers: nextProviders } : {}),
      };

      try {
        saveConfig(cwd, nextConfig, { env });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }

      const payload = await buildMrConfigPayload(cwd, env);
      sendJson(res, 200, { ok: true, ...payload });
      return true;
    }

    if (pathname === "/api/mr/auth") {
      assertMethod(method, "GET");
      sendJson(res, 200, { sessions: listHostAuthSummaries({ env }) });
      return true;
    }

    if (pathname === "/api/mr/auth/cookies") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req, MAX_COOKIES_BODY_BYTES);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const host = requireNonEmptyString(body.host, "host");
      if (!Array.isArray(body.cookies)) {
        throw new HttpError(400, "cookies must be an array");
      }
      let platform: MrPlatform | undefined;
      if (body.platform !== undefined && body.platform !== null && body.platform !== "") {
        if (body.platform !== "gitlab" && body.platform !== "github") {
          throw new HttpError(400, "platform must be gitlab or github");
        }
        platform = body.platform;
      }
      try {
        setHostCookies(host, body.cookies as BrowserCookieEntry[], { platform, env });
        invalidateMrCacheForHost(host);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      sendJson(res, 200, { ok: true, sessions: listHostAuthSummaries({ env }) });
      return true;
    }

    if (pathname === "/api/mr/auth/token") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const host = requireNonEmptyString(body.host, "host");
      const tokenValue = requireNonEmptyString(body.token, "token");
      try {
        setHostToken(host, tokenValue, { env });
        invalidateMrCacheForHost(host);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      sendJson(res, 200, { ok: true, sessions: listHostAuthSummaries({ env }) });
      return true;
    }

    if (pathname.startsWith("/api/mr/auth/")) {
      const rawHost = pathname.slice("/api/mr/auth/".length);
      if (!rawHost || rawHost.includes("/")) {
        throw new HttpError(404, "Not found");
      }
      assertMethod(method, "DELETE");
      let host: string;
      try {
        host = decodeURIComponent(rawHost).trim();
      } catch {
        throw new HttpError(400, "Invalid host encoding");
      }
      if (!host || host.includes("/")) {
        throw new HttpError(400, "Invalid host");
      }
      try {
        clearHostAuth(host, { env });
        invalidateMrCacheForHost(host);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      sendJson(res, 200, { ok: true, sessions: listHostAuthSummaries({ env }) });
      return true;
    }

    if (pathname === "/api/mr/local-sync") {
      assertMethod(method, "POST");
      if (isClosing?.()) {
        throw new HttpError(503, "Server is shutting down");
      }
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const rawUrl = requireNonEmptyString(body.canonicalUrl ?? body.url, "canonicalUrl");
      if (body.action !== "pull_rebase") {
        throw new HttpError(400, 'action must be "pull_rebase"');
      }
      const parsed = safeParseMrUrl(rawUrl);
      const cached = getCachedMrSnapshot(parsed.canonicalUrl);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const sourceBranch =
        cached?.snapshot.head.ref?.trim() ||
        (typeof body.sourceBranch === "string" && body.sourceBranch.trim()
          ? body.sourceBranch.trim()
          : "");
      const remoteHeadSha =
        cached?.snapshot.head.sha?.trim() ||
        (typeof body.remoteHeadSha === "string" && body.remoteHeadSha.trim()
          ? body.remoteHeadSha.trim()
          : undefined);
      const repoDir =
        cached?.repoDir ??
        findLocalRepo(
          parsed.host,
          parsed.projectPath,
          savedConfig?.mr?.workspace_dirs ?? [],
          cwd,
          {
            env,
            sourceBranch: sourceBranch || undefined,
            headSha: remoteHeadSha,
          },
        );
      if (!repoDir) {
        throw new HttpError(400, `Local repository not found for MR "${parsed.canonicalUrl}"`);
      }
      if (!sourceBranch) {
        throw new HttpError(400, "MR source branch is unknown; reload the MR before syncing");
      }

      const alignment = inspectLocalRepoAlignment({
        repoDir,
        sourceBranch,
        remoteHeadSha,
        env,
      });
      if (alignment.state === "not_found") {
        throw new HttpError(400, `Local repository not found at "${repoDir}"`);
      }
      if (alignment.currentBranch !== sourceBranch) {
        throw new HttpError(
          400,
          `Local repository is on "${alignment.currentBranch ?? "detached HEAD"}", expected "${sourceBranch}"`,
        );
      }
      if (alignment.dirty) {
        sendJson(res, 409, {
          ok: false,
          dirty: true,
          error:
            "Local repository has uncommitted changes; commit or stash them before running git pull --rebase",
        });
        return true;
      }

      const auth =
        cached?.auth ??
        resolveHostAuth(parsed.host, parsed.platform, { env, skipCli: true });
      const pullResult = await pullRebaseLocalBranch({
        repoDir,
        sourceBranch,
        platform: parsed.platform,
        auth,
        env,
        timeoutMs: 60_000,
      });

      if (!pullResult.ok) {
        sendJson(res, 409, {
          ok: false,
          conflicted: pullResult.conflicted !== false,
          error: pullResult.error ?? "git pull --rebase failed",
        });
        return true;
      }

      invalidateMrSnapshotCache(parsed.canonicalUrl);
      const localRepoStatus = inspectLocalRepoAlignment({
        repoDir,
        sourceBranch,
        remoteHeadSha,
        env,
      });
      sendJson(res, 200, {
        ok: true,
        localRepoStatus,
        ...(pullResult.output ? { output: pullResult.output } : {}),
      });
      return true;
    }

    if (pathname === "/api/mr/load") {
      assertMethod(method, "POST");
      if (isClosing?.()) {
        throw new HttpError(503, "Server is shutting down");
      }
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      if (isClosing?.()) {
        throw new HttpError(503, "Server is shutting down");
      }
      const rawUrl = requireNonEmptyString(body.url, "url");
      if (body.refresh !== undefined && typeof body.refresh !== "boolean") {
        throw new HttpError(400, "refresh must be a boolean");
      }
      const parsed = safeParseMrUrl(rawUrl);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const wantsNdjson =
        typeof req.headers.accept === "string" &&
        req.headers.accept.toLowerCase().includes("application/x-ndjson");
      const store = await openMrStore({ env });

      if (!wantsNdjson) {
        try {
          const result = await loadMrSnapshot(rawUrl, {
            refresh: body.refresh === true,
            workspaceDirs: savedConfig?.mr?.workspace_dirs ?? [],
            cwd,
            env,
            store,
            config: savedConfig ?? undefined,
            fetchImpl: options.fetchImpl,
            cliRunnerOverride: options.cliRunnerOverride,
            reviewFetchOverride: options.reviewFetchOverride,
          });
          sendJson(res, 200, buildMrLoadResponsePayload(result, store, env));
          return true;
        } catch (error) {
          if (error instanceof MrAuthRequiredError) {
            sendAuthRequired(res, error, parsed.canonicalUrl);
            return true;
          }
          const message = redactProxyCredentials(
            error instanceof Error ? error.message : String(error),
          );
          throw new HttpError(502, message);
        } finally {
          store.close();
        }
      }

      const controller = new AbortController();
      activeAbortControllers.add(controller);
      let pingTimer: ReturnType<typeof setInterval> | undefined;

      const abortLoad = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
        if (!res.writableEnded && !res.writableFinished) {
          controller.abort(new Error("Client disconnected"));
        }
      };

      const onResClose = () => {
        if (!res.writableFinished) {
          abortLoad();
        }
      };
      const onReqAborted = () => {
        abortLoad();
      };
      const onSocketClose = () => {
        if (!res.writableEnded) {
          abortLoad();
        }
      };

      res.on("close", onResClose);
      req.on("aborted", onReqAborted);
      req.socket?.on("close", onSocketClose);

      if (res.destroyed || req.socket?.destroyed) {
        abortLoad();
      }

      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      req.setTimeout?.(0);
      res.setTimeout?.(0);
      res.flushHeaders?.();

      const writeNdjson = (payload: Record<string, unknown>) => {
        if (res.writableEnded || res.destroyed || controller.signal.aborted) {
          return;
        }
        res.write(`${JSON.stringify(payload)}\n`);
      };

      writeNdjson({ type: "ping" });
      const pingIntervalMs = options.loadPingIntervalMs ?? options.reviewPingIntervalMs ?? 15_000;
      if (pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          writeNdjson({ type: "ping" });
        }, pingIntervalMs);
        pingTimer.unref?.();
      }

      try {
        const result = await loadMrSnapshot(rawUrl, {
          refresh: body.refresh === true,
          workspaceDirs: savedConfig?.mr?.workspace_dirs ?? [],
          cwd,
          env,
          store,
          config: savedConfig ?? undefined,
          fetchImpl: options.fetchImpl,
          cliRunnerOverride: options.cliRunnerOverride,
          reviewFetchOverride: options.reviewFetchOverride,
          signal: controller.signal,
          onProgress: (info: MrLoadProgressInfo) => {
            writeNdjson({ type: "progress", ...info });
          },
          onMeta: (meta: MrLoadMetaInfo) => {
            const readFiles = store.getReadFiles(meta.canonicalUrl);
            const comments = store.listMrComments(meta.canonicalUrl);
            const markdownMeta: MrReviewMarkdownMeta = {
              canonicalUrl: meta.canonicalUrl,
              platform: meta.platform,
              host: meta.host,
              projectPath: meta.projectPath,
              iid: meta.iid,
              title: meta.title,
              webUrl: meta.webUrl,
              baseSha: meta.base.sha,
              headSha: meta.head.sha,
            };
            const mdPath = getMrReviewMarkdownPath(markdownMeta, { env });
            const markdownPath =
              body.refresh === true
                ? mdPath
                : comments.length > 0
                  ? syncMrReviewMarkdown(markdownMeta, comments, { env })
                  : mdPath;
            writeNdjson({
              type: "meta",
              meta,
              markdownPath,
              state: {
                readFiles,
                comments,
              },
            });
          },
          onFilesChunk: (chunk: MrLoadFilesChunkInfo) => {
            writeNdjson({ type: "files_chunk", ...chunk });
          },
        });
        writeNdjson({
          type: "done",
          data: buildMrLoadResponsePayload(result, store, env),
        });
      } catch (error) {
        const isAborted =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (!isAborted) {
          if (error instanceof MrAuthRequiredError) {
            writeNdjson({
              type: "auth_required",
              error: "AUTH_REQUIRED",
              host: error.host,
              platform: error.platform,
              loginUrl: error.loginUrl,
              canonicalUrl: error.canonicalUrl ?? parsed.canonicalUrl ?? "",
              message: redactProxyCredentials(error.message),
            });
          } else {
            const message = redactProxyCredentials(
              error instanceof Error ? error.message : String(error),
            );
            writeNdjson({ type: "error", error: message });
          }
        }
      } finally {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
        activeAbortControllers.delete(controller);
        res.off("close", onResClose);
        req.off("aborted", onReqAborted);
        req.socket?.off("close", onSocketClose);
        store.close();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
      return true;
    }

    if (pathname === "/api/mr/comments") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
      const filePath = requireNonEmptyString(body.path, "path");
      const commentBody = requireNonEmptyString(body.body, "body");
      const id =
        body.id !== undefined && body.id !== null && body.id !== ""
          ? requireNonEmptyString(body.id, "id")
          : undefined;
      const hunkIndex = optionalPositiveInt(body.hunkIndex, "hunkIndex");
      const side = optionalCommentSide(body.side);
      const oldLine = optionalPositiveInt(body.oldLine, "oldLine");
      const newLine = optionalPositiveInt(body.newLine, "newLine");
      if (body.codeSnippet !== undefined && body.codeSnippet !== null && typeof body.codeSnippet !== "string") {
        throw new HttpError(400, "codeSnippet must be a string");
      }
      const codeSnippet = typeof body.codeSnippet === "string" && body.codeSnippet.length > 0
        ? body.codeSnippet
        : undefined;
      const sourceEngine =
        typeof body.sourceEngine === "string" && body.sourceEngine.trim()
          ? body.sourceEngine.trim()
          : undefined;
      const sourceModel =
        typeof body.sourceModel === "string" && body.sourceModel.trim()
          ? body.sourceModel.trim()
          : undefined;
      const risk = optionalCommentRisk(body.risk);
      const headSha =
        typeof body.headSha === "string" && body.headSha.trim()
          ? body.headSha.trim()
          : undefined;
      const fileFingerprint =
        typeof body.fileFingerprint === "string" && body.fileFingerprint.trim()
          ? body.fileFingerprint.trim()
          : undefined;
      const parsed = safeParseMrUrl(canonicalUrl);
      const store = await openMrStore({ env });
      try {
        const comment = store.upsertMrComment({
          id,
          canonicalUrl: parsed.canonicalUrl,
          path: filePath,
          hunkIndex,
          side,
          oldLine,
          newLine,
          codeSnippet,
          body: commentBody,
          sourceEngine,
          sourceModel,
          risk,
          headSha,
          fileFingerprint,
        });
        const comments = store.listMrComments(parsed.canonicalUrl);
        const markdownPath = syncMrReviewMarkdown(
          resolveMarkdownMeta(parsed, store),
          comments,
          { env },
        );
        sendJson(res, 200, { ok: true, comment, comments, markdownPath });
        return true;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      } finally {
        store.close();
      }
    }

    if (pathname === "/api/mr/comments/export") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
      const parsed = safeParseMrUrl(canonicalUrl);
      const store = await openMrStore({ env });
      try {
        const comments = store.listMrComments(parsed.canonicalUrl);
        const markdownPath = syncMrReviewMarkdown(
          resolveMarkdownMeta(parsed, store),
          comments,
          { env },
        );
        sendJson(res, 200, {
          ok: true,
          markdownPath,
          commentCount: comments.length,
        });
        return true;
      } finally {
        store.close();
      }
    }

    if (pathname.startsWith("/api/mr/comments/")) {
      const rawId = pathname.slice("/api/mr/comments/".length);
      if (!rawId || rawId.includes("/")) {
        throw new HttpError(404, "Not found");
      }
      assertMethod(method, "DELETE");
      let commentId: string;
      try {
        commentId = decodeURIComponent(rawId).trim();
      } catch {
        throw new HttpError(400, "Invalid comment id encoding");
      }
      if (!commentId || commentId.includes("/")) {
        throw new HttpError(400, "Invalid comment id");
      }
      const reqUrl = new URL(req.url ?? pathname, "http://127.0.0.1");
      const queryCanonicalUrl = reqUrl.searchParams.get("canonicalUrl");
      const body = queryCanonicalUrl ? null : await readOptionalJsonBody(req);
      const canonicalUrl = requireNonEmptyString(
        queryCanonicalUrl ?? body?.canonicalUrl,
        "canonicalUrl",
      );
      const parsed = safeParseMrUrl(canonicalUrl);
      const store = await openMrStore({ env });
      try {
        store.deleteMrComment(commentId, parsed.canonicalUrl);
        const comments = store.listMrComments(parsed.canonicalUrl);
        const markdownPath = syncMrReviewMarkdown(
          resolveMarkdownMeta(parsed, store),
          comments,
          { env },
        );
        sendJson(res, 200, { ok: true, comments, markdownPath });
        return true;
      } finally {
        store.close();
      }
    }

    if (pathname === "/api/mr/read") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
      const filePath = requireNonEmptyString(body.path, "path");
      if (typeof body.read !== "boolean") {
        throw new HttpError(400, "read must be a boolean");
      }
      if (typeof body.fingerprint !== "string" || (body.read && !body.fingerprint.trim())) {
        throw new HttpError(400, "fingerprint must be a string");
      }
      const parsed = safeParseMrUrl(canonicalUrl);
      const store = await openMrStore({ env });
      try {
        store.setFileRead(parsed.canonicalUrl, filePath, body.fingerprint, body.read);
        const readFiles = store.getReadFiles(parsed.canonicalUrl);
        sendJson(res, 200, { ok: true, readFiles });
        return true;
      } finally {
        store.close();
      }
    }

    if (pathname === "/api/mr/lfs") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
      const baseSha = requireNonEmptyString(body.baseSha, "baseSha");
      const headSha = requireNonEmptyString(body.headSha, "headSha");
      const filePath = requireNonEmptyString(body.path, "path");
      const parsed = safeParseMrUrl(canonicalUrl);

      try {
        const cached = getCachedMrSnapshot(parsed.canonicalUrl);
        const pointerFile = cached?.snapshot.files.find((f) => f.path === filePath);
        const expanded = await expandMrLfs(parsed.canonicalUrl, baseSha, headSha, filePath, {
          env,
          fetchImpl: options.fetchImpl,
        });
        // Keep the stable pointer fingerprint so read flags & LFS review cache survive reload/refresh
        const fingerprint = computeFileFingerprint(parsed.canonicalUrl, pointerFile ?? expanded);
        sendJson(res, 200, { file: expanded, fingerprint });
        return true;
      } catch (error) {
        if (error instanceof MrAuthRequiredError) {
          sendAuthRequired(res, error, parsed.canonicalUrl);
          return true;
        }
        const message = redactProxyCredentials(
          error instanceof Error ? error.message : String(error),
        );
        if (message.includes("not cached or has expired") || message.includes("not found in MR")) {
          throw new HttpError(404, message);
        }
        if (message.includes("do not match")) {
          throw new HttpError(400, message);
        }
        throw new HttpError(502, message);
      }
    }

    if (pathname === "/api/mr/review") {
      assertMethod(method, "POST");
      if (isClosing?.()) {
        throw new HttpError(503, "Server is shutting down");
      }
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      if (isClosing?.()) {
        throw new HttpError(503, "Server is shutting down");
      }

      const rawUrl = requireNonEmptyString(body.canonicalUrl ?? body.url, "url");
      const hasPath = typeof body.path === "string" && body.path.trim().length > 0;
      let scope: "mr" | "file";
      if (body.scope !== undefined && body.scope !== null && body.scope !== "") {
        if (body.scope !== "mr" && body.scope !== "file") {
          throw new HttpError(400, "scope must be mr or file");
        }
        scope = body.scope;
      } else {
        scope = hasPath ? "file" : "mr";
      }

      if (body.isLfs !== undefined && typeof body.isLfs !== "boolean") {
        throw new HttpError(400, "isLfs must be a boolean");
      }
      if (body.force !== undefined && typeof body.force !== "boolean") {
        throw new HttpError(400, "force must be a boolean");
      }
      if (body.forceSynthesis !== undefined && typeof body.forceSynthesis !== "boolean") {
        throw new HttpError(400, "forceSynthesis must be a boolean");
      }
      if (body.skipTrivialMoves !== undefined && typeof body.skipTrivialMoves !== "boolean") {
        throw new HttpError(400, "skipTrivialMoves must be a boolean");
      }

      const rawEngineIds = body.engineIds ?? body.engines;
      let engineIds: string[] | undefined;
      if (rawEngineIds !== undefined) {
        if (
          !Array.isArray(rawEngineIds) ||
          rawEngineIds.some((id) => typeof id !== "string" || !id.trim())
        ) {
          throw new HttpError(400, "engines must be an array of non-empty strings");
        }
        engineIds = rawEngineIds.map((id) => id.trim());
      }

      let targetPaths: string[] | undefined;
      if (body.paths !== undefined) {
        if (
          !Array.isArray(body.paths) ||
          body.paths.some((p) => typeof p !== "string" || !p.trim())
        ) {
          throw new HttpError(400, "paths must be an array of non-empty strings");
        }
        targetPaths = body.paths.map((p) => p.trim());
      }

      const priorityPath =
        typeof body.priorityPath === "string" && body.priorityPath.trim()
          ? body.priorityPath.trim()
          : undefined;

      const parsed = safeParseMrUrl(rawUrl);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const effectiveConfig: Config = savedConfig ?? {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
      };
      const cached = getCachedMrSnapshot(parsed.canonicalUrl);
      const store: MrStore = await openMrStore({ env });

      let targetFile: MrFileDiff | undefined;
      let mrFiles: MrFileDiff[] = [];
      let mrTitle = "";
      let baseSha =
        typeof body.baseSha === "string" && body.baseSha.trim() ? body.baseSha.trim() : "";
      let headSha =
        typeof body.headSha === "string" && body.headSha.trim() ? body.headSha.trim() : "";
      let pointerFingerprint = "";
      let repoDir: string | null = null;
      let snapshotMeta = {
        canonicalUrl: parsed.canonicalUrl,
        platform: parsed.platform,
        host: parsed.host,
        projectPath: parsed.projectPath,
      };

      try {
        if (scope === "mr") {
          const shaMatchesCache =
            cached &&
            (!baseSha || cached.snapshot.base.sha === baseSha) &&
            (!headSha || cached.snapshot.head.sha === headSha);
          if (shaMatchesCache && cached) {
            mrFiles = cached.snapshot.files;
            mrTitle = cached.snapshot.title;
            baseSha = cached.snapshot.base.sha;
            headSha = cached.snapshot.head.sha;
            repoDir = cached.repoDir;
            snapshotMeta = {
              canonicalUrl: cached.snapshot.canonicalUrl,
              platform: cached.snapshot.platform,
              host: cached.snapshot.host,
              projectPath: cached.snapshot.projectPath,
            };
          } else {
            const index = store.getFileIndex(parsed.canonicalUrl);
            const history = store.getHistory(parsed.canonicalUrl);
            const shaMatchesIndex =
              index &&
              (!baseSha || index.baseSha === baseSha) &&
              (!headSha || index.headSha === headSha);
            if (shaMatchesIndex && index) {
              mrFiles = index.files;
              baseSha = index.baseSha;
              headSha = index.headSha;
              mrTitle = history?.title ?? "";
              if (history) {
                snapshotMeta = {
                  canonicalUrl: history.canonicalUrl,
                  platform: history.platform,
                  host: history.host,
                  projectPath: history.projectPath,
                };
              }
            } else if (Array.isArray(body.files) && baseSha && headSha) {
              mrFiles = body.files
                .map((f) => parseFallbackFile(f))
                .filter((f): f is MrFileDiff => Boolean(f));
            }
          }

          if (mrFiles.length === 0 && !cached && !store.getFileIndex(parsed.canonicalUrl)) {
            throw new HttpError(404, `MR "${parsed.canonicalUrl}" has not been loaded yet`);
          }
          if (!baseSha) baseSha = cached?.snapshot.base.sha ?? "";
          if (!headSha) headSha = cached?.snapshot.head.sha ?? "";
        } else {
          const filePath = requireNonEmptyString(body.path, "path");
          if (!baseSha) baseSha = requireNonEmptyString(body.baseSha, "baseSha");
          if (!headSha) headSha = requireNonEmptyString(body.headSha, "headSha");

          if (cached && cached.snapshot.base.sha === baseSha && cached.snapshot.head.sha === headSha) {
            targetFile = cached.snapshot.files.find((f) => f.path === filePath);
            repoDir = cached.repoDir;
            snapshotMeta = {
              canonicalUrl: cached.snapshot.canonicalUrl,
              platform: cached.snapshot.platform,
              host: cached.snapshot.host,
              projectPath: cached.snapshot.projectPath,
            };
          }

          if (!targetFile) {
            const index = store.getFileIndex(parsed.canonicalUrl);
            if (index && index.baseSha === baseSha && index.headSha === headSha) {
              targetFile = index.files.find((f) => f.path === filePath);
            }
            const history = store.getHistory(parsed.canonicalUrl);
            if (history) {
              snapshotMeta = {
                canonicalUrl: history.canonicalUrl,
                platform: history.platform,
                host: history.host,
                projectPath: history.projectPath,
              };
            }
          }

          if (!targetFile) {
            const fallback = parseFallbackFile(body.file);
            if (fallback && fallback.path === filePath) {
              targetFile = fallback;
            }
          }

          if (!targetFile) {
            throw new HttpError(404, `File "${filePath}" not found in MR "${parsed.canonicalUrl}"`);
          }

          pointerFingerprint = computeFileFingerprint(parsed.canonicalUrl, targetFile);

          if (body.isLfs === true && targetFile.lfs !== "expanded") {
            const fallback = parseFallbackFile(body.file);
            if (fallback && fallback.path === filePath && fallback.lfs === "expanded") {
              targetFile = fallback;
            } else if (cached) {
              try {
                targetFile = await expandMrLfs(parsed.canonicalUrl, baseSha, headSha, filePath, {
                  snapshot: cached.snapshot,
                  repoDir: cached.repoDir,
                  auth: cached.auth,
                  env,
                  fetchImpl: options.fetchImpl,
                });
              } catch (error) {
                if (error instanceof MrAuthRequiredError) {
                  sendAuthRequired(res, error, parsed.canonicalUrl);
                  return true;
                }
                throw new HttpError(
                  502,
                  redactProxyCredentials(error instanceof Error ? error.message : String(error)),
                );
              }
            }
          }
        }

        if (!repoDir) {
          const sourceBranchHint =
            cached?.snapshot.head.ref?.trim() ||
            (typeof body.sourceBranch === "string" && body.sourceBranch.trim()
              ? body.sourceBranch.trim()
              : undefined);
          repoDir = findLocalRepo(
            snapshotMeta.host,
            snapshotMeta.projectPath,
            effectiveConfig.mr?.workspace_dirs ?? [],
            cwd,
            {
              env,
              sourceBranch: sourceBranchHint,
              headSha: headSha || undefined,
            },
          );
        }
      } catch (error) {
        store.close();
        throw error;
      }

      if (scope === "file" && targetFile) {
        const effectiveIsLfs = Boolean(
          targetFile.isLfsPointer || targetFile.lfs === "expanded" || body.isLfs === true,
        );
        const fingerprint = effectiveIsLfs
          ? pointerFingerprint
          : computeFileFingerprint(parsed.canonicalUrl, targetFile);

        if (body.forceSynthesis === true && body.force !== true) {
          store.deleteSyntheses({
            canonicalUrl: parsed.canonicalUrl,
            path: targetFile.path,
            fingerprint,
            isLfs: effectiveIsLfs,
          });
        }
      }

      const controller = new AbortController();
      activeAbortControllers.add(controller);
      let pingTimer: ReturnType<typeof setInterval> | undefined;

      const abortReview = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
        if (!res.writableEnded && !res.writableFinished) {
          controller.abort(new Error("Client disconnected"));
        }
      };

      const onResClose = () => {
        if (!res.writableFinished) {
          abortReview();
        }
      };
      const onReqAborted = () => {
        abortReview();
      };
      const onSocketClose = () => {
        if (!res.writableEnded) {
          abortReview();
        }
      };

      res.on("close", onResClose);
      req.on("aborted", onReqAborted);
      req.socket?.on("close", onSocketClose);

      if (res.destroyed || req.socket?.destroyed) {
        abortReview();
      }

      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      req.setTimeout?.(0);
      res.setTimeout?.(0);
      res.flushHeaders?.();

      const writeNdjson = (
        payload: ReviewStreamEvent | { type: "error"; error: string } | { type: "ping" },
      ) => {
        if (res.writableEnded || res.destroyed || controller.signal.aborted) {
          return;
        }
        res.write(`${JSON.stringify(payload)}\n`);
      };

      writeNdjson({ type: "ping" });
      const pingIntervalMs = options.reviewPingIntervalMs ?? 15_000;
      if (pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          writeNdjson({ type: "ping" });
        }, pingIntervalMs);
        pingTimer.unref?.();
      }

      const roundRobinOffset = roundRobinCounter;
      roundRobinCounter = (roundRobinCounter + 1) % Number.MAX_SAFE_INTEGER;

      try {
        if (scope === "mr") {
          await reviewMr({
            canonicalUrl: parsed.canonicalUrl,
            baseSha,
            headSha,
            title: mrTitle,
            files: mrFiles,
            targetPaths,
            priorityPath,
            skipTrivialMoves: body.skipTrivialMoves !== false,
            config: effectiveConfig,
            secrets: { env },
            store,
            repoDir: repoDir ?? undefined,
            auth: cached?.auth,
            sourceBranch: cached?.snapshot.head.ref,
            targetBranch: cached?.snapshot.base.ref,
            fetchRemoteBlob: async (sha, sidePath) =>
              await fetchFileBlob(snapshotMeta, sha, sidePath, {
                repoDir,
                auth: cached?.auth,
                env,
                fetchImpl: options.fetchImpl,
              }),
            engineIds,
            forceRefresh: body.force === true,
            forceSynthesis: body.forceSynthesis === true,
            roundRobinOffset,
            signal: controller.signal,
            cliRunnerOverride: options.cliRunnerOverride,
            fetchOverride: options.reviewFetchOverride,
            env,
            onEvent: (event) => {
              writeNdjson(event);
            },
          });
        } else {
          const fileForReview = targetFile!;
          const effectiveIsLfs = Boolean(
            fileForReview.isLfsPointer || fileForReview.lfs === "expanded" || body.isLfs === true,
          );
          const fingerprint = effectiveIsLfs
            ? pointerFingerprint
            : computeFileFingerprint(parsed.canonicalUrl, fileForReview);
          await reviewMrFile({
            canonicalUrl: parsed.canonicalUrl,
            baseSha,
            headSha,
            file: fileForReview,
            fingerprint,
            config: effectiveConfig,
            secrets: { env },
            store,
            repoDir: repoDir ?? undefined,
            auth: cached?.auth,
            sourceBranch: cached?.snapshot.head.ref,
            targetBranch: cached?.snapshot.base.ref,
            fetchRemoteBlob: async (sha, sidePath) =>
              await fetchFileBlob(snapshotMeta, sha, sidePath, {
                repoDir,
                auth: cached?.auth,
                env,
                fetchImpl: options.fetchImpl,
              }),
            engineIds,
            forceRefresh: body.force === true,
            roundRobinOffset,
            signal: controller.signal,
            cliRunnerOverride: options.cliRunnerOverride,
            fetchOverride: options.reviewFetchOverride,
            env,
            onEvent: (event) => {
              writeNdjson(event);
            },
          });
        }
      } catch (error) {
        const isAborted =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (!isAborted) {
          const message = redactProxyCredentials(
            error instanceof Error ? error.message : String(error),
          );
          writeNdjson({ type: "error", error: message });
        }
      } finally {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
        activeAbortControllers.delete(controller);
        res.off("close", onResClose);
        req.off("aborted", onReqAborted);
        req.socket?.off("close", onSocketClose);
        store.close();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
      return true;
    }

    return false;
  };
}
