import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { normalizeConfig, type Config } from "../src/lib/config.js";
import {
  API_ENGINE_PRESETS,
  invokeReviewEngine,
  resolveAgyBinary,
  resolveAvailableEngines,
  resolveCodexBinary,
  type CliRunRequest,
} from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import {
  computeSynthesisInputsHash,
  reviewMrFile,
  streamReviewMr,
  streamReviewMrFile,
  type ReviewStreamEvent,
} from "../src/lib/mr/reviewer.js";
import { setEngineApiKey, type MrSecretsData } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import {
  collectStream,
  makeTempDir,
  makeTwoEngineConfig,
  mrIncrementalFiles as files,
  mrIncrementalUrl as mrUrl,
  registerMrReviewerTestCleanup,
} from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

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

  function makeSseResponse(lines: Record<string, unknown>[]) {
    const payload = lines.map((obj) => JSON.stringify(obj)).join("\n") + "\n";
    return new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  }

  it("pauses with synthesis_awaiting_confirmation on partial deep CR failure and skips auto-synthesis", async () => {
    const home = makeTempDir("baton-mr-synth-pause-");
    setEngineApiKey("provider:ds", "sk-ds-pause", home);
    setEngineApiKey("provider:kimi", "sk-kimi-pause", home);
    const store = await openMrStore(home);
    try {
      const config = makeTwoEngineConfig({ kimiEnabled: true, synthesizerEnabled: true });
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl, baseSha: "b1", headSha: "h1", files, config, secrets: home, store,
          fetchOverride: async (url, init) => {
            if (String(url).includes("moonshot.cn")) return new Response("kimi failed", { status: 500 });
            if (String(init?.body ?? "").includes("engineFindings")) throw new Error("unexpected auto-synthesis");
            return makeSseResponse([
              { type: "finding", path: "src/core.ts", hunk: 1, risk: "high", reason: "bug", suggestion: "fix" },
              { type: "file_reviewed", path: "src/core.ts", risk: "high", summary: "risky" },
              { type: "file_reviewed", path: "src/helper.ts", risk: "none", summary: "clean" },
            ]);
          },
        }),
      );
      const confirmEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_awaiting_confirmation" }> =>
          e.type === "synthesis_awaiting_confirmation",
      );
      assert.ok(confirmEv);
      assert.equal(confirmEv.candidateFiles, 1);
      assert.equal(confirmEv.failedEngines.length, 1);
      assert.equal(confirmEv.failedEngines[0]?.engineId, "provider:kimi");
      assert.equal(confirmEv.succeededEngines[0]?.engineId, "provider:ds");
      assert.equal(confirmEv.succeededEngines[0]?.doneFiles, 2);
      assert.equal(events.some((e) => e.type === "synthesis_start" || e.type === "synthesis_done"), false);
      assert.equal(store.listEngineReviews({ canonicalUrl: mrUrl }).length, 2);
    } finally { store.close(); }
  });

  it("supports synthesisOnly: true to run synthesis directly from persisted deep CR results", async () => {
    const home = makeTempDir("baton-mr-synth-only-");
    setEngineApiKey("provider:ds", "sk-ds-only", home);
    const store = await openMrStore(home);
    try {
      const config = makeTwoEngineConfig({ kimiEnabled: true, synthesizerEnabled: true });
      store.saveEngineReview({
        canonicalUrl: mrUrl, path: "src/core.ts", fingerprint: computeFileFingerprint(mrUrl, files[0]),
        result: { engineId: "provider:ds", engineName: "DeepSeek", engineKind: "api-key", model: "deepseek-chat", items: [{ hunk: 1, risk: "high", reason: "ds bug", suggestion: "fix" }], updatedAt: Date.now() },
      });
      store.saveEngineReview({
        canonicalUrl: mrUrl, path: "src/helper.ts", fingerprint: computeFileFingerprint(mrUrl, files[1]),
        result: { engineId: "provider:ds", engineName: "DeepSeek", engineKind: "api-key", model: "deepseek-chat", items: [], updatedAt: Date.now() },
      });
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl, baseSha: "b1", headSha: "h1", files, config, secrets: home, store, synthesisOnly: true,
          fetchOverride: async (_url, init) => {
            assert.ok(String(init?.body ?? "").includes("engineFindings"));
            return makeSseResponse([
              { type: "finding", path: "src/core.ts", hunk: 1, risk: "high", reason: "synth bug", suggestion: "fix" },
              { type: "file_reviewed", path: "src/core.ts", risk: "high", summary: "done" },
            ]);
          },
        }),
      );
      assert.equal(events.some((e) => e.type === "funnel_stage" || e.type === "engine_start"), false);
      assert.ok(events.some((e) => e.type === "synthesis_start" && e.totalFiles === 1 && e.cleanFiles === 1));
      assert.ok(events.some((e) => e.type === "synthesis_done"));
      const doneEv = events.find((e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done");
      assert.equal(doneEv?.syntheses?.length, 2);
    } finally { store.close(); }
  });

  it("does not block auto-synthesis when another engine emits engine_skipped", async () => {
    const home = makeTempDir("baton-mr-synth-skip-");
    setEngineApiKey("provider:ds", "sk-ds-skip", home);
    const store = await openMrStore(home);
    try {
      const base = makeTwoEngineConfig({ synthesizerEnabled: true });
      const config = normalizeConfig({ ...base, plugins: { coderabbit: { enabled: true, disclaimer_accepted_at: "2026-01-01T00:00:00.000Z", allowed_hosts: ["github.com"] } } });
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl, baseSha: "b1", headSha: "h1", files, config, secrets: home, store,
          codeRabbitRunnerOverride: async (opts) => {
            await opts.onEvent?.({ type: "engine_skipped", engineId: "coderabbit", engineName: "CodeRabbit Review", reason: "Quota exhausted", doneFiles: 0, totalFiles: 2 });
            return [];
          },
          fetchOverride: async (_url, init) => makeSseResponse(
            String(init?.body ?? "").includes("engineFindings")
              ? [{ type: "finding", path: "src/core.ts", hunk: 1, risk: "high", reason: "synth", suggestion: "fix" }, { type: "file_reviewed", path: "src/core.ts", risk: "high", summary: "ok" }]
              : [{ type: "finding", path: "src/core.ts", hunk: 1, risk: "high", reason: "bug", suggestion: "fix" }, { type: "file_reviewed", path: "src/core.ts", risk: "high", summary: "risky" }, { type: "file_reviewed", path: "src/helper.ts", risk: "none", summary: "clean" }],
          ),
        }),
      );
      assert.ok(events.some((e) => e.type === "engine_skipped" && e.engineId === "coderabbit"));
      assert.equal(events.some((e) => e.type === "synthesis_awaiting_confirmation"), false);
      assert.ok(events.some((e) => e.type === "synthesis_start"));
      assert.ok(events.some((e) => e.type === "synthesis_done"));
    } finally { store.close(); }
  });

  it("single-file synthesis preserves multi-finding same-hunk and hunk-0 verdicts with source attribution", async () => {
    const home = makeTempDir("baton-mr-single-verdicts-");
    setEngineApiKey("ds", "sk-ds-sv", home);
    const store = await openMrStore(home);
    try {
      const cfg = normalizeConfig({ cli: { codex: { enabled: true, review_models: ["gpt-5.3-codex"] } }, mr: { enabled: true, mode: "cross_review", synthesizer_enabled: true, synthesizer_engine_id: "ds", engines: [{ id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true }, { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true }] } });
      const file: MrFileDiff = { path: "src/v.ts", oldPath: "src/v.ts", status: "M", plus: 2, minus: 0, patch: "@@ -1,1 +1,3 @@\n export const a = 1;\n+export const b = 2;\n+export const c = 3;" };
      const url = "https://github.com/org/repo/pull/88";
      const fp = computeFileFingerprint(url, file);
      store.saveEngineReview({ canonicalUrl: url, path: file.path, fingerprint: fp, result: { engineId: "codex", engineName: "Codex", engineKind: "builtin-cli", model: "gpt-5.3-codex", items: [{ hunk: 1, side: "new", newLine: 2, risk: "high", reason: "bug b", suggestion: "fix b" }, { hunk: 0, side: "file", risk: "medium", reason: "file risk", suggestion: "fix file" }], updatedAt: Date.now() } });
      store.saveEngineReview({ canonicalUrl: url, path: file.path, fingerprint: fp, result: { engineId: "ds", engineName: "DeepSeek", engineKind: "api-key", model: "deepseek-chat", items: [{ hunk: 1, side: "new", newLine: 3, risk: "low", reason: "noise c", suggestion: "drop" }], updatedAt: Date.now() } });
      const out = await reviewMrFile({ canonicalUrl: url, baseSha: "b1", headSha: "h1", file, fingerprint: fp, config: cfg, secrets: home, store, fetchOverride: async (_u, init) => {
        const user = (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> }).messages[1].content;
        assert.ok(user.includes('"hunk":0') && user.includes('"findingId":"F1"') && user.includes('"findingId":"F2"') && user.includes('"findingId":"F3"'));
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [
          { hunk: 1, side: "new", newLine: 2, verdict: "adopted", sourceFindingIds: ["F1"], risk: "high", reason: "confirmed b", suggestion: "fix b" },
          { hunk: 1, side: "new", newLine: 3, verdict: "rejected", sourceFindingIds: ["F3"], risk: "low", reason: "false positive", suggestion: "无需修改" },
          { hunk: 0, side: "file", verdict: "needs_verification", sourceFindingIds: ["F2"], risk: "unknown", reason: "verify file", suggestion: "check" },
        ] }) } }] }), { status: 200 });
      } });
      assert.deepEqual((out.synthesis?.items ?? []).map((i) => [i.hunk, i.verdict, i.risk, i.originalRisk, i.sourceEngines]), [[1, "adopted", "high", "high", ["Codex"]], [1, "rejected", "none", "low", ["DeepSeek"]], [0, "needs_verification", "unknown", "medium", ["Codex"]]]);
    } finally { store.close(); }
  });
});
