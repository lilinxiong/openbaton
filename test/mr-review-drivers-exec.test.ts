import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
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
import {
  collectStream,
  makeTempDir,
  makeTwoEngineConfig,
  mrIncrementalFiles as files,
  mrIncrementalUrl as mrUrl,
  registerMrReviewerTestCleanup,
  runGit,
} from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

describe("MR review drivers real binary execution & oversized batch merging", () => {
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

  it("escalates from SIGTERM to SIGKILL in defaultCliRunner when child traps SIGTERM", async () => {
    const ac = new AbortController();
    let childPid: number | null = null;
    let trappedSigterm = false;
    let stdoutBuf = "";

    const script = [
      "process.on('SIGTERM', () => { process.stdout.write('TRAPPED_SIGTERM\\n'); });",
      "process.stdout.write('READY:' + process.pid + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const runPromise = defaultCliRunner({
      cli: "codex",
      command: process.execPath,
      args: ["-e", script],
      stdin: "",
      env: process.env,
      timeoutMs: 15_000,
      signal: ac.signal,
      onStdoutChunk: (chunk) => {
        stdoutBuf += chunk;
        const readyMatch = /READY:(\d+)/.exec(stdoutBuf);
        if (readyMatch && childPid === null) {
          childPid = Number.parseInt(readyMatch[1], 10);
          ac.abort(new Error("test abort"));
        }
        if (stdoutBuf.includes("TRAPPED_SIGTERM")) {
          trappedSigterm = true;
        }
      },
    });

    await assert.rejects(
      () => runPromise,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(childPid !== null && childPid > 0);
    assert.equal(trappedSigterm, true);
    assert.throws(() => process.kill(childPid!, 0), { code: "ESRCH" });
  });
});
