import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import { normalizeConfig, type Config } from "../src/lib/config.js";
import {
  extractHunkContexts,
  parsePatchHunks,
} from "../src/lib/mr/context.js";
import {
  API_ENGINE_PRESETS,
  LOCAL_CLI_PRESETS,
  buildLocalCliEnv,
  clearMacOsSystemProxyCache,
  defaultCliRunner,
  invokeReviewEngine,
  parseScutilProxyOutput,
  resolveAgyBinary,
  resolveAvailableEngines,
  resolveCodexBinary,
  resolveGeminiApiBinary,
  resolveLocalCliCommand,
  type CliRunRequest,
} from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { runFunnelL1Triage } from "../src/lib/mr/funnel.js";
import {
  DEFAULT_MR_CUSTOM_PROMPT,
  appendCustomReviewPrompt,
  buildCurrentMrReviewConfigSnapshot,
  buildHunkBatches,
  computeMrReviewDrift,
  computeSynthesisInputsHash,
  INPUT_BYTES,
  MAX_HUNKS_PER_BATCH,
  mergePartResults,
  resolveMrCustomPrompt,
  reviewMr,
  reviewMrFile,
  streamReviewMr,
  streamReviewMrFile,
  type ReviewStreamEvent,
} from "../src/lib/mr/reviewer.js";
import { getMrReviewMarkdownPath, syncMrReviewMarkdown } from "../src/lib/mr/markdown.js";
import { setEngineApiKey, type MrSecretsData } from "../src/lib/mr/secrets.js";
import {
  clearMrReviewProgress,
  getMrReviewProgress,
  openMrStore,
  upsertMrReviewProgress,
} from "../src/lib/mr/store.js";
import type { EngineReviewResult, FileTriageEntry, MrFileDiff } from "../src/lib/mr/types.js";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs.js";
import {
  canRunWholeMrReview,
  createMrWorkspaceStore,
} from "../ui/src/components/mr/workspace/mrSignals.js";
import { prepareMrReviewStreamStart } from "../ui/src/components/mr/workspace/useMrReviewStream.js";
import type { MrConfigResponse, MrSnapshot } from "../ui/src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "baton-mr-reviewer-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MR hunk parsing, splitting, and merging", () => {
  it("parses multi-hunk unified patches including zero-count and omitted-count headers", () => {
    const patch = [
      "diff --git a/src/demo.ts b/src/demo.ts",
      "index 1111111..2222222 100644",
      "--- a/src/demo.ts",
      "+++ b/src/demo.ts",
      "@@ -0,0 +1,2 @@",
      "+const a = 1;",
      "+const b = 2;",
      "@@ -10 +12,0 @@ function foo() {",
      "-oldLine();",
      "\\ No newline at end of file",
    ].join("\n");

    const hunks = parsePatchHunks(patch);
    assert.equal(hunks.length, 2);
    assert.deepEqual(
      {
        index: hunks[0].index,
        oldStart: hunks[0].oldStart,
        oldCount: hunks[0].oldCount,
        newStart: hunks[0].newStart,
        newCount: hunks[0].newCount,
      },
      { index: 1, oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 },
    );
    assert.deepEqual(
      {
        index: hunks[1].index,
        oldStart: hunks[1].oldStart,
        oldCount: hunks[1].oldCount,
        newStart: hunks[1].newStart,
        newCount: hunks[1].newCount,
      },
      { index: 2, oldStart: 10, oldCount: 1, newStart: 12, newCount: 0 },
    );
    assert.match(hunks[1].text, /No newline at end of file/);
  });

  it("splits oversized hunks on newline boundaries with context only on part 1 and never repeats a hunk in one batch", () => {
    const longLines = Array.from({ length: 180 }, (_, idx) => `+const value_${idx} = "${"x".repeat(500)}";`).join("\n");
    const hunks = parsePatchHunks(
      `@@ -1,1 +1,180 @@\n-const init = 0;\n${longLines}`,
    );
    const batches = buildHunkBatches(hunks, { 1: "新版原文\n1: function demo() {" }, {
      filePath: "src/big.ts",
    });

    assert.ok(batches.length >= 2, `Expected multiple batches, got ${batches.length}`);
    for (const batch of batches) {
      assert.ok(batch.length <= MAX_HUNKS_PER_BATCH);
      const hunkIds = batch.map((b) => b.hunk);
      assert.equal(new Set(hunkIds).size, hunkIds.length);
      assert.ok(Buffer.byteLength(JSON.stringify({ path: "src/big.ts", hunks: batch }), "utf8") <= INPUT_BYTES + 4096);
    }

    const parts = batches.flat();
    assert.equal(parts[0].part, 1);
    assert.equal(parts[0].totalParts, parts.length);
    assert.ok(parts[0].context?.includes("function demo()"));
    for (let i = 1; i < parts.length; i += 1) {
      assert.equal(parts[i].part, i + 1);
      assert.equal(parts[i].totalParts, parts.length);
      assert.equal(parts[i].context, undefined);
      assert.ok(parts[i - 1].text.endsWith("\n"), "Expected split at newline boundary");
    }
  });

  it("packs multiple small hunks up to MAX_HUNKS_PER_BATCH", () => {
    const patch = Array.from({ length: 15 }, (_, idx) =>
      `@@ -${idx * 10 + 1},1 +${idx * 10 + 1},1 @@\n-a\n+b`,
    ).join("\n");
    const hunks = parsePatchHunks(patch);
    const batches = buildHunkBatches(hunks);
    assert.equal(batches.length, 2);
    assert.equal(batches[0].length, MAX_HUNKS_PER_BATCH);
    assert.equal(batches[1].length, 3);
  });

  it("merges multi-part results using max risk severity and numbered reasons/suggestions", () => {
    const merged = mergePartResults([
      { hunk: 1, risk: "none", reason: "No issue", suggestion: "Keep as is" },
      { hunk: 1, risk: "low", reason: "Minor leak", suggestion: "Close handle" },
      { hunk: 1, risk: "high", reason: "SQL injection", suggestion: "Use params" },
    ]);
    assert.equal(merged.risk, "high");
    assert.doesNotMatch(merged.reason, /第 1 段/);
    assert.match(merged.reason, /第 2 段：Minor leak/);
    assert.match(merged.reason, /第 3 段：SQL injection/);
    assert.match(merged.suggestion, /第 3 段：Use params/);

    const allNone = mergePartResults([
      { hunk: 2, risk: "none", reason: "Checked A", suggestion: "None needed" },
      { hunk: 2, risk: "none", reason: "Checked B", suggestion: "None needed" },
    ]);
    assert.equal(allNone.risk, "none");
    assert.match(allNone.reason, /第 1 段：Checked A/);
    assert.match(allNone.reason, /第 2 段：Checked B/);
  });
});

describe("MR hunk context extraction", () => {
  it("extracts +-30 lines and enclosing declaration from local git repo with 1900/4000 caps", async () => {
    const repo = makeTempDir("baton-mr-ctx-repo-");
    runGit(repo, ["init"]);

    const baseLines: string[] = [
      "export async function processOrders(items: string[]) {",
      ...Array.from({ length: 49 }, (_, i) => `  const step_${i} = ${i};`),
      "  const target = 'old';",
      ...Array.from({ length: 40 }, (_, i) => `  const after_${i} = ${i};`),
      "}",
    ];
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "orders.ts"), `${baseLines.join("\n")}\n`, "utf8");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "base"]);
    const baseSha = runGit(repo, ["rev-parse", "HEAD"]);

    const headLines = [...baseLines];
    headLines[50] = "  const target = 'new';";
    fs.writeFileSync(path.join(repo, "src", "orders.ts"), `${headLines.join("\n")}\n`, "utf8");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "head"]);
    const headSha = runGit(repo, ["rev-parse", "HEAD"]);

    const patch = runGit(repo, ["diff", baseSha, headSha, "--", "src/orders.ts"]);
    const file: MrFileDiff = {
      path: "src/orders.ts",
      oldPath: "src/orders.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch,
    };

    const ctx = await extractHunkContexts({
      file,
      baseSha,
      headSha,
      repoDir: repo,
    });

    assert.equal(ctx.mode, "source-context");
    assert.equal(ctx.complete, true);
    assert.ok(ctx.perHunk[1]);
    assert.match(ctx.perHunk[1], /旧版原文/);
    assert.match(ctx.perHunk[1], /新版原文/);
    assert.match(ctx.perHunk[1], /1: export async function processOrders/);
    assert.ok(ctx.perHunk[1].length <= 4000);
  });

  it("falls back to fetchRemoteBlob, skips LFS files, and rejects binary/oversized blobs", async () => {
    const file: MrFileDiff = {
      path: "app.py",
      oldPath: "app.py",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -2,1 +2,1 @@\n-x = 1\n+x = 2",
    };

    const remoteCtx = await extractHunkContexts({
      file,
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async (sha) =>
        sha === "aaa1111"
          ? "def run():\n    x = 1\n    return x\n"
          : "def run():\n    x = 2\n    return x\n",
    });
    assert.equal(remoteCtx.mode, "source-context");
    assert.equal(remoteCtx.complete, true);
    assert.match(remoteCtx.perHunk[1], /1: def run\(\):/);

    const binaryCtx = await extractHunkContexts({
      file,
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async () => Buffer.from([0x61, 0x00, 0x62]),
    });
    assert.equal(binaryCtx.mode, "diff-only");
    assert.equal(binaryCtx.complete, false);
    assert.deepEqual(binaryCtx.perHunk, {});

    const oversizedCtx = await extractHunkContexts({
      file,
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async () => Buffer.alloc(4 * 1024 * 1024 + 1, 0x61),
    });
    assert.equal(oversizedCtx.mode, "diff-only");
    assert.equal(oversizedCtx.complete, false);

    const lfsCtx = await extractHunkContexts({
      file: { ...file, isLfsPointer: true },
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async () => {
        throw new Error("Should not fetch blobs for LFS");
      },
    });
    assert.deepEqual(
      { mode: lfsCtx.mode, complete: lfsCtx.complete, perHunk: lfsCtx.perHunk },
      { mode: "diff-only", complete: true, perHunk: {} },
    );
  });
});

describe("MR review engines and drivers", () => {
  it("exposes API presets and merges built-in CLI defaults with mr.engines", () => {
    assert.equal(API_ENGINE_PRESETS.deepseek.baseUrl, "https://api.deepseek.com/v1");
    assert.equal(API_ENGINE_PRESETS.kimi.defaultModel, "moonshot-v1-auto");
    assert.equal(API_ENGINE_PRESETS.gemini.protocol, "gemini");
    assert.equal(API_ENGINE_PRESETS.anthropic.protocol, "anthropic");

    const home = makeTempDir("baton-mr-engines-home-");
    setEngineApiKey("ds", "sk-secret-ds-key", home);

    const config = normalizeConfig({
      cli: {
        codex: {
          enabled: true,
          review_models: ["gpt-5.3-codex"],
          fallback_models: ["gpt-5-codex"],
        },
        agy: {
          enabled: true,
          review_models: ["gemini-4-hydrogen"],
          fallback_models: ["claude-sonnet-4-5"],
        },
      },
      mr: {
        enabled: true,
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: false },
          { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", enabled: true },
          { id: "kimi", name: "Kimi", kind: "api-key", preset: "kimi", enabled: true },
        ],
      },
    });

    const engines = resolveAvailableEngines(config, home);
    const byId = new Map(engines.map((e) => [e.id, e]));

    assert.equal(byId.get("codex")?.enabled, false);
    assert.deepEqual(byId.get("codex")?.candidateModels, ["gpt-5.3-codex", "gpt-5-codex"]);
    assert.equal(byId.get("agy")?.enabled, true);
    assert.equal(byId.get("agy")?.available, true);
    assert.deepEqual(byId.get("agy")?.candidateModels, ["gemini-4-hydrogen", "claude-sonnet-4-5"]);
    assert.equal(byId.get("ds")?.available, true);
    assert.equal(byId.get("ds")?.baseUrl, "https://api.deepseek.com/v1");
    assert.equal(byId.get("kimi")?.available, false);
    assert.match(byId.get("kimi")?.unavailableReason ?? "", /Missing API key/);
  });

  it("resolves BATON_CODEX_PATH / BATON_AGY_PATH and invokes mocked codex & agy CLIs with fallback and clean env", async () => {
    const binDir = makeTempDir("baton-mr-mock-bin-");
    const fakeCodex = path.join(binDir, "codex");
    const fakeAgy = path.join(binDir, "agy");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex 0.99.0'\n", { mode: 0o755 });
    fs.writeFileSync(fakeAgy, "#!/bin/sh\necho 'agy 1.0.0'\n", { mode: 0o755 });

    assert.equal(
      resolveCodexBinary({ BATON_CODEX_PATH: fakeCodex }),
      fakeCodex,
    );
    assert.equal(
      resolveAgyBinary({ BATON_AGY_PATH: fakeAgy }),
      fakeAgy,
    );

    const config: Config = normalizeConfig({
      proxy: { enabled: true, https_proxy: "http://127.0.0.1:7897" },
      cli: {
        codex: {
          enabled: true,
          review_models: ["codex-primary"],
          fallback_models: ["codex-fallback"],
        },
        agy: {
          enabled: true,
          review_models: ["agy-primary"],
          fallback_models: ["agy-fallback"],
          proxy: { mode: "direct" },
        },
      },
    });

    const codexCalls: CliRunRequest[] = [];
    const codexRes = await invokeReviewEngine({
      engine: { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
      config,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      env: {
        PATH: process.env.PATH,
        BATON_CODEX_PATH: fakeCodex,
        GITLAB_TOKEN: "glpat-leak",
        GITHUB_TOKEN: "ghp-leak",
      },
      cliRunnerOverride: async (req) => {
        codexCalls.push(req);
        assert.equal(req.env.GITLAB_TOKEN, undefined);
        assert.equal(req.env.GITHUB_TOKEN, undefined);
        assert.equal(req.env.HTTPS_PROXY, "http://127.0.0.1:7897");
        assert.ok(req.args.includes("exec"));
        assert.ok(req.args.includes("--ephemeral"));
        assert.ok(req.args.includes("--output-schema"));
        if (req.model === "codex-primary") {
          return { exitCode: 1, stdout: "", stderr: "503 No capacity" };
        }
        assert.ok(req.outputFile);
        const payload = JSON.stringify({
          items: [{ hunk: 1, risk: "low", reason: "r", suggestion: "s" }],
        });
        fs.writeFileSync(req.outputFile!, payload, "utf8");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(codexCalls.length, 2);
    assert.equal(codexRes.model, "codex-fallback");

    const agyCalls: CliRunRequest[] = [];
    const agyRes = await invokeReviewEngine({
      engine: { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
      config,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      env: {
        PATH: process.env.PATH,
        BATON_AGY_PATH: fakeAgy,
        GITLAB_TOKEN: "glpat-leak",
        HTTPS_PROXY: "http://should-be-cleared:8080",
      },
      cliRunnerOverride: async (req) => {
        agyCalls.push(req);
        assert.equal(req.env.GITLAB_TOKEN, undefined);
        assert.equal(req.env.HTTPS_PROXY, undefined);
        assert.ok(req.args.includes("--disable-slash-commands"));
        assert.ok(req.args.includes("--sandbox"));
        const printIdx = req.args.indexOf("--print");
        assert.ok(printIdx >= 0 && printIdx + 1 < req.args.length);
        assert.match(req.args[printIdx + 1], /Do NOT call baton/i);
        if (req.model === "agy-primary") {
          return { exitCode: 1, stdout: "", stderr: "429 quota exceeded" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: "```json\n{\"items\":[{\"hunk\":1,\"risk\":\"none\",\"reason\":\"ok\",\"suggestion\":\"none\"}]}\n```",
          }),
          stderr: "",
        };
      },
    });
    assert.equal(agyCalls.length, 2);
    assert.equal(agyRes.model, "agy-fallback");
  });

  it("invokes mocked openai-compatible, gemini, and anthropic API drivers", async () => {
    const secrets: MrSecretsData = {
      engineApiKeys: {
        ds: "sk-ds-secret",
        gem: "gem-secret",
        ant: "ant-secret",
      },
      hostCookies: {},
      hostTokens: {},
    };
    const config = normalizeConfig({ cli: {} });

    const seen: Array<{ url: string; headers: HeadersInit | undefined; body: Record<string, unknown> }> = [];
    const fetchOverride = async (url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seen.push({ url, headers: init?.headers, body });
      if (url.includes("deepseek.com")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    "```json\n{\"items\":[{\"hunk\":1,\"risk\":\"medium\",\"reason\":\"ds\",\"suggestion\":\"fix ds\"}]}\n```",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [{ hunk: 1, risk: "low", reason: "gem", suggestion: "fix gem" }],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                items: [{ hunk: 1, risk: "high", reason: "ant", suggestion: "fix ant" }],
              }),
            },
          ],
        }),
        { status: 200 },
      );
    };

    const dsRes = await invokeReviewEngine({
      engine: { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", enabled: true },
      config,
      secrets,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object", additionalProperties: false },
      fetchOverride,
    });
    assert.equal(dsRes.model, "deepseek-chat");
    assert.equal((dsRes.parsed as { items: Array<{ risk: string }> }).items[0].risk, "medium");

    const gemRes = await invokeReviewEngine({
      engine: { id: "gem", name: "Gemini", kind: "api-key", preset: "gemini", enabled: true },
      config,
      secrets,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object", properties: { items: { type: "array" } }, additionalProperties: false },
      fetchOverride,
    });
    assert.equal(gemRes.model, "gemini-2.5-flash");
    const genCfg = seen[1].body.generationConfig as Record<string, unknown>;
    assert.equal("additionalProperties" in (genCfg.responseSchema as Record<string, unknown>), false);

    const antRes = await invokeReviewEngine({
      engine: { id: "ant", name: "Anthropic", kind: "api-key", preset: "anthropic", enabled: true },
      config,
      secrets,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      fetchOverride,
    });
    assert.equal(antRes.model, "claude-sonnet-4-5");
    assert.equal((antRes.parsed as { items: Array<{ risk: string }> }).items[0].risk, "high");
  });
});

describe("MR cross-review, synthesis, caching, load-balance, and abort", () => {
  it("runs cross-review in parallel, synthesizes via Codex, and hits SQLite cache on repeat runs", async () => {
    const home = makeTempDir("baton-mr-cross-home-");
    setEngineApiKey("ds", "sk-ds-1234", home);
    const store = await openMrStore(home);

    try {
      const config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
          agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          max_concurrency: 3,
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
            { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
            { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", enabled: true },
          ],
        },
      });

      const file: MrFileDiff = {
        path: "src/auth.ts",
        oldPath: "src/auth.ts",
        status: "M",
        plus: 2,
        minus: 1,
        patch: "@@ -1,2 +1,3 @@\n function login() {\n-  return true;\n+  return checkToken();\n }",
      };

      let cliCallCount = 0;
      let fetchCallCount = 0;
      let sawSynthesisPromptWithAllEngines = false;

      const cliRunnerOverride = async (req: CliRunRequest) => {
        cliCallCount += 1;
        if (req.stdin.includes("Final Review Synthesizer")) {
          sawSynthesisPromptWithAllEngines =
            req.stdin.includes("Codex") &&
            req.stdin.includes("Agy") &&
            req.stdin.includes("DeepSeek");
          const out = JSON.stringify({
            items: [
              {
                hunk: 1,
                risk: "high",
                reason: "Synthesized: missing token validation",
                suggestion: "Verify signature before returning",
              },
            ],
          });
          if (req.outputFile) fs.writeFileSync(req.outputFile, out, "utf8");
          return { exitCode: 0, stdout: out, stderr: "" };
        }
        const risk = req.cli === "codex" ? "high" : "medium";
        const out = JSON.stringify({
          items: [
            {
              hunk: 1,
              risk,
              reason: `${req.cli} found issue`,
              suggestion: `${req.cli} fix`,
            },
          ],
        });
        if (req.outputFile) fs.writeFileSync(req.outputFile, out, "utf8");
        return { exitCode: 0, stdout: out, stderr: "" };
      };

      const fetchOverride = async () => {
        fetchCallCount += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        hunk: 1,
                        risk: "low",
                        reason: "ds minor concern",
                        suggestion: "add test",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      };

      const events: ReviewStreamEvent[] = [];
      const first = await reviewMrFile({
        canonicalUrl: "https://gitlab.example.com/org/repo/-/merge_requests/10",
        baseSha: "11111111",
        headSha: "22222222",
        file,
        fingerprint: "fp-1",
        config,
        secrets: home,
        store,
        cliRunnerOverride,
        fetchOverride,
        onEvent: (ev) => {
          events.push(ev);
        },
      });

      assert.equal(first.engines.length, 3);
      assert.ok(first.synthesis);
      assert.equal(first.synthesis?.synthesizerEngineId, "codex");
      assert.equal(first.synthesis?.items[0].risk, "high");
      assert.equal(sawSynthesisPromptWithAllEngines, true);
      assert.equal(cliCallCount, 3); // codex + agy + codex synthesizer
      assert.equal(fetchCallCount, 1); // deepseek
      assert.ok(events.some((e) => e.type === "synthesis_start"));
      assert.ok(events.some((e) => e.type === "synthesis_done"));
      assert.equal(events.at(-1)?.type, "done");

      // Second run must hit SQLite cache for all engines AND synthesis.
      const cachedEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMrFile({
        canonicalUrl: "https://gitlab.example.com/org/repo/-/merge_requests/10",
        baseSha: "11111111",
        headSha: "22222222",
        file,
        fingerprint: "fp-1",
        config,
        secrets: home,
        store,
        cliRunnerOverride: async () => {
          throw new Error("Should not invoke CLI when cached");
        },
        fetchOverride: async () => {
          throw new Error("Should not invoke fetch when cached");
        },
      })) {
        cachedEvents.push(ev);
      }

      assert.equal(
        cachedEvents.filter((e) => e.type === "engine_cached").length,
        3,
      );
      assert.equal(
        cachedEvents.filter((e) => e.type === "synthesis_cached").length,
        1,
      );

      // Deterministic hash check
      const h1 = computeSynthesisInputsHash("codex", first.engines);
      const h2 = computeSynthesisInputsHash("codex", [...first.engines].reverse());
      assert.equal(h1, h2);
    } finally {
      store.close();
    }
  });

  it("preserves individual engine results when synthesizer fails", async () => {
    const config = normalizeConfig({
      cli: {
        codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "codex",
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: false },
          { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
        ],
      },
    });

    const events: ReviewStreamEvent[] = [];
    const output = await reviewMrFile({
      canonicalUrl: "https://github.com/org/repo/pull/5",
      baseSha: "aaa1",
      headSha: "bbb2",
      file: {
        path: "index.ts",
        oldPath: "index.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-a\n+b",
      },
      fingerprint: "fp-synth-fail",
      config,
      cliRunnerOverride: async (req) => {
        if (req.cli === "codex") {
          return { exitCode: 1, stdout: "", stderr: "synthesizer crashed" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            items: [{ hunk: 1, risk: "low", reason: "agy ok", suggestion: "none" }],
          }),
          stderr: "",
        };
      },
      onEvent: (ev) => {
        events.push(ev);
      },
    });

    assert.equal(output.engines.length, 1);
    assert.equal(output.engines[0].items[0].reason, "agy ok");
    assert.equal(output.synthesis, null);
    assert.ok(events.some((e) => e.type === "synthesis_error"));
  });

  it("supports load_balance mode with round-robin offset and failover", async () => {
    const home = makeTempDir("baton-mr-lb-home-");
    setEngineApiKey("ds", "sk-ds-lb", home);
    const store = await openMrStore(home);

    try {
      const config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        },
        mr: {
          enabled: true,
          mode: "load_balance",
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
            { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", enabled: true },
          ],
        },
      });

      const events: ReviewStreamEvent[] = [];
      const res = await reviewMrFile({
        canonicalUrl: "https://gitlab.example.com/org/repo/-/merge_requests/99",
        baseSha: "111",
        headSha: "222",
        file: {
          path: "lb.ts",
          oldPath: "lb.ts",
          status: "M",
          plus: 1,
          minus: 1,
          patch: "@@ -1,1 +1,1 @@\n-old\n+new",
        },
        fingerprint: "fp-lb",
        config,
        secrets: home,
        store,
        roundRobinOffset: 0,
        cliRunnerOverride: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: "codex down",
        }),
        fetchOverride: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      items: [{ hunk: 1, risk: "none", reason: "ds ok", suggestion: "ok" }],
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        onEvent: (ev) => {
          events.push(ev);
        },
      });

      assert.equal(res.synthesis, null);
      assert.equal(res.engines.length, 2);
      assert.ok(res.engines[0].error);
      assert.equal(res.engines[1].engineId, "ds");
      assert.equal(res.engines[1].items[0].reason, "ds ok");
      assert.ok(events.some((e) => e.type === "engine_error" && e.engineId === "codex"));
      assert.ok(events.some((e) => e.type === "engine_done" && e.engineId === "ds"));
      // Persisted in SQLite for the succeeding engine
      const persisted = store.getEngineReview({
        canonicalUrl: "https://gitlab.example.com/org/repo/-/merge_requests/99",
        path: "lb.ts",
        fingerprint: "fp-lb",
        engineId: "ds",
      });
      assert.ok(persisted);
    } finally {
      store.close();
    }
  });

  it("aborts in-flight review cleanly and does not persist partial results", async () => {
    const home = makeTempDir("baton-mr-abort-home-");
    const store = await openMrStore(home);

    try {
      const config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          ],
        },
      });

      const controller = new AbortController();
      let abortedSeen = false;

      await assert.rejects(
        () =>
          reviewMrFile({
            canonicalUrl: "https://gitlab.example.com/org/repo/-/merge_requests/77",
            baseSha: "111",
            headSha: "222",
            file: {
              path: "abort.ts",
              oldPath: "abort.ts",
              status: "M",
              plus: 1,
              minus: 1,
              patch: "@@ -1,1 +1,1 @@\n-a\n+b",
            },
            fingerprint: "fp-abort",
            config,
            store,
            signal: controller.signal,
            cliRunnerOverride: (req) =>
              new Promise((_resolve, reject) => {
                req.signal?.addEventListener(
                  "abort",
                  () => {
                    abortedSeen = true;
                    reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                  },
                  { once: true },
                );
                controller.abort();
              }),
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      assert.equal(abortedSeen, true);
      assert.equal(
        store.getEngineReview({
          canonicalUrl: "https://gitlab.example.com/org/repo/-/merge_requests/77",
          path: "abort.ts",
          fingerprint: "fp-abort",
          engineId: "codex",
        }),
        null,
      );
    } finally {
      store.close();
    }
  });

  it("spawns real mock codex binary via defaultCliRunner with clean env and -o file output", async () => {
    const binDir = makeTempDir("baton-mr-real-cli-");
    const mockCodex = path.join(binDir, "codex");
    const envCaptureFile = path.join(binDir, "env.json");
    const script = [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "const outIdx = args.indexOf('-o');",
      "const outFile = outIdx >= 0 ? args[outIdx + 1] : '';",
      `fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({ gitlab: process.env.GITLAB_TOKEN ?? null, github: process.env.GITHUB_TOKEN ?? null, proxy: process.env.HTTPS_PROXY ?? null }));`,
      "const payload = JSON.stringify({ items: [{ hunk: 1, risk: 'low', reason: 'mock script', suggestion: 'none' }] });",
      "if (outFile) fs.writeFileSync(outFile, payload, 'utf8');",
      "process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');",
    ].join("\n");
    fs.writeFileSync(mockCodex, script, { mode: 0o755 });

    const config = normalizeConfig({
      proxy: { enabled: true, https_proxy: "http://127.0.0.1:7897" },
      cli: {
        codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
      },
    });

    const result = await invokeReviewEngine({
      engine: { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
      config,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      env: {
        PATH: process.env.PATH,
        BATON_CODEX_PATH: mockCodex,
        GITLAB_TOKEN: "secret-gitlab-token",
        GITHUB_TOKEN: "secret-github-token",
      },
    });

    assert.equal(result.model, "gpt-5.3-codex");
    const captured = JSON.parse(fs.readFileSync(envCaptureFile, "utf8")) as {
      gitlab: string | null;
      github: string | null;
      proxy: string | null;
    };
    assert.equal(captured.gitlab, null);
    assert.equal(captured.github, null);
    assert.equal(captured.proxy, "http://127.0.0.1:7897");
  });

  it("merges multi-batch oversized hunk results and redacts API secrets in HTTP errors", async () => {
    const longLines = Array.from({ length: 180 }, (_, idx) => `+const k_${idx} = "${"z".repeat(500)}";`).join("\n");
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        engines: [
          { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", enabled: true },
        ],
      },
    });
    const secrets: MrSecretsData = {
      engineApiKeys: { ds: "sk-super-secret-value-999" },
      hostCookies: {},
      hostTokens: {},
    };

    const batchEvents: ReviewStreamEvent[] = [];
    let batchCount = 0;
    const output = await reviewMrFile({
      canonicalUrl: "https://github.com/org/repo/pull/88",
      baseSha: "111",
      headSha: "222",
      file: {
        path: "big.ts",
        oldPath: "big.ts",
        status: "M",
        plus: 180,
        minus: 1,
        patch: `@@ -1,1 +1,180 @@\n-old\n${longLines}`,
      },
      fingerprint: "fp-big",
      config,
      secrets,
      fetchOverride: async () => {
        batchCount += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        hunk: 1,
                        risk: batchCount === 1 ? "low" : "high",
                        reason: `part ${batchCount} finding`,
                        suggestion: `part ${batchCount} fix`,
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
      onEvent: (ev) => {
        if (ev.type === "engine_batch") batchEvents.push(ev);
      },
    });

    assert.ok(batchCount >= 2);
    assert.equal(batchEvents.length, batchCount);
    assert.equal(output.engines[0].items.length, 1);
    assert.equal(output.engines[0].items[0].risk, "high");
    assert.match(output.engines[0].items[0].reason, /第 1 段：part 1 finding/);
    assert.match(output.engines[0].items[0].reason, /第 2 段：part 2 finding/);

    await assert.rejects(
      () =>
        invokeReviewEngine({
          engine: { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", enabled: true },
          config,
          secrets,
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: { type: "object" },
          fetchOverride: async () =>
            new Response("Unauthorized for key sk-super-secret-value-999", { status: 401 }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.doesNotMatch(err.message, /sk-super-secret-value-999/);
        assert.match(err.message, /\*\*\*/);
        return true;
      },
    );
  });

  it("resolves gemini-api binary, invokes per gemini-api-cli spec, and handles custom local-cli & proxy fallback", async () => {
    assert.equal(LOCAL_CLI_PRESETS["gemini-api"].defaultModel, "gemini-4-hydrogen");
    assert.deepEqual(LOCAL_CLI_PRESETS["gemini-api"].suggestedModels, [
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
    ]);

    const homeDir = makeTempDir("baton-mr-local-home-");
    const localBin = path.join(homeDir, ".local", "bin");
    fs.mkdirSync(localBin, { recursive: true });
    const homeGeminiBin = path.join(localBin, "gemini-api");
    fs.writeFileSync(homeGeminiBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });

    const overrideBinDir = makeTempDir("baton-mr-local-override-");
    const overrideGeminiBin = path.join(overrideBinDir, "gemini-api");
    fs.writeFileSync(overrideGeminiBin, "#!/bin/sh\necho override\n", { mode: 0o755 });

    assert.equal(
      resolveGeminiApiBinary({ HOME: homeDir, PATH: "/usr/bin:/bin" }),
      homeGeminiBin,
    );
    assert.equal(
      resolveGeminiApiBinary({
        HOME: homeDir,
        PATH: "/usr/bin:/bin",
        BATON_GEMINI_API_PATH: overrideGeminiBin,
      }),
      overrideGeminiBin,
    );
    assert.equal(resolveLocalCliCommand("~/../" + path.basename(overrideBinDir) + "/gemini-api", { HOME: overrideBinDir }), overrideGeminiBin);

    // Built-in engines remain strictly codex and agy
    const resolvedEngines = resolveAvailableEngines(
      normalizeConfig({
        cli: {},
        mr: {
          enabled: true,
          engines: [
            { id: "gem-cli", name: "Gemini API CLI", kind: "local-cli", cliPreset: "gemini-api", enabled: true },
            { id: "bad-custom", name: "Broken Custom", kind: "local-cli", cliPreset: "custom", enabled: true },
          ],
        },
      }),
    );
    const builtinIds = resolvedEngines.filter((e) => e.kind === "builtin-cli").map((e) => e.id).sort();
    assert.deepEqual(builtinIds, ["agy", "codex"]);
    assert.equal(resolvedEngines.find((e) => e.id === "gem-cli")?.available, true);
    assert.equal(resolvedEngines.find((e) => e.id === "gem-cli")?.model, "gemini-4-hydrogen");
    assert.equal(resolvedEngines.find((e) => e.id === "bad-custom")?.available, false);

    // macOS scutil --proxy parsing & local-cli proxy precedence
    clearMacOsSystemProxyCache();
    const scutilParsed = parseScutilProxyOutput([
      "<dictionary> {",
      "  ExceptionsList : <array> {",
      "    0 : 127.0.0.1",
      "    1 : localhost",
      "    2 : <local>",
      "  }",
      "  HTTPEnable : 1",
      "  HTTPPort : 7897",
      "  HTTPProxy : 127.0.0.1",
      "  HTTPSEnable : 1",
      "  HTTPSPort : 7897",
      "  HTTPSProxy : 127.0.0.1",
      "  SOCKSEnable : 1",
      "  SOCKSPort : 7898",
      "  SOCKSProxy : 127.0.0.1",
      "}",
    ].join("\n"));
    assert.deepEqual(scutilParsed, {
      http_proxy: "http://127.0.0.1:7897",
      https_proxy: "http://127.0.0.1:7897",
      all_proxy: "socks5://127.0.0.1:7898",
      no_proxy: "127.0.0.1,localhost",
    });

    const macFallbackEnv = buildLocalCliEnv(
      { id: "gem-cli", name: "Gemini", kind: "local-cli", cliPreset: "gemini-api", enabled: true },
      normalizeConfig({ cli: {} }),
      { PATH: "/usr/bin", GITLAB_TOKEN: "glpat-secret" },
      { macOsProxyResolver: () => scutilParsed },
    );
    assert.equal(macFallbackEnv.GITLAB_TOKEN, undefined);
    assert.equal(macFallbackEnv.HTTPS_PROXY, "http://127.0.0.1:7897");
    assert.equal(macFallbackEnv.ALL_PROXY, "socks5://127.0.0.1:7898");

    const directEnv = buildLocalCliEnv(
      { id: "gem-cli", name: "Gemini", kind: "local-cli", cliPreset: "gemini-api", enabled: true, useProxy: false },
      normalizeConfig({ proxy: { enabled: true, https_proxy: "http://127.0.0.1:9999" }, cli: {} }),
      { PATH: "/usr/bin", HTTPS_PROXY: "http://127.0.0.1:8888", GITLAB_TOKEN: "glpat-secret" },
      { macOsProxyResolver: () => scutilParsed },
    );
    assert.equal(directEnv.HTTPS_PROXY, undefined);
    assert.equal(directEnv.GITLAB_TOKEN, undefined);

    // Invoke gemini-api preset with schema stripping and .steps[].model_output extraction
    const configWithProxy = normalizeConfig({
      proxy: { enabled: true, https_proxy: "http://127.0.0.1:7897" },
      cli: {},
    });
    const geminiCalls: CliRunRequest[] = [];
    const geminiResult = await invokeReviewEngine({
      engine: {
        id: "gem-cli",
        name: "Gemini API CLI",
        kind: "local-cli",
        cliPreset: "gemini-api",
        command: "gemini-api",
        model: "gemini-4-neon",
        enabled: true,
        useProxy: true,
      },
      config: configWithProxy,
      systemPrompt: "SYS_PROMPT",
      userPrompt: "USER_DIFF",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          items: {
            type: "array",
            items: { type: "object", additionalProperties: false, properties: { hunk: { type: "integer" } } },
          },
        },
      },
      env: {
        HOME: homeDir,
        PATH: "/usr/bin:/bin",
        GITHUB_TOKEN: "ghp-leak",
      },
      cliRunnerOverride: async (req) => {
        geminiCalls.push(req);
        assert.equal(req.command, homeGeminiBin);
        assert.equal(req.stdin, "USER_DIFF");
        assert.equal(req.env.GITHUB_TOKEN, undefined);
        assert.equal(req.env.HTTPS_PROXY, "http://127.0.0.1:7897");
        assert.equal(req.args[0], "generate");
        assert.ok(req.args.includes("--stdin"));
        assert.ok(req.args.includes("--stream=false"));
        assert.ok(req.args.includes("-o"));
        assert.ok(req.args.includes("--no-interactive"));
        assert.equal(req.args[req.args.indexOf("--model") + 1], "gemini-4-neon");
        assert.equal(req.args[req.args.indexOf("--system") + 1], "SYS_PROMPT");
        const bodyRaw = req.args[req.args.indexOf("--body") + 1];
        const body = JSON.parse(bodyRaw) as Record<string, unknown>;
        assert.equal(body.store, false);
        assert.equal(JSON.stringify(body).includes("additionalProperties"), false);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "v1_123",
            status: "completed",
            steps: [
              { type: "thought", content: [{ type: "text", text: "thinking..." }] },
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      items: [{ hunk: 1, risk: "medium", reason: "cli issue", suggestion: "fix" }],
                    }),
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      },
    });
    assert.equal(geminiCalls.length, 1);
    assert.equal(geminiResult.model, "gemini-4-neon");
    assert.deepEqual((geminiResult.parsed as { items: unknown[] }).items.length, 1);

    // Failed/incomplete status in gemini-api JSON must throw clearly
    await assert.rejects(
      () =>
        invokeReviewEngine({
          engine: {
            id: "gem-cli",
            name: "Gemini API CLI",
            kind: "local-cli",
            cliPreset: "gemini-api",
            enabled: true,
          },
          config: configWithProxy,
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: { type: "object" },
          env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
          cliRunnerOverride: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({ id: "v1_err", status: "incomplete", steps: [] }),
            stderr: "",
          }),
        }),
      /incomplete/,
    );

    // Custom local-cli with {{model}} placeholder + envelope parsing + synthesis compatibility
    const customResult = await invokeReviewEngine({
      engine: {
        id: "my-skill",
        name: "My Skill",
        kind: "local-cli",
        cliPreset: "custom",
        command: "my-skill",
        args: ["--model", "{{model}}", "--format", "json"],
        model: "skill-v2",
        enabled: true,
        useProxy: false,
      },
      config: configWithProxy,
      systemPrompt: "SYS",
      userPrompt: "USR",
      jsonSchema: { type: "object" },
      env: { PATH: "/usr/bin", GITLAB_TOKEN: "glpat-secret", HTTPS_PROXY: "http://127.0.0.1:9999" },
      cliRunnerOverride: async (req) => {
        assert.deepEqual(req.args, ["--model", "skill-v2", "--format", "json"]);
        assert.equal(req.stdin, "SYS\n\n---\n\nUSR");
        assert.equal(req.env.GITLAB_TOKEN, undefined);
        assert.equal(req.env.HTTPS_PROXY, undefined);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            response: "```json\n{\"items\":[{\"hunk\":1,\"risk\":\"low\",\"reason\":\"skill note\",\"suggestion\":\"check\"}]}\n```",
          }),
          stderr: "",
        };
      },
    });
    assert.equal(customResult.model, "skill-v2");
    assert.equal((customResult.parsed as { items: Array<{ reason: string }> }).items[0].reason, "skill note");

    // End-to-end review + synthesis via local-cli engine
    const synthConfig = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: true,
        synthesizer_engine_id: "gem-cli",
        engines: [
          {
            id: "gem-cli",
            name: "Gemini API CLI",
            kind: "local-cli",
            cliPreset: "gemini-api",
            enabled: true,
          },
        ],
      },
    });
    let synthStageSeen = false;
    const fileReview = await reviewMrFile({
      canonicalUrl: "https://github.com/org/repo/pull/99",
      baseSha: "aaa",
      headSha: "bbb",
      file: {
        path: "src/demo.ts",
        oldPath: "src/demo.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      },
      fingerprint: "fp-local-cli",
      config: synthConfig,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      cliRunnerOverride: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          id: "v1_ok",
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    items: [{ hunk: 1, risk: "none", reason: "safe change", suggestion: "none" }],
                  }),
                },
              ],
            },
          ],
        }),
        stderr: "",
      }),
      onEvent: (ev) => {
        if (ev.type === "synthesis_done") synthStageSeen = true;
      },
    });
    assert.equal(fileReview.engines[0].engineKind, "local-cli");
    assert.equal(synthStageSeen, true);
    assert.equal(fileReview.synthesis?.synthesizerEngineId, "gem-cli");
  });
});

describe("MR review cancel, checkpoint persistence, and resumable review", () => {
  it("persists mr_review_progress in SQLite, checks headSha match, and clears cleanly", async () => {
    const home = makeTempDir("baton-mr-progress-home-");
    const store = await openMrStore(home);
    const mrKey = "https://github.com/octocat/hello/pull/42";
    try {
      assert.equal(getMrReviewProgress(store, mrKey, "sha-1"), null);

      upsertMrReviewProgress(store, mrKey, {
        status: "cancelled",
        headSha: "sha-1",
        totalFiles: 3,
        reviewedPaths: ["src/a.ts", "src/a.ts"],
        remainingCount: 2,
        updatedAt: "2026-12-18T00:00:00.000Z",
      });

      const loadedSameSha = getMrReviewProgress(store, mrKey, "sha-1");
      assert.ok(loadedSameSha);
      assert.equal(loadedSameSha.status, "cancelled");
      assert.equal(loadedSameSha.totalFiles, 3);
      assert.deepEqual(loadedSameSha.reviewedPaths, ["src/a.ts"]);
      assert.equal(loadedSameSha.remainingCount, 2);

      // Mismatched headSha must return null
      assert.equal(getMrReviewProgress(store, mrKey, "sha-2"), null);
      // Without headSha filter returns the stored row
      assert.ok(getMrReviewProgress(store, mrKey));

      clearMrReviewProgress(store, mrKey);
      assert.equal(getMrReviewProgress(store, mrKey), null);
    } finally {
      store.close();
    }
  });

  it("terminates real CLI child process with SIGTERM on AbortSignal and stops L1 triage batches", async () => {
    const ac = new AbortController();
    const startMs = Date.now();
    const runnerPromise = defaultCliRunner({
      cli: "sleep-cli",
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000);"],
      stdin: "",
      env: process.env,
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(new Error("user cancelled")), 40);
    await assert.rejects(
      () => runnerPromise,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(Date.now() - startMs < 4000, "aborted CLI child should exit quickly");

    // Verify runFunnelL1Triage stops launching subsequent batches when aborted
    const l1Items = Array.from({ length: 16 }, (_, idx) => ({
      file: {
        path: `src/f${idx}.ts`,
        oldPath: `src/f${idx}.ts`,
        status: "M" as const,
        plus: 1,
        minus: 0,
        patch: `@@ -1,1 +1,2 @@\n const a = ${idx};\n+const b = ${idx};`,
      },
      fingerprint: `fp-${idx}`,
    }));
    const l1Config = normalizeConfig({
      cli: {},
      providers: {
        ds: {
          name: "DeepSeek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          triage_models: ["deepseek-chat"],
          mr_enabled: true,
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
      mr: {
        enabled: true,
        funnel: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "ds",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
      },
    });
    const l1Ac = new AbortController();
    let l1Calls = 0;
    await assert.rejects(
      () =>
        runFunnelL1Triage({
          canonicalUrl: "https://github.com/octocat/hello/pull/50",
          items: l1Items,
          funnelConfig: l1Config.mr!.funnel!,
          config: l1Config,
          secrets: { engineApiKeys: { "provider:ds": "sk-test" }, hostCookies: {}, hostTokens: {} },
          signal: l1Ac.signal,
          fetchOverride: async (_url, init) => {
            l1Calls += 1;
            const payload = JSON.parse(String(init?.body ?? "{}")) as {
              messages?: Array<{ content?: string }>;
            };
            const userMsg = JSON.parse(payload.messages?.[1]?.content ?? "{}") as {
              files: Array<{ path: string }>;
            };
            l1Ac.abort(new Error("cancel after batch 1"));
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        files: userMsg.files.map((f) => ({
                          path: f.path,
                          category: "real_code",
                          priority: "medium",
                          reason: "ok",
                        })),
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(l1Calls, 1, "must not launch batch 2 after signal abort");
  });

  it("emits cancelled checkpoint on abort, skips reviewedPaths on resume:true, and resets on resume:false", async () => {
    const home = makeTempDir("baton-mr-resume-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/88";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const a2 = 2;",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const b = 1;\n+export const b2 = 2;",
      },
      {
        path: "src/c.ts",
        oldPath: "src/c.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const c2 = 2;",
      },
    ];
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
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
    });
    const secrets: MrSecretsData = {
      engineApiKeys: { ds: "sk-test-resume" },
      hostCookies: {},
      hostTokens: {},
    };

    try {
      // 1) Start review, emit finding + file_reviewed for src/a.ts, then hang and abort
      const ac1 = new AbortController();
      const events1: ReviewStreamEvent[] = [];
      await assert.rejects(
        async () => {
          for await (const ev of streamReviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-sha",
            headSha: "head-sha-1",
            files,
            config,
            secrets,
            store,
            signal: ac1.signal,
            fetchOverride: async (_url, init) => {
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  const enc = new TextEncoder();
                  const lines = [
                    JSON.stringify({
                      type: "finding",
                      path: "src/a.ts",
                      hunk: 1,
                      risk: "medium",
                      reason: "a.ts preserved finding",
                      suggestion: "fix a.ts",
                    }),
                    JSON.stringify({
                      type: "file_reviewed",
                      path: "src/a.ts",
                      risk: "medium",
                      summary: "a.ts reviewed",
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
            },
            onEvent: (ev) => {
              events1.push(ev);
              if (ev.type === "engine_file_done" && ev.path === "src/a.ts") {
                ac1.abort(new Error("User cancelled"));
              }
            },
          })) {
            // consumed via onEvent + iterator
          }
        },
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      const cancelEv = events1.find((e) => e.type === "cancelled");
      assert.ok(cancelEv && cancelEv.type === "cancelled");
      assert.equal(cancelEv.reviewedCount, 1);
      assert.equal(cancelEv.totalFiles, 3);
      assert.equal(cancelEv.remainingCount, 2);
      assert.deepEqual(cancelEv.progress?.reviewedPaths, ["src/a.ts"]);

      const storedAfterCancel = store.getMrReviewProgress(mrUrl, "head-sha-1");
      assert.ok(storedAfterCancel);
      assert.equal(storedAfterCancel.status, "cancelled");
      assert.deepEqual(storedAfterCancel.reviewedPaths, ["src/a.ts"]);
      assert.equal(storedAfterCancel.remainingCount, 2);

      // 2) Resume review: must skip src/a.ts and review only src/b.ts and src/c.ts
      const promptFilePathsOnResume: string[] = [];
      const resumeResult = await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha",
        headSha: "head-sha-1",
        files,
        resume: true,
        config,
        secrets,
        store,
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
            files: Array<{ path: string }>;
          };
          for (const f of promptObj.files) {
            promptFilePathsOnResume.push(f.path);
          }
          const ndjson = promptObj.files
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
        },
      });

      assert.deepEqual(promptFilePathsOnResume.sort(), ["src/b.ts", "src/c.ts"]);
      assert.equal(resumeResult.engines.ds.length, 3);
      const fpA = computeFileFingerprint(mrUrl, files[0]);
      const preservedA = store.getEngineReview({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        engineId: "ds",
      });
      assert.ok(preservedA);
      assert.equal(preservedA.items[0].reason, "a.ts preserved finding");

      const completedProgress = store.getMrReviewProgress(mrUrl, "head-sha-1");
      assert.ok(completedProgress);
      assert.equal(completedProgress.status, "completed");
      assert.equal(completedProgress.remainingCount, 0);
      assert.deepEqual([...completedProgress.reviewedPaths].sort(), [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
      ]);

      // 3) Engine error after partial progress marks status: 'error' with remainingCount > 0
      await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha",
        headSha: "head-sha-2",
        files,
        forceRefresh: true,
        config,
        secrets,
        store,
        fetchOverride: async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    choices: [
                      {
                        delta: {
                          content: `${JSON.stringify({
                            type: "file_reviewed",
                            path: "src/a.ts",
                            risk: "none",
                            summary: "ok",
                          })}\n`,
                        },
                      },
                    ],
                  })}\n\n`,
                ),
              );
              setTimeout(() => controller.error(new Error("stream boom")), 10);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      const errProgress = store.getMrReviewProgress(mrUrl, "head-sha-2");
      assert.ok(errProgress);
      assert.equal(errProgress.status, "error");
      assert.deepEqual(errProgress.reviewedPaths, ["src/a.ts"]);
      assert.equal(errProgress.remainingCount, 2);

      // Unhandled exception after partial progress also marks status: 'error'
      await assert.rejects(
        () =>
          reviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-sha",
            headSha: "head-sha-3",
            files,
            forceRefresh: true,
            config,
            secrets,
            store,
            fetchOverride: async () =>
              new Response(
                JSON.stringify({
                  choices: [
                    {
                      message: {
                        content: `${JSON.stringify({
                          type: "file_reviewed",
                          path: "src/a.ts",
                          risk: "none",
                          summary: "ok",
                        })}\n`,
                      },
                    },
                  ],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            onEvent: (ev) => {
              if (ev.type === "engine_file_done" && ev.path === "src/b.ts") {
                throw new Error("fatal handler failure");
              }
            },
          }),
        /fatal handler failure/,
      );
      const fatalProgress = store.getMrReviewProgress(mrUrl, "head-sha-3");
      assert.ok(fatalProgress);
      assert.equal(fatalProgress.status, "error");
      assert.ok(fatalProgress.reviewedPaths.includes("src/a.ts"));

      // Non-resume full run clears prior progress
      let fullPaths: string[] = [];
      await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha",
        headSha: "head-sha-1",
        files,
        resume: false,
        forceRefresh: true,
        config,
        secrets,
        store,
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
            files: Array<{ path: string }>;
          };
          fullPaths = promptObj.files.map((f) => f.path);
          const ndjson = promptObj.files
            .map((f) =>
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "none",
                summary: "fresh",
              }),
            )
            .join("\n") + "\n";
          return new Response(
            JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      assert.deepEqual(fullPaths.sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
    } finally {
      store.close();
    }
  });
});

describe("MR L1 real-time progress and synthesis_start totalFiles", () => {
  it("emits initial and per-batch l1_progress with cumulative filtered counts and batch triages", async () => {
    const home = makeTempDir("baton-mr-l1-progress-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/201";

    const l0DocFile: MrFileDiff = {
      path: "README.md",
      oldPath: "README.md",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n # Title\n+doc update",
    };
    const cachedSkipFile: MrFileDiff = {
      path: "src/cached-noise.ts",
      oldPath: "src/cached-noise.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const V = '1';\n+export const V = '2';",
    };
    const cachedCodeFile: MrFileDiff = {
      path: "src/cached-code.ts",
      oldPath: "src/cached-code.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-return a;\n+return a + 1;",
    };
    // 16 dirty files => split into 2 L1 batches (15 + 1)
    const dirtyFiles: MrFileDiff[] = Array.from({ length: 16 }, (_, idx) => ({
      path: `src/mod_${String(idx).padStart(2, "0")}.ts`,
      oldPath: `src/mod_${String(idx).padStart(2, "0")}.ts`,
      status: "M" as const,
      plus: 1,
      minus: 0,
      patch: `@@ -1,1 +1,2 @@\n export const v${idx} = ${idx};\n+export const w${idx} = ${idx + 1};`,
    }));
    const files: MrFileDiff[] = [l0DocFile, cachedSkipFile, cachedCodeFile, ...dirtyFiles];

    try {
      const cachedEntries: FileTriageEntry[] = [
        {
          canonicalUrl: mrUrl,
          path: cachedSkipFile.path,
          fingerprint: computeFileFingerprint(mrUrl, cachedSkipFile),
          layer: "l1",
          category: "generated_or_noise",
          priority: "skip",
          skipDeepCr: true,
          reason: "cached noise",
          providerId: "ds",
          model: "deepseek-chat",
          updatedAt: Date.now(),
        },
        {
          canonicalUrl: mrUrl,
          path: cachedCodeFile.path,
          fingerprint: computeFileFingerprint(mrUrl, cachedCodeFile),
          layer: "l1",
          category: "real_code",
          priority: "high",
          skipDeepCr: false,
          reason: "cached real code",
          providerId: "ds",
          model: "deepseek-chat",
          updatedAt: Date.now(),
        },
      ];
      store.saveFileTriages(mrUrl, cachedEntries);

      const config = normalizeConfig({
        cli: {},
        providers: {
          ds: {
            name: "DeepSeek",
            protocol: "openai-compatible",
            base_url: "https://api.deepseek.com/v1",
            triage_models: ["deepseek-chat"],
            review_models: ["deepseek-reasoner"],
            mr_enabled: true,
            disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
            allowed_hosts: ["github.com"],
          },
        },
        mr: {
          enabled: true,
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "ds",
            l1_model: "deepseek-chat",
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
          engines: [
            {
              id: "provider:ds",
              name: "DeepSeek",
              kind: "api-key",
              preset: "deepseek",
              model: "deepseek-reasoner",
              enabled: true,
            },
          ],
        },
      });
      const secrets: MrSecretsData = {
        engineApiKeys: { "provider:ds": "sk-test-l1-prog" },
        hostCookies: {},
        hostTokens: {},
      };

      const events: ReviewStreamEvent[] = [];
      let l1BatchCall = 0;
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-1",
        headSha: "head-1",
        files,
        config,
        secrets,
        store,
        engineIds: ["provider:ds"],
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            model?: string;
            messages?: Array<{ content?: string }>;
          };
          if (body.model === "deepseek-chat") {
            l1BatchCall += 1;
            const payload = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
              files: Array<{ path: string }>;
            };
            // Filter 2 files in batch 1 and 1 file in batch 2
            const classified = payload.files.map((f, idx) => {
              const shouldSkip =
                (l1BatchCall === 1 && idx < 2) || (l1BatchCall === 2 && idx === 0);
              return {
                path: f.path,
                category: shouldSkip ? "doc_only" : "real_code",
                priority: shouldSkip ? "skip" : "medium",
                reason: shouldSkip ? `filtered in batch ${l1BatchCall}` : "real logic",
              };
            });
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ files: classified }) } }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          const l2Payload = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
            files: Array<{ path: string }>;
          };
          const ndjson = l2Payload.files
            .map((f) =>
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "none",
                summary: "ok",
              }),
            )
            .join("\n") + "\n";
          return new Response(
            JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      })) {
        events.push(ev);
      }

      assert.equal(l1BatchCall, 2);
      const l1ProgressEvents = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> =>
          e.type === "funnel_stage" && e.stage === "l1_progress",
      );
      assert.equal(l1ProgressEvents.length, 3);

      // Initial progress right after L1 cache check (before batch 1)
      assert.equal(l1ProgressEvents[0].l1Done, 0);
      assert.equal(l1ProgressEvents[0].l1Total, 16);
      assert.equal(l1ProgressEvents[0].l1BatchIndex, 0);
      assert.equal(l1ProgressEvents[0].l1TotalBatches, 2);
      assert.equal(l1ProgressEvents[0].l1Filtered, 1);
      assert.equal(l1ProgressEvents[0].deepCrFiles, 17);
      assert.equal(l1ProgressEvents[0].l1CachedCount, 2);
      assert.equal(l1ProgressEvents[0].l1AnalyzedCount, 0);
      assert.deepEqual(
        l1ProgressEvents[0].triages?.map((t) => t.path).sort(),
        ["src/cached-code.ts", "src/cached-noise.ts"],
      );

      // After batch 1 (15 dirty files, 2 filtered -> cumulative 1 + 2 = 3)
      assert.equal(l1ProgressEvents[1].l1Done, 15);
      assert.equal(l1ProgressEvents[1].l1Total, 16);
      assert.equal(l1ProgressEvents[1].l1BatchIndex, 1);
      assert.equal(l1ProgressEvents[1].l1TotalBatches, 2);
      assert.equal(l1ProgressEvents[1].l1Filtered, 3);
      assert.equal(l1ProgressEvents[1].deepCrFiles, 15);
      assert.equal(l1ProgressEvents[1].l1AnalyzedCount, 15);
      assert.equal(l1ProgressEvents[1].triages?.length, 15);

      // After batch 2 (1 dirty file, 1 filtered -> cumulative 3 + 1 = 4)
      assert.equal(l1ProgressEvents[2].l1Done, 16);
      assert.equal(l1ProgressEvents[2].l1Total, 16);
      assert.equal(l1ProgressEvents[2].l1BatchIndex, 2);
      assert.equal(l1ProgressEvents[2].l1TotalBatches, 2);
      assert.equal(l1ProgressEvents[2].l1Filtered, 4);
      assert.equal(l1ProgressEvents[2].deepCrFiles, 14);
      assert.equal(l1ProgressEvents[2].l1AnalyzedCount, 16);
      assert.equal(l1ProgressEvents[2].triages?.length, 1);

      const l1DoneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> =>
          e.type === "funnel_stage" && e.stage === "l1_done",
      );
      assert.equal(l1DoneEv?.l1Filtered, 4);
      assert.equal(l1DoneEv?.deepCrFiles, 14);
    } finally {
      store.close();
    }
  });

  it("includes dirtySynthFiles.length on synthesis_start and totalFiles on engine_start/engine_progress", async () => {
    const home = makeTempDir("baton-mr-synth-total-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/202";
    const files: MrFileDiff[] = [
      {
        path: "src/clean.ts",
        oldPath: "src/clean.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const ok = 1;\n+export const ok2 = 2;",
      },
      {
        path: "src/risky1.ts",
        oldPath: "src/risky1.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const r1 = 1;\n+export const r1b = 2;",
      },
      {
        path: "src/risky2.ts",
        oldPath: "src/risky2.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const r2 = 1;\n+export const r2b = 2;",
      },
    ];

    const config = normalizeConfig({
      cli: {
        codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "codex",
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
          filter_categories: [],
        },
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
        ],
      },
    });

    try {
      const events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-s",
        headSha: "head-s",
        files,
        config,
        store,
        cliRunnerOverride: async (req) => {
          const promptText = req.stdin ?? "";
          if (promptText.includes("engineFindings")) {
            const payload = JSON.parse(promptText) as { files: Array<{ path: string }> };
            const lines = payload.files
              .map((f) =>
                JSON.stringify({
                  type: "file_reviewed",
                  path: f.path,
                  risk: "medium",
                  summary: `synthesized ${f.path}`,
                }),
              )
              .join("\n") + "\n";
            if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
            return { exitCode: 0, stdout: lines, stderr: "" };
          }

          const lines = [
            JSON.stringify({
              type: "file_reviewed",
              path: "src/clean.ts",
              risk: "none",
              summary: "clean",
            }),
            JSON.stringify({
              type: "finding",
              path: "src/risky1.ts",
              hunk: 1,
              risk: "medium",
              reason: `${req.cli} risky1`,
              suggestion: "fix risky1",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/risky1.ts",
              risk: "medium",
              summary: "risky1",
            }),
            JSON.stringify({
              type: "finding",
              path: "src/risky2.ts",
              hunk: 1,
              risk: "low",
              reason: `${req.cli} risky2`,
              suggestion: "fix risky2",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/risky2.ts",
              risk: "low",
              summary: "risky2",
            }),
          ].join("\n") + "\n";
          if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
          return { exitCode: 0, stdout: lines, stderr: "" };
        },
      })) {
        events.push(ev);
      }

      const engineStarts = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "engine_start" }> =>
          e.type === "engine_start",
      );
      assert.equal(engineStarts.length, 2);
      for (const ev of engineStarts) {
        assert.equal(ev.totalFiles, 3);
      }

      const engineProgresses = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "engine_progress" }> =>
          e.type === "engine_progress",
      );
      assert.equal(engineProgresses.length, 2);
      for (const ev of engineProgresses) {
        assert.equal(ev.totalFiles, 3);
        assert.equal(ev.clusterIndex, 1);
        assert.equal(ev.totalClusters, 1);
      }

      const synthStart = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_start" }> =>
          e.type === "synthesis_start",
      );
      assert.ok(synthStart);
      // src/clean.ts has all risk === "none", so only 2 dirty files enter LLM synthesis
      assert.equal(synthStart.totalFiles, 2);
      assert.equal(synthStart.cachedFiles, 0);
      assert.equal(synthStart.cleanFiles, 1);
    } finally {
      store.close();
    }
  });

  it("synthesizes single-engine risky files when another engine fails and reports cachedFiles/cleanFiles on synthesis_start", async () => {
    const home = makeTempDir("baton-mr-single-engine-synth-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/203";
    const cleanFile: MrFileDiff = {
      path: "src/clean.ts",
      oldPath: "src/clean.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const ok = 1;\n+export const ok2 = 2;",
    };
    const cachedRiskyFile: MrFileDiff = {
      path: "src/cached-risky.ts",
      oldPath: "src/cached-risky.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const c2 = 2;",
    };
    const singleRiskyFile: MrFileDiff = {
      path: "src/single-risky.ts",
      oldPath: "src/single-risky.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const s = 1;\n+export const s2 = 2;",
    };

    const config = normalizeConfig({
      cli: {
        codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "codex",
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
          filter_categories: [],
        },
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
        ],
      },
    });

    try {
      // Pre-populate engine + synthesis cache for cachedRiskyFile (with agy failing).
      await reviewMrFile({
        canonicalUrl: mrUrl,
        baseSha: "base-s1",
        headSha: "head-s1",
        file: cachedRiskyFile,
        fingerprint: computeFileFingerprint(mrUrl, cachedRiskyFile),
        config,
        store,
        cliRunnerOverride: async (req) => {
          if (req.cli === "agy") {
            return { exitCode: 1, stdout: "", stderr: "agy failed" };
          }
          const promptText = req.stdin ?? "";
          if (promptText.includes("ENGINE FINDINGS")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                items: [
                  {
                    hunk: 1,
                    risk: "medium",
                    reason: "verified cached finding",
                    suggestion: "fix cached",
                  },
                ],
              }),
              stderr: "",
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              items: [
                {
                  hunk: 1,
                  risk: "medium",
                  reason: "codex cached risky",
                  suggestion: "fix cached",
                },
              ],
            }),
            stderr: "",
          };
        },
      });

      const synthPromptPaths: string[][] = [];
      const events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-s1",
        headSha: "head-s1",
        files: [cleanFile, cachedRiskyFile, singleRiskyFile],
        config,
        store,
        cliRunnerOverride: async (req) => {
          if (req.cli === "agy") {
            return { exitCode: 1, stdout: "", stderr: "agy unavailable" };
          }
          const promptText = req.stdin ?? "";
          if (promptText.includes("engineFindings")) {
            const jsonStart = promptText.indexOf('{"canonicalUrl"');
            assert.ok(jsonStart >= 0);
            const payload = JSON.parse(promptText.slice(jsonStart)) as {
              files: Array<{ path: string }>;
            };
            synthPromptPaths.push(payload.files.map((f) => f.path));
            const lines = payload.files
              .flatMap((f) => [
                JSON.stringify({
                  type: "finding",
                  path: f.path,
                  hunk: 1,
                  risk: "high",
                  reason: `verified ${f.path}`,
                  suggestion: `patch ${f.path}`,
                }),
                JSON.stringify({
                  type: "file_reviewed",
                  path: f.path,
                  risk: "high",
                  summary: `synthesized ${f.path}`,
                }),
              ])
              .join("\n") + "\n";
            if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
            return { exitCode: 0, stdout: lines, stderr: "" };
          }

          const lines = [
            JSON.stringify({
              type: "file_reviewed",
              path: "src/clean.ts",
              risk: "none",
              summary: "clean",
            }),
            JSON.stringify({
              type: "finding",
              path: "src/single-risky.ts",
              hunk: 1,
              risk: "high",
              reason: "single engine risky",
              suggestion: "fix single risky",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/single-risky.ts",
              risk: "high",
              summary: "risky",
            }),
          ].join("\n") + "\n";
          if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
          return { exitCode: 0, stdout: lines, stderr: "" };
        },
      })) {
        events.push(ev);
      }

      // Only single-risky.ts (succeeded.length === 1, risk !== "none") should enter LLM synthesis
      assert.deepEqual(synthPromptPaths, [["src/single-risky.ts"]]);

      const synthStart = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_start" }> =>
          e.type === "synthesis_start",
      );
      assert.ok(synthStart);
      assert.equal(synthStart.totalFiles, 1);
      assert.equal(synthStart.cachedFiles, 1);
      assert.equal(synthStart.cleanFiles, 1);

      const cachedEvents = events.filter((e) => e.type === "synthesis_cached");
      assert.equal(cachedEvents.length, 1);

      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv);
      assert.equal(doneEv.syntheses?.length, 3);
      const cleanSynth = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_file_done" }> =>
          e.type === "synthesis_file_done" && e.path === "src/clean.ts",
      );
      assert.ok(cleanSynth);
      assert.deepEqual(cleanSynth.result.items, []);

      const singleRiskySynth = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_file_done" }> =>
          e.type === "synthesis_file_done" && e.path === "src/single-risky.ts",
      );
      assert.ok(singleRiskySynth);
      assert.equal(singleRiskySynth.result.items[0]?.risk, "high");
      assert.equal(singleRiskySynth.result.items[0]?.reason, "verified src/single-risky.ts");
    } finally {
      store.close();
    }
  });
});

describe("MR custom review prompt resolution and injection", () => {
  it("resolves default prompt when undefined, trims custom text, and disables on empty/whitespace", () => {
    assert.ok(DEFAULT_MR_CUSTOM_PROMPT.includes("1. 聚焦真实风险，控制审阅噪声"));
    assert.ok(DEFAULT_MR_CUSTOM_PROMPT.includes("4. 结论简洁，修复可执行"));
    assert.equal(resolveMrCustomPrompt(undefined), DEFAULT_MR_CUSTOM_PROMPT);
    assert.equal(resolveMrCustomPrompt(""), "");
    assert.equal(resolveMrCustomPrompt("   \n\t "), "");
    assert.equal(resolveMrCustomPrompt("  Check SQL injection  "), "Check SQL injection");

    const base = "BASE SYSTEM PROMPT";
    assert.equal(appendCustomReviewPrompt(base, ""), base);
    assert.equal(appendCustomReviewPrompt(base, "   "), base);

    const withDefault = appendCustomReviewPrompt(base, undefined);
    assert.ok(withDefault.startsWith(base));
    assert.ok(withDefault.includes("## Additional User Review Guidelines"));
    assert.ok(withDefault.includes("JSON/NDJSON"));
    assert.ok(withDefault.includes(DEFAULT_MR_CUSTOM_PROMPT));

    const withCustom = appendCustomReviewPrompt(base, "  Verify auth boundaries  ");
    assert.ok(withCustom.includes("## Additional User Review Guidelines"));
    assert.ok(withCustom.includes("Verify auth boundaries"));
    assert.equal(withCustom.includes(DEFAULT_MR_CUSTOM_PROMPT), false);
  });

  it("injects custom_prompt into single-file review and synthesis runners", async () => {
    const file: MrFileDiff = {
      path: "src/auth.ts",
      oldPath: "src/auth.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: [
        "diff --git a/src/auth.ts b/src/auth.ts",
        "--- a/src/auth.ts",
        "+++ b/src/auth.ts",
        "@@ -1,2 +1,2 @@",
        "-export const ok = false;",
        "+export const ok = true;",
      ].join("\n"),
    };

    const runCase = async (customPrompt: string | undefined) => {
      const capturedPrompts: string[] = [];
      const config: Config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          ...(customPrompt !== undefined ? { custom_prompt: customPrompt } : {}),
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          ],
        },
      });

      await reviewMrFile({
        canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/901",
        baseSha: "base-cp-1",
        headSha: "head-cp-1",
        file,
        config,
        cliRunnerOverride: async (req: CliRunRequest) => {
          capturedPrompts.push(req.stdin ?? "");
          const payload = JSON.stringify({
            items: [
              {
                hunk: 1,
                risk: "medium",
                reason: "issue found",
                suggestion: "fix it",
              },
            ],
          });
          if (req.outputFile) fs.writeFileSync(req.outputFile, payload, "utf8");
          return { exitCode: 0, stdout: payload, stderr: "" };
        },
      });
      return capturedPrompts;
    };

    const defaultPrompts = await runCase(undefined);
    assert.equal(defaultPrompts.length, 2);
    for (const p of defaultPrompts) {
      assert.ok(p.includes("## Additional User Review Guidelines"));
      assert.ok(p.includes(DEFAULT_MR_CUSTOM_PROMPT));
    }

    const customPrompts = await runCase("Check token expiry handling");
    assert.equal(customPrompts.length, 2);
    for (const p of customPrompts) {
      assert.ok(p.includes("## Additional User Review Guidelines"));
      assert.ok(p.includes("Check token expiry handling"));
      assert.equal(p.includes(DEFAULT_MR_CUSTOM_PROMPT), false);
    }

    const disabledPrompts = await runCase("");
    assert.equal(disabledPrompts.length, 2);
    for (const p of disabledPrompts) {
      assert.equal(p.includes("## Additional User Review Guidelines"), false);
      assert.equal(p.includes(DEFAULT_MR_CUSTOM_PROMPT), false);
    }
  });

  it("injects custom_prompt into holistic cluster review and holistic synthesis runners", async () => {
    const file: MrFileDiff = {
      path: "src/service.ts",
      oldPath: "src/service.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: [
        "diff --git a/src/service.ts b/src/service.ts",
        "--- a/src/service.ts",
        "+++ b/src/service.ts",
        "@@ -1,2 +1,2 @@",
        "-export const v = 1;",
        "+export const v = 2;",
      ].join("\n"),
    };

    const runHolisticCase = async (customPrompt: string | undefined) => {
      const reviewPrompts: string[] = [];
      const synthPrompts: string[] = [];
      const config: Config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          ...(customPrompt !== undefined ? { custom_prompt: customPrompt } : {}),
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          ],
        },
      });

      for await (const _ev of streamReviewMr({
        canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/902",
        baseSha: "base-hcp-1",
        headSha: "head-hcp-1",
        files: [file],
        config,
        cliRunnerOverride: async (req: CliRunRequest) => {
          const stdin = req.stdin ?? "";
          const isSynth = stdin.includes("engineFindings");
          if (isSynth) synthPrompts.push(stdin);
          else reviewPrompts.push(stdin);

          const lines = [
            JSON.stringify({
              type: "finding",
              path: "src/service.ts",
              hunk: 1,
              risk: "high",
              reason: "risky change",
              suggestion: "fix service",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/service.ts",
              risk: "high",
              summary: "done",
            }),
          ].join("\n") + "\n";
          if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
          return { exitCode: 0, stdout: lines, stderr: "" };
        },
      })) {
        // drain stream
      }

      return { reviewPrompts, synthPrompts };
    };

    const def = await runHolisticCase(undefined);
    assert.equal(def.reviewPrompts.length, 1);
    assert.equal(def.synthPrompts.length, 1);
    assert.ok(def.reviewPrompts[0].includes("## Additional User Review Guidelines"));
    assert.ok(def.reviewPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT));
    assert.ok(def.synthPrompts[0].includes("## Additional User Review Guidelines"));
    assert.ok(def.synthPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT));

    const custom = await runHolisticCase("Ensure backward compatibility");
    assert.equal(custom.reviewPrompts.length, 1);
    assert.equal(custom.synthPrompts.length, 1);
    assert.ok(custom.reviewPrompts[0].includes("Ensure backward compatibility"));
    assert.equal(custom.reviewPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT), false);
    assert.ok(custom.synthPrompts[0].includes("Ensure backward compatibility"));
    assert.equal(custom.synthPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT), false);

    const disabled = await runHolisticCase("");
    assert.equal(disabled.reviewPrompts.length, 1);
    assert.equal(disabled.synthPrompts.length, 1);
    assert.equal(disabled.reviewPrompts[0].includes("## Additional User Review Guidelines"), false);
    assert.equal(disabled.synthPrompts[0].includes("## Additional User Review Guidelines"), false);
  });

  it("clears persisted engine reviews, syntheses, triages, progress, and comments on forceRefresh non-resume while preserving resume", async () => {
    const home = makeTempDir("baton-mr-force-reset-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/404";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const b = 1;\n+const b = 2;",
      },
    ];
    const fpA = computeFileFingerprint(mrUrl, files[0]);
    const fpB = computeFileFingerprint(mrUrl, files[1]);
    const config: Config = normalizeConfig({
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "ds",
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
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
    });
    const secrets: MrSecretsData = {
      engineApiKeys: { ds: "sk-test-force-reset" },
      hostCookies: {},
      hostTokens: {},
    };

    try {
      // Seed stale persisted artifacts from a previous review run + a user comment
      const staleEngineRes: EngineReviewResult = {
        engineId: "ds",
        engineName: "DeepSeek",
        engineKind: "api-key",
        model: "deepseek-chat",
        items: [
          {
            hunk: 1,
            risk: "high",
            reason: "stale finding",
            suggestion: "stale fix",
          },
        ],
        summary: "stale summary",
        updatedAt: Date.now(),
      };
      store.saveEngineReview({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        isLfs: false,
        result: staleEngineRes,
      });
      store.saveSynthesis({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        isLfs: false,
        result: {
          synthesizerEngineId: "ds",
          synthesizerName: "DeepSeek",
          model: "deepseek-chat",
          items: [
            {
              hunk: 1,
              risk: "high",
              reason: "stale synthesis",
              suggestion: "stale synth fix",
              sources: [{ engineId: "ds", engineName: "DeepSeek", risk: "high" }],
            },
          ],
          inputsHash: computeSynthesisInputsHash("ds", [staleEngineRes]),
          updatedAt: Date.now(),
        },
      });
      store.saveFileTriages(mrUrl, [
        {
          path: "src/a.ts",
          fingerprint: fpA,
          layer: "l1",
          category: "noise",
          priority: "low",
          skipDeepCr: true,
          reason: "stale exclusion",
        },
        {
          path: "src/b.ts",
          fingerprint: fpB,
          layer: "l1",
          category: "real_code",
          priority: "high",
          skipDeepCr: false,
          reason: "stale triage",
        },
      ]);
      store.upsertMrReviewProgress(mrUrl, {
        status: "cancelled",
        headSha: "head-sha-404",
        totalFiles: 2,
        reviewedPaths: ["src/a.ts"],
        remainingCount: 1,
        updatedAt: new Date().toISOString(),
      });
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        hunkIndex: 1,
        body: "Keep this user comment",
      });

      // 1) Resume mode must preserve already-persisted state and skip src/a.ts
      const resumedPromptPaths: string[] = [];
      await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha-404",
        headSha: "head-sha-404",
        files,
        resume: true,
        config,
        secrets,
        store,
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const content = body.messages?.[1]?.content ?? "{}";
          if (content.includes("engineFindings")) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: "" } }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          const parsedPrompt = JSON.parse(content) as {
            files?: Array<{ path: string }>;
          };
          for (const f of parsedPrompt.files ?? []) {
            resumedPromptPaths.push(f.path);
          }
          const lines = (parsedPrompt.files ?? [])
            .map((f) =>
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "none",
                summary: "resumed ok",
              }),
            )
            .join("\n") + "\n";
          return new Response(
            JSON.stringify({ choices: [{ message: { content: lines } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });

      assert.deepEqual(resumedPromptPaths, ["src/b.ts"]);
      assert.equal(store.listFileTriages(mrUrl).length, 2);
      assert.ok(
        store.getEngineReview({
          canonicalUrl: mrUrl,
          path: "src/a.ts",
          fingerprint: fpA,
          engineId: "ds",
        }),
      );
      assert.ok(
        store.getSynthesis({
          canonicalUrl: mrUrl,
          path: "src/a.ts",
          fingerprint: fpA,
        }),
      );
      assert.equal(store.listMrComments(mrUrl).length, 1);
      assert.equal(store.listMrComments(mrUrl)[0].body, "Keep this user comment");

      // 2) Full forceRefresh (!resume) must immediately clear persisted engine reviews,
      // syntheses, triages, progress, and comments before streaming starts so aborting mid-review
      // never resurrects stale state on reload.
      const abortCtrl = new AbortController();
      const forceEvents: ReviewStreamEvent[] = [];
      await assert.rejects(
        async () => {
          for await (const ev of streamReviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-sha-404",
            headSha: "head-sha-404",
            files,
            forceRefresh: true,
            resume: false,
            config,
            secrets,
            store,
            signal: abortCtrl.signal,
            fetchOverride: async () => {
              abortCtrl.abort(new Error("User cancelled mid-review"));
              throw Object.assign(new Error("aborted"), { name: "AbortError" });
            },
          })) {
            forceEvents.push(ev);
          }
        },
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      assert.deepEqual(store.listEngineReviews({ canonicalUrl: mrUrl }), []);
      assert.deepEqual(store.listSyntheses({ canonicalUrl: mrUrl }), []);
      assert.deepEqual(store.listFileTriages(mrUrl), []);
      const progAfterAbort = store.getMrReviewProgress(mrUrl, "head-sha-404");
      assert.ok(progAfterAbort);
      assert.equal(progAfterAbort.status, "cancelled");
      assert.deepEqual(progAfterAbort.reviewedPaths, []);
      assert.equal(progAfterAbort.remainingCount, 2);
      assert.deepEqual(store.listMrComments(mrUrl), []);
      const syncedEv = forceEvents.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.ok(syncedEv);
      assert.deepEqual(syncedEv.comments, []);
      assert.equal(syncedEv.prunedCommentIds.length, 1);
    } finally {
      store.close();
    }
  });

  it("resets UI reviewsByPath, triageByPath, funnelProgress, and reviewProgress on full force re-review while preserving resume and single-file reset", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const snap: MrSnapshot = {
      url: "https://github.com/octocat/hello/pull/505",
      canonicalUrl: "https://github.com/octocat/hello/pull/505",
      platform: "github",
      host: "github.com",
      projectPath: "octocat/hello",
      iid: 505,
      title: "Test PR",
      webUrl: "https://github.com/octocat/hello/pull/505",
      base: { ref: "main", sha: "base-505" },
      head: { ref: "feat", sha: "head-505" },
      files: [
        {
          path: "src/a.ts",
          oldPath: "src/a.ts",
          status: "M",
          plus: 1,
          minus: 1,
          patch: "@@ -1,1 +1,1 @@\n-a\n+b",
        },
        {
          path: "src/b.ts",
          oldPath: "src/b.ts",
          status: "M",
          plus: 1,
          minus: 1,
          patch: "@@ -1,1 +1,1 @@\n-c\n+d",
        },
      ],
      fetchedAt: Date.now(),
      source: "remote",
    };
    const cfg: MrConfigResponse = {
      config: {
        enabled: true,
        auto_review: false,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "ds",
        timeout_sec: 120,
        max_concurrency: 2,
        workspace_dirs: [],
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
      engines: [
        {
          id: "ds",
          name: "DeepSeek",
          kind: "api-key",
          model: "deepseek-chat",
          enabled: true,
          available: true,
        },
      ],
      history: [],
    };
    const staleResult: EngineReviewResult = {
      engineId: "ds",
      engineName: "DeepSeek",
      engineKind: "api-key",
      model: "deepseek-chat",
      items: [{ hunk: 1, risk: "high", reason: "old finding", suggestion: "old fix" }],
      summary: "old",
      updatedAt: Date.now(),
    };
    const staleSynth = {
      synthesizerEngineId: "ds",
      synthesizerName: "DeepSeek",
      model: "deepseek-chat",
      items: [
        {
          hunk: 1,
          risk: "high" as const,
          reason: "old synth",
          suggestion: "old synth fix",
          sources: [{ engineId: "ds", engineName: "DeepSeek", risk: "high" as const }],
        },
      ],
      inputsHash: "h1",
      updatedAt: Date.now(),
    };

    const seedState = () => {
      store.snapshot.value = snap;
      store.configData.value = cfg;
      store.reviewsByPath.value = {
        "src/a.ts": {
          reviewing: false,
          engineStates: [
            {
              engineId: "ds",
              engineName: "DeepSeek",
              model: "deepseek-chat",
              status: "done",
              result: staleResult,
            },
          ],
          synthesis: staleSynth,
          synthesizing: null,
          synthesisError: "old synth err",
          streamError: "old stream err",
        },
        "src/b.ts": {
          reviewing: false,
          engineStates: [
            {
              engineId: "ds",
              engineName: "DeepSeek",
              model: "deepseek-chat",
              status: "done",
              result: staleResult,
            },
          ],
          synthesis: staleSynth,
          synthesizing: null,
          synthesisError: null,
          streamError: null,
        },
      };
      store.triageByPath.value = new Map([
        [
          "src/a.ts",
          {
            path: "src/a.ts",
            fingerprint: "fp-a",
            layer: "l1",
            category: "noise",
            priority: "low",
            skipDeepCr: true,
            reason: "previously excluded",
          },
        ],
      ]);
      store.funnelProgress.value = {
        stage: "l2_start",
        totalFiles: 2,
        l0Filtered: 0,
        l1Filtered: 1,
        deepCrFiles: 1,
      };
      store.reviewProgress.value = {
        status: "cancelled",
        headSha: "head-505",
        totalFiles: 2,
        reviewedPaths: ["src/a.ts"],
        remainingCount: 1,
        updatedAt: new Date().toISOString(),
      };
    };

    // 1) Resume mode must preserve reviewed files, triages, and progress
    seedState();
    prepareMrReviewStreamStart(
      store,
      snap,
      cfg,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], force: false, resume: true },
      "rev-resume",
    );
    assert.equal(store.reviewsByPath.value["src/a.ts"].engineStates[0].result?.items[0].reason, "old finding");
    assert.equal(store.triageByPath.value.size, 1);
    assert.deepEqual(store.reviewProgress.value?.reviewedPaths, ["src/a.ts"]);

    // 2) Full force re-review (!resume) must immediately wipe all findings, syntheses,
    // errors, triage tags, funnelProgress, and reviewProgress
    seedState();
    prepareMrReviewStreamStart(
      store,
      snap,
      cfg,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], force: true, resume: false },
      "rev-force",
    );
    assert.equal(store.triageByPath.value.size, 0);
    assert.equal(store.funnelProgress.value, null);
    assert.equal(store.reviewProgress.value, null);
    assert.equal(store.riskByPath.value.size, 0);
    assert.equal(store.totalFindingsCount.value, 0);
    for (const p of ["src/a.ts", "src/b.ts"]) {
      const st = store.reviewsByPath.value[p];
      assert.ok(st);
      assert.equal(st.reviewing, true);
      assert.equal(st.synthesis, null);
      assert.equal(st.synthesisError, null);
      assert.equal(st.streamError, null);
      assert.equal(st.engineStates[0].status, "pending");
      assert.equal(st.engineStates[0].result, undefined);
    }

    // 3) Single-file force re-review clears only that file's prior results/synthesis/errors
    seedState();
    prepareMrReviewStreamStart(
      store,
      snap,
      cfg,
      {
        scope: "file",
        targetPaths: ["src/a.ts"],
        singleFile: snap.files[0],
        force: true,
      },
      "rev-file-force",
    );
    const fileA = store.reviewsByPath.value["src/a.ts"];
    assert.equal(fileA.reviewing, true);
    assert.equal(fileA.synthesis, null);
    assert.equal(fileA.synthesisError, null);
    assert.equal(fileA.streamError, null);
    assert.equal(fileA.engineStates[0].status, "pending");
    assert.equal(fileA.engineStates[0].result, undefined);
    // Other file remains intact
    assert.equal(store.reviewsByPath.value["src/b.ts"].engineStates[0].result?.items[0].reason, "old finding");
  });

  it("runs L0 + L1 pre-filter funnel and emits done cleanly when 0 L2 engines are enabled, and rejects when both L2 engines and funnel are disabled", async () => {
    const dir = makeTempDir("baton-prefilter-only-");
    const dbPath = path.join(dir, "mr.sqlite");
    const store = await openMrStore({ dbPath });
    const mrUrl = "https://github.com/octocat/hello/pull/606";
    const files: MrFileDiff[] = [
      {
        path: "README.md",
        oldPath: "README.md",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n # Title\n+Docs line",
      },
      {
        path: "src/noise.ts",
        oldPath: "src/noise.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-// old\n+// new",
      },
      {
        path: "src/real.ts",
        oldPath: "src/real.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;",
      },
    ];

    const prefilterOnlyCfg: Config = normalizeConfig({
      providers: {
        ds: {
          id: "ds",
          name: "DeepSeek",
          protocol: "openai-compatible",
          preset: "deepseek",
          base_url: "https://api.deepseek.com/v1",
          enabled: true,
          mr_enabled: true,
          models: ["deepseek-chat"],
          triage_models: ["deepseek-chat"],
          review_models: ["deepseek-chat"],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "provider:ds",
        funnel: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "ds",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: false },
        ],
      },
    });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-test-prefilter-only" },
      hostCookies: {},
      hostTokens: {},
    };

    try {
      // Case A: L0 + L1 funnel enabled with 0 target L2 engines (via disabled engineId / no L2 engines)
      const fetchCalls: string[] = [];
      const events: ReviewStreamEvent[] = [];
      const iter = streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-606",
        headSha: "head-606",
        files,
        config: prefilterOnlyCfg,
        secrets,
        store,
        engineIds: ["codex"],
        fetchOverride: async (_url, init) => {
          const bodyStr = String(init?.body ?? "");
          fetchCalls.push(bodyStr);
          if (!bodyStr.includes("Fast Diff Triage Classifier")) {
            throw new Error("L2 deep CR or synthesis must not be invoked when 0 L2 engines are enabled");
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      files: [
                        {
                          path: "src/noise.ts",
                          category: "generated_or_noise",
                          priority: "skip",
                          skipDeepCr: true,
                          reason: "Comment-only change",
                          summary: "Comment-only change",
                        },
                        {
                          path: "src/real.ts",
                          category: "real_code",
                          priority: "high",
                          skipDeepCr: false,
                          reason: "Logic change",
                          summary: "Logic change",
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });

      let next = await iter.next();
      while (!next.done) {
        events.push(next.value);
        next = await iter.next();
      }
      const output = next.value;

      assert.equal(fetchCalls.length, 1);
      assert.deepEqual(output.engines, {});
      assert.deepEqual(output.syntheses, []);
      assert.deepEqual(output.skippedFiles, ["README.md", "src/noise.ts"]);

      const funnelStages = events
        .filter((e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> => e.type === "funnel_stage")
        .map((e) => e.stage);
      assert.ok(funnelStages.includes("l0"));
      assert.ok(funnelStages.includes("l1_start"));
      assert.ok(funnelStages.includes("l1_progress"));
      assert.ok(funnelStages.includes("l1_done"));

      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv);
      assert.equal(doneEv.scope, "mr");
      assert.deepEqual(doneEv.engines, []);
      assert.equal(doneEv.synthesis, null);
      assert.deepEqual(doneEv.syntheses, []);
      assert.deepEqual(doneEv.skippedFiles, ["README.md", "src/noise.ts"]);
      assert.equal(events.some((e) => e.type === "error"), false);

      const savedTriages = store.listFileTriages(mrUrl);
      assert.equal(savedTriages.length, 3);
      assert.equal(savedTriages.find((t) => t.path === "README.md")?.layer, "l0");
      assert.equal(savedTriages.find((t) => t.path === "src/noise.ts")?.skipDeepCr, true);
      assert.equal(savedTriages.find((t) => t.path === "src/real.ts")?.skipDeepCr, false);

      // Case B: 0 enabled L2 engines in config (all engines disabled) + L0 enabled -> runs L0 and emits done
      const l0OnlyCfg: Config = normalizeConfig({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: true,
            l1_enabled: false,
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: false },
          ],
        },
      });
      const l0Events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: `${mrUrl}-l0`,
        baseSha: "base-606",
        headSha: "head-606",
        files,
        config: l0OnlyCfg,
        secrets,
        store,
      })) {
        l0Events.push(ev);
      }
      const l0Done = l0Events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(l0Done);
      assert.equal(l0Done.scope, "mr");
      assert.deepEqual(l0Done.engines, []);
      assert.deepEqual(l0Done.skippedFiles, ["README.md"]);

      // Case C: When BOTH L2 engines are empty AND L0 + L1 funnel are disabled, backend must fail
      const allOffCfg: Config = normalizeConfig({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: false,
            l1_enabled: false,
            filter_categories: [],
          },
          engines: [],
        },
      });
      await assert.rejects(
        () =>
          reviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-606",
            headSha: "head-606",
            files,
            config: allOffCfg,
            secrets,
            store,
          }),
        /No review engines enabled/,
      );

      // UI signal helpers allow pre-filter-only when funnel is enabled, and block when both are off
      const uiStore = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
      const snap: MrSnapshot = {
        url: mrUrl,
        canonicalUrl: mrUrl,
        platform: "github",
        host: "github.com",
        projectPath: "octocat/hello",
        iid: 606,
        title: "Prefilter Only PR",
        webUrl: mrUrl,
        base: { ref: "main", sha: "base-606" },
        head: { ref: "feat", sha: "head-606" },
        files,
        fetchedAt: Date.now(),
        source: "remote",
      };
      const baseUiCfg: MrConfigResponse = {
        config: {
          enabled: true,
          auto_review: false,
          mode: "cross_review",
          synthesizer_enabled: false,
          synthesizer_engine_id: "ds",
          timeout_sec: 120,
          max_concurrency: 2,
          workspace_dirs: [],
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
          engines: [],
        },
        engines: [],
        history: [],
      };
      uiStore.snapshot.value = snap;
      uiStore.configData.value = baseUiCfg;
      assert.equal(canRunWholeMrReview(baseUiCfg), true);
      assert.equal(uiStore.canRunPreFilterOnly.value, true);

      prepareMrReviewStreamStart(
        uiStore,
        snap,
        baseUiCfg,
        { scope: "mr", targetPaths: files.map((f) => f.path), force: false },
        "rev-prefilter-only",
      );
      assert.equal(uiStore.mrReviewSession.value?.running, true);
      assert.deepEqual(uiStore.mrReviewSession.value?.engines, {});
      assert.deepEqual(uiStore.reviewsByPath.value, {});

      const disabledFunnelUiCfg: MrConfigResponse = {
        ...baseUiCfg,
        config: {
          ...baseUiCfg.config,
          funnel: {
            l0_enabled: false,
            l1_enabled: false,
            filter_categories: [],
          },
        },
      };
      uiStore.configData.value = disabledFunnelUiCfg;
      assert.equal(canRunWholeMrReview(disabledFunnelUiCfg), false);
      assert.equal(uiStore.canRunPreFilterOnly.value, false);
    } finally {
      store.close();
    }
  });
});

describe("MR incremental update review, config snapshot/drift, and comment cleanup", () => {
  const mrUrl = "https://github.com/octocat/hello/pull/707";
  const files: MrFileDiff[] = [
    {
      path: "src/core.ts",
      oldPath: "src/core.ts",
      status: "M",
      plus: 2,
      minus: 1,
      patch: "@@ -1,2 +1,3 @@\n export function calc(x: number) {\n-  return x;\n+  return x * 2;\n }",
    },
    {
      path: "src/helper.ts",
      oldPath: "src/helper.ts",
      status: "M",
      plus: 2,
      minus: 1,
      patch: "@@ -1,2 +1,3 @@\n export function helper(v: string) {\n-  return v;\n+  return v.trim();\n }",
    },
  ];

  function makeTwoEngineConfig(overrides?: {
    dsModel?: string;
    kimiEnabled?: boolean;
    synthesizerEnabled?: boolean;
    synthesizerEngineId?: string;
    l0Enabled?: boolean;
    l1Enabled?: boolean;
    l1CustomPrompt?: string;
    customPrompt?: string;
  }): Config {
    return normalizeConfig({
      providers: {
        ds: {
          id: "ds",
          name: "DeepSeek",
          protocol: "openai-compatible",
          preset: "deepseek",
          base_url: "https://api.deepseek.com/v1",
          enabled: true,
          mr_enabled: true,
          models: [overrides?.dsModel ?? "deepseek-chat"],
          triage_models: ["deepseek-chat"],
          review_models: [overrides?.dsModel ?? "deepseek-chat"],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
        kimi: {
          id: "kimi",
          name: "Kimi",
          protocol: "openai-compatible",
          preset: "kimi",
          base_url: "https://api.moonshot.cn/v1",
          enabled: overrides?.kimiEnabled ?? false,
          mr_enabled: true,
          models: ["moonshot-v1-auto"],
          triage_models: ["moonshot-v1-auto"],
          review_models: ["moonshot-v1-auto"],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: overrides?.synthesizerEnabled ?? false,
        synthesizer_engine_id: overrides?.synthesizerEngineId ?? "provider:ds",
        ...(overrides?.customPrompt !== undefined
          ? { custom_prompt: overrides.customPrompt }
          : {}),
        funnel: {
          l0_enabled: overrides?.l0Enabled ?? false,
          l1_enabled: overrides?.l1Enabled ?? false,
          l1_provider_id: "ds",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          ...(overrides?.l1CustomPrompt !== undefined
            ? { custom_prompt: overrides.l1CustomPrompt }
            : {}),
        },
        engines: [],
      },
    });
  }

  async function collectStream(iter: AsyncGenerator<ReviewStreamEvent, unknown, void>) {
    const events: ReviewStreamEvent[] = [];
    while (true) {
      const next = await iter.next();
      if (next.done) return { events, output: next.value };
      events.push(next.value);
    }
  }

  it("(1) full force re-review clears mr_comments, re-syncs markdown, and emits comments_synced", async () => {
    const home = makeTempDir("baton-mr-full-clear-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg = makeTwoEngineConfig();
    try {
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "Old AI comment",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
        risk: "medium",
      });
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        side: "file",
        body: "Old manual comment",
      });
      const mdPath = getMrReviewMarkdownPath(
        { platform: "github", host: "github.com", projectPath: "octocat/hello", iid: 707 },
        { env },
      );
      syncMrReviewMarkdown(
        {
          canonicalUrl: mrUrl,
          platform: "github",
          host: "github.com",
          projectPath: "octocat/hello",
          iid: 707,
          title: "PR 707",
        },
        store.listMrComments(mrUrl),
        { env },
      );
      assert.match(fs.readFileSync(mdPath, "utf8"), /Total Comments\*\*: 2/);

      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          forceRefresh: true,
          config: cfg,
          secrets,
          store,
          env,
          fetchOverride: async (_u, init) => {
            const prompt = JSON.parse(
              (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
                .messages[1].content,
            ) as { files: Array<{ path: string }> };
            const ndjson = prompt.files
              .map((f) =>
                JSON.stringify({
                  type: "file_reviewed",
                  path: f.path,
                  risk: "none",
                  summary: "ok",
                }),
              )
              .join("\n") + "\n";
            return new Response(
              JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      );

      assert.deepEqual(store.listMrComments(mrUrl), []);
      assert.match(fs.readFileSync(mdPath, "utf8"), /Total Comments\*\*: 0/);
      const syncedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.ok(syncedEv);
      assert.deepEqual(syncedEv.comments, []);
      assert.equal(syncedEv.prunedCommentIds.length, 2);
      assert.equal(syncedEv.markdownPath, mdPath);
      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv?.reviewConfigSnapshot);
      assert.deepEqual(doneEv?.comments, []);
      assert.equal(doneEv?.markdownPath, mdPath);
    } finally {
      store.close();
    }
  });

  it("(2) incremental update adding an L2 engine reuses L0/L1 and existing engine without re-calling them", async () => {
    const home = makeTempDir("baton-mr-inc-add-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: {
        "provider:ds": "sk-ds-1",
        "provider:kimi": "sk-kimi-1",
      },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({
      kimiEnabled: false,
      l0Enabled: true,
      l1Enabled: true,
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
    });
    const cfg2 = makeTwoEngineConfig({
      kimiEnabled: true,
      l0Enabled: true,
      l1Enabled: true,
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
    });

    const snap1 = buildCurrentMrReviewConfigSnapshot(cfg1, secrets);
    const snap2 = buildCurrentMrReviewConfigSnapshot(cfg2, secrets);
    const drift = computeMrReviewDrift(snap1, snap2);
    assert.equal(drift.hasDrift, true);
    assert.deepEqual(drift.changes, ["engines_added"]);
    assert.deepEqual(drift.addedEngineIds, ["provider:kimi"]);
    assert.equal(drift.willRerunL0, false);
    assert.equal(drift.willRerunL1, false);
    assert.equal(drift.willRerunL2, true);
    assert.equal(drift.willRerunSynthesis, true);

    const calls: Array<{ url: string; kind: "l1" | "l2" | "synth" }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      const user = body.messages.find((m) => m.role === "user")?.content ?? "{}";
      if (sys.includes("Fast Diff Triage Classifier")) {
        calls.push({ url, kind: "l1" });
        const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: parsed.files.map((f) => ({
                      path: f.path,
                      category: "real_code",
                      priority: "high",
                      reason: "real code",
                    })),
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
      const isSynth = user.includes("engineFindings");
      calls.push({ url, kind: isSynth ? "synth" : "l2" });
      const ndjson = parsed.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: isSynth ? `synth issue on ${f.path}` : `issue from ${url}`,
            suggestion: "fix it",
          }),
          JSON.stringify({
            type: "file_reviewed",
            path: f.path,
            risk: "medium",
            summary: "checked",
          }),
        ])
        .join("\n") + "\n";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(calls.filter((c) => c.kind === "l1").length, 1);
      assert.equal(calls.filter((c) => c.kind === "l2").length, 1);
      assert.equal(calls.filter((c) => c.kind === "synth").length, 1);

      // Incremental update after adding kimi: L1 and DeepSeek L2 must NOT re-run; only Kimi L2 + synthesis re-run
      calls.length = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      assert.equal(calls.filter((c) => c.kind === "l1").length, 0);
      const l2Calls = calls.filter((c) => c.kind === "l2");
      assert.equal(l2Calls.length, 1);
      assert.ok(l2Calls[0].url.includes("moonshot.cn"));
      assert.equal(calls.filter((c) => c.kind === "synth").length, 1);
      assert.ok(
        events.some(
          (e) => e.type === "engine_cached" && e.engineId === "provider:ds",
        ),
      );
      const savedSnap = store.getMrReviewConfigSnapshot(mrUrl);
      assert.deepEqual(
        savedSnap?.engines.map((e) => e.id),
        ["provider:ds", "provider:kimi"],
      );
    } finally {
      store.close();
    }
  });

  it("(3) incremental update removing an engine prunes its reviews & adopted comments and re-syncs markdown", async () => {
    const home = makeTempDir("baton-mr-inc-remove-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: {
        "provider:ds": "sk-ds-1",
        "provider:kimi": "sk-kimi-1",
      },
      hostCookies: {},
      hostTokens: {},
    };
    const cfgBoth = makeTwoEngineConfig({ kimiEnabled: true });
    const cfgDsOnly = makeTwoEngineConfig({ kimiEnabled: false });

    const fetchBoth = async (url: string, init?: RequestInit) => {
      const user = JSON.parse(
        (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
          .messages[1].content,
      ) as { files: Array<{ path: string }> };
      const isKimi = url.includes("moonshot.cn");
      const ndjson = user.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: isKimi ? `kimi bug on ${f.path}` : `ds bug on ${f.path}`,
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

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          config: cfgBoth,
          secrets,
          store,
          env,
          fetchOverride: fetchBoth,
        }),
      );

      const kimiComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "kimi bug on src/core.ts",
        sourceEngine: "Kimi",
        sourceEngineId: "provider:kimi",
        risk: "medium",
      });
      const dsComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "ds bug on src/core.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
        risk: "medium",
      });
      const manualComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        side: "file",
        body: "Manual note stays",
      });

      let l2FetchCount = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgDsOnly,
          secrets,
          store,
          env,
          fetchOverride: async () => {
            l2FetchCount += 1;
            throw new Error("Should not call L2 when only removing an engine");
          },
        }),
      );

      assert.equal(l2FetchCount, 0);
      const prunedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "reviews_pruned" }> =>
          e.type === "reviews_pruned",
      );
      assert.ok(prunedEv);
      assert.deepEqual(prunedEv.removedEngineIds, ["provider:kimi"]);
      assert.deepEqual(prunedEv.removedPaths, []);

      assert.equal(
        store.listEngineReviews({ canonicalUrl: mrUrl }).every((r) => r.engineId === "provider:ds"),
        true,
      );
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(kimiComment.id), false);
      assert.equal(remainingIds.includes(dsComment.id), true);
      assert.equal(remainingIds.includes(manualComment.id), true);

      const mdPath = getMrReviewMarkdownPath(
        { platform: "github", host: "github.com", projectPath: "octocat/hello", iid: 707 },
        { env },
      );
      const mdContent = fs.readFileSync(mdPath, "utf8");
      assert.match(mdContent, /Total Comments\*\*: 2/);
      assert.equal(mdContent.includes("kimi bug"), false);
      assert.equal(mdContent.includes("ds bug"), true);
    } finally {
      store.close();
    }
  });

  it("(4) incremental update changing L1 filter prunes newly filtered files' reviews & comments while keeping unaffected L2 reviews", async () => {
    const home = makeTempDir("baton-mr-inc-l1-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({ l0Enabled: true, l1Enabled: true });
    const cfg2 = makeTwoEngineConfig({
      l0Enabled: true,
      l1Enabled: true,
      l1CustomPrompt: "skip src/helper.ts",
    });

    const l2RequestedPaths: string[][] = [];
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      const user = JSON.parse(
        body.messages.find((m) => m.role === "user")?.content ?? "{}",
      ) as { files: Array<{ path: string }> };
      if (sys.includes("Fast Diff Triage Classifier")) {
        const skipHelper = sys.includes("skip src/helper.ts");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: user.files.map((f) =>
                      skipHelper && f.path === "src/helper.ts"
                        ? {
                            path: f.path,
                            category: "custom_exclusion",
                            priority: "skip",
                            reason: "Matched custom exclusion",
                          }
                        : {
                            path: f.path,
                            category: "real_code",
                            priority: "high",
                            reason: "real code",
                          },
                    ),
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      l2RequestedPaths.push(user.files.map((f) => f.path));
      const ndjson = user.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: `ds issue on ${f.path}`,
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

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.deepEqual(l2RequestedPaths, [["src/core.ts", "src/helper.ts"]]);

      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "ds issue on src/helper.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "ds issue on src/core.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });

      l2RequestedPaths.length = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      // L2 must NOT re-run for src/core.ts (kept from cache)
      assert.deepEqual(l2RequestedPaths, []);
      const prunedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "reviews_pruned" }> =>
          e.type === "reviews_pruned",
      );
      assert.deepEqual(prunedEv?.removedPaths, ["src/helper.ts"]);
      assert.deepEqual(
        store.listEngineReviews({ canonicalUrl: mrUrl }).map((r) => r.path),
        ["src/core.ts"],
      );
      assert.deepEqual(
        store.listMrComments(mrUrl).map((c) => c.path),
        ["src/core.ts"],
      );

      // Turning L1 off clears stale L1 skip row so src/helper.ts re-enters reviewable set
      const cfgL1Off = makeTwoEngineConfig({ l0Enabled: true, l1Enabled: false });
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgL1Off,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.deepEqual(l2RequestedPaths, [["src/helper.ts"]]);
      assert.equal(
        store.listFileTriages(mrUrl).some((t) => t.layer === "l1"),
        false,
      );
    } finally {
      store.close();
    }
  });

  it("(5) incremental update changing global custom_prompt re-runs L2 & prunes comments whose issues disappeared while keeping remaining & manual comments", async () => {
    const home = makeTempDir("baton-mr-inc-prompt-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({ customPrompt: "Rule A" });
    const cfg2 = makeTwoEngineConfig({ customPrompt: "Rule B" });

    let mode: "ruleA" | "ruleB" = "ruleA";
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const user = JSON.parse(
        (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
          .messages[1].content,
      ) as { files: Array<{ path: string }> };
      const ndjson = user.files
        .flatMap((f) => {
          if (mode === "ruleA") {
            return [
              JSON.stringify({
                type: "finding",
                path: f.path,
                hunk: 1,
                side: "new",
                newLine: 2,
                title: f.path === "src/core.ts" ? "Keep Issue" : "Drop Issue",
                risk: "medium",
                reason: f.path === "src/core.ts" ? "persistent bug" : "old noise issue",
                suggestion: "fix",
              }),
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "medium",
                summary: "checked",
              }),
            ];
          }
          // Rule B: src/core.ts still reports persistent bug; src/helper.ts is now clean (risk: none)
          if (f.path === "src/core.ts") {
            return [
              JSON.stringify({
                type: "finding",
                path: f.path,
                hunk: 1,
                side: "new",
                newLine: 2,
                title: "Keep Issue",
                risk: "medium",
                reason: "persistent bug",
                suggestion: "fix",
              }),
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "medium",
                summary: "checked",
              }),
            ];
          }
          return [
            JSON.stringify({
              type: "file_reviewed",
              path: f.path,
              risk: "none",
              summary: "clean under Rule B",
            }),
          ];
        })
        .join("\n") + "\n";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      const keepAi = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "**Keep Issue**\npersistent bug",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });
      const dropAi = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "**Drop Issue**\nold noise issue",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });
      const manualOnCleanFile = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        side: "file",
        body: "Manual user comment must stay",
      });

      mode = "ruleB";
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      const syncedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.deepEqual(syncedEv?.prunedCommentIds, [dropAi.id]);
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(keepAi.id), true);
      assert.equal(remainingIds.includes(dropAi.id), false);
      assert.equal(remainingIds.includes(manualOnCleanFile.id), true);
    } finally {
      store.close();
    }
  });

  it("(6) incremental update toggling synthesis only re-runs or clears synthesis without re-running L2", async () => {
    const home = makeTempDir("baton-mr-inc-synth-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfgNoSynth = makeTwoEngineConfig({ synthesizerEnabled: false });
    const cfgWithSynth = makeTwoEngineConfig({
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
    });

    const snapNoSynth = buildCurrentMrReviewConfigSnapshot(cfgNoSynth, secrets);
    const snapWithSynth = buildCurrentMrReviewConfigSnapshot(cfgWithSynth, secrets);
    const driftOn = computeMrReviewDrift(snapNoSynth, snapWithSynth);
    assert.deepEqual(driftOn.changes, ["synthesis_changed"]);
    assert.equal(driftOn.willRerunL0, false);
    assert.equal(driftOn.willRerunL1, false);
    assert.equal(driftOn.willRerunL2, false);
    assert.equal(driftOn.willRerunSynthesis, true);

    const driftOff = computeMrReviewDrift(snapWithSynth, snapNoSynth);
    assert.deepEqual(driftOff.changes, ["synthesis_changed"]);
    assert.equal(driftOff.willRerunL2, false);
    assert.equal(driftOff.willRerunSynthesis, false);

    let l2Calls = 0;
    let synthCalls = 0;
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const user = (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
        .messages[1].content;
      const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
      const isSynth = user.includes("engineFindings");
      if (isSynth) synthCalls += 1;
      else l2Calls += 1;

      const ndjson = parsed.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: isSynth ? `synthesized ${f.path}` : `l2 ${f.path}`,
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

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          config: cfgNoSynth,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(l2Calls, 1);
      assert.equal(synthCalls, 0);

      // Toggle synthesis ON: L2 must NOT run; synthesis runs
      l2Calls = 0;
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgWithSynth,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(l2Calls, 0);
      assert.equal(synthCalls, 1);
      assert.equal(store.listSyntheses({ canonicalUrl: mrUrl }).length, 2);

      const synthComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "synthesized src/core.ts",
        sourceEngine: "DeepSeek (Synthesis)",
        sourceEngineId: "__synthesis__",
      });
      const l2Comment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "l2 src/core.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });

      // Toggle synthesis OFF: L2 and synthesis must NOT run; syntheses & synthesis comments cleared
      l2Calls = 0;
      synthCalls = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgNoSynth,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(l2Calls, 0);
      assert.equal(synthCalls, 0);
      const prunedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "reviews_pruned" }> =>
          e.type === "reviews_pruned",
      );
      assert.equal(prunedEv?.clearedSynthesis, true);
      assert.deepEqual(store.listSyntheses({ canonicalUrl: mrUrl }), []);
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(synthComment.id), false);
      assert.equal(remainingIds.includes(l2Comment.id), true);
    } finally {
      store.close();
    }
  });
});
