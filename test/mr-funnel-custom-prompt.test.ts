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

describe("MR Funnel custom_prompt config, prompt injection, and cache invalidation", () => {
  it("round-trips mr.funnel.custom_prompt in TOML and /api/mr/config while preserving byte-identical TOML when unset", async () => {
    const { cwd, env } = isolatedEnv();

    // Unset custom_prompt remains omitted and preserves byte-identical TOML
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        mr: normalizeMrConfig({
          enabled: true,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "generated_or_noise"],
            custom_prompt: "   \n  ",
          },
        }),
      },
      { env },
    );
    const beforeRaw = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.equal(beforeRaw.includes("custom_prompt"), false);
    const loadedEmpty = loadConfig(cwd, { env });
    assert.equal("custom_prompt" in (loadedEmpty.mr?.funnel ?? {}), false);
    saveConfig(cwd, loadedEmpty, { env });
    assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8"), beforeRaw);

    // Non-empty custom_prompt (multiline) round-trips in TOML cleanly
    const customRule = "Exclude **/testdata/**\nExclude **/mocks/**";
    saveConfig(
      cwd,
      {
        ...loadedEmpty,
        mr: normalizeMrConfig({
          ...loadedEmpty.mr,
          funnel: {
            ...loadedEmpty.mr!.funnel!,
            custom_prompt: `  ${customRule}  `,
          },
        }),
      },
      { env },
    );
    const loadedWithPrompt = loadConfig(cwd, { env });
    assert.equal(loadedWithPrompt.mr?.funnel?.custom_prompt, customRule);

    assert.throws(
      () =>
        normalizeMrConfig({
          funnel: { custom_prompt: 42 },
        }),
      /mr\.funnel\.custom_prompt must be a string/,
    );

    // PUT / GET /api/mr/config round-trip, partial preserve, clear, and 400 validation
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    const getInitial = await fetch(`${ui.origin}/api/mr/config`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(getInitial.status, 200);
    const initialBody = (await getInitial.json()) as {
      config: { funnel?: { custom_prompt?: string } };
    };
    assert.equal(initialBody.config.funnel?.custom_prompt, customRule);

    const nextRule = "Exclude **/generated/** and *.pb.go";
    const putUpdate = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "generated_or_noise"],
            custom_prompt: `  ${nextRule}  `,
          },
        },
      }),
    });
    assert.equal(putUpdate.status, 200);
    const updatedBody = (await putUpdate.json()) as {
      config: { funnel?: { custom_prompt?: string } };
    };
    assert.equal(updatedBody.config.funnel?.custom_prompt, nextRule);

    // Partial PUT /api/mr/config without funnel preserves funnel.custom_prompt
    const putPartial = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: { diff_font_size: 15 },
      }),
    });
    assert.equal(putPartial.status, 200);
    const partialBody = (await putPartial.json()) as {
      config: { diff_font_size?: number; funnel?: { custom_prompt?: string } };
    };
    assert.equal(partialBody.config.diff_font_size, 15);
    assert.equal(partialBody.config.funnel?.custom_prompt, nextRule);

    // Clearing with empty string removes funnel.custom_prompt
    const putClear = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "generated_or_noise"],
            custom_prompt: "",
          },
        },
      }),
    });
    assert.equal(putClear.status, 200);
    const clearedBody = (await putClear.json()) as {
      config: { funnel?: { custom_prompt?: string } };
    };
    assert.equal("custom_prompt" in (clearedBody.config.funnel ?? {}), false);
    assert.equal("custom_prompt" in (loadConfig(cwd, { env }).mr?.funnel ?? {}), false);

    // Invalid non-string funnel.custom_prompt returns 400
    const putInvalid = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            custom_prompt: 123,
          },
        },
      }),
    });
    assert.equal(putInvalid.status, 400);
  });

  it("injects custom_prompt into L1 system prompt and invalidates SQLite cache by prompt hash", async () => {
    clearOpenAiTemperatureCompatCache();
    const { env } = isolatedEnv();
    const url = "https://github.com/org/repo/pull/950";
    const store = await openMrStore({ env });
    try {
      const provider: ApiProviderConfig = {
        id: "mimo",
        name: "Xiaomi MiMo",
        preset: "mimo",
        protocol: "openai-compatible",
        base_url: "https://api.xiaomimimo.com/v1",
        models: ["mimo-v2-flash"],
        execution_models: [],
        implementation_models: [],
        investigation_models: [],
        review_models: [],
        triage_models: ["mimo-v2-flash"],
        disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
        mr_enabled: true,
        allowed_hosts: ["github.com"],
      };
      setProviderApiKey("mimo", "sk-mimo-custom-prompt", { env });
      const config: Config = {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        providers: { mimo: provider },
      };

      const targetFile: MrFileDiff = {
        path: "src/testdata/fixture_helper.ts",
        oldPath: "src/testdata/fixture_helper.ts",
        status: "M",
        plus: 3,
        minus: 0,
        patch: "@@ -1,1 +1,4 @@\n export const a = 1;\n+export const b = 2;",
      };
      const targetFp = computeFileFingerprint(url, targetFile);

      // Baseline prompt version, schema & system prompt remain unchanged when custom_prompt is unset/empty
      assert.equal(resolveL1PromptVersion(undefined), L1_TRIAGE_PROMPT_VERSION);
      assert.equal(resolveL1PromptVersion("   \n "), L1_TRIAGE_PROMPT_VERSION);
      assert.equal(
        buildL1TriageSystemPrompt({
          l0_enabled: true,
          l1_enabled: true,
          filter_categories: ["doc_only", "generated_or_noise"],
        }),
        L1_TRIAGE_SYSTEM_PROMPT,
      );
      const baseSchemaEnum = (
        buildL1TriageSchema(false) as {
          properties: { files: { items: { properties: { category: { enum: string[] } } } } };
        }
      ).properties.files.items.properties.category.enum;
      assert.equal(baseSchemaEnum.includes("custom_exclusion"), false);
      const customSchemaEnum = (
        buildL1TriageSchema(true) as {
          properties: { files: { items: { properties: { category: { enum: string[] } } } } };
        }
      ).properties.files.items.properties.category.enum;
      assert.equal(customSchemaEnum.includes("custom_exclusion"), true);

      // Legacy unversioned cache entry (prompt_version = NULL) stays warm when custom_prompt is unset
      store.saveFileTriages(url, [
        {
          canonicalUrl: url,
          path: targetFile.path,
          fingerprint: targetFp,
          layer: "l1",
          category: "real_code",
          priority: "medium",
          skipDeepCr: false,
          reason: "Legacy cached real_code",
          providerId: "mimo",
          model: "mimo-v2-flash",
          updatedAt: Date.now(),
        },
      ]);

      const capturedSystemPrompts: string[] = [];
      let fetchCalls = 0;
      const runWithPrompt = async (
        customPrompt?: string,
        filterCategories: Array<"doc_only" | "rename_or_move" | "generated_or_noise"> = [
          "doc_only",
          "generated_or_noise",
        ],
        options?: { forceCustomExclusionWithoutPrompt?: boolean },
      ) =>
        runFunnelL1Triage({
          canonicalUrl: url,
          items: [{ file: targetFile, fingerprint: targetFp }],
          funnelConfig: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "mimo",
            filter_categories: filterCategories,
            ...(customPrompt !== undefined ? { custom_prompt: customPrompt } : {}),
          },
          config,
          secrets: { env },
          store,
          fetchOverride: async (_reqUrl, init) => {
            fetchCalls += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              messages?: Array<{ role?: string; content?: string }>;
            };
            const sysMsg = body.messages?.find((m) => m.role === "system")?.content ?? "";
            capturedSystemPrompts.push(sysMsg);
            const activePrompt = customPrompt?.trim();
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        files: [
                          activePrompt
                            ? {
                                path: targetFile.path,
                                category: "custom_exclusion",
                                priority: "skip",
                                reason: `Matched custom exclusion rule: ${activePrompt}`,
                              }
                            : options?.forceCustomExclusionWithoutPrompt
                              ? {
                                  path: targetFile.path,
                                  category: "custom_exclusion",
                                  priority: "skip",
                                  reason: "Unexpected custom_exclusion without active prompt",
                                }
                              : {
                                  path: targetFile.path,
                                  category: "real_code",
                                  priority: "medium",
                                  reason: "Standard real_code without custom rule",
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

      // 1) Empty custom_prompt hits legacy warm cache (0 LLM calls)
      const warmRes = await runWithPrompt(undefined);
      assert.equal(fetchCalls, 0);
      assert.equal(warmRes.cachedCount, 1);
      assert.equal(warmRes.triages[0].skipDeepCr, false);

      // 2) Setting custom_prompt Rule A misses legacy cache, injects section, uses l1-v2-cp-* & custom_exclusion
      const ruleA = "Exclude anything under src/testdata/**";
      const hashA = resolveL1PromptVersion(ruleA);
      assert.ok(hashA.startsWith("l1-v2-cp-"));
      assert.notEqual(hashA, L1_TRIAGE_PROMPT_VERSION);
      assert.equal(resolveL1PromptVersion(`  ${ruleA}  `), hashA);

      const resA1 = await runWithPrompt(ruleA);
      assert.equal(fetchCalls, 1);
      assert.equal(resA1.analyzedCount, 1);
      assert.equal(resA1.triages[0].skipDeepCr, true);
      assert.equal(resA1.triages[0].category, "custom_exclusion");
      assert.equal(resA1.triages[0].priority, "skip");
      assert.equal(resA1.triages[0].promptVersion, hashA);
      assert.equal(resA1.triages[0].fingerprint, targetFp);
      assert.ok(capturedSystemPrompts[0].includes("## User Custom Exclusion Rules"));
      assert.ok(capturedSystemPrompts[0].includes(ruleA));
      assert.ok(capturedSystemPrompts[0].includes("custom_exclusion"));
      assert.ok(capturedSystemPrompts[0].includes("skip_deep_cr: true"));

      // Entry retains pure file fingerprint so retainTriagesByFingerprint does not drop it
      assert.equal(
        store.retainTriagesByFingerprint(url, [{ path: targetFile.path, fingerprint: targetFp }]).length,
        1,
      );

      // 3) Re-running with equivalent trimmed Rule A hits SQLite cache & preserves custom_exclusion + skipDeepCr
      const resA2 = await runWithPrompt(`  ${ruleA}\n`);
      assert.equal(fetchCalls, 1);
      assert.equal(resA2.cachedCount, 1);
      assert.equal(resA2.triages[0].category, "custom_exclusion");
      assert.equal(resA2.triages[0].skipDeepCr, true);

      // 4) Changing custom_prompt to Rule B with empty filter_categories still skips custom_exclusion matches
      const ruleB = "Exclude fixture helpers regardless of standard filter checkboxes";
      const hashB = resolveL1PromptVersion(ruleB);
      assert.notEqual(hashB, hashA);
      assert.ok(hashB.startsWith("l1-v2-cp-"));

      const resB = await runWithPrompt(ruleB, []);
      assert.equal(fetchCalls, 2);
      assert.equal(resB.analyzedCount, 1);
      assert.equal(resB.triages[0].category, "custom_exclusion");
      assert.equal(resB.triages[0].skipDeepCr, true);
      assert.equal(resB.triages[0].promptVersion, hashB);
      assert.ok(capturedSystemPrompts[1].includes("## User Custom Exclusion Rules"));
      assert.ok(capturedSystemPrompts[1].includes(ruleB));
      assert.ok(capturedSystemPrompts[1].includes("custom_exclusion"));

      // 5) Clearing custom_prompt back to empty invalidates Rule B cache, restores baseline prompt, and fails open if custom_exclusion is emitted without a prompt
      const resCleared = await runWithPrompt("", ["doc_only", "generated_or_noise"], {
        forceCustomExclusionWithoutPrompt: true,
      });
      assert.equal(fetchCalls, 3);
      assert.equal(resCleared.analyzedCount, 1);
      assert.equal(resCleared.triages[0].skipDeepCr, false);
      assert.equal(resCleared.triages[0].promptVersion, L1_TRIAGE_PROMPT_VERSION);
      assert.equal(capturedSystemPrompts[2], L1_TRIAGE_SYSTEM_PROMPT);
    } finally {
      store.close();
    }
  });


  it("invalidates L1 triage SQLite cache when l1_provider_id or l1_model changes", async () => {
    const { env } = isolatedEnv();
    const store = await openMrStore({ env });
    const url = "https://github.com/org/repo/pull/950";
    const file: MrFileDiff = {
      path: "src/triage.ts",
      oldPath: "src/triage.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-const x = 1;\n+const x = 2;",
    };
    const fp = computeFileFingerprint(url, file);
    setProviderApiKey("deepseek", "sk-ds-l1", { env });
    setProviderApiKey("kimi", "sk-kimi-l1", { env });

    const cfg: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: {
        deepseek: {
          id: "deepseek",
          name: "DeepSeek",
          preset: "deepseek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          enabled: true,
          mr_enabled: true,
          models: ["deepseek-chat", "deepseek-reasoner"],
          triage_models: ["deepseek-chat", "deepseek-reasoner"],
          review_models: ["deepseek-chat"],
          execution_models: [],
          implementation_models: [],
          investigation_models: [],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
        kimi: {
          id: "kimi",
          name: "Kimi",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.moonshot.cn/v1",
          enabled: true,
          mr_enabled: true,
          models: ["moonshot-v1-auto"],
          triage_models: ["moonshot-v1-auto"],
          review_models: ["moonshot-v1-auto"],
          execution_models: [],
          implementation_models: [],
          investigation_models: [],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };

    let fetchCalls = 0;
    const fakeFetch: ReviewFetchLike = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  files: [
                    {
                      path: file.path,
                      category: "real_code",
                      priority: "high",
                      reason: "logic change",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-chat",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 1);

      // Same provider + model -> cache hit (0 fetches)
      const hitRes = await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-chat",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 1);
      assert.equal(hitRes.cachedCount, 1);

      // Changing l1_model invalidates cache -> 1 new fetch
      await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-reasoner",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 2);

      // Changing l1_provider_id invalidates cache -> 1 new fetch
      await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "kimi",
          l1_model: "moonshot-v1-auto",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 3);
    } finally {
      store.close();
    }
  });
});
