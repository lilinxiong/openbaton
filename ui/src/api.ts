import type {
  AboutInfo,
  BatonConfig,
  CancelProbeResponse,
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  RestartServerResponse,
  SaveConfigResponse,
  SaveUiPrefsResponse,
  SseStatus,
  StartProbeResponse,
  StartUpdateResponse,
  SubagentTestEventPayload,
  UiPrefs,
  UiStatePayload,
  UpdateCheckResponse,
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

export async function apiFetch<T>(
  token: string,
  path: string,
  options: RequestInit = {},
  formatHttpError?: (status: number) => string,
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("X-Baton-Token", token);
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
      (typeof errField === "string" ? errField : undefined) ??
      rec.message ??
      (formatHttpError ? formatHttpError(response.status) : `Request failed (${response.status})`);
    throw new Error(String(message));
  }

  return data as T;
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

export interface BatonEventHandlers {
  onStatusChange: (status: SseStatus) => void;
  onSubagentTest: (payload: SubagentTestEventPayload) => void;
  onUpdate?: (payload: UpdateSseEventPayload) => void;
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

  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data) as Record<string, unknown>;
      if (data?.type === "subagent_test" || data?.event === "subagent_test") {
        handlers.onSubagentTest((data.payload || data) as SubagentTestEventPayload);
      } else if (data?.type === "update" || data?.event === "update") {
        handlers.onUpdate?.((data.payload || data) as UpdateSseEventPayload);
      } else if (data?.type === "lifecycle") {
        if (data.status === "closing" || data.state === "closing") {
          closeStream();
          handlers.onStatusChange("closed");
          return;
        }
        setStatus("open");
      } else if (data?.type === "heartbeat") {
        setStatus("open");
      }
    } catch {
      // ignore non-JSON heartbeat comments
    }
  };

  return closeStream;
}
