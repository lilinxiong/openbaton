import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import { getCliAdapter } from "../src/adapters/registry.js";
import { discoverAdapterManifests, validateAdapterManifest } from "../src/adapters/sdk.js";
import { runConfig } from "../src/commands/config.js";
import { initProject } from "../src/commands/init.js";
import { startUiServer, type UiServer } from "../src/commands/ui.js";
import { runUninstall } from "../src/commands/uninstall.js";
import { updateProject } from "../src/commands/update.js";
import { loadConfig, normalizeConfig, saveConfig } from "../src/lib/config.js";
import {
  BATON_AUTO_END,
  BATON_AUTO_START,
  hostAutoTriggerRuleFile,
  hostSkillDest,
  syncHostAutoTrigger,
} from "../src/lib/hosts.js";
import { readInstallManifest } from "../src/lib/install-manifest.js";
import { configPath, hostHome } from "../src/lib/paths.js";
import type { MultiSelectPromptOptions, SelectPrompt, SelectPromptOptions } from "../src/lib/prompt.js";
import { FIXTURE_ALPHA } from "./home.js";

const openServers: UiServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (openServers.length) {
    const server = openServers.pop()!;
    await server.close();
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function isolated(): { home: string; cwd: string; env: NodeJS.ProcessEnv } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-auto-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-auto-cwd-"));
  tempDirs.push(home, cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.BATON_ADAPTER_PATHS;
  delete env.BATON_HOST;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.CODEX_THREAD_ID;
  return { home, cwd, env };
}

function makeCatalog(cli: string) {
  return {
    cli,
    adapter_id: cli,
    version: "test",
    models: ["model-a", "model-b"].map((id) => ({
      id,
      model: id,
      display_name: id,
      description: "",
      hidden: false,
      reasoning_efforts: [],
      default_reasoning_effort: null,
      input_modalities: [],
      additional_speed_tiers: [],
      service_tiers: [],
      default_service_tier: null,
      is_default: false,
    })),
  };
}

describe("auto_trigger feature", () => {
  it("normalizes and serializes auto_trigger only when true while keeping schema_version = 4", () => {
    const { cwd, env } = isolated();

    const omitted = normalizeConfig({
      cli: { agy: { enabled: true, execution_models: ["m1"] } },
    });
    assert.equal(omitted.schema_version, 4);
    assert.deepEqual(omitted.cli.agy, { enabled: true, execution_models: ["m1"] });

    const falseVal = normalizeConfig({
      cli: { agy: { enabled: true, auto_trigger: false, execution_models: ["m1"] } },
    });
    assert.deepEqual(falseVal.cli.agy, { enabled: true, execution_models: ["m1"] });

    saveConfig(cwd, falseVal, { env });
    assert.doesNotMatch(fs.readFileSync(configPath(cwd, { env }), "utf8"), /auto_trigger/);

    const trueVal = normalizeConfig({
      cli: { agy: { enabled: true, auto_trigger: true, execution_models: ["m1"] } },
    });
    assert.equal(trueVal.cli.agy?.auto_trigger, true);
    saveConfig(cwd, trueVal, { env });
    assert.match(fs.readFileSync(configPath(cwd, { env }), "utf8"), /auto_trigger = true/);
    assert.equal(loadConfig(cwd, { env }).cli.agy?.auto_trigger, true);
  });

  it("validates adapter manifest auto_trigger contract and exposes it on CliHostMetadata", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const manifests = discoverAdapterManifests(env);
    const agyManifest = manifests.find((m) => m.adapter.id === "agy");
    const codexManifest = manifests.find((m) => m.adapter.id === "codex");
    assert.deepEqual(agyManifest?.auto_trigger, {
      rule_destination: ".gemini/config/rules/baton-auto.md",
      rule_mode: "file",
      skill_ref: "/baton",
    });
    assert.deepEqual(codexManifest?.auto_trigger, {
      rule_destination: ".codex/AGENTS.md",
      rule_mode: "managed_block",
      skill_policy_file: "agents/openai.yaml",
      skill_ref: "$baton",
    });

    assert.deepEqual(getCliAdapter("agy", env).host.autoTrigger, {
      ruleDestination: ".gemini/config/rules/baton-auto.md",
      ruleMode: "file",
      skillRef: "/baton",
    });
    assert.deepEqual(getCliAdapter("codex", env).host.autoTrigger, {
      ruleDestination: ".codex/AGENTS.md",
      ruleMode: "managed_block",
      skillPolicyFile: "agents/openai.yaml",
      skillRef: "$baton",
    });

    const baseManifest = JSON.parse(fs.readFileSync(path.join(FIXTURE_ALPHA, "adapter.json"), "utf8")) as Record<string, unknown>;
    assert.equal(validateAdapterManifest(baseManifest, FIXTURE_ALPHA).auto_trigger, undefined);
    assert.throws(
      () => validateAdapterManifest({ ...baseManifest, auto_trigger: { rule_destination: "../escape.md", rule_mode: "file" } }, FIXTURE_ALPHA),
      /relative and traversal-free/,
    );
    assert.throws(
      () => validateAdapterManifest({ ...baseManifest, auto_trigger: { rule_destination: "rules/a.md", rule_mode: "invalid" } }, FIXTURE_ALPHA),
      /unsupported auto_trigger\.rule_mode/,
    );
    assert.throws(
      () => validateAdapterManifest({ ...baseManifest, auto_trigger: { rule_destination: "rules/a.md", rule_mode: "file", extra: "bad" } }, FIXTURE_ALPHA),
      /unknown auto_trigger field extra/,
    );
    assert.throws(
      () => validateAdapterManifest({ ...baseManifest, auto_trigger: { rule_destination: "rules/a.md", rule_mode: "file", skill_policy_file: "/abs.yaml" } }, FIXTURE_ALPHA),
      /relative and traversal-free/,
    );
  });

  it("toggles AGY rule file & SKILL.md on and off while listing only configured workmodes", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const agySkill = hostSkillDest("agy", { cwd, env });
    const agyRule = hostAutoTriggerRuleFile("agy", { cwd, env })!;
    const templateSkill = fs.readFileSync(agySkill, "utf8");
    assert.match(templateSkill, /disable-model-invocation:\s*true/);
    assert.equal(fs.existsSync(agyRule), false);

    // Enable with only implementation and review pools configured
    const activeConfig = normalizeConfig({
      cli: {
        agy: {
          enabled: true,
          auto_trigger: true,
          implementation_models: ["model-a"],
          review_models: ["model-b"],
        },
      },
    });
    syncHostAutoTrigger(cwd, activeConfig, { env });

    const activeSkill = fs.readFileSync(agySkill, "utf8");
    assert.doesNotMatch(activeSkill, /disable-model-invocation:\s*true/);
    assert.match(activeSkill, /implementation, review/);
    assert.doesNotMatch(activeSkill, /Apply only after an explicit request to use Baton/);
    assert.doesNotMatch(activeSkill, /When the user explicitly invokes Baton in Antigravity/);
    assert.match(activeSkill, /When Baton is activated in Antigravity \(explicitly or via the Baton auto-trigger/);
    assert.match(activeSkill, /automatically when a task matches/);

    assert.equal(fs.existsSync(agyRule), true);
    assert.match(fs.readFileSync(agyRule, "utf8"), /^---\ntrigger: always_on\n/);
    const ruleText = fs.readFileSync(agyRule, "utf8");
    const lineCount = ruleText.trimEnd().split("\n").length;
    assert.ok(lineCount >= 12 && lineCount <= 26, `expected concise rule, got ${lineCount} lines`);
    assert.match(ruleText, /`implementation`:/);
    assert.match(ruleText, /`review`:/);
    assert.doesNotMatch(ruleText, /`execution`:/);
    assert.doesNotMatch(ruleText, /`investigation`:/);
    assert.match(ruleText, /\/baton/);
    assert.match(ruleText, /Pure conceptual Q&A/);
    assert.match(ruleText, /opts out/);

    // Toggle off -> restores SKILL.md and deletes baton-auto.md
    syncHostAutoTrigger(
      cwd,
      normalizeConfig({
        cli: {
          agy: {
            enabled: true,
            auto_trigger: false,
            implementation_models: ["model-a"],
            review_models: ["model-b"],
          },
        },
      }),
      { env },
    );
    assert.equal(fs.readFileSync(agySkill, "utf8"), templateSkill);
    assert.equal(fs.existsSync(agyRule), false);
  });

  it("toggles Codex AGENTS.md managed block and openai.yaml while preserving user AGENTS.md content", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const codexSkill = hostSkillDest("codex", { cwd, env });
    const codexPolicy = path.join(path.dirname(codexSkill), "agents/openai.yaml");
    const codexAgents = path.join(hostHome(env), ".codex/AGENTS.md");
    const templateSkill = fs.readFileSync(codexSkill, "utf8");
    const templatePolicy = fs.readFileSync(codexPolicy, "utf8");

    const userContent = "# Personal Codex Instructions\n\nKeep answers concise.\n";
    fs.mkdirSync(path.dirname(codexAgents), { recursive: true });
    fs.writeFileSync(codexAgents, userContent, "utf8");

    const activeConfig = normalizeConfig({
      cli: {
        codex: {
          enabled: true,
          auto_trigger: true,
          execution_models: ["model-a"],
        },
      },
    });
    syncHostAutoTrigger(cwd, activeConfig, { env });

    assert.match(fs.readFileSync(codexPolicy, "utf8"), /allow_implicit_invocation:\s*true/);
    assert.match(fs.readFileSync(codexSkill, "utf8"), /execution/);
    assert.doesNotMatch(fs.readFileSync(codexSkill, "utf8"), /Apply only after an explicit request to use Baton/);

    const agentsWithBlock = fs.readFileSync(codexAgents, "utf8");
    assert.ok(agentsWithBlock.startsWith("# Personal Codex Instructions\n\nKeep answers concise.\n\n"));
    assert.ok(agentsWithBlock.includes(BATON_AUTO_START));
    assert.ok(agentsWithBlock.includes(BATON_AUTO_END));
    assert.match(agentsWithBlock, /`execution`:/);
    assert.match(agentsWithBlock, /\$baton/);

    // Re-running sync with updated modes is idempotent (only one managed block)
    const updatedConfig = normalizeConfig({
      cli: {
        codex: {
          enabled: true,
          auto_trigger: true,
          investigation_models: ["model-b"],
        },
      },
    });
    syncHostAutoTrigger(cwd, updatedConfig, { env });
    const updatedAgents = fs.readFileSync(codexAgents, "utf8");
    assert.equal(updatedAgents.split(BATON_AUTO_START).length - 1, 1);
    assert.match(updatedAgents, /`investigation`:/);
    assert.doesNotMatch(updatedAgents, /`execution`:/);

    // Toggle off -> restores SKILL.md & openai.yaml and strips only managed block
    syncHostAutoTrigger(
      cwd,
      normalizeConfig({
        cli: {
          codex: {
            enabled: true,
            auto_trigger: false,
            investigation_models: ["model-b"],
          },
        },
      }),
      { env },
    );
    assert.equal(fs.readFileSync(codexSkill, "utf8"), templateSkill);
    assert.equal(fs.readFileSync(codexPolicy, "utf8"), templatePolicy);
    assert.equal(fs.readFileSync(codexAgents, "utf8"), userContent);
  });

  it("disables auto-trigger when enabled=false or all workmode pools are empty, and skips uninstalled hosts", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const agyRule = hostAutoTriggerRuleFile("agy", { cwd, env })!;
    const codexPolicy = path.join(path.dirname(hostSkillDest("codex", { cwd, env })), "agents/openai.yaml");
    const codexAgents = path.join(hostHome(env), ".codex/AGENTS.md");

    // Turn on first
    syncHostAutoTrigger(
      cwd,
      normalizeConfig({
        cli: {
          agy: { enabled: true, auto_trigger: true, execution_models: ["m1"] },
          codex: { enabled: true, auto_trigger: true, execution_models: ["m2"] },
        },
      }),
      { env },
    );
    assert.equal(fs.existsSync(agyRule), true);
    assert.match(fs.readFileSync(codexPolicy, "utf8"), /allow_implicit_invocation:\s*true/);

    // enabled=false disables auto-trigger even when auto_trigger=true and models exist
    syncHostAutoTrigger(
      cwd,
      normalizeConfig({
        cli: {
          agy: { enabled: false, auto_trigger: true, execution_models: ["m1"] },
          codex: { enabled: true, auto_trigger: true }, // empty workmode pools
        },
      }),
      { env },
    );
    assert.equal(fs.existsSync(agyRule), false);
    assert.match(fs.readFileSync(codexPolicy, "utf8"), /allow_implicit_invocation:\s*false/);
    assert.equal(fs.readFileSync(codexAgents, "utf8"), "");

    // Removing hostSkillDest causes syncHostAutoTrigger to skip that host without creating files
    fs.unlinkSync(hostSkillDest("agy", { cwd, env }));
    syncHostAutoTrigger(
      cwd,
      normalizeConfig({
        cli: {
          agy: { enabled: true, auto_trigger: true, execution_models: ["m1"] },
        },
      }),
      { env },
    );
    assert.equal(fs.existsSync(agyRule), false);
  });

  it("supports baton config --auto-trigger / --no-auto-trigger and interactive prompt", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    await assert.rejects(
      runConfig(["--cli", "agy", "--auto-trigger", "--no-auto-trigger"], {
        cwd,
        env,
        stdout: { write() {} },
      }),
      /--auto-trigger and --no-auto-trigger are mutually exclusive/,
    );

    const out: string[] = [];
    await runConfig(
      ["--cli", "agy", "--implementation-model", "model-a", "--enable", "--auto-trigger", "--json"],
      {
        cwd,
        env,
        stdout: { write: (chunk) => out.push(chunk) },
        adapterProvider: () => ({ discoverModels: async () => makeCatalog("agy") }),
      },
    );
    assert.equal(JSON.parse(out.join("")).auto_trigger, true);
    assert.equal(loadConfig(cwd, { env }).cli.agy?.auto_trigger, true);
    const agyRule = hostAutoTriggerRuleFile("agy", { cwd, env })!;
    assert.equal(fs.existsSync(agyRule), true);

    await runConfig(["--cli", "agy", "--no-auto-trigger"], {
      cwd,
      env,
      stdout: { write() {} },
      adapterProvider: () => ({ discoverModels: async () => makeCatalog("agy") }),
    });
    assert.equal(loadConfig(cwd, { env }).cli.agy?.auto_trigger, undefined);
    assert.equal(fs.existsSync(agyRule), false);

    // Interactive prompt selects auto-trigger = true
    let askedAutoTrigger = false;
    const prompt: SelectPrompt = {
      select: async <T>(options: SelectPromptOptions<T>): Promise<T> => {
        if (options.message.includes("Enable auto-trigger for codex")) {
          askedAutoTrigger = true;
          return true as T;
        }
        if (options.message.includes("Enable this codex configuration")) {
          return true as T;
        }
        if (options.message.includes("Test subagent capacity")) {
          return false as T;
        }
        return (options.initial ?? options.choices[0].value) as T;
      },
      multiSelect: async <T>(options: MultiSelectPromptOptions<T>): Promise<T[]> => {
        if (options.message === "Select CLI") return ["codex"] as T[];
        if (options.message.includes("review models")) return ["model-a"] as T[];
        return (options.initial || []) as T[];
      },
    };
    await runConfig([], {
      cwd,
      env,
      prompt,
      stdout: { write() {} },
      adapterProvider: () => ({ discoverModels: async () => makeCatalog("codex") }),
    });
    assert.equal(askedAutoTrigger, true);
    assert.equal(loadConfig(cwd, { env }).cli.codex?.auto_trigger, true);
    const codexPolicy = path.join(path.dirname(hostSkillDest("codex", { cwd, env })), "agents/openai.yaml");
    assert.match(fs.readFileSync(codexPolicy, "utf8"), /allow_implicit_invocation:\s*true/);
  });

  it("preserves auto_trigger across baton update and syncs PUT /api/config", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0 });
    openServers.push(ui);

    const putRes = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: 4,
          cli: {
            agy: {
              enabled: true,
              auto_trigger: true,
              execution_models: ["model-a"],
            },
            codex: {
              enabled: true,
              auto_trigger: true,
              review_models: ["model-b"],
            },
          },
        },
      }),
    });
    assert.equal(putRes.status, 200);

    const agyRule = hostAutoTriggerRuleFile("agy", { cwd, env })!;
    const codexAgents = path.join(hostHome(env), ".codex/AGENTS.md");
    const codexPolicy = path.join(path.dirname(hostSkillDest("codex", { cwd, env })), "agents/openai.yaml");
    assert.equal(fs.existsSync(agyRule), true);
    assert.match(fs.readFileSync(codexAgents, "utf8"), /BATON_AUTO_START/);
    assert.match(fs.readFileSync(codexPolicy, "utf8"), /allow_implicit_invocation:\s*true/);

    // updateProject preserves auto_trigger and keeps auto-trigger host state synchronized
    updateProject(cwd, { env });
    assert.equal(loadConfig(cwd, { env }).cli.agy?.auto_trigger, true);
    assert.equal(loadConfig(cwd, { env }).cli.codex?.auto_trigger, true);
    assert.equal(fs.existsSync(agyRule), true);
    assert.doesNotMatch(fs.readFileSync(hostSkillDest("agy", { cwd, env }), "utf8"), /disable-model-invocation:\s*true/);
    assert.match(fs.readFileSync(codexPolicy, "utf8"), /allow_implicit_invocation:\s*true/);
  });

  it("clean uninstall removes baton-auto.md and strips Codex managed block while preserving user AGENTS.md content", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const codexAgents = path.join(hostHome(env), ".codex/AGENTS.md");
    const userTop = "# Team Guidelines\n\nFollow repo conventions.\n";
    const userBottom = "\n# Local Overrides\n\nPrefer minimal diffs.\n";
    fs.mkdirSync(path.dirname(codexAgents), { recursive: true });
    fs.writeFileSync(codexAgents, `${userTop}${userBottom}`, "utf8");

    await runConfig(
      ["--cli", "agy", "--execution-model", "model-a", "--enable", "--auto-trigger"],
      {
        cwd,
        env,
        stdout: { write() {} },
        adapterProvider: () => ({ discoverModels: async () => makeCatalog("agy") }),
      },
    );
    await runConfig(
      ["--cli", "codex", "--review-model", "model-b", "--enable", "--auto-trigger"],
      {
        cwd,
        env,
        stdout: { write() {} },
        adapterProvider: () => ({ discoverModels: async () => makeCatalog("codex") }),
      },
    );

    const agyRule = hostAutoTriggerRuleFile("agy", { cwd, env })!;
    const manifest = readInstallManifest(env)!;
    assert.ok(manifest.files.some((entry) => entry.kind === "host-rule" && entry.host === "agy" && entry.path === agyRule));
    assert.equal(manifest.files.some((entry) => entry.path === codexAgents), false);

    // Dry-run does not remove files or strip managed block
    const dryCode = await runUninstall(["--clean", "--dry-run"], {
      cwd,
      env,
      stdout: { write() {} },
    });
    assert.equal(dryCode, 0);
    assert.equal(fs.existsSync(agyRule), true);
    assert.match(fs.readFileSync(codexAgents, "utf8"), /BATON_AUTO_START/);

    // Real clean uninstall succeeds without false conflicts, deletes baton-auto.md, and strips only managed block
    const out: string[] = [];
    const code = await runUninstall(["--clean"], {
      cwd,
      env,
      stdout: { write: (chunk) => out.push(chunk) },
    });
    assert.equal(code, 0, out.join(""));
    assert.equal(fs.existsSync(agyRule), false);
    assert.equal(fs.existsSync(codexAgents), true);
    const cleanedAgents = fs.readFileSync(codexAgents, "utf8");
    assert.doesNotMatch(cleanedAgents, /BATON_AUTO_START|BATON_AUTO_END/);
    assert.match(cleanedAgents, /# Team Guidelines/);
    assert.match(cleanedAgents, /Follow repo conventions\./);
    assert.match(cleanedAgents, /# Local Overrides/);
    assert.match(cleanedAgents, /Prefer minimal diffs\./);
  });

  it("preserves customized host skills and shared SKILL.md ownership when saving config", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    const agySkill = hostSkillDest("agy", { cwd, env });
    const codexSkill = hostSkillDest("codex", { cwd, env });
    const codexPolicy = path.join(path.dirname(codexSkill), "agents/openai.yaml");
    const sharedSkill = path.join(env.HOME!, ".baton", "SKILL.md");

    // User customizes AGY skill, Codex policy, and shared ~/.baton/SKILL.md while auto_trigger was never enabled
    fs.appendFileSync(agySkill, "\n# custom agy note\n");
    fs.appendFileSync(codexPolicy, "\n# custom codex policy\n");
    fs.appendFileSync(sharedSkill, "\n# custom shared note\n");

    const priorManifest = readInstallManifest(env)!;
    const sharedPriorFp = priorManifest.files.find((entry) => entry.path === path.resolve(sharedSkill))?.fingerprint;

    // Ordinary config save with auto_trigger off must NOT clobber user customizations
    await runConfig(
      ["--cli", "agy", "--execution-model", "model-a", "--enable"],
      {
        cwd,
        env,
        stdout: { write() {} },
        adapterProvider: () => ({ discoverModels: async () => makeCatalog("agy") }),
      },
    );
    await runConfig(
      ["--cli", "codex", "--execution-model", "model-a", "--enable"],
      {
        cwd,
        env,
        stdout: { write() {} },
        adapterProvider: () => ({ discoverModels: async () => makeCatalog("codex") }),
      },
    );

    assert.match(fs.readFileSync(agySkill, "utf8"), /# custom agy note/);
    assert.match(fs.readFileSync(codexPolicy, "utf8"), /# custom codex policy/);

    // Enabling auto_trigger on codex must NOT re-claim ownership of customized shared ~/.baton/SKILL.md
    await runConfig(
      ["--cli", "codex", "--review-model", "model-b", "--enable", "--auto-trigger"],
      {
        cwd,
        env,
        stdout: { write() {} },
        adapterProvider: () => ({ discoverModels: async () => makeCatalog("codex") }),
      },
    );
    const updatedManifest = readInstallManifest(env)!;
    const sharedAfterFp = updatedManifest.files.find((entry) => entry.path === path.resolve(sharedSkill))?.fingerprint;
    assert.equal(sharedAfterFp, sharedPriorFp);

    // Clean uninstall must still detect conflict on the customized shared ~/.baton/SKILL.md
    const uninstallCode = await runUninstall(["--clean"], {
      cwd,
      env,
      stdout: { write() {} },
    });
    assert.equal(uninstallCode, 1);
    assert.match(fs.readFileSync(sharedSkill, "utf8"), /# custom shared note/);
  });
});
