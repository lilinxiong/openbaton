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

describe("MR Funnel CodeRabbit path_filters, cloud whitelist & disclaimer", () => {
  it("(f) injects .coderabbit.yaml reviews.path_filters cleanly for both untracked and tracked repos without altering CLI args or repoDir", async () => {
    const { env } = isolatedEnv();
    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };
    const codeFile: MrFileDiff = {
      path: "src/app.ts",
      oldPath: "src/app.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;\n",
    };

    // Case 1: Repository without .coderabbit.yaml -> untracked + info/exclude
    const repo1 = initTempGitRepo("https://github.com/org/repo.git");
    fs.mkdirSync(path.join(repo1, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo1, "src/app.ts"), "export const x = 1;\n", "utf8");
    runGit(repo1, ["add", "."]);
    runGit(repo1, ["commit", "-m", "base"]);
    const base1 = runGit(repo1, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo1, "src/app.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");
    runGit(repo1, ["add", "."]);
    runGit(repo1, ["commit", "-m", "head"]);
    const head1 = runGit(repo1, ["rev-parse", "HEAD"]);

    let seenArgs1: string[] = [];
    let seenYaml1 = "";
    let seenGitStatus1 = "dirty";
    await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/10",
      baseSha: base1,
      headSha: head1,
      files: [codeFile],
      excludedPaths: ["README.md", "package-lock.json"],
      repoDir: repo1,
      config,
      env,
      cliRunnerOverride: async (req) => {
        seenArgs1 = [...req.args];
        seenYaml1 = fs.readFileSync(path.join(req.cwd!, ".coderabbit.yaml"), "utf8");
        seenGitStatus1 = runGit(req.cwd!, ["status", "--porcelain"]);
        return { exitCode: 0, stdout: `${JSON.stringify({ type: "complete" })}\n`, stderr: "" };
      },
    });
    assert.deepEqual(seenArgs1, ["review", "--agent", "--fresh", "--base-commit", base1]);
    assert.equal(seenGitStatus1, "");
    assert.ok(seenYaml1.includes("reviews:"));
    assert.ok(seenYaml1.includes("path_filters:"));
    assert.ok(seenYaml1.includes('"!README.md"'));
    assert.ok(seenYaml1.includes('"!package-lock.json"'));
    assert.equal(fs.existsSync(path.join(repo1, ".coderabbit.yaml")), false);
    assert.equal(runGit(repo1, ["status", "--porcelain"]), "");

    // Case 2: Repository with tracked .coderabbit.yaml -> merge + git update-index --skip-worktree
    const repo2 = initTempGitRepo("https://github.com/org/repo.git");
    const originalYaml = [
      'language: "zh-CN"',
      "reviews:",
      "  profile: assertive",
      "  path_filters:",
      '    - "src/**"',
      "",
    ].join("\n");
    fs.writeFileSync(path.join(repo2, ".coderabbit.yaml"), originalYaml, "utf8");
    fs.mkdirSync(path.join(repo2, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo2, "src/app.ts"), "export const x = 1;\n", "utf8");
    runGit(repo2, ["add", "."]);
    runGit(repo2, ["commit", "-m", "base"]);
    const base2 = runGit(repo2, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo2, "src/app.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");
    runGit(repo2, ["add", "."]);
    runGit(repo2, ["commit", "-m", "head"]);
    const head2 = runGit(repo2, ["rev-parse", "HEAD"]);

    let seenArgs2: string[] = [];
    let seenYaml2 = "";
    let seenGitStatus2 = "dirty";
    await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/11",
      baseSha: base2,
      headSha: head2,
      files: [codeFile],
      excludedPaths: ["README.md"],
      repoDir: repo2,
      config,
      env,
      cliRunnerOverride: async (req) => {
        seenArgs2 = [...req.args];
        seenYaml2 = fs.readFileSync(path.join(req.cwd!, ".coderabbit.yaml"), "utf8");
        seenGitStatus2 = runGit(req.cwd!, ["status", "--porcelain"]);
        return { exitCode: 0, stdout: `${JSON.stringify({ type: "complete" })}\n`, stderr: "" };
      },
    });
    assert.deepEqual(seenArgs2, ["review", "--agent", "--fresh", "--base-commit", base2]);
    assert.equal(seenGitStatus2, "");
    assert.ok(seenYaml2.includes('language: "zh-CN"'));
    assert.ok(seenYaml2.includes("profile: assertive"));
    assert.ok(seenYaml2.includes('"src/**"'));
    assert.ok(seenYaml2.includes('"!README.md"'));
    assert.equal(fs.readFileSync(path.join(repo2, ".coderabbit.yaml"), "utf8"), originalYaml);
    assert.equal(runGit(repo2, ["status", "--porcelain"]), "");
  });

  it("(g) unifies global one-time disclaimer and PUT /api/mr/cloud-whitelist sync & removal across CodeRabbit and providers", async () => {
    const { cwd, env } = isolatedEnv();

    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        plugins: {
          coderabbit: {
            enabled: false,
            allowed_hosts: [],
          },
        },
        providers: {
          mimo: {
            id: "mimo",
            name: "Xiaomi MiMo",
            preset: "mimo",
            protocol: "openai-compatible",
            base_url: "https://api.xiaomimimo.com/v1",
            models: ["mimo-v2-flash"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: ["mimo-v2-flash"],
            triage_models: ["mimo-v2-flash"],
            allowed_hosts: [],
          },
        },
      },
      { env },
    );

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
    });
    openServers.push(ui);

    // Reject addHost before disclaimer is accepted
    const preDiscRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "github.com",
        },
      }),
    });
    assert.equal(preDiscRes.status, 400);

    // Accept global disclaimer once via POST /api/providers/accept-disclaimer
    const acceptRes = await fetch(`${ui.origin}/api/providers/accept-disclaimer`, {
      method: "POST",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(acceptRes.status, 200);
    const acceptJson = (await acceptRes.json()) as {
      ok: boolean;
      thirdPartyDisclaimerAcceptedAt: string;
    };
    assert.equal(acceptJson.ok, true);
    assert.ok(acceptJson.thirdPartyDisclaimerAcceptedAt);

    // Both GET /api/providers and GET /api/plugins expose thirdPartyDisclaimerAcceptedAt
    const providersRes = await fetch(`${ui.origin}/api/providers`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const providersJson = (await providersRes.json()) as {
      thirdPartyDisclaimerAcceptedAt: string | null;
      providers: Array<{ id: string; disclaimer_accepted_at?: string }>;
    };
    assert.equal(
      providersJson.thirdPartyDisclaimerAcceptedAt,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );
    assert.equal(
      providersJson.providers[0]?.disclaimer_accepted_at,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );

    const pluginsRes = await fetch(`${ui.origin}/api/plugins`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const pluginsJson = (await pluginsRes.json()) as {
      thirdPartyDisclaimerAcceptedAt: string | null;
      plugins: { coderabbit: { config: { disclaimer_accepted_at?: string } } };
    };
    assert.equal(
      pluginsJson.thirdPartyDisclaimerAcceptedAt,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );
    assert.equal(
      pluginsJson.plugins.coderabbit.config.disclaimer_accepted_at,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );

    // Strict double-confirm & non-wildcard validation on PUT /api/mr/cloud-whitelist
    const wildcardRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "*.github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "*.github.com",
        },
      }),
    });
    assert.equal(wildcardRes.status, 400);

    const mismatchRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "gitlab.com",
        },
      }),
    });
    assert.equal(mismatchRes.status, 400);

    // Valid addHost syncs into cloud_allowed_hosts, plugins.coderabbit, and all providers
    const addRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "github.com",
        },
      }),
    });
    assert.equal(addRes.status, 200);
    const addJson = (await addRes.json()) as {
      ok: boolean;
      cloudAllowedHosts: string[];
      thirdPartyDisclaimerAcceptedAt: string | null;
    };
    assert.deepEqual(addJson.cloudAllowedHosts, ["github.com"]);
    assert.equal(
      addJson.thirdPartyDisclaimerAcceptedAt,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );

    const afterAddCfg = loadConfig(cwd, { env });
    assert.deepEqual(afterAddCfg.cloud_allowed_hosts, ["github.com"]);
    assert.deepEqual(afterAddCfg.plugins?.coderabbit?.allowed_hosts, ["github.com"]);
    assert.deepEqual(afterAddCfg.providers?.mimo?.allowed_hosts, ["github.com"]);

    // Creating a new provider automatically inherits global disclaimer & cloud_allowed_hosts
    const createDeepseekRes = await fetch(`${ui.origin}/api/providers/deepseek`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        name: "DeepSeek",
        preset: "deepseek",
        protocol: "openai-compatible",
        base_url: "https://api.deepseek.com/v1",
        models: ["deepseek-chat"],
        review_models: ["deepseek-chat"],
      }),
    });
    assert.equal(createDeepseekRes.status, 200);
    const createdDeepseek = (await createDeepseekRes.json()) as {
      provider: { disclaimer_accepted_at?: string; allowed_hosts: string[] };
    };
    assert.equal(
      createdDeepseek.provider.disclaimer_accepted_at,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );
    assert.deepEqual(createdDeepseek.provider.allowed_hosts, ["github.com"]);

    // removeHost revokes immediately everywhere
    const removeRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ removeHost: "github.com" }),
    });
    assert.equal(removeRes.status, 200);
    const removeJson = (await removeRes.json()) as { cloudAllowedHosts: string[] };
    assert.deepEqual(removeJson.cloudAllowedHosts, []);

    const afterRemoveCfg = loadConfig(cwd, { env });
    assert.deepEqual(afterRemoveCfg.cloud_allowed_hosts ?? [], []);
    assert.deepEqual(afterRemoveCfg.plugins?.coderabbit?.allowed_hosts, []);
    assert.deepEqual(afterRemoveCfg.providers?.mimo?.allowed_hosts, []);
    assert.deepEqual(afterRemoveCfg.providers?.deepseek?.allowed_hosts, []);
  });


  it("inherits unified cloud whitelist and disclaimer across global providers (Kimi) and L1 triage when only coderabbit has the host", async () => {
    const { env } = isolatedEnv();
    const repoDir = initTempGitRepo("https://gitlab.example.com/team/app.git");
    setProviderApiKey("kimi", "sk-kimi-unified-test", { env });

    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["gitlab.example.com"],
        },
      },
      providers: {
        kimi: {
          id: "kimi",
          name: "Kimi",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.kimi.com/coding/v1",
          models: ["kimi-k2"],
          execution_models: ["kimi-k2"],
          implementation_models: [],
          investigation_models: [],
          review_models: ["kimi-k2"],
          triage_models: ["kimi-k2"],
          mr_enabled: true,
          allowed_hosts: [],
        },
      },
      mr: {
        ...normalizeMrConfig({
          enabled: true,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "kimi",
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
        }),
      },
    };

    // resolveAvailableEngines inherits global disclaimer and unified allowed_hosts
    const engines = resolveAvailableEngines(config, { env });
    const kimiEngine = engines.find((e) => e.id === "provider:kimi");
    assert.ok(kimiEngine);
    assert.equal(kimiEngine.available, true, kimiEngine.unavailableReason);

    // assertProviderHostAllowed accepts host inherited from plugins.coderabbit.allowed_hosts and still denies unlisted hosts
    assert.doesNotThrow(() =>
      assertProviderHostAllowed({
        provider: config.providers!.kimi,
        canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/9",
        repoDir,
        config,
      }),
    );
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: config.providers!.kimi,
          canonicalUrl: "https://unlisted.example.org/team/app/-/merge_requests/9",
          config,
        }),
      /not in provider "kimi" allowed_hosts/,
    );

    // L1 triage + Deep CR both succeed with inherited whitelist
    const codeFile: MrFileDiff = {
      path: "src/app.ts",
      oldPath: "src/app.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = 2;",
    };
    const l1Res = await runFunnelL1Triage({
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/9",
      repoDir,
      items: [{ file: codeFile, fingerprint: "fp-1" }],
      funnelConfig: config.mr!.funnel!,
      config,
      secrets: { env },
      fetchOverride: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: [
                      {
                        path: "src/app.ts",
                        category: "real_code",
                        priority: "high",
                        reason: "业务逻辑变更",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(l1Res.error, undefined);
    assert.equal(l1Res.triages[0]?.category, "real_code");

    const { invokeReviewEngine } = await import("../src/lib/mr/engines.js");
    const l2Res = await invokeReviewEngine({
      engine: kimiEngine,
      config,
      secrets: { env },
      systemPrompt: "Review",
      userPrompt: "Diff",
      jsonSchema: { type: "object" },
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/9",
      repoDir,
      fetchOverride: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ items: [] }) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(l2Res.model, "kimi-k2");
  });

});
