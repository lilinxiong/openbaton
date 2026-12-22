import { isDeepStrictEqual } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  normalizeAllowedGitHost,
  normalizeApiProviderConfig,
  normalizeConfig,
  saveConfig,
  type ApiProviderConfig,
  type Config,
} from "../lib/config.js";
import type { ReviewFetchLike } from "../lib/mr/engines.js";
import {
  deleteProviderApiKey,
  getProviderApiKey,
  setProviderApiKey,
} from "../lib/mr/secrets.js";
import {
  API_PROVIDER_PRESETS,
  fetchProviderBalance,
  fetchProviderQuota,
  providerSupportsBalance,
  resolveProviderConsoleUrl,
  summarizeProvider,
  testProviderConnection,
  type ProviderBalanceResult,
  type ProviderSummary,
} from "../lib/providers/registry.js";
import { saveModelLimits } from "../lib/providers/model-limit-cache.js";
import { fetchProviderCatalog } from "../lib/providers/models-client.js";
import { redactProxyCredentials } from "../lib/proxy.js";
import {
  HttpError,
  isRecord,
  loadSavedConfigOptional,
  readOptionalJsonBody,
  sendJson,
} from "./ui-prefs.js";

export interface CreateProvidersRouteHandlerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  fetchOverride?: ReviewFetchLike;
}

function assertMethod(method: string, expected: string): void {
  if (method !== expected) {
    throw new HttpError(405, "Method not allowed");
  }
}

function decodeProviderId(rawId: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawId).trim();
  } catch {
    throw new HttpError(400, "Invalid provider id encoding");
  }
  if (!decoded || decoded.includes("/") || decoded.includes(":")) {
    throw new HttpError(400, `Invalid provider id "${rawId}"`);
  }
  return decoded;
}

function buildProviderSummaries(
  config: Config | null,
  env: NodeJS.ProcessEnv,
): ProviderSummary[] {
  const providers = config?.providers ?? {};
  const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(config ?? undefined);
  const unifiedHosts = getUnifiedCloudAllowedHosts(config ?? undefined);
  return Object.values(providers).map((provider) =>
    summarizeProvider(
      {
        ...provider,
        ...(globalDisclaimer && !provider.disclaimer_accepted_at
          ? { disclaimer_accepted_at: globalDisclaimer }
          : {}),
        ...(provider.allowed_hosts.length === 0 && unifiedHosts.length > 0
          ? { allowed_hosts: unifiedHosts }
          : {}),
      },
      getProviderApiKey(provider.id, { env }),
    ),
  );
}

function assertExpectedProviderProxy(
  id: string,
  savedProvider: ApiProviderConfig | undefined,
  body: Record<string, unknown> | null,
): void {
  if (body?.expected_proxy === undefined) return;
  let expected: ApiProviderConfig["proxy"];
  try {
    expected = normalizeApiProviderConfig({ id, proxy: body.expected_proxy }, id).proxy;
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
  if (!isDeepStrictEqual(expected, savedProvider?.proxy)) {
    throw new HttpError(409, "Provider proxy changed. Reload and try again.");
  }
}

function buildDraftProviderForProbe(
  id: string,
  savedProvider: ApiProviderConfig | undefined,
  body: Record<string, unknown> | null,
): ApiProviderConfig {
  assertExpectedProviderProxy(id, savedProvider, body);
  if (!savedProvider && !body) {
    throw new HttpError(404, `Provider "${id}" not found`);
  }
  if (!savedProvider && body) {
    const hasEndpointHint =
      body.preset !== undefined ||
      body.protocol !== undefined ||
      body.base_url !== undefined ||
      body.baseUrl !== undefined;
    if (!hasEndpointHint) {
      throw new HttpError(404, `Provider "${id}" not found`);
    }
  }
  const merged = {
    ...(savedProvider ?? { id }),
    ...(body?.name !== undefined ? { name: body.name } : {}),
    ...(body?.preset !== undefined ? { preset: body.preset } : {}),
    ...(body?.protocol !== undefined ? { protocol: body.protocol } : {}),
    ...(body?.anthropic_auth !== undefined ? { anthropic_auth: body.anthropic_auth } : {}),
    ...(body?.agent_runtime !== undefined ? { agent_runtime: body.agent_runtime } : {}),
    ...(body?.base_url !== undefined ? { base_url: body.base_url } : {}),
    ...(body?.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
    ...(body?.proxy !== undefined ? { proxy: body.proxy } : {}),
  };
  try {
    return normalizeApiProviderConfig(merged, id);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}

/** Creates the HTTP route handler for all `/api/providers*` endpoints. */
export function createProvidersRouteHandler(
  options: CreateProvidersRouteHandlerOptions,
) {
  const { cwd, env, fetchOverride } = options;

  return async function handleProvidersApiRoute(
    pathname: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (pathname !== "/api/providers" && !pathname.startsWith("/api/providers/")) {
      return false;
    }

    if (pathname === "/api/providers") {
      assertMethod(method, "GET");
      const savedConfig = loadSavedConfigOptional(cwd, env);
      sendJson(res, 200, {
        ok: true,
        presets: API_PROVIDER_PRESETS,
        providers: buildProviderSummaries(savedConfig, env),
        thirdPartyDisclaimerAcceptedAt:
          getGlobalThirdPartyDisclaimerAcceptedAt(savedConfig ?? undefined) ?? null,
      });
      return true;
    }

    if (pathname === "/api/providers/accept-disclaimer") {
      assertMethod(method, "POST");
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const baseConfig = savedConfig ?? normalizeConfig({});
      const now = new Date().toISOString();

      const nextProviders: Record<string, ApiProviderConfig> = {};
      for (const [pid, prov] of Object.entries(baseConfig.providers ?? {})) {
        if (!prov) continue;
        nextProviders[pid] = {
          ...prov,
          disclaimer_accepted_at: now,
        };
      }

      const nextConfig: Config = {
        ...baseConfig,
        third_party_disclaimer_accepted_at: now,
        ...(Object.keys(nextProviders).length > 0 ? { providers: nextProviders } : {}),
        ...(baseConfig.plugins?.coderabbit
          ? {
              plugins: {
                ...baseConfig.plugins,
                coderabbit: {
                  ...baseConfig.plugins.coderabbit,
                  disclaimer_accepted_at: now,
                },
              },
            }
          : {}),
      };

      try {
        saveConfig(cwd, nextConfig, { env });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }

      sendJson(res, 200, {
        ok: true,
        thirdPartyDisclaimerAcceptedAt: now,
      });
      return true;
    }

    const tail = pathname.slice("/api/providers/".length);
    const segments = tail.split("/");
    if (segments.length === 0 || !segments[0]) {
      throw new HttpError(404, "Not found");
    }
    const id = decodeProviderId(segments[0]);

    if (segments.length === 1) {
      if (method === "PUT") {
        const body = await readOptionalJsonBody(req);
        if (!body) {
          throw new HttpError(400, "Invalid request body: expected JSON object");
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw new HttpError(400, "enabled must be a boolean");
        }
        if (body.acceptDisclaimer !== undefined && typeof body.acceptDisclaimer !== "boolean") {
          throw new HttpError(400, "acceptDisclaimer must be a boolean");
        }
        if (body.clearApiKey !== undefined && typeof body.clearApiKey !== "boolean") {
          throw new HttpError(400, "clearApiKey must be a boolean");
        }
        if (body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
          throw new HttpError(400, "apiKey must be a string");
        }

        const savedConfig = loadSavedConfigOptional(cwd, env);
        const baseConfig = savedConfig ?? normalizeConfig({});
        const current = baseConfig.providers?.[id];
        assertExpectedProviderProxy(id, current, body);
        const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(baseConfig);

        let disclaimerAcceptedAt = current?.disclaimer_accepted_at ?? globalDisclaimer;
        if (body.acceptDisclaimer === true && !disclaimerAcceptedAt) {
          disclaimerAcceptedAt = new Date().toISOString();
        } else if (body.acceptDisclaimer === false) {
          if (current?.mr_enabled) {
            throw new HttpError(
              400,
              "Disable MR access before revoking provider disclaimer acceptance",
            );
          }
          disclaimerAcceptedAt = undefined;
        }

        const inheritedHosts = getUnifiedCloudAllowedHosts(baseConfig);

        const rawProvider = {
          ...(current ?? {}),
          id,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.preset !== undefined ? { preset: body.preset } : {}),
          ...(body.protocol !== undefined ? { protocol: body.protocol } : {}),
          ...(body.anthropic_auth !== undefined ? { anthropic_auth: body.anthropic_auth } : {}),
          ...(body.agent_runtime !== undefined ? { agent_runtime: body.agent_runtime } : {}),
          ...(body.base_url !== undefined ? { base_url: body.base_url } : {}),
          ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
          ...(body.proxy !== undefined ? { proxy: body.proxy } : {}),
          ...(body.models !== undefined ? { models: body.models } : {}),
          ...(body.execution_models !== undefined
            ? { execution_models: body.execution_models }
            : {}),
          ...(body.implementation_models !== undefined
            ? { implementation_models: body.implementation_models }
            : {}),
          ...(body.investigation_models !== undefined
            ? { investigation_models: body.investigation_models }
            : {}),
          ...(body.review_models !== undefined ? { review_models: body.review_models } : {}),
          ...(body.triage_models !== undefined ? { triage_models: body.triage_models } : {}),
          disclaimer_accepted_at: disclaimerAcceptedAt ?? null,
          ...(current?.mr_enabled !== undefined ? { mr_enabled: current.mr_enabled } : {}),
          allowed_hosts:
            current?.allowed_hosts && current.allowed_hosts.length > 0
              ? current.allowed_hosts
              : inheritedHosts,
        };

        let normalizedProvider: ApiProviderConfig;
        try {
          normalizedProvider = normalizeApiProviderConfig(rawProvider, id);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }

        const nextConfig: Config = {
          ...baseConfig,
          ...(body.acceptDisclaimer === true &&
          !baseConfig.third_party_disclaimer_accepted_at &&
          disclaimerAcceptedAt
            ? { third_party_disclaimer_accepted_at: disclaimerAcceptedAt }
            : {}),
          providers: {
            ...(baseConfig.providers ?? {}),
            [id]: normalizedProvider,
          },
        };

        try {
          saveConfig(cwd, nextConfig, { env });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }

        if (body.clearApiKey === true) {
          deleteProviderApiKey(id, { env });
        } else if (typeof body.apiKey === "string" && body.apiKey.trim()) {
          setProviderApiKey(id, body.apiKey, { env });
        }

        const saved = loadSavedConfigOptional(cwd, env) ?? nextConfig;
        const providerSummary = summarizeProvider(
          saved.providers?.[id] ?? normalizedProvider,
          getProviderApiKey(id, { env }),
        );
        sendJson(res, 200, {
          ok: true,
          provider: providerSummary,
          providers: buildProviderSummaries(saved, env),
        });
        return true;
      }

      if (method === "DELETE") {
        const savedConfig = loadSavedConfigOptional(cwd, env);
        const existed = Boolean(savedConfig?.providers?.[id]);
        if (savedConfig?.providers && id in savedConfig.providers) {
          const nextProviders = { ...savedConfig.providers };
          delete nextProviders[id];
          const nextConfig: Config = {
            ...savedConfig,
            providers: Object.keys(nextProviders).length > 0 ? nextProviders : undefined,
          };
          try {
            saveConfig(cwd, nextConfig, { env });
          } catch (error) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
          }
        }
        const secretDeleted = deleteProviderApiKey(id, { env });
        const updated = loadSavedConfigOptional(cwd, env);
        sendJson(res, 200, {
          ok: true,
          deleted: existed || secretDeleted,
          providers: buildProviderSummaries(updated, env),
        });
        return true;
      }

      throw new HttpError(405, "Method not allowed");
    }

    if (segments.length === 2 && segments[1] === "models") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const savedProvider = savedConfig?.providers?.[id];
      const effectiveProvider = buildDraftProviderForProbe(id, savedProvider, body);

      if (body?.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
        throw new HttpError(400, "apiKey must be a string");
      }
      if (body?.save !== undefined && typeof body.save !== "boolean") {
        throw new HttpError(400, "save must be a boolean");
      }

      const savedKey = getProviderApiKey(id, { env });
      const apiKey = (typeof body?.apiKey === "string" && body.apiKey.trim()) || savedKey || "";
      if (
        body?.save === true &&
        (!savedProvider || apiKey !== savedKey || !isDeepStrictEqual(effectiveProvider, savedProvider))
      ) {
        throw new HttpError(409, "Save provider settings before refreshing models");
      }
      if (!apiKey) {
        throw new HttpError(400, `Missing API key for provider "${id}"`);
      }

      const startMs = Date.now();
      let catalog: Awaited<ReturnType<typeof fetchProviderCatalog>>;
      try {
        catalog = await fetchProviderCatalog(effectiveProvider, apiKey, {
          config: savedConfig ?? undefined,
          env,
          fetchOverride,
        });
      } catch (error) {
        const msg = redactProxyCredentials(
          error instanceof Error ? error.message : String(error),
        ).split(apiKey).join("***");
        throw new HttpError(502, msg);
      }
      const latencyMs = Date.now() - startMs;
      const { models, baseUrl, limits } = catalog;
      let updatedSummary: ProviderSummary | undefined;
      if (body?.save === true) {
        // Other requests may have updated the config or rotated the key during discovery.
        const latest = loadSavedConfigOptional(cwd, env);
        const current = latest?.providers?.[id];
        if (
          !current ||
          !isDeepStrictEqual(current, savedProvider) ||
          getProviderApiKey(id, { env }) !== savedKey
        ) {
          throw new HttpError(409, "Provider changed during model refresh. Reload and try again.");
        }
        const updatedProvider: ApiProviderConfig = {
          ...current,
          models: [...new Set([...current.models, ...models])],
        };
        saveConfig(cwd, {
          ...latest,
          providers: { ...latest.providers, [id]: updatedProvider },
        }, { env });
        saveModelLimits(id, baseUrl, limits, env);
        updatedSummary = summarizeProvider(updatedProvider, savedKey);
      }

      sendJson(res, 200, {
        ok: true,
        models,
        latencyMs,
        ...(updatedSummary ? { provider: updatedSummary } : {}),
      });
      return true;
    }

    if (segments.length === 2 && segments[1] === "test") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const savedProvider = savedConfig?.providers?.[id];
      const effectiveProvider = buildDraftProviderForProbe(id, savedProvider, body);

      if (body?.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
        throw new HttpError(400, "apiKey must be a string");
      }
      const apiKey =
        (typeof body?.apiKey === "string" && body.apiKey.trim()) ||
        getProviderApiKey(id, { env }) ||
        "";

      if (body?.test_agent === true) {
        if (!savedProvider || savedProvider.base_url !== effectiveProvider.base_url ||
            savedProvider.agent_runtime !== effectiveProvider.agent_runtime) {
          throw new HttpError(400, "Save the agent provider before testing");
        }
        const { probeAgent } = await import("../lib/providers/agent-probe.js");
        const model = typeof body.agent_model === "string" ? body.agent_model.trim() : "";
        sendJson(res, 200, await probeAgent(savedProvider, apiKey, model, savedConfig));
        return true;
      }
      const result = await testProviderConnection(effectiveProvider, apiKey, {
        config: savedConfig ?? undefined,
        env,
        fetchOverride,
      });
      let balance: ProviderBalanceResult | undefined;
      if (result.ok && providerSupportsBalance(effectiveProvider)) {
        try {
          balance = await fetchProviderBalance({
            provider: effectiveProvider,
            apiKey,
            config: savedConfig ?? undefined,
            env,
            fetchOverride,
          });
        } catch {
          // Best-effort balance lookup must never fail connection test
        }
      }
      sendJson(res, 200, {
        ...result,
        ...(balance ? { balance } : {}),
      });
      return true;
    }

    if (segments.length === 2 && segments[1] === "balance") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const savedProvider = savedConfig?.providers?.[id];
      const effectiveProvider = buildDraftProviderForProbe(id, savedProvider, body);

      if (body?.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
        throw new HttpError(400, "apiKey must be a string");
      }
      const apiKey =
        (typeof body?.apiKey === "string" && body.apiKey.trim()) ||
        getProviderApiKey(id, { env }) ||
        "";

      const result = await fetchProviderBalance({
        provider: effectiveProvider,
        apiKey,
        config: savedConfig ?? undefined,
        env,
        fetchOverride,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (segments.length === 2 && segments[1] === "quota") {
      if (method !== "GET" && method !== "POST") {
        throw new HttpError(405, "Method not allowed");
      }
      const body = method === "POST" ? await readOptionalJsonBody(req) : null;
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const savedProvider = savedConfig?.providers?.[id];
      if (method === "GET" && !savedProvider) {
        throw new HttpError(404, `Provider "${id}" not found`);
      }
      const effectiveProvider = buildDraftProviderForProbe(id, savedProvider, body);

      if (body?.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
        throw new HttpError(400, "apiKey must be a string");
      }
      const apiKey =
        (typeof body?.apiKey === "string" && body.apiKey.trim()) ||
        getProviderApiKey(id, { env }) ||
        "";

      if (!apiKey) {
        const consoleUrl = resolveProviderConsoleUrl(effectiveProvider);
        sendJson(res, 200, {
          ok: true,
          providerId: id,
          quota: {
            supported: false,
            ok: false,
            kind: "unsupported",
            summary: "No API key",
            ...(consoleUrl ? { consoleUrl } : {}),
            checkedAt: new Date().toISOString(),
          },
        });
        return true;
      }

      const quota = await fetchProviderQuota(effectiveProvider, apiKey, {
        config: savedConfig ?? undefined,
        env,
        fetchOverride,
      });
      sendJson(res, 200, {
        ok: true,
        providerId: id,
        quota,
      });
      return true;
    }

    if (segments.length === 2 && segments[1] === "mr-access") {
      assertMethod(method, "PUT");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }

      if (body.mrEnabled !== undefined && typeof body.mrEnabled !== "boolean") {
        throw new HttpError(400, "mrEnabled must be a boolean");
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
      if (body.importFromCodeRabbit !== undefined && !isRecord(body.importFromCodeRabbit)) {
        throw new HttpError(400, "importFromCodeRabbit must be an object");
      }

      const savedConfig = loadSavedConfigOptional(cwd, env);
      const current = savedConfig?.providers?.[id];
      if (!current) {
        throw new HttpError(404, `Provider "${id}" not found`);
      }

      const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(savedConfig);
      let disclaimerAcceptedAt = current.disclaimer_accepted_at ?? globalDisclaimer;
      if (body.acceptDisclaimer === true && !disclaimerAcceptedAt) {
        disclaimerAcceptedAt = new Date().toISOString();
      }

      const requestsSensitiveAccess =
        body.mrEnabled === true ||
        body.addHost !== undefined ||
        body.importFromCodeRabbit !== undefined;

      if (body.acceptDisclaimer === false && requestsSensitiveAccess) {
        throw new HttpError(
          400,
          "Disclaimer must be accepted before enabling MR access or adding allowed hosts",
        );
      }

      if (requestsSensitiveAccess && !disclaimerAcceptedAt) {
        throw new HttpError(
          400,
          "Disclaimer must be accepted before enabling MR access or adding allowed hosts",
        );
      }

      if (body.acceptDisclaimer === false) {
        if (current.mr_enabled && body.mrEnabled !== false) {
          throw new HttpError(
            400,
            "Disable MR access before revoking provider disclaimer acceptance",
          );
        }
        disclaimerAcceptedAt = undefined;
      }

      let nextHosts = [...current.allowed_hosts];
      let nextCloudHosts = [...(savedConfig?.cloud_allowed_hosts ?? [])];
      let hasHostMutation = false;

      if (isRecord(body.addHost)) {
        if (body.addHost.confirmRiskAccepted !== true) {
          throw new HttpError(
            400,
            "confirmRiskAccepted must be true before adding a Git host to the provider whitelist",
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
        if (!nextCloudHosts.includes(normalizedHost)) {
          nextCloudHosts.push(normalizedHost);
        }
        hasHostMutation = true;
      }

      if (isRecord(body.importFromCodeRabbit)) {
        if (body.importFromCodeRabbit.confirmRiskAccepted !== true) {
          throw new HttpError(
            400,
            "confirmRiskAccepted must be true before importing Git hosts from CodeRabbit",
          );
        }
        const authorizedCrHosts = new Set<string>();
        for (const crHost of savedConfig?.plugins?.coderabbit?.allowed_hosts ?? []) {
          try {
            authorizedCrHosts.add(normalizeAllowedGitHost(crHost));
          } catch {
            // ignore invalid legacy entry
          }
        }
        if (body.importFromCodeRabbit.hosts !== undefined) {
          if (
            !Array.isArray(body.importFromCodeRabbit.hosts) ||
            body.importFromCodeRabbit.hosts.some((h) => typeof h !== "string")
          ) {
            throw new HttpError(
              400,
              "importFromCodeRabbit.hosts must be an array of strings",
            );
          }
          for (const rawHost of body.importFromCodeRabbit.hosts) {
            let normalized: string;
            try {
              normalized = normalizeAllowedGitHost(rawHost);
            } catch (error) {
              throw new HttpError(400, error instanceof Error ? error.message : String(error));
            }
            if (!authorizedCrHosts.has(normalized)) {
              throw new HttpError(
                400,
                `Host "${normalized}" is not authorized in CodeRabbit allowed_hosts`,
              );
            }
            if (!nextHosts.includes(normalized)) {
              nextHosts.push(normalized);
            }
            if (!nextCloudHosts.includes(normalized)) {
              nextCloudHosts.push(normalized);
            }
          }
        } else {
          for (const authorized of authorizedCrHosts) {
            if (!nextHosts.includes(authorized)) {
              nextHosts.push(authorized);
            }
            if (!nextCloudHosts.includes(authorized)) {
              nextCloudHosts.push(authorized);
            }
          }
        }
        hasHostMutation = true;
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
        const matchesRemove = (h: string) =>
          h.toLowerCase() !== normalizedRemove && h.toLowerCase() !== rawRemove;
        nextHosts = nextHosts.filter(matchesRemove);
        nextCloudHosts = nextCloudHosts.filter(matchesRemove);
        hasHostMutation = true;
      }

      const nextProvider: ApiProviderConfig = {
        ...current,
        ...(disclaimerAcceptedAt
          ? { disclaimer_accepted_at: disclaimerAcceptedAt }
          : { disclaimer_accepted_at: undefined }),
        mr_enabled: typeof body.mrEnabled === "boolean" ? body.mrEnabled : current.mr_enabled,
        allowed_hosts: nextHosts,
      };
      if (!disclaimerAcceptedAt) {
        delete nextProvider.disclaimer_accepted_at;
      }

      const nextConfig: Config = {
        ...savedConfig!,
        ...(body.acceptDisclaimer === true &&
        !savedConfig?.third_party_disclaimer_accepted_at &&
        disclaimerAcceptedAt
          ? { third_party_disclaimer_accepted_at: disclaimerAcceptedAt }
          : {}),
        ...(hasHostMutation ? { cloud_allowed_hosts: nextCloudHosts } : {}),
        providers: {
          ...(savedConfig?.providers ?? {}),
          [id]: nextProvider,
        },
      };

      try {
        saveConfig(cwd, nextConfig, { env });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }

      const saved = loadSavedConfigOptional(cwd, env) ?? nextConfig;
      const providerSummary = summarizeProvider(
        saved.providers?.[id] ?? nextProvider,
        getProviderApiKey(id, { env }),
      );
      sendJson(res, 200, {
        ok: true,
        provider: providerSummary,
        providers: buildProviderSummaries(saved, env),
      });
      return true;
    }

    throw new HttpError(404, "Not found");
  };
}
