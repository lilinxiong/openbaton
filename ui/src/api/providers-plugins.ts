import type {
  ApiProviderStatus,
  CodeRabbitUsageResponse,
  FetchProviderBalanceRequest,
  FetchProviderModelsRequest,
  FetchProviderModelsResponse,
  PluginsStatusResponse,
  ProviderBalanceResult,
  ProviderQuotaResponse,
  ProvidersListResponse,
  RunCodeRabbitActionRequest,
  SaveProviderRequest,
  SaveProviderResponse,
  StartPluginActionResponse,
  TestProviderConnectionRequest,
  TestProviderConnectionResponse,
  UpdateCodeRabbitConfigRequest,
  UpdateCodeRabbitConfigResponse,
  UpdateProviderMrAccessRequest,
  UpdateProviderMrAccessResponse,
} from "../types";
import { apiFetch } from "./client";

/* ---------- Plugins API ---------- */

export function fetchPlugins(token: string): Promise<PluginsStatusResponse> {
  return apiFetch<PluginsStatusResponse>(token, "/api/plugins");
}

export function fetchCodeRabbitUsage(token: string): Promise<CodeRabbitUsageResponse> {
  return apiFetch<CodeRabbitUsageResponse>(token, "/api/plugins/coderabbit/usage");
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
