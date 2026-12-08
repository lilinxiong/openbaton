import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { createTranslator, I18N } from "../ui/src/i18n.ts";
import {
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  FALLBACK_POOL,
  isDraftDirty,
  normalizeCliProfile,
  normalizeConfigForUi,
  serializeCliProfileDraft,
  serializeConfigForSave,
  WATCHDOG_INTERVAL_OPTIONS,
} from "../ui/src/components/WorkspaceView.tsx";
import type { BatonConfig, UiAdapterSummary } from "../ui/src/types.ts";

const ADAPTERS: UiAdapterSummary[] = [
  { id: "agy", display_name: "Antigravity", supports_subagent_test: false },
  { id: "codex", display_name: "Codex", supports_subagent_test: true },
];

describe("UI resilient fallback & watchdog normalization and serialization", () => {
  it("exports fixed WATCHDOG_INTERVAL_OPTIONS and DEFAULT_WATCHDOG_INTERVAL_SEC = 90", () => {
    assert.deepEqual([...WATCHDOG_INTERVAL_OPTIONS], [0, 60, 90, 120, 180, 300]);
    assert.equal(DEFAULT_WATCHDOG_INTERVAL_SEC, 90);
    assert.equal(FALLBACK_POOL.key, "fallback_models");
  });

  it("normalizes fallback_models, fallback_to_root, and watchdog_interval_sec strictly in normalizeCliProfile", () => {
    const empty = normalizeCliProfile(undefined);
    assert.deepEqual(empty.fallback_models, []);
    assert.equal(empty.fallback_to_root, false);
    assert.equal(empty.watchdog_interval_sec, 90);

    // Deduplicates and trims fallback_models, coerces fallback_to_root strictly to boolean
    const populated = normalizeCliProfile({
      enabled: true,
      fallback_models: [" gemini-3-pro ", "", "gpt-5.4", "gemini-3-pro", 123],
      fallback_to_root: true,
      watchdog_interval_sec: 180,
    });
    assert.deepEqual(populated.fallback_models, ["gemini-3-pro", "gpt-5.4"]);
    assert.equal(populated.fallback_to_root, true);
    assert.equal(populated.watchdog_interval_sec, 180);

    // Non-boolean fallback_to_root defaults to false
    assert.equal(normalizeCliProfile({ fallback_to_root: "true" }).fallback_to_root, false);
    assert.equal(normalizeCliProfile({ fallback_to_root: 1 }).fallback_to_root, false);

    // Every valid fixed watchdog option is preserved
    for (const sec of [0, 60, 90, 120, 180, 300] as const) {
      assert.equal(normalizeCliProfile({ watchdog_interval_sec: sec }).watchdog_interval_sec, sec);
    }

    // Invalid watchdog values fall back to 90
    for (const invalid of [-1, 45, 75, 91, 90.5, "60", "90", null, true, Number.NaN, Infinity]) {
      assert.equal(
        normalizeCliProfile({ watchdog_interval_sec: invalid }).watchdog_interval_sec,
        90,
        `expected invalid watchdog ${String(invalid)} to normalize to 90`,
      );
    }
  });

  it("serializes fallback_models, fallback_to_root, and watchdog_interval_sec cleanly in serializeCliProfileDraft", () => {
    // Defaults are omitted
    const defaultDraft = normalizeCliProfile({
      enabled: true,
      fallback_models: [],
      fallback_to_root: false,
      watchdog_interval_sec: 90,
    });
    const defaultSerialized = serializeCliProfileDraft(defaultDraft);
    assert.equal(defaultSerialized.enabled, true);
    assert.equal("fallback_models" in defaultSerialized, false);
    assert.equal("fallback_to_root" in defaultSerialized, false);
    assert.equal("watchdog_interval_sec" in defaultSerialized, false);

    // Non-defaults are included (including 0s Off)
    const nonDefaultDraft = normalizeCliProfile({
      enabled: true,
      fallback_models: ["gemini-3.1-pro-high", "gpt-5.4"],
      fallback_to_root: true,
      watchdog_interval_sec: 0,
    });
    const nonDefaultSerialized = serializeCliProfileDraft(nonDefaultDraft);
    assert.deepEqual(nonDefaultSerialized.fallback_models, ["gemini-3.1-pro-high", "gpt-5.4"]);
    assert.equal(nonDefaultSerialized.fallback_to_root, true);
    assert.equal(nonDefaultSerialized.watchdog_interval_sec, 0);

    // Other non-default intervals (e.g. 120, 300) are serialized
    const interval120 = serializeCliProfileDraft(
      normalizeCliProfile({ enabled: true, watchdog_interval_sec: 120 }),
    );
    assert.equal(interval120.watchdog_interval_sec, 120);

    // Invalid value on draft normalizes to 90 and omits watchdog_interval_sec
    const invalidDraft = {
      ...defaultDraft,
      watchdog_interval_sec: 45 as unknown as 90,
    };
    assert.equal("watchdog_interval_sec" in serializeCliProfileDraft(invalidDraft), false);
  });

  it("round-trips and tracks dirty state in normalizeConfigForUi / serializeConfigForSave / isDraftDirty", () => {
    const raw: BatonConfig = {
      schema_version: 4,
      cli: {
        agy: {
          enabled: true,
          execution_models: ["gemini-3-flash"],
          fallback_models: ["gemini-3.1-pro-high"],
          fallback_to_root: true,
          watchdog_interval_sec: 300,
        },
      },
    };

    const normalized = normalizeConfigForUi(raw, ADAPTERS);
    assert.deepEqual(normalized.cli.agy?.fallback_models, ["gemini-3.1-pro-high"]);
    assert.equal(normalized.cli.agy?.fallback_to_root, true);
    assert.equal(normalized.cli.agy?.watchdog_interval_sec, 300);
    assert.deepEqual(normalized.cli.codex?.fallback_models, []);
    assert.equal(normalized.cli.codex?.fallback_to_root, false);
    assert.equal(normalized.cli.codex?.watchdog_interval_sec, 90);

    const savedOut = serializeConfigForSave(normalized);
    assert.deepEqual(savedOut.cli.agy?.fallback_models, ["gemini-3.1-pro-high"]);
    assert.equal(savedOut.cli.agy?.fallback_to_root, true);
    assert.equal(savedOut.cli.agy?.watchdog_interval_sec, 300);
    assert.equal("codex" in savedOut.cli, false);
    assert.equal(isDraftDirty(normalized, normalized), false);

    // Modifying codex watchdog_interval_sec / fallback_models / fallback_to_root marks dirty and persists entry
    const editedCodexWatchdog = {
      ...normalized,
      cli: {
        ...normalized.cli,
        codex: { ...normalized.cli.codex!, watchdog_interval_sec: 60 as const },
      },
    };
    assert.equal(isDraftDirty(normalized, editedCodexWatchdog), true);
    assert.equal(serializeConfigForSave(editedCodexWatchdog).cli.codex?.watchdog_interval_sec, 60);

    const editedCodexFallback = {
      ...normalized,
      cli: {
        ...normalized.cli,
        codex: { ...normalized.cli.codex!, fallback_models: ["gpt-5.4"] },
      },
    };
    assert.equal(isDraftDirty(normalized, editedCodexFallback), true);
    assert.deepEqual(serializeConfigForSave(editedCodexFallback).cli.codex?.fallback_models, ["gpt-5.4"]);

    const editedCodexRoot = {
      ...normalized,
      cli: {
        ...normalized.cli,
        codex: { ...normalized.cli.codex!, fallback_to_root: true },
      },
    };
    assert.equal(isDraftDirty(normalized, editedCodexRoot), true);
    assert.equal(serializeConfigForSave(editedCodexRoot).cli.codex?.fallback_to_root, true);

    // Reverting agy watchdog back to default 90 omits watchdog_interval_sec from saved JSON
    const revertedWatchdog = {
      ...normalized,
      cli: {
        ...normalized.cli,
        agy: { ...normalized.cli.agy!, watchdog_interval_sec: 90 as const },
      },
    };
    assert.equal(isDraftDirty(normalized, revertedWatchdog), true);
    assert.equal("watchdog_interval_sec" in (serializeConfigForSave(revertedWatchdog).cli.agy || {}), false);
  });

  it("renders watchdog_interval_sec as a fixed <select> (not <input>) alongside fallback controls in WorkspaceView", () => {
    const src = fs.readFileSync(path.resolve(import.meta.dir, "../ui/src/components/WorkspaceView.tsx"), "utf8");
    assert.ok(src.includes('id="cli-watchdog-interval"'));
    assert.ok(src.includes("<select"));
    assert.ok(src.includes('id="cli-fallback-to-root"'));
    assert.ok(src.includes('id={isFallbackPool ? "pool-fallback-models" : undefined}'));
    // Ensure no free-form number/text input is tied to watchdog
    assert.equal(/<input[^>]*watchdog/i.test(src), false);
  });

  it("provides zh-CN and en translations for fallback pool, fallback_to_root, and watchdog_interval_sec", () => {
    const requiredKeys = [
      "poolFallbackShort",
      "poolFallbackTitle",
      "poolFallbackDesc",
      "resilientTitle",
      "resilientSubtitle",
      "fallbackToRootTitle",
      "fallbackToRootDesc",
      "fallbackToRootDisclosureNote",
      "fallbackToRootEnabled",
      "fallbackToRootDisabled",
      "watchdogTitle",
      "watchdogDesc",
      "watchdogOption0",
      "watchdogOption60",
      "watchdogOption90",
      "watchdogOption120",
      "watchdogOption180",
      "watchdogOption300",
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
