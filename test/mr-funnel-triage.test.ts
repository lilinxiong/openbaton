import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { normalizeUiTabAlias } from "../src/commands/ui-daemon.js";
import { startUiServer } from "../src/commands/ui.js";
import {
  CONFIG_SCHEMA_VERSION,
  loadConfig,
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
  type ApiProviderConfig,
  type Config,
} from "../src/lib/config.js";
import {
  clearOpenAiTemperatureCompatCache,
  invokeReviewEngine,
  resolveAvailableEngines,
  type ReviewFetchLike,
} from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import {
  L1_TRIAGE_PROMPT_VERSION,
  L1_TRIAGE_SYSTEM_PROMPT,
  buildL1TriageSchema,
  buildL1TriageSystemPrompt,
  resolveL1PromptVersion,
  resolveL1TriageEngine,
  runFunnelL1Triage,
} from "../src/lib/mr/funnel.js";
import { classifyFileL0 } from "../src/lib/mr/move.js";
import { streamReviewMr, streamReviewMrFile, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import {
  deleteProviderApiKey,
  getProviderApiKey,
  loadMrSecrets,
  setProviderApiKey,
} from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { configPath, mrSecretsPath } from "../src/lib/paths.js";
import { runCodeRabbitMrReview } from "../src/lib/plugins/coderabbit.js";
import {
  API_PROVIDER_PRESETS,
  assertProviderHostAllowed,
  fetchProviderBalance,
  providerSupportsBalance,
  resolveProviderConsoleUrl,
  resolveProviderModelForMode,
} from "../src/lib/providers/registry.js";
import {
  initTempGitRepo,
  isolatedEnv,
  openServers,
  registerProvidersFunnelTestCleanup,
  runGit,
} from "./helpers/batch-a-providers-funnel.js";

registerProvidersFunnelTestCleanup();

describe("Three-Layer Funnel L0/L1 triage & L2 stream integration", () => {
  it("(d) classifies L0 deterministic files, caches L1 triage in SQLite, enforces L1 host gate, and fails open on errors/omissions", async () => {
    const { env } = isolatedEnv();
    const url = "https://github.com/org/repo/pull/101";

    // L0 classification checks
    const moveFile: MrFileDiff = {
      path: "src/new/a.ts",
      oldPath: "src/old/a.ts",
      status: "R",
      plus: 0,
      minus: 0,
      patch: "",
    };
    const lockFile: MrFileDiff = {
      path: "package-lock.json",
      oldPath: "package-lock.json",
      status: "M",
      plus: 50,
      minus: 20,
      patch: "@@ -1,2 +1,2 @@\n-old\n+new\n",
    };
    const docFile: MrFileDiff = {
      path: "docs/README.md",
      oldPath: "docs/README.md",
      status: "M",
      plus: 3,
      minus: 0,
      patch: "@@ -1,1 +1,4 @@\n # Title\n+More docs\n",
    };
    const reqTxt: MrFileDiff = {
      path: "requirements.txt",
      oldPath: "requirements.txt",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n flask==3.0\n+requests==2.32\n",
    };
    const codeFile: MrFileDiff = {
      path: "src/auth.ts",
      oldPath: "src/auth.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,2 +1,3 @@\n export function check(x: string) {\n+  return x.length > 0;\n }\n",
    };
    const noiseFile: MrFileDiff = {
      path: "src/types.generated.ts",
      oldPath: "src/types.generated.ts",
      status: "M",
      plus: 2,
      minus: 1,
      patch: "@@ -1,1 +1,2 @@\n-export type A = 1;\n+export type A = 2;\n",
    };

    assert.equal(classifyFileL0(moveFile)?.category, "rename_or_move");
    assert.equal(classifyFileL0(lockFile)?.category, "generated_or_noise");
    assert.equal(classifyFileL0(docFile)?.category, "doc_only");
    assert.equal(classifyFileL0(docFile, ["rename_or_move"])?.skipDeepCr, false);
    assert.equal(classifyFileL0(reqTxt), null);
    assert.equal(classifyFileL0(codeFile), null);
    assert.equal(classifyFileL0(noiseFile)?.category, "generated_or_noise");

    const store = await openMrStore({ env });
    try {
      const codeFp = computeFileFingerprint(url, codeFile);
      const smallNoise: MrFileDiff = {
        path: "src/banners.ts",
        oldPath: "src/banners.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const BANNER = 'a';\n+const BANNER = 'b';\n",
      };
      const noiseFp = computeFileFingerprint(url, smallNoise);

      const provider: ApiProviderConfig = {
        id: "mimo",
        name: "MiMo",
        preset: "mimo",
        protocol: "openai-compatible",
        base_url: "https://api.xiaomimimo.com/v1",
        models: ["mimo-v2-flash"],
        execution_models: [],
        implementation_models: [],
        investigation_models: [],
        review_models: [],
        triage_models: ["mimo-v2-flash"],
        disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
        mr_enabled: true,
        allowed_hosts: ["github.com"],
      };
      setProviderApiKey("mimo", "sk-mimo-triage", { env });
      const config: Config = {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        providers: { mimo: provider },
      };

      // Disallowed host fails hard-gate before any fetch
      let fetchCalls = 0;
      await assert.rejects(
        () =>
          runFunnelL1Triage({
            canonicalUrl: "https://evil.host/org/repo/pull/1",
            items: [{ file: codeFile, fingerprint: codeFp }],
            funnelConfig: {
              l0_enabled: true,
              l1_enabled: true,
              l1_provider_id: "mimo",
              filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
            },
            config,
            secrets: { env },
            store,
            fetchOverride: async () => {
              fetchCalls += 1;
              return new Response("{}", { status: 200 });
            },
          }),
        /not in provider "mimo" allowed_hosts/,
      );
      assert.equal(fetchCalls, 0);

      // Omission fail-open: response returns smallNoise only -> codeFile fails open to real_code and is NOT cached
      const partialRes = await runFunnelL1Triage({
        canonicalUrl: url,
        items: [
          { file: codeFile, fingerprint: codeFp },
          { file: smallNoise, fingerprint: noiseFp },
        ],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "mimo",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config,
        secrets: { env },
        store,
        fetchOverride: async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      files: [
                        {
                          path: "src/banners.ts",
                          category: "generated_or_noise",
                          priority: "skip",
                          reason: "Generated banner string",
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
      assert.equal(fetchCalls, 1);
      assert.equal(partialRes.triages[0].path, "src/auth.ts");
      assert.equal(partialRes.triages[0].category, "real_code");
      assert.equal(partialRes.triages[0].skipDeepCr, false);
      assert.equal(partialRes.triages[1].path, "src/banners.ts");
      assert.equal(partialRes.triages[1].skipDeepCr, true);

      // smallNoise is cached; codeFile was omitted so only codeFile is queried on second run
      const secondRes = await runFunnelL1Triage({
        canonicalUrl: url,
        items: [
          { file: codeFile, fingerprint: codeFp },
          { file: smallNoise, fingerprint: noiseFp },
        ],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "mimo",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config,
        secrets: { env },
        store,
        fetchOverride: async () => {
          fetchCalls += 1;
          return new Response("upstream error", { status: 500 });
        },
      });
      assert.equal(fetchCalls, 2);
      // HTTP 500 fails open to real_code for uncached codeFile while preserving cached smallNoise
      assert.equal(secondRes.triages[0].category, "real_code");
      assert.equal(secondRes.triages[0].skipDeepCr, false);
      assert.equal(secondRes.triages[1].category, "generated_or_noise");
      assert.equal(secondRes.triages[1].skipDeepCr, true);
      assert.ok(secondRes.error?.includes("HTTP 500"));

      // Snapshot & deleteMrData
      assert.equal(store.getMrStateSnapshot(url).fileTriages.length, 1);
      assert.equal(store.retainTriagesByFingerprint(url, []).length, 0);
      store.saveFileTriages(url, [partialRes.triages[1]]);
      assert.equal(store.listFileTriages(url).length, 1);
      store.deleteMrData(url);
      assert.equal(store.listFileTriages(url).length, 0);
    } finally {
      store.close();
    }
  });

  it("(e) integrates L0 -> L1 -> L2 into streamReviewMr with funnel_stage events, global provider synthesis, and streamReviewMrFile bypass", async () => {
    const { env } = isolatedEnv();
    const url = "https://github.com/org/repo/pull/202";
    const baseSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";

    const docFile: MrFileDiff = {
      path: "README.md",
      oldPath: "README.md",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n # App\n+Updated docs\n",
    };
    const lockFile: MrFileDiff = {
      path: "bun.lock",
      oldPath: "bun.lock",
      status: "M",
      plus: 2,
      minus: 1,
      patch: "@@ -1,1 +1,2 @@\n-old\n+new\n",
    };
    const bannerFile: MrFileDiff = {
      path: "src/constants.ts",
      oldPath: "src/constants.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const V = '1';\n+export const V = '2';\n",
    };
    const codeFile: MrFileDiff = {
      path: "src/core.ts",
      oldPath: "src/core.ts",
      status: "M",
      plus: 2,
      minus: 0,
      patch: "@@ -1,1 +1,3 @@\n export function run(x: any) {\n+  return x.foo;\n }\n",
    };

    const provider: ApiProviderConfig = {
      id: "deepseek",
      name: "DeepSeek Global",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: ["deepseek-reasoner"],
      triage_models: ["deepseek-chat"],
      disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };
    setProviderApiKey("deepseek", "sk-ds-global-key", { env });

    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: { deepseek: provider },
      mr: {
        ...normalizeMrConfig({}),
        enabled: true,
        synthesizer_enabled: false,
        funnel: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-chat",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
      },
    };

    // Synthesizes provider:deepseek into resolveAvailableEngines ONLY when configured & mr_enabled
    const available = resolveAvailableEngines(config, { env });
    const synthesized = available.find((e) => e.id === "provider:deepseek");
    assert.ok(synthesized);
    assert.equal(synthesized.available, true);
    assert.deepEqual(synthesized.candidateModels, ["deepseek-reasoner"]);

    const l2PromptPaths: string[][] = [];
    const fetchOverride: ReviewFetchLike = async (_reqUrl, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      if (body.model === "deepseek-chat") {
        // L1 triage call
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: [
                      {
                        path: "src/constants.ts",
                        category: "generated_or_noise",
                        priority: "skip",
                        reason: "Version bump constant only",
                      },
                      {
                        path: "src/core.ts",
                        category: "real_code",
                        priority: "high",
                        reason: "Core logic edit",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // L2 Deep CR call (deepseek-reasoner)
      const userJson = JSON.parse(body.messages[1].content) as {
        files: Array<{ path: string }>;
      };
      l2PromptPaths.push(userJson.files.map((f) => f.path));
      const sse = [
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: `${JSON.stringify({
                  type: "finding",
                  path: "src/core.ts",
                  hunk: 1,
                  side: "new",
                  newLine: 2,
                  risk: "medium",
                  reason: "Missing null check on x",
                  suggestion: "Check x != null",
                })}\n`,
              },
            },
          ],
        })}`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: `${JSON.stringify({
                  type: "file_reviewed",
                  path: "src/core.ts",
                  risk: "medium",
                  summary: "Checked core.ts",
                })}\n`,
              },
            },
          ],
        })}`,
        "data: [DONE]\n",
      ].join("\n\n");
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const store = await openMrStore({ env });
    try {
      const events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: url,
        baseSha,
        headSha,
        files: [docFile, lockFile, bannerFile, codeFile],
        config,
        secrets: { env },
        store,
        engineIds: ["provider:deepseek"],
        fetchOverride,
        env,
      })) {
        events.push(ev);
      }

      const speedEvents = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "token_speed" }> =>
          e.type === "token_speed" && e.stage === "prefilter",
      );
      assert.ok(speedEvents.length >= 2);
      assert.equal(speedEvents.at(-1)?.done, true);
      assert.equal(speedEvents.at(-1)?.engineId, "provider:deepseek");
      assert.equal(new Set(speedEvents.map(e => e.callId)).size, 1);

      const funnelEvents = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> => e.type === "funnel_stage",
      );
      assert.deepEqual(
        funnelEvents.map((e) => e.stage),
        ["l0", "l1_start", "l1_progress", "l1_progress", "l1_done", "l2_start"],
      );
      assert.equal(funnelEvents[0].totalFiles, 4);
      assert.equal(funnelEvents[0].l0Filtered, 2);
      assert.equal(funnelEvents[2].l1Done, 0);
      assert.equal(funnelEvents[2].l1Total, 2);
      assert.equal(funnelEvents[2].l1BatchIndex, 0);
      assert.equal(funnelEvents[2].l1TotalBatches, 1);
      assert.equal(funnelEvents[3].l1Done, 2);
      assert.equal(funnelEvents[3].l1Total, 2);
      assert.equal(funnelEvents[3].l1BatchIndex, 1);
      assert.equal(funnelEvents[3].l1Filtered, 1);
      assert.equal(funnelEvents[3].deepCrFiles, 1);
      assert.equal(funnelEvents[4].l1Filtered, 1);
      assert.equal(funnelEvents[5].deepCrFiles, 1);

      // Only real_code file src/core.ts was sent to L2
      assert.deepEqual(l2PromptPaths, [["src/core.ts"]]);

      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv);
      assert.deepEqual(doneEv.skippedFiles, ["README.md", "bun.lock", "src/constants.ts"]);

      // Single-file streamReviewMrFile bypasses funnel filtering for README.md
      let singleFileInvoked = false;
      const singleEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMrFile({
        canonicalUrl: url,
        baseSha,
        headSha,
        file: docFile,
        fingerprint: computeFileFingerprint(url, docFile),
        config,
        secrets: { env },
        store,
        engineIds: ["provider:deepseek"],
        env,
        fetchOverride: async () => {
          singleFileInvoked = true;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      items: [
                        {
                          hunk: 1,
                          side: "new",
                          newLine: 2,
                          risk: "none",
                          reason: "Doc checked",
                          suggestion: "No changes needed",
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
      })) {
        singleEvents.push(ev);
      }
      assert.equal(singleFileInvoked, true);
      assert.ok(singleEvents.some((e) => e.type === "engine_done"));
    } finally {
      store.close();
    }
  });

});
