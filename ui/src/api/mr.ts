import type {
  BrowserCookieEntry,
  DeleteMrCommentResponse,
  ExportMrCommentsResponse,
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
  MrPrepareResponse,
  MrReadResponse,
  PickDirectoryRequest,
  PickDirectoryResponse,
  ReviewStreamEvent,
  SaveMrCommentRequest,
  SaveMrCommentResponse,
  UpdateMrCloudWhitelistRequest,
  UpdateMrCloudWhitelistResponse,
} from "../types";
import {
  ApiHttpError,
  apiFetch,
  postStructuredAction,
  readHttpErrorResponse,
  readNdjsonStream,
} from "./client";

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

export interface MrReviewActivity {
  headSha: string;
  runId: string;
  stage: "prefilter" | "planner" | "review" | "synthesis";
  traceId?: string;
  done: number;
  total: number;
}

export async function fetchMrActivity(token: string, url: string, headSha: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ url, headSha });
  const result = await apiFetch<{ activity: MrReviewActivity | null }>(token, `/api/mr/activity?${query}`, {
    cache: "no-store", signal,
  });
  return result.activity?.headSha === headSha ? result.activity : null;
}

export function loadMr(
  token: string,
  body: { url: string; refresh?: boolean; expectedHeadSha?: string; expectedBaseSha?: string },
  signal?: AbortSignal,
): Promise<MrLoadResponse> {
  return apiFetch<MrLoadResponse>(token, "/api/mr/load", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

export async function streamLoadMr(
  token: string,
  url: string,
  options: {
    refresh?: boolean;
    remoteFirst?: boolean;
    expectedHeadSha?: string;
    expectedBaseSha?: string;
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
    body: JSON.stringify({ url, refresh: options.refresh, remoteFirst: options.remoteFirst, expectedHeadSha: options.expectedHeadSha, expectedBaseSha: options.expectedBaseSha }),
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

export function prepareMr(
  token: string,
  body: { canonicalUrl: string; headSha: string },
  signal?: AbortSignal,
): Promise<MrPrepareResponse> {
  return apiFetch<MrPrepareResponse>(token, "/api/mr/prepare", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

export function fetchMrFileContext(
  token: string,
  body: { canonicalUrl: string; baseSha: string; headSha: string; path: string },
  signal?: AbortSignal,
): Promise<{ oldLines: string[]; newLines: string[] }> {
  return apiFetch(token, "/api/mr/file-context", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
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
  riskReview?: true;
  synthesisOnly?: boolean;
  incremental?: boolean;
  engineIds?: string[];
  file?: MrFileDiff;
  reviewId?: string;
  resume?: boolean;
  retryPlanner?: boolean;
  retryEngineId?: string;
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

export function retryMrReviewEngine(
  token: string,
  body: { reviewId: string; engineId: string },
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(token, "/api/mr/review/retry", {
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
