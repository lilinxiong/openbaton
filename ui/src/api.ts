import type {
  AboutInfo,
  ApiProviderStatus,
  BatonConfig,
  BrowserCookieEntry,
  CancelProbeResponse,
  ClearNativeHostCookiesResult,
  DeleteMrCommentResponse,
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  ExportMrCommentsResponse,
  FetchProviderBalanceRequest,
  FetchProviderModelsRequest,
  FetchProviderModelsResponse,
  HostAuthSessionSummary,
  MrAuthRequiredErrorPayload,
  MrConfig,
  MrConfigResponse,
  MrFileDiff,
  MrLfsResponse,
  MrLoadResponse,
  MrLoadStreamEvent,
  MrLocalSyncRequest,
  MrLocalSyncResponse,
  MrPlatform,
  MrReadResponse,
  OpenNativeHostLoginResult,
  PickDirectoryRequest,
  PickDirectoryResponse,
  PluginJobSseEvent,
  PluginsStatusResponse,
  ProviderBalanceResult,
  ProviderQuotaResponse,
  ProvidersListResponse,
  RestartServerResponse,
  ReviewStreamEvent,
  RunCodeRabbitActionRequest,
  SaveConfigResponse,
  SaveMrCommentRequest,
  SaveMrCommentResponse,
  SaveProviderRequest,
  SaveProviderResponse,
  SaveUiPrefsResponse,
  SseStatus,
  StartPluginActionResponse,
  StartProbeResponse,
  StartUpdateResponse,
  SubagentTestEventPayload,
  TestProviderConnectionRequest,
  TestProviderConnectionResponse,
  UiPrefs,
  UiStatePayload,
  UpdateCheckResponse,
  UpdateCodeRabbitConfigRequest,
  UpdateCodeRabbitConfigResponse,
  UpdateMrCloudWhitelistRequest,
  UpdateMrCloudWhitelistResponse,
  UpdateProviderMrAccessRequest,
  UpdateProviderMrAccessResponse,
  UpdateSseEventPayload,
} from "./types";

export const RETURN_REFRESH_MIN_GAP_MS = 3000;
export const INSIGHTS_FETCH_TIMEOUT_MS = 15_000;

export interface ShouldRefreshOnReturnInput {
  refreshSec: number;
  now: number;
  lastLoadedAt: number;
  loading: boolean;
  hidden: boolean;
  minGapMs?: number;
}

/** Decide whether a return-to-window event should trigger an immediate insights refresh. */
export function shouldRefreshOnReturn(input: ShouldRefreshOnReturnInput): boolean {
  if (input.refreshSec <= 0) return false;
  if (input.hidden) return false;
  if (input.loading) return false;
  const minGap = input.minGapMs ?? RETURN_REFRESH_MIN_GAP_MS;
  if (input.lastLoadedAt > 0 && input.now - input.lastLoadedAt < minGap) return false;
  return true;
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;

  constructor(status: number, message: string, payload: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.payload = payload;
  }
}

export function extractMrAuthRequiredPayload(error: unknown): MrAuthRequiredErrorPayload | null {
  if (!(error instanceof ApiHttpError)) return null;
  if (error.status !== 401 || error.payload.error !== "AUTH_REQUIRED") return null;
  const host = typeof error.payload.host === "string" ? error.payload.host : "";
  const platform = error.payload.platform === "github" ? "github" : "gitlab";
  const loginUrl = typeof error.payload.loginUrl === "string" ? error.payload.loginUrl : "";
  const canonicalUrl = typeof error.payload.canonicalUrl === "string" ? error.payload.canonicalUrl : "";
  const message = typeof error.payload.message === "string" ? error.payload.message : error.message;
  if (!host || !loginUrl) return null;
  return {
    error: "AUTH_REQUIRED",
    host,
    platform,
    loginUrl,
    canonicalUrl,
    message,
  };
}

export async function apiFetch<T>(
  token: string,
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (token) headers.set("X-Baton-Token", token);
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, { ...options, headers });
  const text = await response.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!response.ok) {
    const rec = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    const errField = rec.error;
    const errObj =
      typeof errField === "object" && errField !== null
        ? (errField as Record<string, unknown>)
        : null;
    const message =
      errObj?.message ??
      rec.message ??
      (typeof errField === "string" ? errField : undefined) ??
      `Request failed (${response.status})`;
    throw new ApiHttpError(response.status, String(message), rec);
  }

  return data as T;
}

export function fetchInsights<T>(
  token: string,
  range: string,
  host: string,
  options: RequestInit = {},
): Promise<T> {
  const params = new URLSearchParams({ range, host });
  return apiFetch<T>(token, `/api/insights?${params.toString()}`, options);
}

export function fetchState(token: string): Promise<UiStatePayload> {
  return apiFetch<UiStatePayload>(token, "/api/state");
}

export function fetchAbout(token: string): Promise<AboutInfo> {
  return apiFetch<AboutInfo>(token, "/api/about");
}

export function openConfigDir(token: string): Promise<{ ok: boolean; path: string }> {
  return apiFetch<{ ok: boolean; path: string }>(token, "/api/open-config-dir", { method: "POST" });
}

export function initBaton(token: string): Promise<UiStatePayload> {
  return apiFetch<UiStatePayload>(token, "/api/init", { method: "POST" });
}

export function saveUiPrefs(token: string, patch: UiPrefs): Promise<SaveUiPrefsResponse> {
  return apiFetch<SaveUiPrefsResponse>(token, "/api/ui-prefs", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

export function saveConfig(token: string, config: BatonConfig): Promise<SaveConfigResponse> {
  return apiFetch<SaveConfigResponse>(token, "/api/config", {
    method: "PUT",
    body: JSON.stringify({ config }),
  });
}

export function discoverModels(
  token: string,
  cli: string,
  body: DiscoverModelsRequest,
): Promise<DiscoverModelsResponse> {
  return apiFetch<DiscoverModelsResponse>(token, `/api/models/${encodeURIComponent(cli)}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function startSubagentProbe(
  token: string,
  cli: string,
  body?: DiscoverModelsRequest,
): Promise<StartProbeResponse> {
  return apiFetch<StartProbeResponse>(token, `/api/test-subagents/${encodeURIComponent(cli)}`, {
    method: "POST",
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export function cancelSubagentProbe(token: string, cli: string): Promise<CancelProbeResponse> {
  return apiFetch<CancelProbeResponse>(token, `/api/test-subagents/${encodeURIComponent(cli)}`, {
    method: "DELETE",
  });
}

export function checkForUpdate(
  token: string,
  options: { force?: boolean; version?: string } = {},
): Promise<UpdateCheckResponse> {
  const params = new URLSearchParams();
  if (options.force) params.set("force", "1");
  if (options.version) params.set("version", options.version);
  const query = params.toString();
  return apiFetch<UpdateCheckResponse>(token, `/api/update/check${query ? `?${query}` : ""}`);
}

export function applySelfUpdate(
  token: string,
  options: { force?: boolean; version?: string } = {},
): Promise<StartUpdateResponse> {
  const hasBody = options.force !== undefined || options.version !== undefined;
  return apiFetch<StartUpdateResponse>(token, "/api/update/apply", {
    method: "POST",
    ...(hasBody ? { body: JSON.stringify(options) } : {}),
  });
}

export function restartUiServer(token: string): Promise<RestartServerResponse> {
  return apiFetch<RestartServerResponse>(token, "/api/update/restart", {
    method: "POST",
  });
}

/* ---------- Plugins API ---------- */

export function fetchPlugins(token: string): Promise<PluginsStatusResponse> {
  return apiFetch<PluginsStatusResponse>(token, "/api/plugins");
}

export function updateCodeRabbitPluginConfig(
  token: string,
  body: UpdateCodeRabbitConfigRequest,
): Promise<UpdateCodeRabbitConfigResponse> {
  return apiFetch<UpdateCodeRabbitConfigResponse>(token, "/api/plugins/coderabbit/config", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function runCodeRabbitPluginAction(
  token: string,
  body: RunCodeRabbitActionRequest,
): Promise<StartPluginActionResponse> {
  return apiFetch<StartPluginActionResponse>(token, "/api/plugins/coderabbit/action", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/* ---------- Global API Providers API ---------- */

export function fetchProviders(token: string): Promise<ProvidersListResponse> {
  return apiFetch<ProvidersListResponse>(token, "/api/providers");
}

export function saveProvider(
  token: string,
  id: string,
  body: SaveProviderRequest,
): Promise<SaveProviderResponse> {
  return apiFetch<SaveProviderResponse>(token, `/api/providers/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function deleteProvider(
  token: string,
  id: string,
): Promise<{ ok: boolean; providers?: ApiProviderStatus[] | Record<string, ApiProviderStatus> }> {
  return apiFetch<{ ok: boolean; providers?: ApiProviderStatus[] | Record<string, ApiProviderStatus> }>(
    token,
    `/api/providers/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function fetchProviderModels(
  token: string,
  id: string,
  body: FetchProviderModelsRequest = {},
): Promise<FetchProviderModelsResponse> {
  return apiFetch<FetchProviderModelsResponse>(
    token,
    `/api/providers/${encodeURIComponent(id)}/models`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function testProviderConnection(
  token: string,
  id: string,
  body: TestProviderConnectionRequest = {},
): Promise<TestProviderConnectionResponse> {
  return apiFetch<TestProviderConnectionResponse>(
    token,
    `/api/providers/${encodeURIComponent(id)}/test`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function fetchProviderBalance(
  token: string,
  id: string,
  body: FetchProviderBalanceRequest = {},
): Promise<ProviderBalanceResult> {
  return apiFetch<ProviderBalanceResult>(
    token,
    `/api/providers/${encodeURIComponent(id)}/balance`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function fetchProviderQuota(
  token: string,
  id: string,
  body?: FetchProviderBalanceRequest,
): Promise<ProviderQuotaResponse> {
  const hasBody = Boolean(body && Object.keys(body).length > 0);
  return apiFetch<ProviderQuotaResponse>(
    token,
    `/api/providers/${encodeURIComponent(id)}/quota`,
    hasBody
      ? {
          method: "POST",
          body: JSON.stringify(body),
        }
      : { method: "GET" },
  );
}

export function updateProviderMrAccess(
  token: string,
  id: string,
  body: UpdateProviderMrAccessRequest,
): Promise<UpdateProviderMrAccessResponse> {
  return apiFetch<UpdateProviderMrAccessResponse>(
    token,
    `/api/providers/${encodeURIComponent(id)}/mr-access`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
}

export function acceptGlobalThirdPartyDisclaimer(
  token: string,
): Promise<{ ok: boolean; thirdPartyDisclaimerAcceptedAt: string }> {
  return apiFetch<{ ok: boolean; thirdPartyDisclaimerAcceptedAt: string }>(
    token,
    "/api/providers/accept-disclaimer",
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

export interface BatonEventHandlers {
  onStatusChange: (status: SseStatus) => void;
  onSubagentTest: (payload: SubagentTestEventPayload) => void;
  onUpdate?: (payload: UpdateSseEventPayload) => void;
  onPluginJob?: (event: PluginJobSseEvent) => void;
}

export function connectBatonEvents(token: string, handlers: BatonEventHandlers): () => void {
  let closed = false;
  let currentStatus: SseStatus = "connecting";
  handlers.onStatusChange("connecting");

  const setStatus = (next: SseStatus) => {
    if (closed || currentStatus === "closed" || currentStatus === next) return;
    currentStatus = next;
    handlers.onStatusChange(next);
  };

  const url = `/api/events?token=${encodeURIComponent(token)}`;
  const es = new EventSource(url);

  const closeStream = () => {
    if (closed) return;
    closed = true;
    currentStatus = "closed";
    es.close();
  };

  es.onopen = () => setStatus("open");
  es.onerror = () => setStatus("error");

  es.addEventListener("lifecycle", (event) => {
    try {
      const data = event.data ? (JSON.parse(event.data) as { type?: string }) : null;
      if (data?.type === "closing") {
        closeStream();
        handlers.onStatusChange("closed");
        return;
      }
    } catch {
      // ignore malformed lifecycle payload
    }
    setStatus("open");
  });

  es.addEventListener("heartbeat", () => setStatus("open"));

  es.addEventListener("subagent_test", (event) => {
    try {
      const payload = JSON.parse(event.data) as SubagentTestEventPayload;
      handlers.onSubagentTest(payload);
    } catch {
      // ignore malformed payload
    }
  });

  es.addEventListener("update", (event) => {
    try {
      const payload = JSON.parse(event.data) as UpdateSseEventPayload;
      handlers.onUpdate?.(payload);
    } catch {
      // ignore malformed payload
    }
  });

  es.addEventListener("plugin_job", (event) => {
    try {
      const payload = JSON.parse(event.data) as PluginJobSseEvent;
      handlers.onPluginJob?.(payload);
    } catch {
      // ignore malformed payload
    }
  });

  return closeStream;
}

/* ---------- MR Code Review API & Native Auth Bridge ---------- */

export function fetchMrConfig(token: string): Promise<MrConfigResponse> {
  return apiFetch<MrConfigResponse>(token, "/api/mr/config");
}

export function saveMrConfig(
  token: string,
  body: {
    mr?: Partial<MrConfig>;
    engineApiKeys?: Record<string, string | null>;
  },
): Promise<MrConfigResponse> {
  return apiFetch<MrConfigResponse>(token, "/api/mr/config", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function updateMrCloudWhitelist(
  token: string,
  body: UpdateMrCloudWhitelistRequest,
): Promise<UpdateMrCloudWhitelistResponse> {
  return apiFetch<UpdateMrCloudWhitelistResponse>(token, "/api/mr/cloud-whitelist", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export function fetchMrAuth(token: string): Promise<{ sessions: HostAuthSessionSummary[] }> {
  return apiFetch<{ sessions: HostAuthSessionSummary[] }>(token, "/api/mr/auth");
}

export function saveMrAuthCookies(
  token: string,
  body: { host: string; platform?: MrPlatform; cookies: BrowserCookieEntry[] },
): Promise<{ ok: boolean; sessions: HostAuthSessionSummary[] }> {
  return apiFetch<{ ok: boolean; sessions: HostAuthSessionSummary[] }>(token, "/api/mr/auth/cookies", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function saveMrAuthToken(
  token: string,
  body: { host: string; token: string },
): Promise<{ ok: boolean; sessions: HostAuthSessionSummary[] }> {
  return apiFetch<{ ok: boolean; sessions: HostAuthSessionSummary[] }>(token, "/api/mr/auth/token", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function clearMrAuth(
  token: string,
  host: string,
): Promise<{ ok: boolean; sessions: HostAuthSessionSummary[] }> {
  return apiFetch<{ ok: boolean; sessions: HostAuthSessionSummary[] }>(
    token,
    `/api/mr/auth/${encodeURIComponent(host)}`,
    { method: "DELETE" },
  );
}

export function loadMr(
  token: string,
  body: { url: string; refresh?: boolean },
  signal?: AbortSignal,
): Promise<MrLoadResponse> {
  return apiFetch<MrLoadResponse>(token, "/api/mr/load", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

async function readHttpErrorResponse(response: Response, fallbackPrefix: string): Promise<ApiHttpError> {
  const text = await response.text();
  let rec: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        rec = parsed as Record<string, unknown>;
      }
    } catch {
      rec = { error: text };
    }
  }
  const msg =
    typeof rec.message === "string"
      ? rec.message
      : typeof rec.error === "string"
        ? rec.error
        : `${fallbackPrefix} (${response.status})`;
  return new ApiHttpError(response.status, msg, rec);
}

async function readNdjsonStream<T extends { type: string }>(
  body: ReadableStream<Uint8Array>,
  onLine: (event: T) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line) {
          let parsed: T | null = null;
          try {
            parsed = JSON.parse(line) as T;
          } catch {
            // ignore malformed NDJSON line
          }
          if (parsed && parsed.type !== "ping") {
            onLine(parsed);
          }
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (tail) {
      let parsed: T | null = null;
      try {
        parsed = JSON.parse(tail) as T;
      } catch {
        // ignore trailing incomplete line
      }
      if (parsed && parsed.type !== "ping") {
        onLine(parsed);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }
}

export async function streamLoadMr(
  token: string,
  url: string,
  options: {
    refresh?: boolean;
    signal?: AbortSignal;
    onEvent?: (event: MrLoadStreamEvent) => void;
  } = {},
): Promise<MrLoadResponse> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/x-ndjson",
  });
  if (token) headers.set("X-Baton-Token", token);

  const response = await fetch("/api/mr/load", {
    method: "POST",
    headers,
    body: JSON.stringify({ url, ...(options.refresh !== undefined ? { refresh: options.refresh } : {}) }),
    signal: options.signal,
  });

  if (!response.ok) {
    throw await readHttpErrorResponse(response, "MR load failed");
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.body || !contentType.includes("application/x-ndjson")) {
    const data = (await response.json()) as MrLoadResponse;
    options.onEvent?.({ type: "done", data });
    return data;
  }

  let doneData: MrLoadResponse | null = null;
  await readNdjsonStream<MrLoadStreamEvent>(response.body, (parsed) => {
    if (parsed.type === "auth_required") {
      throw new ApiHttpError(
        401,
        parsed.message || "Authentication required",
        parsed as unknown as Record<string, unknown>,
      );
    }
    if (parsed.type === "error") {
      throw new Error(parsed.error || "Failed to load MR");
    }
    if (parsed.type === "done") {
      doneData = parsed.data;
    }
    options.onEvent?.(parsed);
  });

  if (!doneData) {
    throw new Error("MR load stream ended before completion");
  }
  return doneData;
}

export function markMrFileRead(
  token: string,
  body: { canonicalUrl: string; path: string; fingerprint: string; read: boolean },
): Promise<MrReadResponse> {
  return apiFetch<MrReadResponse>(token, "/api/mr/read", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function saveMrComment(
  token: string,
  body: SaveMrCommentRequest,
): Promise<SaveMrCommentResponse> {
  return apiFetch<SaveMrCommentResponse>(token, "/api/mr/comments", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function deleteMrComment(
  token: string,
  id: string,
  canonicalUrl: string,
): Promise<DeleteMrCommentResponse> {
  const params = new URLSearchParams({ canonicalUrl });
  return apiFetch<DeleteMrCommentResponse>(
    token,
    `/api/mr/comments/${encodeURIComponent(id)}?${params.toString()}`,
    {
      method: "DELETE",
    },
  );
}

export function exportMrCommentsMarkdown(
  token: string,
  canonicalUrl: string,
): Promise<ExportMrCommentsResponse> {
  return apiFetch<ExportMrCommentsResponse>(token, "/api/mr/comments/export", {
    method: "POST",
    body: JSON.stringify({ canonicalUrl }),
  });
}

export function expandMrLfsFile(
  token: string,
  body: { canonicalUrl: string; baseSha: string; headSha: string; path: string },
  signal?: AbortSignal,
): Promise<MrLfsResponse> {
  return apiFetch<MrLfsResponse>(token, "/api/mr/lfs", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

async function postStructuredAction<T extends { ok: boolean }>(
  token: string,
  path: string,
  body: unknown,
): Promise<T> {
  try {
    return await apiFetch<T>(token, path, {
      method: "POST",
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof ApiHttpError && typeof err.payload.ok === "boolean") {
      return err.payload as unknown as T;
    }
    throw err;
  }
}

export function pickDirectory(
  token: string,
  body: PickDirectoryRequest = {},
): Promise<PickDirectoryResponse> {
  return postStructuredAction<PickDirectoryResponse>(token, "/api/pick-directory", body);
}

export function syncMrLocalRepo(
  token: string,
  body: MrLocalSyncRequest,
): Promise<MrLocalSyncResponse> {
  return postStructuredAction<MrLocalSyncResponse>(token, "/api/mr/local-sync", body);
}

export interface StreamMrReviewRequest {
  url?: string;
  canonicalUrl?: string;
  baseSha?: string;
  headSha?: string;
  path?: string;
  scope?: "mr" | "file";
  paths?: string[];
  priorityPath?: string;
  skipTrivialMoves?: boolean;
  isLfs?: boolean;
  force?: boolean;
  forceSynthesis?: boolean;
  incremental?: boolean;
  engineIds?: string[];
  file?: MrFileDiff;
  reviewId?: string;
  resume?: boolean;
}

export interface CancelMrReviewRequest {
  reviewId?: string;
  url?: string;
}

export interface CancelMrReviewResponse {
  ok: boolean;
  cancelled: boolean;
}

export function cancelMrReview(
  token: string,
  body: CancelMrReviewRequest,
): Promise<CancelMrReviewResponse> {
  return apiFetch<CancelMrReviewResponse>(token, "/api/mr/review/cancel", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function streamMrReview(
  token: string,
  body: StreamMrReviewRequest,
  handlers: {
    onEvent: (event: ReviewStreamEvent) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("X-Baton-Token", token);

  try {
    const response = await fetch("/api/mr/review", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: handlers.signal,
    });

    if (!response.ok) {
      throw await readHttpErrorResponse(response, "Review request failed");
    }

    if (!response.body) {
      return;
    }

    await readNdjsonStream<ReviewStreamEvent>(response.body, (parsed) => {
      handlers.onEvent(parsed);
    });
  } catch (err) {
    if (handlers.signal?.aborted && err instanceof Error && err.name === "AbortError") {
      return;
    }
    throw err;
  }
}

export function isNativeAuthBridgeAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.webkit?.messageHandlers?.openbatonAuth?.postMessage === "function"
  );
}

function makeAuthRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `auth-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function openNativeHostLogin(params: {
  url: string;
  host: string;
  platform?: MrPlatform | string;
}): Promise<OpenNativeHostLoginResult> {
  const bridge = window.webkit?.messageHandlers?.openbatonAuth;
  if (!bridge) {
    return Promise.reject(new Error("Native WKWebView auth bridge is unavailable"));
  }
  const requestId = makeAuthRequestId();

  return new Promise<OpenNativeHostLoginResult>((resolve, reject) => {
    const onAuthResult = (event: Event) => {
      const detail = (event as CustomEvent<OpenNativeHostLoginResult & { action?: string }>).detail;
      if (!detail || detail.requestId !== requestId) return;
      if (detail.action === "clearCookies") return;
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve({
        requestId,
        host: detail.host || params.host,
        platform: detail.platform ?? params.platform,
        cookies: Array.isArray(detail.cookies) ? detail.cookies : undefined,
        cancelled: Boolean(detail.cancelled),
        error: typeof detail.error === "string" ? detail.error : undefined,
      });
    };

    window.addEventListener("openbaton:auth-result", onAuthResult);
    try {
      bridge.postMessage({
        action: "login",
        requestId,
        url: params.url,
        host: params.host,
        ...(params.platform ? { platform: params.platform } : {}),
      });
    } catch (error) {
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function clearNativeHostCookies(host: string): Promise<ClearNativeHostCookiesResult | null> {
  const bridge = window.webkit?.messageHandlers?.openbatonAuth;
  if (!bridge) return Promise.resolve(null);
  const requestId = makeAuthRequestId();

  return new Promise<ClearNativeHostCookiesResult | null>((resolve) => {
    const timer = window.setTimeout(() => {
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve(null);
    }, 3000);

    const onAuthResult = (event: Event) => {
      const detail = (event as CustomEvent<ClearNativeHostCookiesResult>).detail;
      if (!detail || detail.action !== "clearCookies") return;
      if (detail.requestId && detail.requestId !== requestId) return;
      window.clearTimeout(timer);
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve(detail);
    };

    window.addEventListener("openbaton:auth-result", onAuthResult);
    try {
      bridge.postMessage({
        action: "clearCookies",
        requestId,
        host,
      });
    } catch {
      window.clearTimeout(timer);
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve(null);
    }
  });
}
