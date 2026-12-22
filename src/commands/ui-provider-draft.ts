import { isDeepStrictEqual } from "node:util";
import { normalizeApiProviderConfig, type ApiProviderConfig } from "../lib/config.js";
import { HttpError } from "./ui-prefs.js";

export function assertExpectedProviderProxy(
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

export function buildDraftProviderForProbe(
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
    ...(body?.max_concurrency !== undefined ? { max_concurrency: body.max_concurrency } : {}),
  };
  try {
    return normalizeApiProviderConfig(merged, id);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
}
