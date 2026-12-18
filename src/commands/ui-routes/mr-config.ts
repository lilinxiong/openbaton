import type { Hono } from "hono";
import {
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
} from "../../lib/config.js";
import { invalidateMrCacheForHost } from "../../lib/mr/export.js";
import {
  clearHostAuth,
  deleteEngineApiKey,
  listHostAuthSummaries,
  setEngineApiKey,
  setHostCookies,
  setHostToken,
} from "../../lib/mr/secrets.js";
import type { BrowserCookieEntry, MrPlatform } from "../../lib/mr/types.js";
import { HttpError, isRecord, loadSavedConfigOptional } from "../ui-prefs.js";
import { buildMrConfigPayload, type CreateMrRouteHandlerOptions } from "./mr-shared.js";
import {
  assertMethod,
  disallowOtherMethods,
  jsonResponse,
  readOptionalJsonBodyFromContext,
  requireNonEmptyString,
  type UiHonoEnv,
} from "./shared.js";

const MAX_COOKIES_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

/** Registers `/api/mr/config`, `/api/mr/cloud-whitelist`, and `/api/mr/auth*` routes. */
export function registerMrConfigRoutes(
  app: Hono<UiHonoEnv>,
  options: CreateMrRouteHandlerOptions,
): void {
  const { cwd, env } = options;

  app.get("/api/mr/config", async (c) =>
    jsonResponse(c, 200, await buildMrConfigPayload(cwd, env)),
  );

  app.put("/api/mr/config", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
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
      const { custom_prompt: _baseCustomPrompt, ...restBaseMr } = baseMr;
      const mergedViewPrefs = isRecord(body.mr.view_prefs)
        ? { ...(baseMr.view_prefs ?? {}), ...body.mr.view_prefs }
        : body.mr.view_prefs === undefined
          ? baseMr.view_prefs
          : body.mr.view_prefs;
      const resolvedCustomPrompt =
        body.mr.custom_prompt === undefined ? baseMr.custom_prompt : body.mr.custom_prompt;
      try {
        normalizedMr = normalizeMrConfig({
          ...restBaseMr,
          ...body.mr,
          ...(mergedViewPrefs !== undefined ? { view_prefs: mergedViewPrefs } : {}),
          ...(resolvedCustomPrompt !== undefined ? { custom_prompt: resolvedCustomPrompt } : {}),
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

    return jsonResponse(c, 200, await buildMrConfigPayload(cwd, env));
  });
  disallowOtherMethods(app, "/api/mr/config");

  app.put("/api/mr/cloud-whitelist", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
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
    return jsonResponse(c, 200, { ok: true, ...payload });
  });
  disallowOtherMethods(app, "/api/mr/cloud-whitelist");

  app.get("/api/mr/auth", (c) =>
    jsonResponse(c, 200, { sessions: listHostAuthSummaries({ env }) }),
  );
  disallowOtherMethods(app, "/api/mr/auth");

  app.post("/api/mr/auth/cookies", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c, MAX_COOKIES_BODY_BYTES);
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
    return jsonResponse(c, 200, { ok: true, sessions: listHostAuthSummaries({ env }) });
  });
  disallowOtherMethods(app, "/api/mr/auth/cookies");

  app.post("/api/mr/auth/token", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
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
    return jsonResponse(c, 200, { ok: true, sessions: listHostAuthSummaries({ env }) });
  });
  disallowOtherMethods(app, "/api/mr/auth/token");

  app.all("/api/mr/auth/*", (c) => {
    const rawHost = c.req.path.slice("/api/mr/auth/".length);
    if (!rawHost || rawHost.includes("/")) {
      throw new HttpError(404, "Not found");
    }
    assertMethod(c.req.method, "DELETE");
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
    return jsonResponse(c, 200, { ok: true, sessions: listHostAuthSummaries({ env }) });
  });
}
