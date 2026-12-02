import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import { run } from "../src/cli.js";
import { getCliAdapter } from "../src/adapters/registry.js";
import { discoverAdapterManifests } from "../src/adapters/sdk.js";
import { initProject } from "../src/commands/init.js";
import { runHost } from "../src/commands/host.js";
import { runUninstall } from "../src/commands/uninstall.js";
import { detectInvokingHosts, hostSkillDest } from "../src/lib/hosts.js";
import {
  adapterInstallDir,
  installBundledAdaptersAndRecord,
} from "../src/lib/adapter-install.js";
import {
  buildInstallManifest,
  installManifestPath,
  readInstallManifest,
  writeInstallManifest,
  directoryFingerprint,
} from "../src/lib/install-manifest.js";
import { buildUninstallPlan } from "../src/lib/uninstall.js";
import { configPath, skillPath } from "../src/lib/paths.js";
import { loadConfig, saveConfig } from "../src/lib/config.js";
import { parseToml } from "../src/lib/toml.js";

const repoRoot = process.cwd();
const packageSource = path.join(repoRoot, "adapters", "codex");

it("tracks supporting host files and removes them on clean uninstall", async () => {
  const { home, cwd, env } = isolatedEnv();
  try {
    await initProject(cwd, { env });
    const support = path.join(path.dirname(hostSkillDest("codex", { cwd, env })), "agents/openai.yaml");
    assert.equal(fs.existsSync(support), true);
    assert.ok(readInstallManifest(env)?.files.some((entry) => entry.path === support));
    assert.equal(await runUninstall(["--clean"], { cwd, env, stdout: { write() {} } }), 0);
    assert.equal(fs.existsSync(support), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("repeated init does not claim user edits to supporting host files", async () => {
  const { home, cwd, env } = isolatedEnv();
  try {
    await initProject(cwd, { env });
    const support = path.join(path.dirname(hostSkillDest("codex", { cwd, env })), "agents/openai.yaml");
    const original = readInstallManifest(env)?.files.find((entry) => entry.path === support)?.fingerprint;
    fs.appendFileSync(support, "\n# user edit\n");
    await initProject(cwd, { env });
    assert.equal(readInstallManifest(env)?.files.find((entry) => entry.path === support)?.fingerprint, original);
    assert.equal(await runUninstall(["--clean"], { cwd, env, stdout: { write() {} } }), 1);
    assert.match(fs.readFileSync(support, "utf8"), /user edit/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

function isolatedEnv(): { home: string; cwd: string; env: NodeJS.ProcessEnv } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-package-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-package-cwd-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.BATON_ADAPTER_PATHS;
  delete env.BATON_HOST;
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  return { home, cwd, env };
}

function fakeCodexExecutable(models?: unknown[]): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-protocol-"));
  const executable = path.join(directory, "codex");
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
let page = 0;
const pageOneModels = MODELS_PLACEHOLDER;
const pageTwoModels = PAGE_TWO_PLACEHOLDER;
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") process.stdout.write(JSON.stringify({ id: 0, result: { userAgent: "fake-codex/1" } }) + "\\n");
  if (message.method === "model/list") {
    page += 1;
    const data = page === 1 ? pageOneModels : pageTwoModels;
    process.stdout.write(JSON.stringify({ id: message.id, result: { data, nextCursor: page === 1 ? "next" : null } }) + "\\n");
  }
});
`;
  const modelsJson = JSON.stringify(models ?? [{ id: "gpt-visible", model: "gpt-visible", displayName: "Visible", description: "Exact", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "high", description: "Deep" }], defaultReasoningEffort: "high", inputModalities: ["text", "image"], serviceTiers: [{ id: "priority", name: "Fast", description: "Quick" }], defaultServiceTier: "priority", isDefault: true, experimentalFlag: "keep-me" }, { id: "hidden", hidden: true }]);
  const pageTwoJson = JSON.stringify(models ? [] : [{ id: "gpt-second", displayName: "Second", hidden: false }]);
  fs.writeFileSync(executable, script.replace("MODELS_PLACEHOLDER", modelsJson).replace("PAGE_TWO_PLACEHOLDER", pageTwoJson), "utf8");
  fs.chmodSync(executable, 0o755);
  return executable;
}

describe("external Codex adapter package", () => {
  it("discovers from the installed home without BATON_ADAPTER_PATHS", () => {
    const { env } = isolatedEnv();
    fs.mkdirSync(path.join(env.HOME!, ".baton", "adapters", "codex"), { recursive: true });
    fs.cpSync(packageSource, path.join(env.HOME!, ".baton", "adapters", "codex"), { recursive: true });
    const manifests = discoverAdapterManifests(env);
    assert.deepEqual(manifests.map((manifest) => manifest.adapter.id), ["codex"]);
    assert.equal(manifests[0].catalog.command, "catalog.mjs");
    assert.equal(manifests[0].native.execution_handle_kind, "task_name");
    assert.equal(manifests[0].quota.max_concurrent_subagents, undefined);
    assert.equal(manifests[0].subagent_test?.command, "test-subagents.mjs");
  });

  it("detects Codex from CODEX_THREAD_ID without sandbox or adapter-path signals", () => {
    const { cwd, env } = isolatedEnv();
    const destination = path.join(env.HOME!, ".baton", "adapters", "codex");
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(packageSource, destination, { recursive: true });
    delete env.BATON_ADAPTER_PATHS;
    delete env.CODEX_SANDBOX;
    env.CODEX_THREAD_ID = "codex-thread-test";
    assert.deepEqual(detectInvokingHosts(env), ["codex"]);
    const output: string[] = [];
    assert.equal(runHost(["detect", "--json"], { cwd, env, stdout: { write: (chunk) => output.push(chunk) } }), 0);
    const payload = JSON.parse(output.join(""));
    assert.equal(payload.invoking, "codex");
    assert.deepEqual(payload.matches, ["codex"]);
    assert.equal(payload.resolved, "codex");
    assert.equal(payload.source, "runtime_signal");
  });

  it("runs app-server model/list pagination and preserves picker metadata", async () => {
    const { env } = isolatedEnv();
    fs.mkdirSync(path.join(env.HOME!, ".baton", "adapters", "codex"), { recursive: true });
    fs.cpSync(packageSource, path.join(env.HOME!, ".baton", "adapters", "codex"), { recursive: true });
    env.BATON_CODEX_PATH = fakeCodexExecutable();
    const catalog = await getCliAdapter("codex", env).discoverModels({ cwd: repoRoot, env });
    assert.equal(catalog.adapter_id, "codex");
    assert.equal(catalog.version, "fake-codex/1");
    assert.deepEqual(catalog.models.map((model) => model.id), ["gpt-visible", "gpt-second"]);
    assert.equal(catalog.models[0].default_reasoning_effort, "high");
    assert.deepEqual(catalog.models[0].reasoning_efforts, [{ id: "high", description: "Deep" }]);
    assert.deepEqual(catalog.models[0].service_tiers, [{ id: "priority", name: "Fast", description: "Quick" }]);
    assert.deepEqual(catalog.models[0].input_modalities, ["text", "image"]);
    assert.equal(catalog.models[0].experimentalFlag, "keep-me");
    assert.equal(catalog.models.some((model) => model.id === "hidden"), false);
  });

  it("records adapter ownership and preserves a modified package on update", () => {
    const { home, cwd, env } = isolatedEnv();
    const first = installBundledAdaptersAndRecord(cwd, ["codex"], env);
    assert.ok(first.installed.some((entry) => entry.includes("codex")));
    const destination = adapterInstallDir("codex", env);
    const before = readInstallManifest(env);
    assert.ok(before?.files.some((entry) => entry.kind === "adapter-package" && entry.path === path.resolve(destination)));
    const catalogFile = path.join(destination, "catalog.mjs");
    fs.appendFileSync(catalogFile, "\n// user change\n");
    const original = fs.readFileSync(catalogFile, "utf8");
    const second = installBundledAdaptersAndRecord(cwd, ["codex"], env);
    assert.equal(second.conflicts.length, 1);
    assert.equal(fs.readFileSync(catalogFile, "utf8"), original);
    assert.equal(readInstallManifest(env)?.files.find((entry) => entry.kind === "adapter-package")?.fingerprint,
      before?.files.find((entry) => entry.kind === "adapter-package")?.fingerprint);
    assert.equal(fs.existsSync(installManifestPath(env)), true);
    assert.ok(home);
  });

  it("keeps a no-op update byte-stable for package ownership", () => {
    const { cwd, env } = isolatedEnv();
    installBundledAdaptersAndRecord(cwd, ["codex"], env);
    const manifestFile = installManifestPath(env);
    const before = fs.readFileSync(manifestFile);
    const result = installBundledAdaptersAndRecord(cwd, ["codex"], env);
    assert.equal(result.updated.length, 0);
    assert.equal(result.conflicts.length, 0);
    assert.deepEqual(fs.readFileSync(manifestFile), before);
  });

  it("keeps bundled and isolated installed adapter/runtime artifacts synchronized", async () => {
    const { cwd, env } = isolatedEnv();
    await initProject(cwd, { env });

    const installedPackage = adapterInstallDir("codex", env);
    assert.equal(directoryFingerprint(installedPackage), directoryFingerprint(packageSource));

    const sourceManifest = path.join(packageSource, "adapter.json");
    const installedManifest = path.join(installedPackage, "adapter.json");
    const sourceRuntimeSkill = path.join(packageSource, "runtime", "SKILL.md");
    const installedRuntimeSkill = path.join(installedPackage, "runtime", "SKILL.md");
    const installedHostSkill = hostSkillDest("codex", { cwd, env });
    const installedSharedSkill = skillPath(cwd, { env });
    const installedConfig = configPath(cwd, { env });
    assert.deepEqual(fs.readFileSync(installedManifest), fs.readFileSync(sourceManifest));
    assert.deepEqual(fs.readFileSync(installedRuntimeSkill), fs.readFileSync(sourceRuntimeSkill));
    assert.deepEqual(fs.readFileSync(installedHostSkill), fs.readFileSync(sourceRuntimeSkill));
    assert.deepEqual(fs.readFileSync(installedSharedSkill), fs.readFileSync(path.join(repoRoot, "SKILL.md")));
    assert.deepEqual(
      parseToml(fs.readFileSync(installedConfig, "utf8")),
      parseToml(fs.readFileSync(path.join(repoRoot, "templates", "config.toml"), "utf8")),
    );
    const sourceManifestText = fs.readFileSync(sourceManifest, "utf8");
    assert.match(sourceManifestText, /subagent_test/);
    assert.doesNotMatch(sourceManifestText, /max_concurrent_subagents/);
    assert.doesNotMatch(sourceManifestText, /"max_concurrent"\s*:/);
  });

  it("plans safe host and clean removal of an owned adapter package", () => {
    const { cwd, env } = isolatedEnv();
    installBundledAdaptersAndRecord(cwd, ["codex"], env);
    const destination = adapterInstallDir("codex", env);
    const surgical = buildUninstallPlan({ cwd, env, hosts: ["codex"] });
    const target = surgical.targets.find((item) => item.path.endsWith("/.baton/adapters/codex"));
    assert.equal(target?.action, "remove");
    const clean = buildUninstallPlan({ cwd, env, clean: true, dry_run: true });
    assert.ok(clean.targets.some((item) => item.path === target?.path && item.action === "remove"));
    fs.appendFileSync(path.join(destination, "catalog.mjs"), "\n// modified\n");
    const conflict = buildUninstallPlan({ cwd, env, hosts: ["codex"] });
    assert.equal(conflict.targets.find((item) => item.path === target?.path)?.action, "conflict");
  });

  it("passes non-GPT provider-prefixed model IDs through the Codex catalog unchanged", async () => {
    const { home, cwd, env } = isolatedEnv();
    try {
      fs.mkdirSync(path.join(env.HOME!, ".baton", "adapters", "codex"), { recursive: true });
      fs.cpSync(packageSource, path.join(env.HOME!, ".baton", "adapters", "codex"), { recursive: true });
      env.BATON_CODEX_PATH = fakeCodexExecutable([
        { id: "cursor/claude-fable-5-1", model: "cursor/claude-fable-5-1", displayName: "Fable", hidden: false, isDefault: true },
        { id: "kimi/k3-256k", model: "kimi/k3-256k", displayName: "K3", hidden: false, isDefault: false },
      ]);
      const catalog = await getCliAdapter("codex", env).discoverModels({ cwd, env });
      assert.deepEqual(catalog.models.map((item) => item.id), ["cursor/claude-fable-5-1", "kimi/k3-256k"]);

      await initProject(cwd, { env });
      const config = loadConfig(cwd, { env });
      config.cli.codex = {
        enabled: true,
        execution_models: ["cursor/claude-fable-5-1", "kimi/k3-256k"],
      };
      saveConfig(cwd, config, { env });

      const brief = path.join(cwd, "brief.json");
      fs.writeFileSync(brief, JSON.stringify({
        goal: "Implement scoped fix",
        acceptance: ["Targeted tests pass"],
        scope: ["src/cli.ts"],
        mode: "write",
      }));
      const out: string[] = [];
      const code = await run(
        ["spawn", "--brief", brief, "--host", "codex", "--model", "cursor/claude-fable-5-1", "--json"],
        { cwd, env, stdout: { write: (chunk) => out.push(chunk) }, stderr: { write() {} } },
      );
      assert.equal(code, 0);
      const payload = JSON.parse(out.join(""));
      assert.equal(payload.host, "codex");
      assert.equal(payload.model_id, "cursor/claude-fable-5-1");
      assert.equal("reasoning_effort" in payload, false);
      assert.equal("effort" in payload, false);
      assert.equal(payload.spawned, false);
      assert.equal(payload.execution_contract.next_action, "start_native_worker");
      assert.equal(payload.execution_contract.model_id_policy, "pass_through_exactly");
      const instructions = payload.execution_contract.instructions;
      assert.ok(Array.isArray(instructions) && instructions.length > 0);
      const text = instructions.join("\n");
      assert.match(text, /caller-only metadata/);
      assert.match(text, /proves the model unavailable/);
      assert.equal(payload.prompt.includes("execution_contract"), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
