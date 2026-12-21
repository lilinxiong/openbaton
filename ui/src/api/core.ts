import type {
  AboutInfo,
  BatonConfig,
  CancelProbeResponse,
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  RestartServerResponse,
  SaveConfigResponse,
  SaveUiPrefsResponse,
  StartProbeResponse,
  StartUpdateResponse,
  UiPrefs,
  UiStatePayload,
  UpdateCheckResponse,
  UpdateStatusResponse,
} from "../types";
import { apiFetch } from "./client";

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

export function fetchUpdateStatus(token: string): Promise<UpdateStatusResponse> {
  return apiFetch<UpdateStatusResponse>(token, "/api/update/status");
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
