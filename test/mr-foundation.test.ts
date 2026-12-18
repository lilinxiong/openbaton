import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it } from "bun:test";
import { initProject } from "../src/commands/init.js";
import { startUiServer } from "../src/commands/ui.js";
import {
  DEFAULT_MR_SHORTCUTS,
  loadConfig,
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
} from "../src/lib/config.js";
import {
  classifyMoveFile,
  isTrivialMoveFile,
} from "../ui/src/components/mr/diffUtils.js";
import {
  eventToShortcutString,
  formatShortcutLabel,
  matchesShortcut,
  normalizeShortcutString,
} from "../ui/src/components/mr/shortcuts.js";
import {
  clearHostAuth,
  deleteEngineApiKey,
  getEngineApiKey,
  getHostCookies,
  getHostToken,
  listHostAuthSummaries,
  loadMrSecrets,
  maskSecret,
  setEngineApiKey,
  setHostCookies,
  setHostToken,
} from "../src/lib/mr/secrets.js";
import {
  getMrReviewMarkdownPath,
  renderMrReviewMarkdown,
  syncMrReviewMarkdown,
} from "../src/lib/mr/markdown.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { configPath, mrDbPath, mrReviewsDir, mrSecretsPath } from "../src/lib/paths.js";
import { applyUninstallPlan, buildUninstallPlan } from "../src/lib/uninstall.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];

function isolated() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-foundation-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, home, cwd, env: fixtureAdapterEnv({ HOME: home }) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

describe("MR comments CRUD and Markdown export", () => {
  it("sanitizes markdown review filenames against path traversal and bounds length", () => {
    const { home } = isolated();
    const reviewsDir = mrReviewsDir(home);

    const normal = getMrReviewMarkdownPath(
      {
        host: "gitlab.example.com:8443",
        projectPath: "team/sub/app",
        iid: 42,
        platform: "gitlab",
      },
      home,
    );
    assert.equal(
      normal,
      path.join(reviewsDir, "gitlab.example.com-8443-team-sub-app-mr-42.md"),
    );

    const traversal = getMrReviewMarkdownPath(
      {
        host: "../../evil.com\\..",
        projectPath: "../../../etc/passwd/" + "a".repeat(200),
        iid: "../99",
        platform: "github",
      },
      home,
    );
    assert.equal(path.dirname(traversal), path.resolve(reviewsDir));
    const base = path.basename(traversal);
    assert.ok(!base.includes(".."));
    assert.ok(!base.includes("/"));
    assert.ok(!base.includes("\\"));
    assert.match(base, /^[a-zA-Z0-9._-]+-pr-[a-zA-Z0-9._-]+\.md$/);
    assert.ok(base.length <= 180);
  });

  it("persists mr_comments CRUD in SQLite and syncs agent-ready Markdown document", async () => {
    const { home } = isolated();
    const store = await openMrStore(home);
    const url = "https://gitlab.example.com/team/app/-/merge_requests/77";

    try {
      const c1 = store.upsertMrComment({
        canonicalUrl: url,
        path: "src/b.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 25,
        codeSnippet: "const x = foo();",
        body: "Handle null return from foo()",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "high",
        createdAt: 1000,
        updatedAt: 1000,
      });

      const c2 = store.upsertMrComment({
        canonicalUrl: url,
        path: "src/a.ts",
        side: "file",
        codeSnippet: "```ts\nconsole.log('nested fence');\n```",
        body: "Add unit test coverage for this file.",
        createdAt: 2000,
        updatedAt: 2000,
      });

      const updatedC1 = store.upsertMrComment({
        id: c1.id,
        canonicalUrl: url,
        path: "src/b.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 25,
        codeSnippet: "const x = foo();",
        body: "Handle null return from foo() and throw typed error",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "high",
        updatedAt: 3000,
      });
      assert.equal(updatedC1.createdAt, 1000);
      assert.equal(updatedC1.updatedAt, 3000);

      assert.throws(() =>
        store.upsertMrComment({
          id: c1.id,
          canonicalUrl: "https://gitlab.example.com/other/repo/-/merge_requests/1",
          path: "src/b.ts",
          body: "hijack",
        }),
      );

      const list = store.listMrComments(url);
      assert.equal(list.length, 2);
      assert.equal(list[0]?.id, c2.id); // src/a.ts sorts before src/b.ts
      assert.equal(list[1]?.id, c1.id);

      const snapshot = store.getMrStateSnapshot(url);
      assert.equal(snapshot.comments.length, 2);

      const mdPath = syncMrReviewMarkdown(
        {
          canonicalUrl: url,
          platform: "gitlab",
          host: "gitlab.example.com",
          projectPath: "team/app",
          iid: 77,
          title: "Fix null handling",
          baseSha: "111aaa",
          headSha: "222bbb",
          generatedAt: 4000,
        },
        list,
        home,
      );
      assert.equal(fs.existsSync(mdPath), true);
      const md = fs.readFileSync(mdPath, "utf8");
      assert.match(md, /# Code Review Comments — Fix null handling/);
      assert.match(md, /\*\*Total Comments\*\*: 2/);
      assert.match(md, /## `src\/a\.ts`/);
      assert.match(md, /## `src\/b\.ts`/);
      assert.match(md, /New line 25/);
      assert.match(md, /Codex \(Synthesis\) \(gpt-5\.3-codex\)/);
      assert.match(md, /````ts/); // longer fence for snippet containing ```
      assert.match(md, /Handle null return from foo\(\) and throw typed error/);

      assert.equal(store.deleteMrComment(c2.id, url), true);
      assert.equal(store.deleteMrComment("missing-id", url), false);
      assert.equal(store.listMrComments(url).length, 1);

      const emptyMd = renderMrReviewMarkdown(
        {
          canonicalUrl: url,
          platform: "gitlab",
          host: "gitlab.example.com",
          projectPath: "team/app",
          iid: 77,
        },
        [],
      );
      assert.match(emptyMd, /No review comments recorded yet/);

      store.deleteMrData(url);
      assert.equal(store.getMrStateSnapshot(url).comments.length, 0);
    } finally {
      store.close();
    }
  });
});

describe("MR 0o600 secrets and cookies storage", () => {
  it("stores engine keys, cookies, and tokens with 0o600 permissions", () => {
    const { home } = isolated();
    const empty = loadMrSecrets(home);
    assert.deepEqual(empty, {
      engineApiKeys: {},
      hostCookies: {},
      hostTokens: {},
    });

    setEngineApiKey("deepseek-1", "  sk-secret-1234567890abcd  ", home);
    assert.equal(getEngineApiKey("deepseek-1", home), "sk-secret-1234567890abcd");

    if (process.platform !== "win32") {
      const mode = fs.statSync(mrSecretsPath(home)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    assert.equal(maskSecret("sk-1234567890abcd"), "sk-1...abcd");
    assert.equal(maskSecret("short"), "****");
    assert.equal(maskSecret(""), "");

    setHostCookies(
      "GitLab.Example.com",
      [
        {
          name: "_gitlab_session",
          value: "sess-xyz",
          domain: "gitlab.example.com",
          path: "/",
          httpOnly: true,
          secure: true,
        },
      ],
      { platform: "gitlab", updatedAt: 1000, homeDir: home },
    );
    setHostToken("github.example.com", "ghp_token_value", home, 2000);

    const cookieRec = getHostCookies("gitlab.example.com", home);
    assert.equal(cookieRec?.platform, "gitlab");
    assert.equal(cookieRec?.cookies.length, 1);
    assert.equal(getHostToken("GITHUB.example.com", home), "ghp_token_value");

    const summaries = listHostAuthSummaries(home);
    assert.deepEqual(summaries, [
      {
        host: "github.example.com",
        hasCookies: false,
        cookieCount: 0,
        hasToken: true,
        updatedAt: 2000,
        source: "token",
      },
      {
        host: "gitlab.example.com",
        platform: "gitlab",
        hasCookies: true,
        cookieCount: 1,
        hasToken: false,
        updatedAt: 1000,
        source: "browser",
      },
    ]);

    assert.equal(deleteEngineApiKey("deepseek-1", home), true);
    assert.equal(getEngineApiKey("deepseek-1", home), undefined);
    assert.equal(clearHostAuth("gitlab.example.com", home), true);
    assert.equal(getHostCookies("gitlab.example.com", home), undefined);
  });
});

describe("MR SQLite store", () => {
  it("supports history, fingerprint read retention, file index, reviews, synthesis, and snapshot", async () => {
    const { home } = isolated();
    const store = await openMrStore(home);
    const url = "https://gitlab.example.com/org/repo/-/merge_requests/99";

    try {
      store.upsertHistory({
        canonicalUrl: url,
        platform: "gitlab",
        host: "gitlab.example.com",
        projectPath: "org/repo",
        iid: 99,
        title: "First title",
        baseSha: "base1",
        headSha: "head1",
        lastOpenedAt: 100,
      });
      store.upsertHistory({
        canonicalUrl: "https://github.com/org/other/pull/7",
        platform: "github",
        host: "github.com",
        projectPath: "org/other",
        iid: 7,
        title: "Newer MR",
        baseSha: "base2",
        headSha: "head2",
        lastOpenedAt: 200,
      });

      const historyList = store.listHistory();
      assert.equal(historyList.length, 2);
      assert.equal(historyList[0].iid, "7");
      assert.equal(store.getHistory(url)?.title, "First title");

      store.markFileRead(url, "src/a.ts", "fp-a-1", 10);
      store.markFileRead(url, "src/b.ts", "fp-b-1", 20);
      store.markFileRead(url, "src/removed.ts", "fp-r-1", 30);
      assert.equal(store.isFileRead(url, "src/a.ts", "fp-a-1"), true);
      assert.equal(store.isFileRead(url, "src/a.ts", "fp-a-2"), false);

      const retained = store.retainReadFilesByFingerprint(url, [
        { path: "src/a.ts", fingerprint: "fp-a-1" },
        { path: "src/b.ts", fingerprint: "fp-b-2" },
      ]);
      assert.deepEqual(retained.map((r) => r.path), ["src/a.ts"]);
      assert.equal(store.isFileRead(url, "src/a.ts", "fp-a-1"), true);
      assert.equal(store.isFileRead(url, "src/b.ts"), false);
      assert.equal(store.isFileRead(url, "src/removed.ts"), false);

      store.saveFileIndex({
        canonicalUrl: url,
        baseSha: "base1",
        headSha: "head1",
        files: [
          {
            path: "src/a.ts",
            oldPath: "src/a.ts",
            status: "M",
            plus: 5,
            minus: 2,
            patch: "@@ -1,2 +1,5 @@",
            fingerprint: "fp-a-1",
          },
        ],
        updatedAt: 50,
      });
      assert.equal(store.getFileIndex(url)?.files.length, 1);

      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/a.ts",
        fingerprint: "fp-a-1",
        isLfs: false,
        result: {
          engineId: "codex",
          engineName: "Codex",
          engineKind: "builtin-cli",
          model: "gpt-5.4",
          items: [
            {
              hunk: 0,
              risk: "low",
              reason: "Minor nit",
              suggestion: "Rename var",
            },
          ],
          durationMs: 1200,
          updatedAt: 60,
        },
      });
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/a.ts",
        fingerprint: "fp-a-1",
        isLfs: true,
        result: {
          engineId: "deepseek-1",
          engineName: "DeepSeek",
          engineKind: "api-key",
          model: "deepseek-reasoner",
          items: [],
          updatedAt: 65,
        },
      });

      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: false,
          engineId: "codex",
        })?.items[0].risk,
        "low",
      );
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: true,
          engineId: "codex",
        }),
        null,
      );

      store.saveSynthesis({
        canonicalUrl: url,
        path: "src/a.ts",
        fingerprint: "fp-a-1",
        isLfs: false,
        result: {
          synthesizerEngineId: "codex",
          synthesizerName: "Codex",
          model: "gpt-5.4",
          items: [
            {
              hunk: 0,
              risk: "low",
              reason: "Consensus nit",
              suggestion: "Rename var",
            },
          ],
          inputsHash: "hash-v1",
          updatedAt: 70,
        },
      });

      assert.equal(
        store.getSynthesis({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: false,
          inputsHash: "hash-v1",
        })?.items.length,
        1,
      );
      assert.equal(
        store.getSynthesis({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: false,
          inputsHash: "hash-v2",
        }),
        null,
      );

      const snapshot = store.getMrStateSnapshot(url);
      assert.equal(snapshot.history?.iid, "99");
      assert.equal(snapshot.fileIndex?.files.length, 1);
      assert.equal(snapshot.readFiles.length, 1);
      assert.equal(snapshot.engineReviews.length, 2);
      assert.equal(snapshot.syntheses.length, 1);

      store.deleteMrData(url);
      const afterDelete = store.getMrStateSnapshot(url);
      assert.equal(afterDelete.history, null);
      assert.equal(afterDelete.fileIndex, null);
      assert.equal(afterDelete.readFiles.length, 0);
      assert.equal(afterDelete.engineReviews.length, 0);
      assert.equal(afterDelete.syntheses.length, 0);
    } finally {
      store.close();
    }
  });

  it("works under Node.js node:sqlite runtime when compiled", () => {
    const { home } = isolated();
    const repoRoot = path.resolve(import.meta.dir, "..");
    const compiledStore = path.join(repoRoot, "dist", "src", "lib", "mr", "store.js");
    if (!fs.existsSync(compiledStore)) {
      return;
    }
    const storeUrl = new URL("../dist/src/lib/mr/store.js", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { openMrStore } from ${JSON.stringify(storeUrl)};
      const store = await openMrStore(${JSON.stringify(home)});
      store.upsertHistory({
        canonicalUrl: "https://github.com/a/b/pull/1",
        platform: "github",
        host: "github.com",
        projectPath: "a/b",
        iid: 1,
        title: "Node sqlite test",
        baseSha: "111",
        headSha: "222",
      });
      assert.equal(store.getHistory("https://github.com/a/b/pull/1")?.title, "Node sqlite test");
      store.close();
    `;
    const res = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (res.error && (res.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    assert.equal(res.status, 0, res.stderr || res.stdout);
  });
});

describe("MR move file classification", () => {
  it("distinguishes pure_move, mechanical_move (package/import/path-only), and edited_move", () => {
    assert.equal(
      classifyMoveFile({
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      }),
      null,
    );

    const pureMove = {
      path: "new/dir/File.kt",
      oldPath: "old/dir/File.kt",
      status: "R",
      plus: 0,
      minus: 0,
      patch: "diff --git a/old/dir/File.kt b/new/dir/File.kt\nrename from old/dir/File.kt\nrename to new/dir/File.kt",
    };
    assert.equal(classifyMoveFile(pureMove), "pure_move");
    assert.equal(isTrivialMoveFile(pureMove), true);

    const importOnlyMove = {
      path: "feature/auth/src/main/java/com/example/newpkg/Helper.kt",
      oldPath: "app/src/main/java/com/example/oldpkg/Helper.kt",
      status: "R",
      plus: 3,
      minus: 2,
      patch: [
        "diff --git a/app/src/main/java/com/example/oldpkg/Helper.kt b/feature/auth/src/main/java/com/example/newpkg/Helper.kt",
        "@@ -1,5 +1,6 @@",
        "-package com.example.oldpkg",
        "+package com.example.newpkg",
        " ",
        "-import com.example.oldpkg.OldDep",
        "+import com.example.newpkg.NewDep",
        "+import com.example.common.Logger",
        " // keep existing comment",
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(importOnlyMove), "mechanical_move");
    assert.equal(isTrivialMoveFile(importOnlyMove), true);

    const manifestPathMove = {
      path: "feature/auth/src/main/AndroidManifest.xml",
      oldPath: "app/src/main/AndroidManifest.xml",
      status: "R",
      plus: 1,
      minus: 1,
      patch: [
        "@@ -1,3 +1,3 @@",
        ' <manifest xmlns:android="http://schemas.android.com/apk/res/android"',
        '-    package="com.example.app">',
        '+    package="com.example.feature.auth">',
      ].join("\n"),
    };
    // Wait: app -> feature.auth isn't exact segment match unless old_module -> new_module matches!
    // Check explicit old/new directory segment replacement:
    const bazelPathMove = {
      path: "modules/core/sub/BUILD.bazel",
      oldPath: "modules/legacy/sub/BUILD.bazel",
      status: "R",
      plus: 2,
      minus: 2,
      patch: [
        "@@ -1,4 +1,4 @@",
        " kt_library(",
        '-    name = "legacy_lib",',
        '-    srcs = ["//modules/legacy/sub:srcs"],',
        '+    name = "core_lib",',
        '+    srcs = ["//modules/core/sub:srcs"],',
        " )",
      ].join("\n"),
    };
    // Note: `"legacy_lib"` -> `"core_lib"` isn't a standalone `legacy` segment boundary because of `_lib`;
    // test standard BUILD.bazel path & AndroidManifest package segment rewrite:
    const bazelOnlyPathMove = {
      path: "modules/core/sub/BUILD.bazel",
      oldPath: "modules/legacy/sub/BUILD.bazel",
      status: "R",
      plus: 1,
      minus: 1,
      patch: [
        "@@ -1,3 +1,3 @@",
        " kt_library(",
        '-    srcs = ["//modules/legacy/sub:srcs"],',
        '+    srcs = ["//modules/core/sub:srcs"],',
        " )",
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(bazelOnlyPathMove), "mechanical_move");
    assert.equal(isTrivialMoveFile(bazelOnlyPathMove), true);
    void manifestPathMove;

    const manifestSegmentMove = {
      path: "modules/new_auth/src/main/AndroidManifest.xml",
      oldPath: "modules/old_auth/src/main/AndroidManifest.xml",
      status: "R",
      plus: 1,
      minus: 1,
      patch: [
        "@@ -1,3 +1,3 @@",
        ' <manifest xmlns:android="http://schemas.android.com/apk/res/android"',
        '-    package="com.example.old_auth">',
        '+    package="com.example.new_auth">',
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(manifestSegmentMove), "mechanical_move");
    assert.equal(isTrivialMoveFile(manifestSegmentMove), true);

    const editedMove = {
      path: "modules/core/Logic.kt",
      oldPath: "modules/legacy/Logic.kt",
      status: "R",
      plus: 2,
      minus: 2,
      patch: [
        "@@ -1,5 +1,5 @@",
        "-package com.example.legacy",
        "+package com.example.core",
        " fun compute(x: Int): Int {",
        "-    return x + 1",
        "+    return x * 2",
        " }",
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(editedMove), "edited_move");
    assert.equal(isTrivialMoveFile(editedMove), false);
    assert.equal(classifyMoveFile(bazelPathMove), "edited_move");
  });
});
