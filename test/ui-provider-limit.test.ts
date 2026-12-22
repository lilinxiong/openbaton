import assert from "node:assert/strict";
import { it } from "bun:test";
import {
  applySavedDraft,
  buildSavePayload,
  draftFromPreset,
  draftFromStatus,
  parseProviderConcurrency,
} from "../ui/src/components/providers/draftHelpers.js";
import { FALLBACK_PRESETS } from "../ui/src/components/providers/presets.js";
import type { ApiProviderStatus } from "../ui/src/types/providers.js";

const saved: ApiProviderStatus = {
  id: "custom", name: "Gateway", preset: "custom", protocol: "anthropic",
  base_url: "https://example.test/v1", hasApiKey: false, apiKeyHint: "",
  allowed_hosts: [], models: [], execution_models: [], review_models: [],
  investigation_models: [], implementation_models: [], triage_models: [],
};

it("defaults existing providers and new presets to three concurrent requests", () => {
  for (const draft of [draftFromStatus(saved), draftFromPreset(FALLBACK_PRESETS.kimi, [])]) {
    assert.equal(draft.max_concurrency, "3");
    assert.equal(buildSavePayload(draft).max_concurrency, 3);
  }
});

it("serializes a custom limit and reads the saved value", () => {
  const draft = draftFromStatus({ ...saved, max_concurrency: 5 });
  assert.equal(draft.max_concurrency, "5");
  const edited = { ...draft, max_concurrency: "7" };
  assert.equal(buildSavePayload(edited).max_concurrency, 7);
  assert.equal(applySavedDraft(edited, edited, { ...saved, max_concurrency: 7 })?.max_concurrency, "7");
});

it("only accepts positive safe integers", () => {
  for (const invalid of ["", " ", "0", "-1", "1.1", "NaN", "Infinity", "9e3", "9007199254740992"]) {
    assert.equal(parseProviderConcurrency(invalid), undefined, invalid);
  }
  assert.equal(parseProviderConcurrency("1"), 1);
  assert.equal(parseProviderConcurrency("9007199254740991"), Number.MAX_SAFE_INTEGER);
});
