import assert from "node:assert/strict";
import { it } from "bun:test";
import {
  applySavedDraft,
  buildSavePayload,
  draftFromPreset,
  draftFromStatus,
  mergeFetchedModels,
  validateProviderProxy,
  type ProviderDraft,
} from "../ui/src/components/providers/draftHelpers.js";
import { FALLBACK_PRESETS } from "../ui/src/components/providers/presets.js";
import type { ApiProviderStatus } from "../ui/src/types/providers.js";

const saved: ApiProviderStatus = {
  id: "gateway", name: "Gateway", preset: "custom", protocol: "anthropic",
  anthropic_auth: "bearer", base_url: "https://example.test/v1",
  hasApiKey: true, apiKeyHint: "mock", allowed_hosts: [],
  models: ["one"], execution_models: [], review_models: [],
  investigation_models: [], implementation_models: [], triage_models: [],
};

it("keeps selection and edits made during the initial provider PUT", () => {
  const submitted = { ...draftFromStatus(saved), isNew: true, apiKeyInput: "mock" };
  assert.deepEqual(applySavedDraft(submitted, submitted, saved), draftFromStatus(saved));
  const edited = { ...submitted, name: "Changed" };
  const other = draftFromStatus({ ...saved, id: "other" });
  for (const active of [edited, other, null]) {
    assert.equal(applySavedDraft(active, submitted, saved), active);
  }
});

it("merges models only into a draft still using the fetched connection", () => {
  const draft = draftFromStatus(saved);
  const changes: Partial<ProviderDraft>[] = [
    { id: "other" }, { isNew: true },
    { proxy: { ...draft.proxy, mode: "direct" } }, { base_url: "https://other.test/v1" },
    { protocol: "gemini" }, { anthropic_auth: "x-api-key" },
    { apiKeyInput: "replacement" }, { clearApiKey: true }, { apiKeyHint: "different" },
  ];
  for (const change of changes) {
    const active = { ...draft, ...change };
    assert.equal(mergeFetchedModels(active, saved, ["two"]), active);
  }
  const edited = { ...draft, name: "Changed", models: ["one", "manual"] };
  assert.deepEqual(mergeFetchedModels(edited, saved, ["one", "two"]), {
    ...edited, models: ["one", "manual", "two"],
  });
});

it("round-trips provider proxy modes and discards inactive custom values", () => {
  const custom = { mode: "custom" as const, https_proxy: "http://127.0.0.1:8080", no_proxy: ".test" };
  const draft = draftFromStatus({ ...saved, proxy: custom });
  assert.deepEqual(buildSavePayload(draft).proxy, custom);
  assert.deepEqual(buildSavePayload({ ...draft, proxy: { ...draft.proxy, mode: "direct" } }).proxy, { mode: "direct" });
  assert.deepEqual(buildSavePayload({ ...draft, proxy: { ...draft.proxy, mode: "inherit" } }).proxy, { mode: "inherit" });
  assert.equal(draftFromStatus(saved).proxy.mode, "inherit");
  assert.equal(draftFromPreset(FALLBACK_PRESETS.custom, []).proxy.mode, "inherit");
  const edited = { ...draft, proxy: { ...draft.proxy, no_proxy: ".other" } };
  assert.equal(mergeFetchedModels(edited, { ...saved, proxy: custom }, ["two"]), edited);
});

it("rejects custom proxy without a usable URL", () => {
  const t = (key: string) => key;
  const proxy = { ...draftFromStatus(saved).proxy, mode: "custom" as const };
  assert.equal(validateProviderProxy(proxy, t), "providerProxyRequiredError");
  assert.equal(validateProviderProxy({ ...proxy, no_proxy: ".test" }, t), "providerProxyRequiredError");
  assert.equal(validateProviderProxy({ ...proxy, http_proxy: "invalid" }, t), "proxyErrInvalidUrl");
  assert.equal(validateProviderProxy({ ...proxy, https_proxy: "http://127.0.0.1:8080" }, t), null);
  assert.equal(validateProviderProxy({ ...proxy, mode: "direct" }, t), null);
});
