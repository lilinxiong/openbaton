import assert from "node:assert/strict";
import { it } from "bun:test";
import {
  applySavedDraft,
  draftFromStatus,
  mergeFetchedModels,
  type ProviderDraft,
} from "../ui/src/components/providers/draftHelpers.js";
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
    { id: "other" }, { isNew: true }, { base_url: "https://other.test/v1" },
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
