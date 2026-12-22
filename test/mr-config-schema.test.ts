import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { initProject } from "../src/commands/init.js";
import { startUiServer } from "../src/commands/ui.js";
import {
  DEFAULT_MR_SHORTCUTS,
  loadConfig,
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
} from "../src/lib/config.js";
import { buildCurrentMrReviewConfigSnapshot, computeMrReviewDrift } from "../src/lib/mr/reviewer/config-drift.js";
import { setEngineApiKey } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { configPath, mrDbPath, mrReviewsDir, mrSecretsPath } from "../src/lib/paths.js";
import { applyUninstallPlan, buildUninstallPlan } from "../src/lib/uninstall.js";
import {
  eventToShortcutString,
  formatShortcutLabel,
  matchesShortcut,
  normalizeShortcutString,
} from "../ui/src/components/mr/shortcuts.js";
import { registerMrFoundationCleanup } from "./helpers/batch-b-mr-foundation.js";

const { isolated } = registerMrFoundationCleanup();

describe("MR paths and uninstall cleanup", () => {
  it("resolves mrSecretsPath, mrDbPath, and mrReviewsDir from homeDir or env.HOME", () => {
    const { home, env } = isolated();
    assert.equal(mrSecretsPath(home), path.join(home, ".baton", "mr-secrets.json"));
    assert.equal(mrDbPath(home), path.join(home, ".baton", "mr-review.sqlite"));
    assert.equal(mrReviewsDir(home), path.join(home, ".baton", "mr-reviews"));
    assert.equal(mrSecretsPath({ env }), path.join(home, ".baton", "mr-secrets.json"));
    assert.equal(mrDbPath({ env }), path.join(home, ".baton", "mr-review.sqlite"));
    assert.equal(mrReviewsDir({ env }), path.join(home, ".baton", "mr-reviews"));
  });

  it("includes MR secrets and SQLite files in clean uninstall plans", async () => {
    const { home, cwd, env } = isolated();
    setEngineApiKey("deepseek-main", "sk-test-1234567890", { env });
    const store = await openMrStore({ env });
    store.upsertHistory({
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/42",
      platform: "gitlab",
      host: "gitlab.example.com",
      projectPath: "team/app",
      iid: 42,
      title: "Demo MR",
      baseSha: "aaa111",
      headSha: "bbb222",
    });
    store.close();

    const secretsFile = mrSecretsPath(home);
    const dbFile = mrDbPath(home);
    assert.equal(fs.existsSync(secretsFile), true);
    assert.equal(fs.existsSync(dbFile), true);

    const plan = buildUninstallPlan({ cwd, env, clean: true });
    assert.ok(plan.targets.some((t) => t.path === "~/.baton/mr-secrets.json" && t.action === "remove"));
    assert.ok(plan.targets.some((t) => t.path === "~/.baton/mr-review.sqlite" && t.action === "remove"));

    applyUninstallPlan(plan, { env });
    assert.equal(fs.existsSync(secretsFile), false);
    assert.equal(fs.existsSync(dbFile), false);
    assert.equal(fs.existsSync(`${dbFile}-wal`), false);
    assert.equal(fs.existsSync(`${dbFile}-shm`), false);
  });
});

describe("MR config schema support", () => {
  it("round-trips planner settings and invalidates review drift when the agent runtime changes", () => {
    const { cwd, env } = isolated();
    const config = normalizeConfig({
      providers: { example: { agent_runtime: "codex", triage_models: ["opaque/model"] } },
      mr: { funnel: {
        planner_enabled: true,
        planner_provider_id: "example",
        planner_model: "opaque/model",
        planner_custom_prompt: " inspect context ",
      } },
    });
    saveConfig(cwd, config, { env });
    assert.deepEqual(loadConfig(cwd, { env }), config);
    const first = buildCurrentMrReviewConfigSnapshot(config, env);
    assert.ok(first.plannerConfigHash);
    config.providers!.example.agent_runtime = "claude";
    const second = buildCurrentMrReviewConfigSnapshot(config, env);
    assert.notEqual(first.plannerConfigHash, second.plannerConfigHash);
    assert.equal(computeMrReviewDrift(first, second).willRerunL2, true);
    assert.throws(() => normalizeConfig({ providers: { example: { agent_runtime: "invalid" } } }), /agent_runtime/);
    assert.throws(() => normalizeMrConfig({ funnel: { planner_enabled: "true" } }), /planner_enabled/);
    assert.equal(normalizeMrConfig({ funnel: {} }).funnel?.planner_enabled, undefined);
  });

  it("preserves existing config output byte-identically when mr is unset", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env, cli: "alpha" });
    const file = configPath(cwd, { env });
    const before = fs.readFileSync(file, "utf8");
    const loaded = loadConfig(cwd, { env });
    assert.equal("mr" in loaded, false);
    saveConfig(cwd, loaded, { env });
    const after = fs.readFileSync(file, "utf8");
    assert.equal(after, before);
  });

  it("normalizes defaults and round-trips [mr] and [[mr.engines]] without secrets", () => {
    const { cwd, env } = isolated();
    const defaults = normalizeMrConfig({});
    assert.deepEqual(defaults, {
      enabled: false,
      auto_review: true,
      mode: "cross_review",
      synthesizer_enabled: true,
      synthesizer_engine_id: "codex",
      max_concurrency: 2,
      timeout_sec: 90,
      diff_font_size: 13,
      shortcuts: { ...DEFAULT_MR_SHORTCUTS },
      workspace_dirs: [],
      engines: [],
    });

    saveConfig(
      cwd,
      {
        cli: { alpha: { enabled: true, review_models: ["m1"] } },
        mr: {
          enabled: true,
          auto_review: false,
          mode: "load_balance",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          max_concurrency: 3,
          timeout_sec: 120,
          workspace_dirs: ["/tmp/repo-a", "/tmp/repo-a", " /tmp/repo-b "],
          engines: [
            {
              id: "codex",
              name: "Codex CLI",
              kind: "builtin-cli",
              cli: "codex",
              enabled: true,
            },
            {
              id: "deepseek-1",
              name: "DeepSeek Reasoner",
              kind: "api-key",
              enabled: true,
              protocol: "openai-compatible",
              preset: "deepseek",
              baseUrl: "https://api.deepseek.com/v1",
              model: "deepseek-reasoner",
              useProxy: false,
              apiKey: "sk-must-not-be-written",
            },
            {
              id: "gemini-cli-1",
              name: "Gemini API CLI",
              kind: "local-cli",
              enabled: true,
              cliPreset: "gemini-api",
              command: "gemini-api",
              model: "gemini-4-neon",
              useProxy: true,
            },
            {
              id: "custom-skill-1",
              name: "Custom Skill",
              kind: "local-cli",
              enabled: true,
              cliPreset: "custom",
              command: "/usr/local/bin/my-review",
              args: ["--model", "{{model}}", "--json"],
              model: "custom-v1",
              useProxy: false,
            },
          ],
        },
      },
      { env },
    );

    const tomlText = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.doesNotMatch(tomlText, /sk-must-not-be-written|apiKey/);
    assert.match(tomlText, /\[mr\]/);
    assert.match(tomlText, /\[\[mr\.engines\]\]/);

    const loaded = loadConfig(cwd, { env });
    assert.deepEqual(loaded.mr, {
      enabled: true,
      auto_review: false,
      mode: "load_balance",
      synthesizer_enabled: true,
      synthesizer_engine_id: "codex",
      max_concurrency: 3,
      timeout_sec: 120,
      diff_font_size: 13,
      shortcuts: { ...DEFAULT_MR_SHORTCUTS },
      workspace_dirs: ["/tmp/repo-a", "/tmp/repo-b"],
      engines: [
        {
          id: "codex",
          name: "Codex CLI",
          kind: "builtin-cli",
          enabled: true,
          cli: "codex",
        },
        {
          id: "deepseek-1",
          name: "DeepSeek Reasoner",
          kind: "api-key",
          enabled: true,
          protocol: "openai-compatible",
          preset: "deepseek",
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-reasoner",
          useProxy: false,
        },
        {
          id: "gemini-cli-1",
          name: "Gemini API CLI",
          kind: "local-cli",
          enabled: true,
          cliPreset: "gemini-api",
          command: "gemini-api",
          model: "gemini-4-neon",
          useProxy: true,
        },
        {
          id: "custom-skill-1",
          name: "Custom Skill",
          kind: "local-cli",
          enabled: true,
          cliPreset: "custom",
          command: "/usr/local/bin/my-review",
          args: ["--model", "{{model}}", "--json"],
          model: "custom-v1",
          useProxy: false,
        },
      ],
    });
  });

  it("rejects invalid mr fields and duplicate engine ids", () => {
    assert.throws(
      () => normalizeConfig({ cli: {}, mr: { mode: "invalid_mode" } }),
      /mr\.mode/,
    );
    assert.throws(
      () => normalizeConfig({ cli: {}, mr: { max_concurrency: 0 } }),
      /max_concurrency/,
    );
    assert.throws(
      () =>
        normalizeConfig({
          cli: {},
          mr: {
            engines: [{ id: "bad", kind: "local-cli", cliPreset: "unknown", enabled: true }],
          },
        }),
      /cliPreset/,
    );
    assert.throws(
      () =>
        normalizeConfig({
          cli: {},
          mr: {
            engines: [{ id: "bad-args", kind: "local-cli", args: ["--ok", 123], enabled: true }],
          },
        }),
      /args/,
    );
    assert.throws(
      () => normalizeConfig({ cli: {}, mr: { diff_font_size: "14" } }),
      /diff_font_size/,
    );
    assert.equal(normalizeMrConfig({ diff_font_size: 6 }).diff_font_size, 11);
    assert.equal(normalizeMrConfig({ diff_font_size: 40 }).diff_font_size, 22);
    assert.equal(normalizeMrConfig({ diff_font_size: 15.6 }).diff_font_size, 16);

    const { cwd, env } = isolated();
    saveConfig(cwd, { cli: {}, mr: { enabled: true, diff_font_size: 18 } }, { env });
    assert.equal(loadConfig(cwd, { env }).mr?.diff_font_size, 18);
    assert.match(fs.readFileSync(configPath(cwd, { env }), "utf8"), /diff_font_size = 18/);
  });

  it("normalizes, serializes, and validates [mr.shortcuts] including disabled bindings", () => {
    const { cwd, env } = isolated();
    const partial = normalizeMrConfig({
      shortcuts: {
        file_comment: "m",
        toggle_wrap: "",
        save_comment: "Ctrl+Enter",
      },
    });
    assert.deepEqual(partial.shortcuts, {
      ...DEFAULT_MR_SHORTCUTS,
      file_comment: "m",
      toggle_wrap: "",
      save_comment: "Ctrl+Enter",
    });

    assert.throws(
      () => normalizeConfig({ cli: {}, mr: { shortcuts: "not-a-table" } }),
      /mr\.shortcuts/,
    );
    assert.throws(
      () => normalizeConfig({ cli: {}, mr: { shortcuts: { search: 123 } } }),
      /mr\.shortcuts\.search/,
    );

    saveConfig(
      cwd,
      {
        cli: {},
        mr: {
          enabled: true,
          shortcuts: {
            search: "Mod+k",
            file_comment: "m",
            toggle_wrap: "",
            save_comment: "Mod+Shift+Enter",
          },
        },
      },
      { env },
    );

    const tomlText = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.match(tomlText, /\[mr\.shortcuts\]/);
    assert.match(tomlText, /file_comment = "m"/);
    assert.match(tomlText, /toggle_wrap = ""/);

    const reloaded = loadConfig(cwd, { env });
    assert.deepEqual(reloaded.mr?.shortcuts, {
      ...DEFAULT_MR_SHORTCUTS,
      search: "Mod+k",
      file_comment: "m",
      toggle_wrap: "",
      save_comment: "Mod+Shift+Enter",
    });
  });

  it("matches, normalizes, captures, and formats MR review shortcuts across platforms", () => {
    const mkEvent = (init: Partial<KeyboardEvent>): KeyboardEvent =>
      ({
        key: "",
        code: "",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        ...init,
      }) as KeyboardEvent;

    // Bare modifier presses must be ignored
    assert.equal(eventToShortcutString(mkEvent({ key: "Meta", metaKey: true }), true), null);
    assert.equal(eventToShortcutString(mkEvent({ key: "Control", ctrlKey: true }), false), null);
    assert.equal(eventToShortcutString(mkEvent({ key: "Shift", shiftKey: true }), true), null);
    assert.equal(eventToShortcutString(mkEvent({ key: "Alt", altKey: true }), true), null);

    // Capturing shortcuts on macOS vs non-macOS
    assert.equal(eventToShortcutString(mkEvent({ key: "=", metaKey: true }), true), "Mod+=");
    assert.equal(
      eventToShortcutString(mkEvent({ key: "+", metaKey: true, shiftKey: true }), true),
      "Mod+=",
    );
    assert.equal(eventToShortcutString(mkEvent({ key: "Enter", metaKey: true }), true), "Mod+Enter");
    assert.equal(eventToShortcutString(mkEvent({ key: "Enter", ctrlKey: true }), false), "Mod+Enter");
    assert.equal(eventToShortcutString(mkEvent({ key: "C" }), true), "c");
    assert.equal(eventToShortcutString(mkEvent({ key: "/" }), true), "/");

    // Normalization
    assert.equal(normalizeShortcutString("Mod++"), "Mod+=");
    assert.equal(normalizeShortcutString("cmd+enter"), "Mod+Enter");
    assert.equal(normalizeShortcutString("  "), "");

    // Matching (including Mod+= / Mod++ equivalence and Enter)
    assert.equal(matchesShortcut(mkEvent({ key: "=", metaKey: true }), "Mod+=", true), true);
    assert.equal(
      matchesShortcut(mkEvent({ key: "+", metaKey: true, shiftKey: true }), "Mod+=", true),
      true,
    );
    assert.equal(matchesShortcut(mkEvent({ key: "=", ctrlKey: true }), "Mod+=", false), true);
    assert.equal(matchesShortcut(mkEvent({ key: "Enter", metaKey: true }), "Mod+Enter", true), true);
    assert.equal(matchesShortcut(mkEvent({ key: "Enter", ctrlKey: true }), "Mod+Enter", false), true);
    assert.equal(matchesShortcut(mkEvent({ key: "Enter" }), "Mod+Enter", true), false);
    assert.equal(matchesShortcut(mkEvent({ key: "c" }), "c", true), true);
    assert.equal(matchesShortcut(mkEvent({ key: "c" }), "", true), false);

    // Formatting
    assert.equal(formatShortcutLabel("Mod+=", true), "⌘=");
    assert.equal(formatShortcutLabel("Mod+-", true), "⌘-");
    assert.equal(formatShortcutLabel("Mod+0", true), "⌘0");
    assert.equal(formatShortcutLabel("Mod+Enter", true), "⌘↵");
    assert.equal(formatShortcutLabel("Mod+=", false), "Ctrl+=");
    assert.equal(formatShortcutLabel("Mod+Enter", false), "Ctrl+Enter");
    assert.equal(formatShortcutLabel("c", true), "C");
    assert.equal(formatShortcutLabel("/", true), "/");
    assert.equal(formatShortcutLabel("", true), "");
  });

  it("normalizes, serializes, and validates mr.custom_prompt including explicit empty-string disable", async () => {
    const { cwd, env } = isolated();

    assert.throws(
      () => normalizeConfig({ cli: {}, mr: { custom_prompt: 123 } }),
      /mr\.custom_prompt/,
    );

    // Omitting custom_prompt leaves it undefined and does not emit custom_prompt in TOML
    saveConfig(cwd, { cli: {}, mr: { enabled: true } }, { env });
    const unsetToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.doesNotMatch(unsetToml, /custom_prompt/);
    assert.equal(loadConfig(cwd, { env }).mr?.custom_prompt, undefined);

    // Explicit empty string "" is preserved to disable the built-in default prompt
    saveConfig(cwd, { cli: {}, mr: { enabled: true, custom_prompt: "" } }, { env });
    const emptyToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.match(emptyToml, /custom_prompt = ""/);
    assert.equal(loadConfig(cwd, { env }).mr?.custom_prompt, "");

    // Multiline custom prompt round-trips cleanly in TOML
    const multilinePrompt = "1. 检查并发安全\n2. 检查资源释放\n   - 关闭文件句柄";
    saveConfig(
      cwd,
      { cli: {}, mr: { enabled: true, custom_prompt: multilinePrompt } },
      { env },
    );
    assert.equal(loadConfig(cwd, { env }).mr?.custom_prompt, multilinePrompt);

    // PUT /api/mr/config persists, preserves on partial update, disables on "", and resets on null
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    try {
      const headers = {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      };

      const putCustom = await fetch(`${ui.origin}/api/mr/config`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mr: { custom_prompt: "Custom API prompt" } }),
      });
      assert.equal(putCustom.status, 200);
      const customBody = (await putCustom.json()) as { config: { custom_prompt?: string } };
      assert.equal(customBody.config.custom_prompt, "Custom API prompt");
      assert.equal(loadConfig(cwd, { env }).mr?.custom_prompt, "Custom API prompt");

      const putPartial = await fetch(`${ui.origin}/api/mr/config`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mr: { diff_font_size: 16 } }),
      });
      assert.equal(putPartial.status, 200);
      const partialBody = (await putPartial.json()) as {
        config: { custom_prompt?: string; diff_font_size?: number };
      };
      assert.equal(partialBody.config.diff_font_size, 16);
      assert.equal(partialBody.config.custom_prompt, "Custom API prompt");

      const putDisable = await fetch(`${ui.origin}/api/mr/config`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mr: { custom_prompt: "" } }),
      });
      assert.equal(putDisable.status, 200);
      const disableBody = (await putDisable.json()) as { config: { custom_prompt?: string } };
      assert.equal(disableBody.config.custom_prompt, "");
      assert.equal(loadConfig(cwd, { env }).mr?.custom_prompt, "");

      const putReset = await fetch(`${ui.origin}/api/mr/config`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mr: { custom_prompt: null } }),
      });
      assert.equal(putReset.status, 200);
      const resetBody = (await putReset.json()) as { config: { custom_prompt?: string } };
      assert.equal(resetBody.config.custom_prompt, undefined);
      assert.equal(loadConfig(cwd, { env }).mr?.custom_prompt, undefined);

      const putInvalid = await fetch(`${ui.origin}/api/mr/config`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mr: { custom_prompt: 42 } }),
      });
      assert.equal(putInvalid.status, 400);
    } finally {
      await ui.close();
    }
  });
});
