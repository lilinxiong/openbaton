import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { createTranslator, I18N } from "../ui/src/i18n.ts";
import {
  isDraftDirty,
  normalizeCliProfile,
  normalizeConfigForUi,
  serializeCliProfileDraft,
  serializeConfigForSave,
} from "../ui/src/components/WorkspaceView.tsx";
import type { BatonConfig, UiAdapterSummary } from "../ui/src/types.ts";

const ADAPTERS: UiAdapterSummary[] = [
  { id: "agy", display_name: "Antigravity", supports_subagent_test: false },
  { id: "codex", display_name: "Codex", supports_subagent_test: true },
];

describe("UI auto_trigger draft normalization and serialization", () => {
  it("normalizes auto_trigger strictly to boolean in normalizeCliProfile", () => {
    assert.equal(normalizeCliProfile(undefined).auto_trigger, false);
    assert.equal(normalizeCliProfile({}).auto_trigger, false);
    assert.equal(normalizeCliProfile({ enabled: true }).auto_trigger, false);
    assert.equal(normalizeCliProfile({ auto_trigger: false }).auto_trigger, false);
    assert.equal(normalizeCliProfile({ auto_trigger: "true" }).auto_trigger, false);
    assert.equal(normalizeCliProfile({ auto_trigger: 1 }).auto_trigger, false);

    const enabled = normalizeCliProfile({ enabled: true, auto_trigger: true });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.auto_trigger, true);

    const disabledButPreserved = normalizeCliProfile({ enabled: false, auto_trigger: true });
    assert.equal(disabledButPreserved.enabled, false);
    assert.equal(disabledButPreserved.auto_trigger, true);
  });

  it("preserves and defaults auto_trigger across adapters in normalizeConfigForUi", () => {
    const raw: BatonConfig = {
      schema_version: 4,
      cli: {
        agy: {
          enabled: true,
          auto_trigger: true,
          execution_models: ["gemini-3-flash"],
        },
      },
    };

    const normalized = normalizeConfigForUi(raw, ADAPTERS);
    assert.equal(normalized.cli.agy?.enabled, true);
    assert.equal(normalized.cli.agy?.auto_trigger, true);
    assert.deepEqual(normalized.cli.agy?.execution_models, ["gemini-3-flash"]);

    assert.equal(normalized.cli.codex?.enabled, false);
    assert.equal(normalized.cli.codex?.auto_trigger, false);
  });

  it("includes auto_trigger only when true in serializeCliProfileDraft", () => {
    const offDraft = normalizeCliProfile({ enabled: true, auto_trigger: false });
    const offSerialized = serializeCliProfileDraft(offDraft);
    assert.equal(offSerialized.enabled, true);
    assert.equal("auto_trigger" in offSerialized, false);

    const onDraft = normalizeCliProfile({
      enabled: true,
      auto_trigger: true,
      review_models: ["gpt-5.4"],
    });
    const onSerialized = serializeCliProfileDraft(onDraft);
    assert.equal(onSerialized.enabled, true);
    assert.equal(onSerialized.auto_trigger, true);
    assert.deepEqual(onSerialized.review_models, ["gpt-5.4"]);

    const disabledWithAutoTrigger = normalizeCliProfile({
      enabled: false,
      auto_trigger: true,
    });
    const disabledSerialized = serializeCliProfileDraft(disabledWithAutoTrigger);
    assert.equal(disabledSerialized.enabled, false);
    assert.equal(disabledSerialized.auto_trigger, true);
  });

  it("preserves or omits auto_trigger cleanly in serializeConfigForSave and tracks dirty state", () => {
    const saved = normalizeConfigForUi(
      {
        schema_version: 4,
        cli: {
          agy: {
            enabled: true,
            execution_models: ["gemini-3-flash"],
          },
        },
      },
      ADAPTERS,
    );

    const initialOut = serializeConfigForSave(saved);
    assert.equal("auto_trigger" in (initialOut.cli.agy || {}), false);
    assert.equal("codex" in initialOut.cli, false);
    assert.equal(isDraftDirty(saved, saved), false);

    const toggledOn = {
      ...saved,
      cli: {
        ...saved.cli,
        agy: { ...saved.cli.agy!, auto_trigger: true },
      },
    };
    assert.equal(isDraftDirty(saved, toggledOn), true);
    const savedOnOut = serializeConfigForSave(toggledOn);
    assert.equal(savedOnOut.cli.agy?.auto_trigger, true);

    // Turning enabled=false still preserves auto_trigger=true in serialized draft
    const disabledCliDraft = {
      ...toggledOn,
      cli: {
        ...toggledOn.cli,
        agy: {
          ...toggledOn.cli.agy!,
          enabled: false,
          execution_models: [],
        },
      },
    };
    const disabledOut = serializeConfigForSave(disabledCliDraft);
    assert.equal(disabledOut.cli.agy?.enabled, false);
    assert.equal(disabledOut.cli.agy?.auto_trigger, true);
  });

  it("provides zh-CN and en translations for auto_trigger toggle labels and hints", () => {
    const requiredKeys = [
      "autoTriggerTitle",
      "autoTriggerDesc",
      "autoTriggerEnabled",
      "autoTriggerDisabled",
      "autoTriggerRequiresEnabledHint",
      "autoTriggerRequiresPoolHint",
    ];

    for (const lang of ["zh-CN", "en"] as const) {
      const t = createTranslator(lang);
      for (const key of requiredKeys) {
        assert.equal(typeof I18N[lang][key], "string", `missing ${lang}.${key}`);
        assert.ok(I18N[lang][key].trim().length > 0, `empty ${lang}.${key}`);
        assert.notEqual(t(key), key);
      }
    }
  });
});
