import { DEFAULT_PLANNER_PROMPT } from "../src/lib/mr/planner/prompt.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import { run } from "../src/cli.js";
import { parseMrArgs, runMr } from "../src/commands/mr.js";
import {
  parseUiArgs,
  runUi,
  startUiServer,
  type PickDirectoryRequest,
} from "../src/commands/ui.js";
import { DEFAULT_MR_SHORTCUTS, loadConfig, saveConfig } from "../src/lib/config.js";
import { getCachedMrSnapshot, loadMrSnapshot } from "../src/lib/mr/export.js";
import { inspectLocalRepoAlignment } from "../src/lib/mr/git-diff.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { SWIFT_APP_SOURCE } from "../src/lib/macos-app.js";
import { mrReviewsDir, mrSecretsPath } from "../src/lib/paths.js";
import { renderUiPage } from "../src/ui/page.js";
import {
  isolatedEnv,
  openServers,
  parseNdjson,
  registerMrRoutesTestCleanup,
  tempDirs,
} from "./helpers/batch-a-mr-routes.js";

registerMrRoutesTestCleanup();

describe("MR HTTP API routes (/api/mr/*)", () => {
  it("enforces Host, Origin, and X-Baton-Token security on /api/mr/* routes", async () => {
    const { cwd, env } = isolatedEnv();
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    // Missing token -> 401
    const unauth = await fetch(`${ui.origin}/api/mr/config`);
    assert.equal(unauth.status, 401);

    // Wrong Origin -> 403
    const badOrigin = await fetch(`${ui.origin}/api/mr/config`, {
      headers: {
        Origin: "https://evil.example.com",
        "X-Baton-Token": ui.token,
      },
    });
    assert.equal(badOrigin.status, 403);

    // Wrong method -> 405
    const badMethod = await fetch(`${ui.origin}/api/mr/auth`, {
      method: "POST",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(badMethod.status, 405);
  });

  it("reads/updates [mr] config & secrets without altering cli.* or proxy and never leaks raw secrets", async () => {
    const { home, cwd, env } = isolatedEnv();
    // Seed existing baton config with proxy + cli.codex + cli.agy
    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: { enabled: true, https_proxy: "http://127.0.0.1:7897" },
        cli: {
          codex: {
            enabled: true,
            auto_trigger: true,
            execution_models: ["gpt-5"],
            review_models: ["gpt-5", "gpt-5-codex"],
            fallback_models: ["gpt-5-mini"],
          },
          agy: {
            enabled: false,
            review_models: ["gemini-2.5-pro"],
          },
        },
      },
      { env },
    );

    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    const initialRes = await fetch(`${ui.origin}/api/mr/config`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(initialRes.status, 200);
    const initialBody = (await initialRes.json()) as {
      defaultPlannerPrompt: string;
      config: { enabled: boolean; mode: string; max_concurrency: number };
      engines: Array<{
        id: string;
        kind: string;
        batonReviewModels: string[];
        fallbackModels: string[];
        hasApiKey: boolean;
        maskedApiKey: string;
      }>;
      presets: Record<string, unknown>;
      authSessions: unknown[];
      history: unknown[];
    };
    assert.equal(initialBody.defaultPlannerPrompt, DEFAULT_PLANNER_PROMPT);
    assert.equal(initialBody.config.enabled, false);
    assert.equal(initialBody.config.mode, "cross_review");
    assert.equal((initialBody.config as { diff_font_size?: number }).diff_font_size, 13);
    assert.ok(initialBody.presets.deepseek);
    const codexEngine = initialBody.engines.find((e) => e.id === "codex");
    assert.ok(codexEngine);
    assert.deepEqual(codexEngine.batonReviewModels, ["gpt-5", "gpt-5-codex"]);
    assert.deepEqual(codexEngine.fallbackModels, ["gpt-5-mini"]);

    // Update [mr] config + add an api-key engine with secret
    const rawApiKey = "sk-super-secret-deepseek-12345678";
    const putRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: {
          enabled: true,
          mode: "cross_review",
          workspace_dirs: [cwd],
          engines: [
            {
              id: "deepseek-main",
              name: "DeepSeek",
              kind: "api-key",
              enabled: true,
              preset: "deepseek",
              model: "deepseek-chat",
            },
          ],
        },
        engineApiKeys: {
          "deepseek-main": rawApiKey,
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putText = await putRes.text();
    assert.ok(!putText.includes(rawApiKey), "raw API key must never appear in HTTP response");

    const updated = JSON.parse(putText) as typeof initialBody;
    assert.equal(updated.config.enabled, true);
    const ds = updated.engines.find((e) => e.id === "deepseek-main");
    assert.ok(ds);
    assert.equal(ds.hasApiKey, true);
    assert.equal(ds.maskedApiKey, "sk-s...5678");

    // Verify existing proxy & cli.* settings were preserved untouched
    const savedConfig = loadConfig(cwd, { env });
    assert.deepEqual(savedConfig.proxy, { enabled: true, https_proxy: "http://127.0.0.1:7897" });
    assert.deepEqual(savedConfig.cli.codex?.execution_models, ["gpt-5"]);
    assert.deepEqual(savedConfig.cli.codex?.review_models, ["gpt-5", "gpt-5-codex"]);
    assert.equal(savedConfig.cli.codex?.auto_trigger, true);
    assert.equal(savedConfig.cli.agy?.enabled, false);
    assert.equal(savedConfig.mr?.enabled, true);

    // Verify mr-secrets.json permissions 0o600 on Unix
    const secretsFile = mrSecretsPath(home);
    assert.equal(fs.existsSync(secretsFile), true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(secretsFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Delete API key via null
    const delKeyRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        engineApiKeys: { "deepseek-main": null },
      }),
    });
    assert.equal(delKeyRes.status, 200);
    const afterDel = (await delKeyRes.json()) as typeof initialBody;
    const dsAfter = afterDel.engines.find((e) => e.id === "deepseek-main");
    assert.equal(dsAfter?.hasApiKey, false);
    assert.equal(dsAfter?.maskedApiKey, "");

    // Regression: PUT /api/config without mr must preserve existing [mr] in config.toml
    const putUiConfigRes = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: 4,
          proxy: { enabled: true, https_proxy: "http://127.0.0.1:7897" },
          cli: {
            codex: {
              enabled: true,
              auto_trigger: true,
              execution_models: ["gpt-5"],
              review_models: ["gpt-5", "gpt-5-codex"],
              fallback_models: ["gpt-5-mini"],
            },
          },
        },
      }),
    });
    assert.equal(putUiConfigRes.status, 200);
    const afterUiPut = loadConfig(cwd, { env });
    assert.equal(afterUiPut.mr?.enabled, true);
    assert.equal(afterUiPut.mr?.mode, "cross_review");
    assert.equal(
      afterUiPut.mr?.engines.some((e) => e.id === "deepseek-main"),
      true,
    );

    // Partial PUT /api/mr/config updating only diff_font_size preserves other [mr] fields and clamps 11..22
    const fontRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: { diff_font_size: 17 },
      }),
    });
    assert.equal(fontRes.status, 200);
    const fontJson = (await fontRes.json()) as {
      config: { enabled: boolean; diff_font_size?: number; engines: Array<{ id: string }> };
    };
    assert.equal(fontJson.config.diff_font_size, 17);
    assert.equal(fontJson.config.enabled, true);
    assert.equal(fontJson.config.engines.some((e) => e.id === "deepseek-main"), true);
    assert.equal(loadConfig(cwd, { env }).mr?.diff_font_size, 17);

    const clampFontRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: { diff_font_size: 99 },
      }),
    });
    assert.equal(clampFontRes.status, 200);
    const clampJson = (await clampFontRes.json()) as { config: { diff_font_size?: number } };
    assert.equal(clampJson.config.diff_font_size, 22);

    // PUT /api/mr/config persists custom [mr.shortcuts] and supports resetting back to defaults
    const customShortcuts = {
      ...DEFAULT_MR_SHORTCUTS,
      search: "Mod+k",
      file_comment: "m",
      toggle_wrap: "",
      save_comment: "Ctrl+Enter",
    };
    const customShortcutsRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: { shortcuts: customShortcuts },
      }),
    });
    assert.equal(customShortcutsRes.status, 200);
    const customShortcutsJson = (await customShortcutsRes.json()) as {
      config: { shortcuts?: Record<string, string>; diff_font_size?: number };
    };
    assert.deepEqual(customShortcutsJson.config.shortcuts, customShortcuts);
    assert.equal(customShortcutsJson.config.diff_font_size, 22);
    assert.deepEqual(loadConfig(cwd, { env }).mr?.shortcuts, customShortcuts);

    // Partial update of another field preserves custom shortcuts
    const fontOnlyRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: { diff_font_size: 15 },
      }),
    });
    assert.equal(fontOnlyRes.status, 200);
    assert.deepEqual(loadConfig(cwd, { env }).mr?.shortcuts, customShortcuts);

    // Reset shortcuts to defaults
    const resetShortcutsRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: { shortcuts: { ...DEFAULT_MR_SHORTCUTS } },
      }),
    });
    assert.equal(resetShortcutsRes.status, 200);
    const resetShortcutsJson = (await resetShortcutsRes.json()) as {
      config: { shortcuts?: Record<string, string> };
    };
    assert.deepEqual(resetShortcutsJson.config.shortcuts, DEFAULT_MR_SHORTCUTS);
    assert.deepEqual(loadConfig(cwd, { env }).mr?.shortcuts, DEFAULT_MR_SHORTCUTS);

    // The default is supplied separately, never persisted as a user override.
    for (const prompt of ["按调用链分组", undefined]) {
      const headers = { "Content-Type": "application/json", "X-Baton-Token": ui.token };
      const save = await fetch(`${ui.origin}/api/mr/config`, {
        method: "PUT", headers,
        body: JSON.stringify({ mr: { funnel: { planner_enabled: true, planner_custom_prompt: prompt } } }),
      });
      assert.equal(save.status, 200);
      const reloaded = await fetch(`${ui.origin}/api/mr/config`, { headers });
      const data = await reloaded.json() as {
        defaultPlannerPrompt: string; config: { funnel: { planner_custom_prompt?: string } };
      };
      assert.equal(data.defaultPlannerPrompt, DEFAULT_PLANNER_PROMPT);
      assert.equal(data.config.funnel.planner_custom_prompt, prompt);
      assert.equal(loadConfig(cwd, { env }).mr?.funnel?.planner_custom_prompt, prompt);
    }
  });

  it("exposes localCliPresets and persists local-cli engines with cliAvailable checks via /api/mr/config", async () => {
    const { home, cwd, env } = isolatedEnv();
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-routes-bin-"));
    tempDirs.push(binDir);
    const fakeGemini = path.join(binDir, "gemini-api");
    const fakeSkill = path.join(binDir, "my-skill");
    fs.writeFileSync(fakeGemini, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    fs.writeFileSync(fakeSkill, "#!/bin/sh\necho skill\n", { mode: 0o755 });

    const routeEnv = {
      ...env,
      BATON_GEMINI_API_PATH: fakeGemini,
    };

    const ui = await startUiServer({
      cwd,
      env: routeEnv,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
    });
    openServers.push(ui);

    const getRes = await fetch(`${ui.origin}/api/mr/config`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(getRes.status, 200);
    const initialBody = (await getRes.json()) as {
      engines: Array<{ id: string; kind: string; cliAvailable: boolean }>;
      localCliPresets: Record<
        string,
        {
          preset: string;
          label: string;
          command: string;
          defaultModel: string;
          suggestedModels: string[];
          detectedAvailable: boolean;
        }
      >;
    };
    const builtinIds = initialBody.engines
      .filter((e) => e.kind === "builtin-cli")
      .map((e) => e.id)
      .sort();
    assert.deepEqual(builtinIds, ["agy", "codex"]);
    assert.equal(initialBody.localCliPresets["gemini-api"].detectedAvailable, true);
    assert.equal(initialBody.localCliPresets["gemini-api"].defaultModel, "gemini-4-hydrogen");

    const putRes = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: {
          enabled: true,
          engines: [
            {
              id: "gemini-api-1",
              name: "Gemini API CLI",
              kind: "local-cli",
              cliPreset: "gemini-api",
              command: "gemini-api",
              model: "gemini-4-neon",
              useProxy: true,
              enabled: true,
            },
            {
              id: "skill-1",
              name: "Custom Skill",
              kind: "local-cli",
              cliPreset: "custom",
              command: fakeSkill,
              args: ["--model", "{{model}}"],
              model: "custom-m1",
              useProxy: false,
              enabled: true,
            },
            {
              id: "missing-cli",
              name: "Missing CLI",
              kind: "local-cli",
              cliPreset: "custom",
              command: path.join(binDir, "nonexistent-cli"),
              enabled: true,
            },
          ],
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const updated = (await putRes.json()) as {
      engines: Array<{
        id: string;
        kind: string;
        cliPreset?: string;
        command?: string;
        args?: string[];
        model?: string;
        useProxy?: boolean;
        cliAvailable: boolean;
        available: boolean;
      }>;
    };
    const gEngine = updated.engines.find((e) => e.id === "gemini-api-1");
    const sEngine = updated.engines.find((e) => e.id === "skill-1");
    const mEngine = updated.engines.find((e) => e.id === "missing-cli");
    assert.equal(gEngine?.kind, "local-cli");
    assert.equal(gEngine?.cliAvailable, true);
    assert.equal(gEngine?.model, "gemini-4-neon");
    assert.equal(sEngine?.cliAvailable, true);
    assert.deepEqual(sEngine?.args, ["--model", "{{model}}"]);
    assert.equal(sEngine?.useProxy, false);
    assert.equal(mEngine?.cliAvailable, false);
    assert.equal(updated.engines.filter((e) => e.kind === "builtin-cli").length, 2);

    const saved = loadConfig(cwd, { env: routeEnv });
    assert.equal(saved.mr?.engines.length, 3);
    assert.equal(fs.existsSync(path.join(home, ".baton", "config.toml")), true);
  });

  it("manages host cookies (>1 MiB allowed) and tokens without leaking raw secrets", async () => {
    const { cwd, env } = isolatedEnv();
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    // Standard route still enforces 1 MiB limit
    const largeConfigPayload = JSON.stringify({
      mr: { workspace_dirs: ["x".repeat(1_200_000)] },
    });
    const tooLargeConfig = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: largeConfigPayload,
    });
    assert.equal(tooLargeConfig.status, 413);

    // /api/mr/auth/cookies allows >1 MiB (up to 2 MiB)
    const bigCookieValue = "c".repeat(1_200_000);
    const cookieRes = await fetch(`${ui.origin}/api/mr/auth/cookies`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        host: "git.example.com:8443",
        platform: "gitlab",
        cookies: [
          {
            name: "_gitlab_session",
            value: bigCookieValue,
            domain: "git.example.com",
            path: "/",
            httpOnly: true,
            secure: true,
          },
        ],
      }),
    });
    assert.equal(cookieRes.status, 200);
    const cookieText = await cookieRes.text();
    assert.ok(!cookieText.includes(bigCookieValue), "raw cookies must not be returned");
    const cookieJson = JSON.parse(cookieText) as {
      ok: boolean;
      sessions: Array<{ host: string; hasCookies: boolean; cookieCount: number }>;
    };
    assert.equal(cookieJson.ok, true);
    assert.equal(cookieJson.sessions[0]?.host, "git.example.com:8443");
    assert.equal(cookieJson.sessions[0]?.hasCookies, true);
    assert.equal(cookieJson.sessions[0]?.cookieCount, 1);

    // Save token
    const rawToken = "glpat-secret-token-xyz";
    const tokenRes = await fetch(`${ui.origin}/api/mr/auth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ host: "git.example.com:8443", token: rawToken }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenText = await tokenRes.text();
    assert.ok(!tokenText.includes(rawToken), "raw host token must not be returned");

    // GET /api/mr/auth
    const listRes = await fetch(`${ui.origin}/api/mr/auth`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes(rawToken));
    assert.ok(!listText.includes(bigCookieValue));

    // DELETE /api/mr/auth/:host (URL-encoded)
    const delRes = await fetch(`${ui.origin}/api/mr/auth/${encodeURIComponent("git.example.com:8443")}`, {
      method: "DELETE",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; sessions: unknown[] };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.sessions.length, 0);
  });

});
