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
import { compareSemver, parseSemver, resolveCodexCommand } from "../adapters/codex/catalog.mjs";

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

function writeVersionScript(filePath: string, body: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, "utf8");
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

describe("resolveCodexCommand", () => {
  it("honors BATON_CODEX_PATH as an immediate override and fails closed when invalid", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-override-"));
    try {
      const marker = path.join(tempDir, "probed.txt");
      const overrideBin = writeVersionScript(
        path.join(tempDir, "override", "codex"),
        `printf 'override\\n' >> ${JSON.stringify(marker)}\necho 'codex-cli 0.1.0'`,
      );
      const pathBin = writeVersionScript(
        path.join(tempDir, "bin", "codex"),
        `printf 'path\\n' >> ${JSON.stringify(marker)}\necho 'codex-cli 9.9.9'`,
      );
      const bundleBin = writeVersionScript(
        path.join(tempDir, "bundle", "codex"),
        `printf 'bundle\\n' >> ${JSON.stringify(marker)}\necho 'codex-cli 9.9.9'`,
      );

      const resolved = resolveCodexCommand(
        { BATON_CODEX_PATH: overrideBin, PATH: path.dirname(pathBin), HOME: tempDir },
        { bundleCandidates: [bundleBin] },
      );
      assert.equal(resolved, overrideBin);
      assert.equal(fs.existsSync(marker), false);

      const invalid = resolveCodexCommand(
        { BATON_CODEX_PATH: path.join(tempDir, "missing-codex"), PATH: path.dirname(pathBin), HOME: tempDir },
        { bundleCandidates: [bundleBin] },
      );
      assert.equal(invalid, null);
      assert.equal(fs.existsSync(marker), false);

      const nonExec = path.join(tempDir, "not-exec");
      fs.writeFileSync(nonExec, "#!/bin/sh\necho codex-cli 0.177.4\n", "utf8");
      fs.chmodSync(nonExec, 0o644);
      assert.equal(
        resolveCodexCommand(
          { BATON_CODEX_PATH: nonExec, PATH: path.dirname(pathBin), HOME: tempDir },
          { bundleCandidates: [bundleBin] },
        ),
        null,
      );

      // Whitespace-only BATON_CODEX_PATH is treated as unset.
      const whitespaceOverride = resolveCodexCommand(
        { BATON_CODEX_PATH: "   ", PATH: path.dirname(pathBin), HOME: tempDir },
        { bundleCandidates: [] },
      );
      assert.equal(whitespaceOverride, pathBin);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("discovers the nested macOS ChatGPT.app bundle path", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-bundle-"));
    try {
      const nestedBundle = writeVersionScript(
        path.join(
          tempDir,
          "Applications",
          "ChatGPT.app",
          "Contents",
          "Resources",
          "codex-cli",
          "CodexCLI.app",
          "Contents",
          "MacOS",
          "codex",
        ),
        "echo 'codex-cli 999.0.0'",
      );

      // Uses default bundleCandidates (including ~/Applications/ChatGPT.app/.../MacOS/codex)
      // with high semver so it wins deterministically even if /Applications/ChatGPT.app exists.
      const discoveredDefault = resolveCodexCommand({ HOME: tempDir, PATH: "" });
      assert.equal(discoveredDefault, nestedBundle);

      // Also verify direct discovery when isolated from host /Applications.
      const discoveredIsolated = resolveCodexCommand(
        { HOME: tempDir, PATH: "" },
        { bundleCandidates: [nestedBundle] },
      );
      assert.equal(discoveredIsolated, nestedBundle);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("picks a newer desktop bundle binary over an older PATH binary", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-newer-bundle-"));
    try {
      const pathBin = writeVersionScript(path.join(tempDir, "path-bin", "codex"), "echo 'codex-cli 0.176.0'");
      const bundleBin = writeVersionScript(
        path.join(
          tempDir,
          "Applications",
          "ChatGPT.app",
          "Contents",
          "Resources",
          "codex-cli",
          "CodexCLI.app",
          "Contents",
          "MacOS",
          "codex",
        ),
        "echo 'codex-cli 0.177.4'",
      );

      const resolved = resolveCodexCommand(
        { HOME: tempDir, PATH: path.dirname(pathBin) },
        { bundleCandidates: [bundleBin] },
      );
      assert.equal(resolved, bundleBin);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("picks a newer PATH binary over an older desktop bundle binary", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-newer-path-"));
    try {
      const pathBin = writeVersionScript(path.join(tempDir, "path-bin", "codex"), "echo 'codex-cli 0.178.0'");
      const bundleBin = writeVersionScript(
        path.join(
          tempDir,
          "Applications",
          "ChatGPT.app",
          "Contents",
          "Resources",
          "codex-cli",
          "CodexCLI.app",
          "Contents",
          "MacOS",
          "codex",
        ),
        "echo 'codex-cli 0.177.4'",
      );

      const resolved = resolveCodexCommand(
        { HOME: tempDir, PATH: path.dirname(pathBin) },
        { bundleCandidates: [bundleBin] },
      );
      assert.equal(resolved, pathBin);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("breaks ties and unparseable versions by discovery order and handles prereleases/timeouts safely", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-ties-"));
    try {
      const pathOne = writeVersionScript(path.join(tempDir, "path-1", "codex"), "echo 'codex-cli 0.177.4'");
      const pathTwo = writeVersionScript(path.join(tempDir, "path-2", "codex"), "echo 'codex-cli 0.177.4'");
      const bundleTie = writeVersionScript(path.join(tempDir, "bundle-tie", "codex"), "echo 'codex-cli 0.177.4'");

      // Tie across PATH and bundle: earliest PATH wins.
      assert.equal(
        resolveCodexCommand(
          { HOME: tempDir, PATH: `${path.dirname(pathOne)}${path.delimiter}${path.dirname(pathTwo)}` },
          { bundleCandidates: [bundleTie] },
        ),
        pathOne,
      );

      // Both unparseable / failing: discovery order wins (first PATH entry).
      const unparseableOne = writeVersionScript(path.join(tempDir, "bad-1", "codex"), "echo 'codex-dev-build'");
      const unparseableTwo = writeVersionScript(path.join(tempDir, "bad-2", "codex"), "exit 1");
      assert.equal(
        resolveCodexCommand(
          { HOME: tempDir, PATH: path.dirname(unparseableOne) },
          { bundleCandidates: [unparseableTwo] },
        ),
        unparseableOne,
      );

      // Timed-out or failing first candidate is skipped in favor of a valid semver candidate.
      const slowBin = writeVersionScript(path.join(tempDir, "slow", "codex"), "exec sleep 2");
      assert.equal(
        resolveCodexCommand(
          { HOME: tempDir, PATH: path.dirname(slowBin) },
          { bundleCandidates: [bundleTie], timeoutMs: 100 },
        ),
        bundleTie,
      );

      // Prerelease vs stable: stable 0.177.4 beats 0.177.4-rc.1.
      const prereleaseBin = writeVersionScript(path.join(tempDir, "pre", "codex"), "echo 'codex-cli 0.177.4-rc.1'");
      assert.equal(
        resolveCodexCommand(
          { HOME: tempDir, PATH: path.dirname(prereleaseBin) },
          { bundleCandidates: [bundleTie] },
        ),
        bundleTie,
      );

      assert.equal(compareSemver(parseSemver("codex-cli 0.177.4")!, parseSemver("codex-cli 0.177.4-alpha.2")!) > 0, true);
      assert.equal(compareSemver(parseSemver("0.177.4-alpha.10")!, parseSemver("0.177.4-alpha.2")!) > 0, true);
      assert.equal(parseSemver("not-a-version"), null);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("avoids invoking --version when only one unique executable candidate exists", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-codex-single-"));
    try {
      const marker = path.join(tempDir, "version-probed.txt");
      const singlePathBin = writeVersionScript(
        path.join(tempDir, "bin-a", "codex"),
        `printf 'probed\\n' >> ${JSON.stringify(marker)}\necho 'codex-cli 0.177.4'`,
      );
      const symlinkDir = path.join(tempDir, "bin-b");
      fs.mkdirSync(symlinkDir, { recursive: true });
      fs.symlinkSync(singlePathBin, path.join(symlinkDir, "codex"));

      // Duplicate PATH entries and symlinks to the same file deduplicate to 1 candidate.
      const resolvedPath = resolveCodexCommand(
        {
          HOME: tempDir,
          PATH: `${path.dirname(singlePathBin)}${path.delimiter}${path.dirname(singlePathBin)}${path.delimiter}${symlinkDir}`,
        },
        { bundleCandidates: [singlePathBin] },
      );
      assert.equal(resolvedPath, singlePathBin);
      assert.equal(fs.existsSync(marker), false);

      // Single bundle candidate also skips --version probe.
      const singleBundleBin = writeVersionScript(
        path.join(tempDir, "bundle", "codex"),
        `printf 'bundle-probed\\n' >> ${JSON.stringify(marker)}\necho 'codex-cli 0.177.4'`,
      );
      const resolvedBundle = resolveCodexCommand(
        { HOME: tempDir, PATH: "" },
        { bundleCandidates: [singleBundleBin] },
      );
      assert.equal(resolvedBundle, singleBundleBin);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
