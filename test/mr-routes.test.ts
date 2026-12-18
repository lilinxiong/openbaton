import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import { run } from "../src/cli.js";
import { parseMrArgs, runMr } from "../src/commands/mr.js";
import {
  parseUiArgs,
  runUi,
  startUiServer,
  type PickDirectoryRequest,
  type UiServer,
} from "../src/commands/ui.js";
import { DEFAULT_MR_SHORTCUTS, loadConfig, saveConfig } from "../src/lib/config.js";
import { clearMrSnapshotCache, getCachedMrSnapshot, loadMrSnapshot } from "../src/lib/mr/export.js";
import { inspectLocalRepoAlignment } from "../src/lib/mr/git-diff.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { SWIFT_APP_SOURCE } from "../src/lib/macos-app.js";
import { mrReviewsDir, mrSecretsPath } from "../src/lib/paths.js";
import { renderUiPage } from "../src/ui/page.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  clearMrSnapshotCache();
  while (openServers.length) {
    const srv = openServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolatedEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-routes-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-routes-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({ HOME: home });
  return { home, cwd, env };
}

function parseNdjson(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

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

  it("loads MR, handles 401 AUTH_REQUIRED, tracks read files, and expands LFS", async () => {
    const { cwd, env } = isolatedEnv();
    let requireAuth = true;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (requireAuth) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.includes("/api/v4/projects/") && url.endsWith("/merge_requests/42")) {
        return new Response(
          JSON.stringify({
            iid: 42,
            title: "feat: test mr",
            web_url: "https://gitlab.example.com/team/app/-/merge_requests/42",
            diff_refs: {
              base_sha: "1111111111111111111111111111111111111111",
              head_sha: "2222222222222222222222222222222222222222",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/merge_requests/42/diffs")) {
        return new Response(
          JSON.stringify([
            {
              old_path: "src/index.ts",
              new_path: "src/index.ts",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
              diff: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };",
            },
            {
              old_path: "assets/data.txt",
              new_path: "assets/data.txt",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
              diff: [
                "@@ -1,3 +1,3 @@",
                "-version https://git-lfs.github.com/spec/v1",
                "-oid sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "-size 0",
                "+version https://git-lfs.github.com/spec/v1",
                "+oid sha256:b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
                "+size 11",
              ].join("\n"),
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repository/files/assets%2Fdata.txt/raw?ref=1111111111111111111111111111111111111111")) {
        return new Response("", { status: 200 });
      }
      if (url.includes("/repository/files/assets%2Fdata.txt/raw?ref=2222222222222222222222222222222222222222")) {
        return new Response("hello world", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeFetch,
    });
    openServers.push(ui);

    const mrUrl = "https://gitlab.example.com/team/app/-/merge_requests/42";
    const authFailRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(authFailRes.status, 401);
    const authFailJson = (await authFailRes.json()) as {
      error: string;
      host: string;
      platform: string;
      loginUrl: string;
      canonicalUrl: string;
    };
    assert.equal(authFailJson.error, "AUTH_REQUIRED");
    assert.equal(authFailJson.host, "gitlab.example.com");
    assert.equal(authFailJson.platform, "gitlab");
    assert.equal(authFailJson.loginUrl, "https://gitlab.example.com/users/sign_in");
    assert.equal(authFailJson.canonicalUrl, mrUrl);

    // Unlock auth and load MR
    requireAuth = false;
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loaded = (await loadRes.json()) as {
      snapshot: { title: string; base: { sha: string }; head: { sha: string }; files: Array<{ path: string }> };
      fingerprints: Record<string, string>;
      markdownPath: string;
      state: {
        readFiles: Array<{ path: string }>;
        engineReviews: unknown[];
        syntheses: unknown[];
        comments: unknown[];
      };
      refreshSummary: unknown;
      repoFound: boolean;
    };
    assert.equal(loaded.snapshot.title, "feat: test mr");
    assert.equal(loaded.snapshot.files.length, 2);
    assert.ok(loaded.fingerprints["src/index.ts"]);
    assert.equal(loaded.repoFound, false);
    assert.ok(loaded.markdownPath.startsWith(mrReviewsDir({ env })));
    assert.ok(loaded.markdownPath.endsWith("gitlab.example.com-team-app-mr-42.md"));
    assert.deepEqual(loaded.state.comments, []);

    // Mark file read
    const readRes = await fetch(`${ui.origin}/api/mr/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/index.ts",
        fingerprint: loaded.fingerprints["src/index.ts"],
        read: true,
      }),
    });
    assert.equal(readRes.status, 200);
    const readJson = (await readRes.json()) as { ok: boolean; readFiles: Array<{ path: string }> };
    assert.equal(readJson.ok, true);
    assert.equal(readJson.readFiles.length, 1);
    assert.equal(readJson.readFiles[0]?.path, "src/index.ts");

    // Expand LFS file
    const lfsRes = await fetch(`${ui.origin}/api/mr/lfs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha: loaded.snapshot.base.sha,
        headSha: loaded.snapshot.head.sha,
        path: "assets/data.txt",
      }),
    });
    assert.equal(lfsRes.status, 200);
    const lfsJson = (await lfsRes.json()) as {
      file: { path: string; lfs?: string; patch: string };
      fingerprint: string;
    };
    assert.equal(lfsJson.file.lfs, "expanded");
    assert.match(lfsJson.file.patch, /\+hello world/);
    assert.ok(lfsJson.fingerprint.length === 64);

    // Verify pointer fingerprint stability across LFS expand, review, and reload
    assert.equal(lfsJson.fingerprint, loaded.fingerprints["assets/data.txt"]);

    // History now visible in GET /api/mr/config
    const cfgRes = await fetch(`${ui.origin}/api/mr/config`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const cfgJson = (await cfgRes.json()) as { history: Array<{ canonicalUrl: string }> };
    assert.equal(cfgJson.history.length, 1);
    assert.equal(cfgJson.history[0]?.canonicalUrl, mrUrl);

    // Auth mutations must invalidate cached MR snapshot for that host
    assert.ok(getCachedMrSnapshot(mrUrl));
    const authTokenRes = await fetch(`${ui.origin}/api/mr/auth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ host: "gitlab.example.com", token: "glpat-rotated-token" }),
    });
    assert.equal(authTokenRes.status, 200);
    assert.equal(getCachedMrSnapshot(mrUrl), null);
  });

  it("rotates load_balance engines across consecutive POST /api/mr/review requests and keeps LFS pointer fingerprint", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/lb/pull/5";
    const lfsBody = "hello lfs world\n";
    const lfsSha = "86e5c57f3751f49770e0a0090fc01b8609d55a07a0e292ef2a4fc8a8414fb94e";
    // Compute exact sha256 for lfsBody
    const { createHash } = await import("node:crypto");
    const exactSha = createHash("sha256").update(lfsBody).digest("hex");
    assert.notEqual(exactSha, lfsSha);
    const lfsPointerPatch = [
      "@@ -0,0 +1,3 @@",
      "+version https://git-lfs.github.com/spec/v1",
      `+oid sha256:${exactSha}`,
      `+size ${Buffer.byteLength(lfsBody)}`,
    ].join("\n");

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/lb/pulls/5")) {
        return new Response(
          JSON.stringify({
            number: 5,
            title: "feat: lb + lfs",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/lb/pulls/5/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/a.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;",
            },
            {
              filename: "assets/data.txt",
              status: "added",
              additions: 3,
              deletions: 0,
              patch: lfsPointerPatch,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/lb/contents/assets/data.txt")) {
        return new Response(lfsBody, { status: 200 });
      }
      if (url.includes("/repos/octocat/lb/contents/")) {
        return new Response("const a = 1;\nconst b = 2;\n", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const calledModels: string[] = [];
    const fakeReviewFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      calledModels.push(payload.model ?? "unknown");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [{ hunk: 1, risk: "low", reason: "ok", suggestion: "none" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {},
        mr: {
          enabled: true,
          mode: "load_balance",
          synthesizer_enabled: false,
          engines: [
            {
              id: "eng-1",
              name: "Engine 1",
              kind: "api-key",
              enabled: true,
              protocol: "openai-compatible",
              preset: "deepseek",
              baseUrl: "https://api.deepseek.com/v1",
              model: "model-1",
            },
            {
              id: "eng-2",
              name: "Engine 2",
              kind: "api-key",
              enabled: true,
              protocol: "openai-compatible",
              preset: "kimi",
              baseUrl: "https://api.moonshot.cn/v1",
              model: "model-2",
            },
          ],
        },
      },
      { env },
    );

    const { setEngineApiKey } = await import("../src/lib/mr/secrets.js");
    setEngineApiKey("eng-1", "sk-test-1", { env });
    setEngineApiKey("eng-2", "sk-test-2", { env });

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch as never,
    });
    openServers.push(ui);

    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loaded = (await loadRes.json()) as {
      fingerprints: Record<string, string>;
      snapshot: { base: { sha: string }; head: { sha: string } };
    };

    const review1 = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/a.ts",
      }),
    });
    assert.equal(review1.status, 200);
    await review1.text();

    const review2 = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "assets/data.txt",
        isLfs: true,
      }),
    });
    assert.equal(review2.status, 200);
    await review2.text();

    assert.deepEqual(calledModels, ["model-1", "model-2"]);

    // Reload MR and ensure LFS review was stored under the stable pointer fingerprint
    const reloadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, refresh: true }),
    });
    assert.equal(reloadRes.status, 200);
    const reloaded = (await reloadRes.json()) as {
      fingerprints: Record<string, string>;
      state: {
        engineReviews: Array<{ path: string; fingerprint: string; isLfs: boolean; engineId: string }>;
      };
    };
    const lfsReview = reloaded.state.engineReviews.find((r) => r.path === "assets/data.txt");
    assert.ok(lfsReview);
    assert.equal(lfsReview.isLfs, true);
    assert.equal(lfsReview.fingerprint, reloaded.fingerprints["assets/data.txt"]);
  });

  it("streams NDJSON events from POST /api/mr/review and aborts on disconnect & server shutdown", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/hello/pull/9";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/9")) {
        return new Response(
          JSON.stringify({
            number: 9,
            title: "fix: null check",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "fix" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/9/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/app.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,2 +1,3 @@\n export function hi(name?: string) {\n+  if (!name) return '';\n   return name;\n }",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/repos/octocat/hello/contents/`)) {
        return new Response("export function hi(name?: string) {\n  return name;\n}\n", {
          status: 200,
        });
      }
      return new Response("Not found", { status: 404 });
    };

    let reviewCalls = 0;
    let holdAbortSignal: AbortSignal | undefined;
    let holdMode = false;

    const fakeReviewFetch = async (url: string, init?: RequestInit) => {
      reviewCalls += 1;
      if (holdMode) {
        holdAbortSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true },
          );
        });
      }
      const isSynth = String(init?.body || "").includes("Final Review Synthesizer");
      const content = JSON.stringify({
        items: [
          {
            hunk: 1,
            risk: isSynth ? "low" : "low",
            reason: isSynth ? "综合结论：空值已拦截" : "空值边界检查",
            suggestion: "可补充单元测试",
          },
        ],
      });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch,
    });
    openServers.push(ui);

    // Configure an api-key engine + synthesizer
    await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "ds-synth",
          engines: [
            {
              id: "ds-synth",
              name: "DeepSeek",
              kind: "api-key",
              enabled: true,
              preset: "deepseek",
              model: "deepseek-chat",
            },
          ],
        },
        engineApiKeys: {
          "ds-synth": "sk-test-1234567890",
        },
      }),
    });

    // Load PR first
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);

    // Stream review NDJSON
    const reviewRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
      }),
    });
    assert.equal(reviewRes.status, 200);
    assert.match(reviewRes.headers.get("content-type") || "", /application\/x-ndjson/);
    assert.equal(reviewRes.headers.get("cache-control"), "no-store");

    const events = parseNdjson(await reviewRes.text());
    const types = events.map((e) => e.type);
    assert.equal(types[0], "ping");
    assert.ok(types.includes("engine_batch"));
    assert.ok(types.includes("engine_done"));
    assert.ok(types.includes("synthesis_start"));
    assert.ok(types.includes("synthesis_done"));
    assert.ok(types.includes("done"));
    assert.equal(reviewCalls, 2);

    // forceSynthesis reuses cached engine review and re-runs synthesis only
    const synthOnlyRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
        forceSynthesis: true,
      }),
    });
    assert.equal(synthOnlyRes.status, 200);
    const synthOnlyTypes = parseNdjson(await synthOnlyRes.text()).map((e) => e.type);
    assert.ok(synthOnlyTypes.includes("engine_cached"));
    assert.ok(synthOnlyTypes.includes("synthesis_start"));
    assert.ok(synthOnlyTypes.includes("synthesis_done"));
    assert.equal(reviewCalls, 3);

    // Test client disconnect aborts in-flight review cleanly
    holdMode = true;
    const disconnectController = new AbortController();
    const disconnectPromise = fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
        force: true,
      }),
      signal: disconnectController.signal,
    }).catch(() => null);

    for (let i = 0; i < 40 && !holdAbortSignal; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(holdAbortSignal, "expected in-flight review fetch to start for disconnect test");
    assert.equal(holdAbortSignal.aborted, false);
    const firstHoldSignal = holdAbortSignal;
    disconnectController.abort();
    await disconnectPromise;
    for (let i = 0; i < 40 && !firstHoldSignal.aborted; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(firstHoldSignal.aborted, true);

    // Test server shutdown aborts in-flight review
    holdAbortSignal = undefined;
    const inflightController = new AbortController();
    const inflightPromise = fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
        force: true,
      }),
      signal: inflightController.signal,
    }).catch(() => null);

    // Wait briefly until fakeReviewFetch receives the signal
    for (let i = 0; i < 40 && !holdAbortSignal; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(holdAbortSignal, "expected in-flight review fetch to start");
    assert.equal(holdAbortSignal.aborted, false);

    await ui.close();
    assert.equal(holdAbortSignal.aborted, true);
    inflightController.abort();
    await inflightPromise;
  });

  it("supports MR comments CRUD routes and auto-syncs ~/.baton/mr-reviews/*.md", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/hello/pull/15";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/15")) {
        return new Response(
          JSON.stringify({
            number: 15,
            title: "feat: comments & markdown",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/comments" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/15/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/app.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
    });
    openServers.push(ui);

    // Load MR first to populate history & get markdownPath
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loadJson = (await loadRes.json()) as { markdownPath: string };
    assert.equal(
      loadJson.markdownPath,
      path.join(mrReviewsDir({ env }), "github.com-octocat-hello-pr-15.md"),
    );

    // Force export with 0 comments
    const exportEmptyRes = await fetch(`${ui.origin}/api/mr/comments/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ canonicalUrl: mrUrl }),
    });
    assert.equal(exportEmptyRes.status, 200);
    const exportEmptyJson = (await exportEmptyRes.json()) as {
      ok: boolean;
      markdownPath: string;
      commentCount: number;
    };
    assert.equal(exportEmptyJson.ok, true);
    assert.equal(exportEmptyJson.commentCount, 0);
    assert.equal(fs.existsSync(exportEmptyJson.markdownPath), true);

    // Add inline line comment
    const createRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/app.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        codeSnippet: "export const y = 2;",
        body: "Rename y to something descriptive",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "medium",
      }),
    });
    assert.equal(createRes.status, 200);
    const createJson = (await createRes.json()) as {
      ok: boolean;
      comment: { id: string; body: string };
      comments: Array<{ id: string }>;
      markdownPath: string;
    };
    assert.equal(createJson.ok, true);
    assert.equal(createJson.comments.length, 1);
    const mdAfterCreate = fs.readFileSync(createJson.markdownPath, "utf8");
    assert.match(mdAfterCreate, /feat: comments & markdown/);
    assert.match(mdAfterCreate, /Rename y to something descriptive/);
    assert.match(mdAfterCreate, /Codex \(Synthesis\) \(gpt-5\.3-codex\)/);

    // Edit existing comment
    const editRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        id: createJson.comment.id,
        canonicalUrl: mrUrl,
        path: "src/app.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        codeSnippet: "export const y = 2;",
        body: "Rename y to retryLimitMs",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "medium",
      }),
    });
    assert.equal(editRes.status, 200);
    const mdAfterEdit = fs.readFileSync(createJson.markdownPath, "utf8");
    assert.match(mdAfterEdit, /Rename y to retryLimitMs/);
    assert.doesNotMatch(mdAfterEdit, /Rename y to something descriptive/);

    // Add second (file-level) comment, then delete first via query param and second via JSON body
    const createSecondRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/app.ts",
        side: "file",
        body: "Document exported constants",
      }),
    });
    assert.equal(createSecondRes.status, 200);
    const createSecondJson = (await createSecondRes.json()) as {
      comment: { id: string };
      comments: Array<{ id: string }>;
    };
    assert.equal(createSecondJson.comments.length, 2);

    // Reload MR and verify state.comments includes both
    const reloadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(reloadRes.status, 200);
    const reloadJson = (await reloadRes.json()) as { state: { comments: Array<{ id: string }> } };
    assert.equal(reloadJson.state.comments.length, 2);

    const del1 = await fetch(
      `${ui.origin}/api/mr/comments/${encodeURIComponent(createJson.comment.id)}?canonicalUrl=${encodeURIComponent(mrUrl)}`,
      {
        method: "DELETE",
        headers: { "X-Baton-Token": ui.token },
      },
    );
    assert.equal(del1.status, 200);
    const del1Json = (await del1.json()) as { ok: boolean; comments: Array<{ id: string }> };
    assert.equal(del1Json.ok, true);
    assert.equal(del1Json.comments.length, 1);

    const del2 = await fetch(
      `${ui.origin}/api/mr/comments/${encodeURIComponent(createSecondJson.comment.id)}`,
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Baton-Token": ui.token,
        },
        body: JSON.stringify({ canonicalUrl: mrUrl }),
      },
    );
    assert.equal(del2.status, 200);
    const del2Json = (await del2.json()) as { ok: boolean; comments: Array<{ id: string }> };
    assert.equal(del2Json.comments.length, 0);
    const mdAfterDeletes = fs.readFileSync(createJson.markdownPath, "utf8");
    assert.match(mdAfterDeletes, /Total Comments\*\*: 0/);
    assert.match(mdAfterDeletes, /No review comments recorded yet/);
  });
});

describe("baton mr CLI, --tab/--mr flags, bootstrap, and Swift auth bridge", () => {
  it("parses baton ui --tab/--mr and baton mr [url] arguments", () => {
    assert.deepEqual(
      parseUiArgs(["--tab", "__mr__", "--mr", "https://gitlab.example.com/a/b/-/merge_requests/1"]),
      {
        tab: "__mr__",
        mr: "https://gitlab.example.com/a/b/-/merge_requests/1",
      },
    );
    assert.deepEqual(parseUiArgs(["--tab", "mr"]), { tab: "__mr__" });
    assert.deepEqual(parseUiArgs(["--tab", "insights"]), { tab: "__insights__" });
    assert.deepEqual(parseUiArgs(["--tab", "settings"]), { tab: "__settings__" });
    assert.deepEqual(parseUiArgs(["--tab", "about"]), { tab: "__about__" });
    assert.throws(() => parseUiArgs(["--tab", "  "]), /--tab must not be empty/);
    assert.throws(() => parseUiArgs(["--mr", "  "]), /--mr must not be empty/);

    assert.deepEqual(parseMrArgs([]), { uiArgs: [] });
    assert.deepEqual(
      parseMrArgs([
        "https://github.com/owner/repo/pull/12",
        "--port",
        "4567",
        "--foreground",
      ]),
      {
        url: "https://github.com/owner/repo/pull/12",
        uiArgs: ["--port", "4567", "--foreground"],
      },
    );
    assert.throws(() => parseMrArgs(["not-a-mr-url"]), /Invalid MR\/PR URL/);
    assert.throws(
      () =>
        parseMrArgs([
          "https://github.com/a/b/pull/1",
          "https://github.com/a/b/pull/2",
        ]),
      /unknown argument/,
    );
  });

  it("injects initialMrUrl and activeTab into renderUiPage and serves them via baton mr / baton ui", async () => {
    const html = renderUiPage({
      token: "tok",
      version: "2.8.3",
      initialActiveTab: "__mr__",
      initialMrUrl: "https://gitlab.example.com/g/p/-/merge_requests/7",
    });
    assert.ok(html.includes(`"activeTab":"__mr__"`));
    assert.ok(html.includes(`"initialMrUrl":"https://gitlab.example.com/g/p/-/merge_requests/7"`));

    const { cwd, env } = isolatedEnv();
    let launchedUrl = "";
    let fetchPromise: Promise<string> | null = null;
    const stdoutLines: string[] = [];

    const code = await runMr(
      ["https://github.com/octocat/hello/pull/9", "--foreground"],
      {
        cwd,
        env,
        stdout: { write: (s) => stdoutLines.push(s) },
        idleGraceMs: 50,
        startupGraceMs: 2000,
        heartbeatIntervalMs: 0,
        launchAppWindow: (url) => {
          launchedUrl = url;
          fetchPromise = fetch(url).then(async (res) => {
            assert.equal(res.status, 200);
            const text = await res.text();
            const parsed = new URL(url);
            const esUrl = `${parsed.origin}/api/events?token=${encodeURIComponent(
              parsed.searchParams.get("token") || "",
            )}`;
            const ac = new AbortController();
            const sseRes = await fetch(esUrl, { signal: ac.signal });
            assert.equal(sseRes.status, 200);
            ac.abort();
            return text;
          });
          return {
            browser: "fake-browser",
            source: "option",
            args: [],
            userDataDir: cwd,
            child: { on: () => {}, removeListener: () => {}, unref: () => {} } as never,
          };
        },
      },
    );

    assert.equal(code, 0);
    assert.ok(launchedUrl.startsWith("http://127.0.0.1:"));
    const servedHtml = await fetchPromise!;
    assert.ok(servedHtml.includes(`"activeTab":"__mr__"`));
    assert.ok(servedHtml.includes(`"initialMrUrl":"https://github.com/octocat/hello/pull/9"`));
    assert.match(stdoutLines.join(""), /OpenBaton UI listening/);

    // Verify help output mentions baton mr and baton ui --tab/--mr
    const helpOut: string[] = [];
    const helpCode = await run(["help"], { stdout: { write: (s) => helpOut.push(s) } });
    assert.equal(helpCode, 0);
    assert.match(helpOut.join(""), /baton mr \[URL\]/);
    assert.match(helpOut.join(""), /--tab TAB.*--mr URL/);

    // Also verify runUi with --tab/--mr works
    let uiLaunchedHtml = "";
    const uiCode = await runUi(
      ["--tab", "__mr__", "--mr", "https://gitlab.example.com/a/b/-/merge_requests/3", "--foreground"],
      {
        cwd,
        env,
        stdout: { write: () => {} },
        idleGraceMs: 50,
        startupGraceMs: 2000,
        heartbeatIntervalMs: 0,
        launchAppWindow: (url) => {
          void fetch(url).then(async (r) => {
            uiLaunchedHtml = await r.text();
            const parsed = new URL(url);
            const ac = new AbortController();
            await fetch(`${parsed.origin}/api/events?token=${encodeURIComponent(parsed.searchParams.get("token") || "")}`, {
              signal: ac.signal,
            }).catch(() => {});
            ac.abort();
          });
          return {
            browser: "fake-browser",
            source: "option",
            args: [],
            userDataDir: cwd,
            child: { on: () => {}, removeListener: () => {}, unref: () => {} } as never,
          };
        },
      },
    );
    assert.equal(uiCode, 0);
    assert.ok(uiLaunchedHtml.includes(`"activeTab":"__mr__"`));
    assert.ok(uiLaunchedHtml.includes(`"initialMrUrl":"https://gitlab.example.com/a/b/-/merge_requests/3"`));
  });

  it("emits immediate and periodic NDJSON ping keepalives on /api/mr/review and streamMrReview ignores ping cleanly", async () => {
    const http = await import("node:http");
    const { createMrRouteHandler } = await import("../src/commands/ui-mr-routes.js");
    const { streamMrReview } = await import("../ui/src/api.ts");
    const { cwd, env } = isolatedEnv();
    const baseSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";
    const mrUrl = "https://github.com/octocat/hello/pull/19";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/19")) {
        return new Response(
          JSON.stringify({
            number: 19,
            title: "feat: ping keepalive",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/19/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/ping.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const ok = true;\n+export const ping = 1;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/contents/")) {
        return new Response("export const ok = true;\n", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const slowReviewFetch = async () => {
      await new Promise((r) => setTimeout(r, 90));
      const content = JSON.stringify({
        items: [{ hunk: 1, risk: "none", reason: "looks good", suggestion: "no action needed" }],
      });
      return new Response(
        JSON.stringify({ choices: [{ message: { content } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const activeAbortControllers = new Set<AbortController>();
    const handleMrRoute = createMrRouteHandler({
      cwd,
      env,
      activeAbortControllers,
      fetchImpl: fakeGitHubFetch,
      reviewFetchOverride: slowReviewFetch as never,
      reviewPingIntervalMs: 25,
    });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      try {
        const handled = await handleMrRoute(url.pathname, req.method || "GET", req, res);
        if (!handled) {
          res.writeHead(404).end();
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const origin = `http://127.0.0.1:${addr.port}`;

    try {
      const putRes = await fetch(`${origin}/api/mr/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mr: {
            enabled: true,
            mode: "cross_review",
            synthesizer_enabled: false,
            engines: [
              {
                id: "ds-ping",
                name: "DeepSeek",
                kind: "api-key",
                enabled: true,
                preset: "deepseek",
                model: "deepseek-chat",
              },
            ],
          },
          engineApiKeys: { "ds-ping": "sk-ping-12345678" },
        }),
      });
      assert.equal(putRes.status, 200);

      const loadRes = await fetch(`${origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: mrUrl }),
      });
      assert.equal(loadRes.status, 200);

      // 1) Raw /api/mr/review stream emits immediate ping + periodic pings while in-flight
      const rawReviewRes = await fetch(`${origin}/api/mr/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          canonicalUrl: mrUrl,
          baseSha,
          headSha,
          path: "src/ping.ts",
        }),
      });
      assert.equal(rawReviewRes.status, 200);
      const rawEvents = parseNdjson(await rawReviewRes.text());
      assert.equal(rawEvents[0]?.type, "ping");
      const pingCount = rawEvents.filter((e) => e.type === "ping").length;
      assert.ok(pingCount >= 2, `expected immediate + periodic pings (>=2), got ${pingCount}`);
      assert.equal(rawEvents.at(-1)?.type, "done");

      // 2) streamMrReview skips all ping lines cleanly (both chunked lines and trailing tail)
      const originalFetch = globalThis.fetch;
      const forwardedEvents: Array<{ type: string }> = [];
      try {
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const target = typeof input === "string" && input.startsWith("/") ? `${origin}${input}` : input;
          return await originalFetch(target, init);
        }) as typeof fetch;

        await streamMrReview(
          "",
          {
            canonicalUrl: mrUrl,
            baseSha,
            headSha,
            path: "src/ping.ts",
            force: true,
          },
          {
            onEvent: (ev) => {
              forwardedEvents.push(ev);
            },
          },
        );
      } finally {
        globalThis.fetch = originalFetch;
      }

      assert.equal(forwardedEvents.some((e) => e.type === "ping"), false);
      assert.ok(forwardedEvents.some((e) => e.type === "engine_batch"));
      assert.ok(forwardedEvents.some((e) => e.type === "engine_done"));
      assert.equal(forwardedEvents.at(-1)?.type, "done");

      // 3) Also verify trailing ping without newline is ignored by streamMrReview
      const tailEvents: Array<{ type: string }> = [];
      const originalFetch2 = globalThis.fetch;
      try {
        globalThis.fetch = (async () =>
          new Response(
            '{"type":"ping"}\n{"type":"done","engines":[],"synthesis":null}\n{"type":"ping"}',
            { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
          )) as typeof fetch;

        await streamMrReview(
          "tok",
          { canonicalUrl: mrUrl, baseSha, headSha, path: "src/ping.ts" },
          { onEvent: (ev) => tailEvents.push(ev) },
        );
      } finally {
        globalThis.fetch = originalFetch2;
      }
      assert.deepEqual(tailEvents.map((e) => e.type), ["done"]);
    } finally {
      for (const ac of activeAbortControllers) ac.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("streams progressive NDJSON events on POST /api/mr/load, handles auth_required & abort, and preserves JSON mode", async () => {
    const { cwd, env } = isolatedEnv();
    const mrUrl = "https://gitlab.example.com/team/stream/-/merge_requests/88";
    const baseSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";
    let requireAuth = false;
    let fetchedPages = 0;

    // Seed an existing comment in SQLite so the early `meta` event surfaces it immediately
    const seedStore = await openMrStore({ env });
    seedStore.upsertMrComment({
      canonicalUrl: mrUrl,
      path: "src/page1.ts",
      side: "file",
      body: "Existing review comment",
    });
    seedStore.close();

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      if (requireAuth) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.includes("/api/v4/projects/") && url.endsWith("/merge_requests/88")) {
        return new Response(
          JSON.stringify({
            iid: 88,
            title: "feat: progressive ndjson load",
            web_url: mrUrl,
            diff_refs: { base_sha: baseSha, head_sha: headSha },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/merge_requests/88/diffs")) {
        const parsed = new URL(url);
        const page = Number(parsed.searchParams.get("page") || "1");
        fetchedPages += 1;
        if (page === 1) {
          return new Response(
            JSON.stringify([
              {
                old_path: "src/page1.ts",
                new_path: "src/page1.ts",
                diff: "@@ -1,1 +1,2 @@\n const p1 = 1;\n+const p1b = 2;",
              },
            ]),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "x-next-page": "2",
                "x-total": "2",
              },
            },
          );
        }
        return new Response(
          JSON.stringify([
            {
              old_path: "src/page2.ts",
              new_path: "src/page2.ts",
              diff: "@@ -1,1 +1,2 @@\n const p2 = 1;\n+const p2b = 2;",
            },
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "x-total": "2",
            },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeFetch,
    });
    openServers.push(ui);

    // 1) Raw NDJSON stream emits ping -> progress -> meta -> files_chunk -> done
    const ndjsonRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(ndjsonRes.status, 200);
    assert.match(ndjsonRes.headers.get("content-type") ?? "", /application\/x-ndjson/);
    const events = parseNdjson(await ndjsonRes.text());
    assert.equal(events[0]?.type, "ping");
    const types = events.map((e) => e.type);
    const metaIdx = types.indexOf("meta");
    const firstChunkIdx = types.indexOf("files_chunk");
    const doneIdx = types.indexOf("done");
    assert.ok(types.includes("progress"));
    assert.ok(metaIdx > 0);
    assert.ok(firstChunkIdx > metaIdx);
    assert.equal(doneIdx, types.length - 1);

    const metaEvent = events[metaIdx] as {
      meta: { title: string; canonicalUrl: string };
      markdownPath: string;
      state: { comments: Array<{ body: string }> };
    };
    assert.equal(metaEvent.meta.title, "feat: progressive ndjson load");
    assert.equal(metaEvent.meta.canonicalUrl, mrUrl);
    assert.ok(metaEvent.markdownPath.endsWith(".md"));
    assert.equal(metaEvent.state.comments[0]?.body, "Existing review comment");

    const chunkEvents = events.filter((e) => e.type === "files_chunk") as Array<{
      files: Array<{ path: string }>;
      loadedCount: number;
      totalCount?: number;
    }>;
    assert.equal(chunkEvents.length, 2);
    assert.equal(chunkEvents[0]?.files[0]?.path, "src/page1.ts");
    assert.equal(chunkEvents[0]?.loadedCount, 1);
    assert.equal(chunkEvents[0]?.totalCount, 2);
    assert.equal(chunkEvents[1]?.files[0]?.path, "src/page2.ts");
    assert.equal(chunkEvents[1]?.loadedCount, 2);

    const doneEvent = events[doneIdx] as {
      data: { snapshot: { files: Array<{ path: string }> }; fingerprints: Record<string, string> };
    };
    assert.equal(doneEvent.data.snapshot.files.length, 2);
    assert.ok(doneEvent.data.fingerprints["src/page1.ts"]);
    assert.ok(doneEvent.data.fingerprints["src/page2.ts"]);

    // 2) streamLoadMr frontend client consumes NDJSON and ignores ping
    const { streamLoadMr, extractMrAuthRequiredPayload } = await import("../ui/src/api.ts");
    const originalFetch = globalThis.fetch;
    const clientEvents: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = typeof input === "string" && input.startsWith("/") ? `${ui.origin}${input}` : input;
        return await originalFetch(target, init);
      }) as typeof fetch;

      const res = await streamLoadMr(ui.token, mrUrl, {
        refresh: true,
        onEvent: (ev) => clientEvents.push(ev.type),
      });
      assert.equal(res.snapshot.files.length, 2);
      assert.equal(clientEvents.includes("ping"), false);
      assert.ok(clientEvents.includes("meta"));
      assert.ok(clientEvents.includes("files_chunk"));
      assert.equal(clientEvents.at(-1), "done");

      // 3) auth_required over NDJSON throws ApiHttpError(401)
      requireAuth = true;
      let caughtAuth: unknown = null;
      try {
        await streamLoadMr(ui.token, mrUrl, { refresh: true });
      } catch (err) {
        caughtAuth = err;
      }
      const authPayload = extractMrAuthRequiredPayload(caughtAuth);
      assert.ok(authPayload);
      assert.equal(authPayload.host, "gitlab.example.com");
      assert.equal(authPayload.canonicalUrl, mrUrl);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 4) Non-NDJSON POST /api/mr/load remains backwards-compatible plain JSON
    requireAuth = false;
    const jsonRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get("content-type") ?? "", /application\/json/);
    const jsonBody = (await jsonRes.json()) as { snapshot: { files: unknown[] } };
    assert.equal(jsonBody.snapshot.files.length, 2);

    // 5) AbortSignal aborts loadMrSnapshot promptly between pages
    fetchedPages = 0;
    const ac = new AbortController();
    await assert.rejects(
      () =>
        loadMrSnapshot(mrUrl, {
          refresh: true,
          env,
          skipCliAuth: true,
          persist: false,
          fetchImpl: fakeFetch,
          signal: ac.signal,
          onFilesChunk: () => {
            ac.abort();
          },
        }),
      (err: Error) => err.name === "AbortError" || ac.signal.aborted,
    );
    assert.equal(fetchedPages, 1);
  });

  it("includes openbatonAuth login window & cookie bridge in OpenBatonApp.swift", () => {
    assert.ok(SWIFT_APP_SOURCE.includes('name: "openbatonAuth"'));
    assert.ok(SWIFT_APP_SOURCE.includes('message.frameInfo.securityOrigin.host == "127.0.0.1"'));
    assert.ok(SWIFT_APP_SOURCE.includes("WKWebsiteDataStore.default().httpCookieStore"));
    assert.ok(SWIFT_APP_SOURCE.includes("openbaton:auth-result"));
    assert.ok(SWIFT_APP_SOURCE.includes("createWebViewWith"));
    assert.ok(SWIFT_APP_SOURCE.includes("width: 1240, height: 800"));
    assert.ok(SWIFT_APP_SOURCE.includes("width: 900, height: 620"));
    assert.equal(SWIFT_APP_SOURCE.includes('doneButton.keyEquivalent = "\\r"'), false);
  });

  it("supports POST /api/pick-directory with auth, validation, cancelled, and picked path", async () => {
    const { cwd, env } = isolatedEnv();
    const calls: PickDirectoryRequest[] = [];
    let nextResult = { ok: true, cancelled: false, path: "/Users/dev/workspace/openbaton" };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      pickDirectoryFn: (req) => {
        calls.push(req);
        return nextResult;
      },
    });
    openServers.push(ui);

    // Requires auth token
    const unauth = await fetch(`${ui.origin}/api/pick-directory`, { method: "POST" });
    assert.equal(unauth.status, 401);

    // Rejects wrong method
    const badMethod = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "GET",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(badMethod.status, 405);

    // Rejects invalid field type
    const badPrompt = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ prompt: 123 }),
    });
    assert.equal(badPrompt.status, 400);

    // Picks directory and forwards prompt + defaultPath
    const pickedRes = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ prompt: "Choose repo", defaultPath: "/Users/dev/workspace" }),
    });
    assert.equal(pickedRes.status, 200);
    assert.deepEqual(await pickedRes.json(), {
      ok: true,
      cancelled: false,
      path: "/Users/dev/workspace/openbaton",
    });
    assert.deepEqual(calls[0], { prompt: "Choose repo", defaultPath: "/Users/dev/workspace" });

    // Cancelled picker returns cancelled: true, path: null
    nextResult = { ok: true, cancelled: true, path: null };
    const cancelledRes = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(cancelledRes.status, 200);
    assert.deepEqual(await cancelledRes.json(), { ok: true, cancelled: true, path: null });
  });

  it("inspects local repo alignment and executes confirmed git pull --rebase via POST /api/mr/local-sync (dirty 409, clean 200, conflict auto-abort 409)", async () => {
    const { cwd, env } = isolatedEnv();
    const runGitCmd = (dir: string, args: string[]): string => {
      const res = spawnSync("git", ["-C", dir, ...args], {
        env: {
          ...env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Tester",
          GIT_AUTHOR_EMAIL: "tester@example.com",
          GIT_COMMITTER_NAME: "Tester",
          GIT_COMMITTER_EMAIL: "tester@example.com",
        },
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
      }
      return res.stdout.trim();
    };

    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-ws-"));
    const originBare = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-origin-"));
    const peerClone = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-peer-"));
    tempDirs.push(workspaceRoot, originBare, peerClone);

    const localRepo = path.join(workspaceRoot, "app");
    runGitCmd(originBare, ["init", "--bare", "-b", "main"]);

    // Seed initial main + feat/sync commit 1
    runGitCmd(peerClone, ["init", "-b", "main"]);
    runGitCmd(peerClone, ["remote", "add", "origin", originBare]);
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 1;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "base"]);
    const baseSha = runGitCmd(peerClone, ["rev-parse", "HEAD"]);
    runGitCmd(peerClone, ["push", "origin", "main"]);

    runGitCmd(peerClone, ["checkout", "-b", "feat/sync"]);
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 2;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "feat 1"]);
    const sha1 = runGitCmd(peerClone, ["rev-parse", "HEAD"]);
    runGitCmd(peerClone, ["push", "origin", "feat/sync"]);

    // Local repo checks out feat/sync at sha1
    fs.mkdirSync(localRepo, { recursive: true });
    runGitCmd(workspaceRoot, ["clone", originBare, "app"]);
    runGitCmd(localRepo, ["checkout", "feat/sync"]);

    // Peer pushes commit 2 (sha2) to origin feat/sync so localRepo is behind
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 2;\nexport const extra = 1;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "feat 2"]);
    const sha2 = runGitCmd(peerClone, ["rev-parse", "HEAD"]);
    runGitCmd(peerClone, ["push", "origin", "feat/sync"]);

    // Direct unit checks for inspectLocalRepoAlignment
    assert.equal(inspectLocalRepoAlignment({ repoDir: null }).state, "not_found");
    assert.equal(
      inspectLocalRepoAlignment({
        repoDir: localRepo,
        sourceBranch: "feat/sync",
        remoteHeadSha: sha1,
        env,
      }).state,
      "aligned",
    );
    assert.equal(
      inspectLocalRepoAlignment({
        repoDir: localRepo,
        sourceBranch: "feat/sync",
        remoteHeadSha: sha2,
        env,
      }).state,
      "behind_or_diverged",
    );
    assert.equal(
      inspectLocalRepoAlignment({
        repoDir: localRepo,
        sourceBranch: "other-branch",
        remoteHeadSha: sha2,
        env,
      }).state,
      "other_branch",
    );

    // Point localRepo origin to GitLab URL and use a PATH git shim to map fetch/pull URLs to file://originBare
    runGitCmd(localRepo, ["remote", "set-url", "origin", "https://gitlab.example.com/team/app.git"]);
    const realGitPath = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/git";
    const shimBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-gitshim-"));
    tempDirs.push(shimBinDir);
    const shimGit = path.join(shimBinDir, "git");
    fs.writeFileSync(
      shimGit,
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
let args = process.argv.slice(2);
if (args.includes("fetch") || args.includes("pull")) {
  args = [
    "-c",
    ${JSON.stringify(`url.file://${originBare}.insteadOf=https://gitlab.example.com/team/app.git`)},
    ...args,
  ];
}
const res = spawnSync(${JSON.stringify(realGitPath)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
      { mode: 0o755 },
    );
    const syncEnv: NodeJS.ProcessEnv = {
      ...env,
      PATH: `${shimBinDir}${path.delimiter}${env.PATH ?? process.env.PATH ?? ""}`,
    };

    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {},
        mr: {
          enabled: true,
          workspace_dirs: [workspaceRoot],
        },
      },
      { env: syncEnv },
    );

    const mrUrl = "https://gitlab.example.com/team/app/-/merge_requests/55";
    const fakeFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.endsWith("/merge_requests/55")) {
        return new Response(
          JSON.stringify({
            title: "feat: local sync",
            web_url: mrUrl,
            source_branch: "feat/sync",
            target_branch: "main",
            diff_refs: { base_sha: baseSha, head_sha: sha2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const ui = await startUiServer({
      cwd,
      env: syncEnv,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeFetch,
    });
    openServers.push(ui);

    // Load MR -> snapshot includes localRepoStatus: behind_or_diverged
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loadJson = (await loadRes.json()) as {
      snapshot: { localRepoStatus?: { state: string; localHeadSha?: string; remoteHeadSha?: string } };
    };
    assert.equal(loadJson.snapshot.localRepoStatus?.state, "behind_or_diverged");
    assert.equal(loadJson.snapshot.localRepoStatus?.localHeadSha, sha1);
    assert.equal(loadJson.snapshot.localRepoStatus?.remoteHeadSha, sha2);

    // Dirty working tree -> 409 { ok: false, dirty: true } without mutating repo
    fs.writeFileSync(path.join(localRepo, "untracked.tmp"), "dirty", "utf8");
    const dirtyRes = await fetch(`${ui.origin}/api/mr/local-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ canonicalUrl: mrUrl, action: "pull_rebase" }),
    });
    assert.equal(dirtyRes.status, 409);
    const dirtyJson = (await dirtyRes.json()) as { ok: boolean; dirty?: boolean; error?: string };
    assert.equal(dirtyJson.ok, false);
    assert.equal(dirtyJson.dirty, true);
    assert.equal(runGitCmd(localRepo, ["rev-parse", "HEAD"]), sha1);

    // Clean tree -> 200 { ok: true, localRepoStatus: { state: 'aligned' } }, cache invalidated
    fs.rmSync(path.join(localRepo, "untracked.tmp"));
    const syncOkRes = await fetch(`${ui.origin}/api/mr/local-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ canonicalUrl: mrUrl, action: "pull_rebase" }),
    });
    assert.equal(syncOkRes.status, 200);
    const syncOkJson = (await syncOkRes.json()) as {
      ok: boolean;
      localRepoStatus: { state: string; localHeadSha?: string };
    };
    assert.equal(syncOkJson.ok, true);
    assert.equal(syncOkJson.localRepoStatus.state, "aligned");
    assert.equal(syncOkJson.localRepoStatus.localHeadSha, sha2);
    assert.equal(runGitCmd(localRepo, ["rev-parse", "HEAD"]), sha2);
    assert.equal(getCachedMrSnapshot(mrUrl), null);

    // Conflicting commit on both sides -> 409 { ok: false, conflicted: true } and automatic rebase --abort
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 999;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "remote conflict"]);
    runGitCmd(peerClone, ["push", "origin", "feat/sync"]);

    fs.writeFileSync(path.join(localRepo, "app.ts"), "export const v = 888;\n", "utf8");
    runGitCmd(localRepo, ["add", "."]);
    runGitCmd(localRepo, ["commit", "-m", "local conflict"]);
    const localConflictSha = runGitCmd(localRepo, ["rev-parse", "HEAD"]);

    const conflictRes = await fetch(`${ui.origin}/api/mr/local-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        action: "pull_rebase",
        sourceBranch: "feat/sync",
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictJson = (await conflictRes.json()) as {
      ok: boolean;
      conflicted?: boolean;
      error?: string;
    };
    assert.equal(conflictJson.ok, false);
    assert.equal(conflictJson.conflicted, true);
    // Rebase was aborted cleanly: no leftover rebase state, clean working tree, HEAD preserved
    assert.equal(runGitCmd(localRepo, ["rev-parse", "HEAD"]), localConflictSha);
    assert.equal(runGitCmd(localRepo, ["status", "--porcelain"]), "");
    const gitDir = runGitCmd(localRepo, ["rev-parse", "--git-dir"]);
    assert.equal(fs.existsSync(path.join(localRepo, gitDir, "rebase-merge")), false);
    assert.equal(fs.existsSync(path.join(localRepo, gitDir, "rebase-apply")), false);
  });

  it("cancels in-flight MR review via POST /api/mr/review/cancel, persists checkpoint, returns reviewProgress on /api/mr/load, and resumes remaining files", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha1 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const headSha2 = "cccccccccccccccccccccccccccccccccccccccc";
    let activeHeadSha = headSha1;
    const mrUrl = "https://github.com/octocat/hello/pull/101";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/101")) {
        return new Response(
          JSON.stringify({
            number: 101,
            title: "feat: cancel and resume",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: activeHeadSha, ref: "feat/cancel" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/101/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/a.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const a2 = 2;",
            },
            {
              filename: "src/b.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const b = 1;\n+export const b2 = 2;",
            },
            {
              filename: "src/c.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const c2 = 2;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    let mode: "partial_hang" | "complete" = "partial_hang";
    const reviewedPromptPaths: string[][] = [];
    const fakeReviewFetch = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ content?: string }>;
      };
      const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
        files: Array<{ path: string }>;
      };
      reviewedPromptPaths.push(promptObj.files.map((f) => f.path));

      if (mode === "partial_hang") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            const lines =
              [
                JSON.stringify({
                  type: "finding",
                  path: "src/a.ts",
                  hunk: 1,
                  risk: "medium",
                  reason: "src/a.ts existing finding",
                  suggestion: "keep me on resume",
                }),
                JSON.stringify({
                  type: "file_reviewed",
                  path: "src/a.ts",
                  risk: "medium",
                  summary: "a done",
                }),
              ].join("\n") + "\n";
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: lines } }] })}\n\n`,
              ),
            );
            init?.signal?.addEventListener(
              "abort",
              () => {
                controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      const ndjson =
        promptObj.files
          .map((f) =>
            JSON.stringify({
              type: "file_reviewed",
              path: f.path,
              risk: "low",
              summary: `${f.path} ok`,
            }),
          )
          .join("\n") + "\n";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch,
    });
    openServers.push(ui);

    await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: false,
            l1_enabled: false,
            filter_categories: [],
          },
          engines: [
            {
              id: "ds",
              name: "DeepSeek",
              kind: "api-key",
              preset: "deepseek",
              model: "deepseek-chat",
              enabled: true,
            },
          ],
        },
        engineApiKeys: { ds: "sk-test-1234567890" },
      }),
    });

    // Load MR initially (no progress yet)
    const loadInitial = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadInitial.status, 200);
    const loadInitialJson = (await loadInitial.json()) as { reviewProgress?: unknown };
    assert.equal(loadInitialJson.reviewProgress ?? null, null);

    // (a) Start whole-MR review and cancel once src/a.ts finishes
    const reviewRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        url: mrUrl,
        scope: "mr",
        reviewId: "rev-route-1",
      }),
    });
    assert.equal(reviewRes.status, 200);
    const reader = reviewRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const firstRunEvents: Array<Record<string, unknown>> = [];
    let cancelSent = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        firstRunEvents.push(ev);
        if (ev.type === "engine_file_done" && ev.path === "src/a.ts" && !cancelSent) {
          cancelSent = true;
          const cancelRes = await fetch(`${ui.origin}/api/mr/review/cancel`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
            body: JSON.stringify({ reviewId: "rev-route-1" }),
          });
          assert.equal(cancelRes.status, 200);
          assert.deepEqual(await cancelRes.json(), { ok: true, cancelled: true });
        }
      }
    }
    if (buffer.trim()) {
      firstRunEvents.push(JSON.parse(buffer.trim()) as Record<string, unknown>);
    }

    assert.equal(cancelSent, true);
    const cancelledEvent = firstRunEvents.find((e) => e.type === "cancelled") as
      | {
          type: string;
          reviewedCount: number;
          totalFiles: number;
          remainingCount: number;
          progress?: { status: string; reviewedPaths: string[]; remainingCount: number };
        }
      | undefined;
    assert.ok(cancelledEvent, "expected cancelled NDJSON event before stream close");
    assert.equal(cancelledEvent.reviewedCount, 1);
    assert.equal(cancelledEvent.totalFiles, 3);
    assert.equal(cancelledEvent.remainingCount, 2);
    assert.equal(cancelledEvent.progress?.status, "cancelled");
    assert.deepEqual(cancelledEvent.progress?.reviewedPaths, ["src/a.ts"]);
    assert.equal(
      firstRunEvents.some((e) => e.type === "error"),
      false,
      "cancelled review must not emit error event",
    );

    // Cancelling non-existent review returns { ok: true, cancelled: false }
    const noopCancelRes = await fetch(`${ui.origin}/api/mr/review/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ reviewId: "rev-route-1" }),
    });
    assert.equal(noopCancelRes.status, 200);
    assert.deepEqual(await noopCancelRes.json(), { ok: true, cancelled: false });

    // (c) /api/mr/load (both JSON and NDJSON) returns reviewProgress for same headSha
    const loadCheckpointRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadCheckpointRes.status, 200);
    const loadCheckpoint = (await loadCheckpointRes.json()) as {
      reviewProgress?: {
        status: string;
        headSha: string;
        totalFiles: number;
        reviewedPaths: string[];
        remainingCount: number;
      } | null;
    };
    assert.equal(loadCheckpoint.reviewProgress?.status, "cancelled");
    assert.equal(loadCheckpoint.reviewProgress?.headSha, headSha1);
    assert.equal(loadCheckpoint.reviewProgress?.totalFiles, 3);
    assert.deepEqual(loadCheckpoint.reviewProgress?.reviewedPaths, ["src/a.ts"]);
    assert.equal(loadCheckpoint.reviewProgress?.remainingCount, 2);

    const loadNdjsonRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadNdjsonRes.status, 200);
    const loadNdjsonEvents = parseNdjson(await loadNdjsonRes.text());
    const loadDoneEv = loadNdjsonEvents.find((e) => e.type === "done") as
      | { data?: { reviewProgress?: { status: string; remainingCount: number } } }
      | undefined;
    assert.equal(loadDoneEv?.data?.reviewProgress?.status, "cancelled");
    assert.equal(loadDoneEv?.data?.reviewProgress?.remainingCount, 2);

    // (b) Resume review with resume: true skips src/a.ts and preserves earlier findings
    mode = "complete";
    const resumeRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        url: mrUrl,
        scope: "mr",
        resume: true,
        reviewId: "rev-route-2",
      }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeEvents = parseNdjson(await resumeRes.text());
    assert.ok(resumeEvents.some((e) => e.type === "done"));
    assert.deepEqual([...reviewedPromptPaths[1]].sort(), ["src/b.ts", "src/c.ts"]);

    // Preserved src/a.ts finding + completed progress on /api/mr/load
    const loadAfterResumeRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    const loadAfterResume = (await loadAfterResumeRes.json()) as {
      state: {
        engineReviews: Array<{ path: string; result: { items: Array<{ reason: string }> } }>;
      };
      reviewProgress?: { status: string; remainingCount: number; reviewedPaths: string[] } | null;
    };
    assert.equal(loadAfterResume.reviewProgress?.status, "completed");
    assert.equal(loadAfterResume.reviewProgress?.remainingCount, 0);
    assert.deepEqual([...(loadAfterResume.reviewProgress?.reviewedPaths ?? [])].sort(), [
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
    const aReview = loadAfterResume.state.engineReviews.find((r) => r.path === "src/a.ts");
    assert.equal(aReview?.result.items[0]?.reason, "src/a.ts existing finding");

    // (c) When headSha changes on refresh, /api/mr/load returns reviewProgress: null
    activeHeadSha = headSha2;
    const loadNewShaRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, refresh: true }),
    });
    assert.equal(loadNewShaRes.status, 200);
    const loadNewSha = (await loadNewShaRes.json()) as { reviewProgress?: unknown };
    assert.equal(loadNewSha.reviewProgress ?? null, null);
  });

  it("returns currentReviewConfigSnapshot, reviewDrift on /api/mr/load, preserves sourceEngineId, and runs incremental update & full comment cleanup over HTTP", async () => {
    const { cwd, env } = isolatedEnv();
    const mrUrl = "https://github.com/octocat/hello/pull/808";
    const baseSha = "8".repeat(40);
    const headSha = "9".repeat(40);

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/pulls/808")) {
        return new Response(
          JSON.stringify({
            title: "Incremental Route PR",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/inc" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/pulls/808/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/one.ts",
              status: "modified",
              additions: 1,
              deletions: 1,
              patch: "@@ -1,1 +1,1 @@\n-export const one = 1;\n+export const one = 2;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const reviewRequests: string[] = [];
    const fakeReviewFetch = async (url: string, init?: RequestInit) => {
      reviewRequests.push(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ content?: string }>;
      };
      const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
        files: Array<{ path: string }>;
      };
      const ndjson = promptObj.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 1,
            risk: "medium",
            reason: "route issue",
            suggestion: "fix",
          }),
          JSON.stringify({
            type: "file_reviewed",
            path: f.path,
            risk: "medium",
            summary: "ok",
          }),
        ])
        .join("\n") + "\n";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch,
    });
    openServers.push(ui);

    // 1. Configure ds engine and check GET /api/mr/config returns currentReviewConfigSnapshot
    const putCfg1 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: { l0_enabled: false, l1_enabled: false, filter_categories: [] },
          engines: [
            {
              id: "ds",
              name: "DeepSeek",
              kind: "api-key",
              preset: "deepseek",
              model: "deepseek-chat",
              enabled: true,
            },
          ],
        },
        engineApiKeys: { ds: "sk-route-ds-123456" },
      }),
    });
    assert.equal(putCfg1.status, 200);
    const getCfg = (await (
      await fetch(`${ui.origin}/api/mr/config`, { headers: { "X-Baton-Token": ui.token } })
    ).json()) as {
      currentReviewConfigSnapshot?: { engines: Array<{ id: string; model: string | null }> };
    };
    assert.deepEqual(getCfg.currentReviewConfigSnapshot?.engines, [
      { id: "ds", model: "deepseek-chat" },
    ]);

    // 2. Load MR before first review -> lastReviewConfigSnapshot: null, reviewDrift: null
    const load1 = (await (
      await fetch(`${ui.origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
        body: JSON.stringify({ url: mrUrl }),
      })
    ).json()) as {
      lastReviewConfigSnapshot?: unknown;
      currentReviewConfigSnapshot?: { engines: Array<{ id: string }> };
      reviewDrift?: unknown;
    };
    assert.equal(load1.lastReviewConfigSnapshot ?? null, null);
    assert.equal(load1.reviewDrift ?? null, null);
    assert.equal(load1.currentReviewConfigSnapshot?.engines[0]?.id, "ds");

    // Mark file read to verify incremental update preserves readFiles
    await fetch(`${ui.origin}/api/mr/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/one.ts",
        fingerprint: "fp-placeholder",
        read: true,
      }),
    });

    // 3. Initial whole-MR review saves snapshot
    const rev1Res = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr" }),
    });
    assert.equal(rev1Res.status, 200);
    const rev1Events = parseNdjson(await rev1Res.text());
    assert.ok(rev1Events.some((e) => e.type === "done" && Boolean(e.reviewConfigSnapshot)));

    // 4. Adopt comment with sourceEngineId
    const commentRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/one.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 1,
        body: "route issue",
        sourceEngine: "DeepSeek",
        sourceEngineId: "ds",
        risk: "medium",
      }),
    });
    assert.equal(commentRes.status, 200);
    const commentJson = (await commentRes.json()) as {
      comment: { sourceEngineId?: string };
    };
    assert.equal(commentJson.comment.sourceEngineId, "ds");

    // 5. Change MR config (remove ds, add custom openai engine) -> /api/mr/load reports reviewDrift
    await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          engines: [
            {
              id: "oai",
              name: "OpenAI",
              kind: "api-key",
              preset: "openai",
              model: "gpt-4.1-mini",
              enabled: true,
            },
          ],
        },
        engineApiKeys: { oai: "sk-route-oai-123456" },
      }),
    });

    const load2 = (await (
      await fetch(`${ui.origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
        body: JSON.stringify({ url: mrUrl }),
      })
    ).json()) as {
      lastReviewConfigSnapshot?: { engines: Array<{ id: string }> } | null;
      reviewDrift?: {
        hasDrift: boolean;
        changes: string[];
        addedEngineIds: string[];
        removedEngineIds: string[];
      } | null;
    };
    assert.equal(load2.lastReviewConfigSnapshot?.engines[0]?.id, "ds");
    assert.equal(load2.reviewDrift?.hasDrift, true);
    assert.deepEqual(load2.reviewDrift?.addedEngineIds, ["oai"]);
    assert.deepEqual(load2.reviewDrift?.removedEngineIds, ["ds"]);

    // 6. Incremental update via POST /api/mr/review { incremental: true } prunes ds review & comment, keeps readFiles, clears drift
    const revIncRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr", incremental: true }),
    });
    assert.equal(revIncRes.status, 200);
    const revIncEvents = parseNdjson(await revIncRes.text());
    assert.ok(revIncEvents.some((e) => e.type === "reviews_pruned"));
    const incSynced = revIncEvents.find((e) => e.type === "comments_synced") as
      | { comments: unknown[]; prunedCommentIds: string[] }
      | undefined;
    assert.ok(incSynced);
    assert.equal(incSynced.comments.length, 0);
    assert.equal(incSynced.prunedCommentIds.length, 1);

    const load3 = (await (
      await fetch(`${ui.origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
        body: JSON.stringify({ url: mrUrl }),
      })
    ).json()) as {
      state: { readFiles: unknown[]; comments: unknown[] };
      reviewDrift?: { hasDrift: boolean } | null;
    };
    assert.equal(load3.reviewDrift?.hasDrift, false);
    assert.equal(load3.state.readFiles.length, 1);
    assert.equal(load3.state.comments.length, 0);

    // 7. Full force re-review via POST /api/mr/review { force: true } clears newly added comment
    await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/one.ts",
        side: "file",
        body: "Will be cleared by full force",
      }),
    });
    const revFullRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr", force: true }),
    });
    assert.equal(revFullRes.status, 200);
    const revFullEvents = parseNdjson(await revFullRes.text());
    const fullSynced = revFullEvents.find((e) => e.type === "comments_synced") as
      | { comments: unknown[]; prunedCommentIds: string[] }
      | undefined;
    assert.ok(fullSynced);
    assert.equal(fullSynced.comments.length, 0);
    assert.equal(fullSynced.prunedCommentIds.length, 1);
  });
});
