import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import { parseAgyModelsOutput } from "../adapters/agy/catalog.mjs";
import { run } from "../src/cli.js";
import { getCliAdapter } from "../src/adapters/registry.js";
import { discoverAdapterManifests } from "../src/adapters/sdk.js";
import { initProject } from "../src/commands/init.js";
import { runHost } from "../src/commands/host.js";
import { runUninstall } from "../src/commands/uninstall.js";
import { updateProject } from "../src/commands/update.js";
import { detectInvokingHosts, hostSkillDest } from "../src/lib/hosts.js";
import { adapterInstallDir } from "../src/lib/adapter-install.js";
import { installManifestPath, readInstallManifest } from "../src/lib/install-manifest.js";
import { loadConfig, saveConfig } from "../src/lib/config.js";
import { resolveNativeHost } from "../src/lib/native.js";

const repoRoot = process.cwd();
const packageSource = path.join(repoRoot, "adapters", "agy");
const codexSource = path.join(repoRoot, "adapters", "codex");

function isolatedEnv(): { home: string; cwd: string; env: NodeJS.ProcessEnv } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-agy-package-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-agy-package-cwd-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.BATON_ADAPTER_PATHS;
  delete env.BATON_HOST;
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.BATON_AGY_PATH;
  return { home, cwd, env };
}

function fakeAgyExecutable(options: { stdout?: string; version?: string; exitCode?: number } = {}): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "baton-agy-cli-"));
  const executable = path.join(directory, "agy");
  const modelsOut = options.stdout ?? [
    "\r\x1b[2K⠋ Fetching available models...\r\x1b[2KFetching available models...",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "claude-sonnet-5-5-high  Claude Sonnet 5.5 (High)",
    "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High Updated)",
    "cursor/custom-model\tCursor Custom Model",
  ].join("\n");
  const versionOut = options.version ?? "1.5.21";
  const exitCode = options.exitCode ?? 0;
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(${JSON.stringify(versionOut)} + "\\n");
  process.exit(0);
}
if (args[0] === "models") {
  process.stderr.write("Fetching available models...\\n");
  process.stdout.write(${JSON.stringify(modelsOut)} + "\\n");
  process.exit(${exitCode});
}
process.exit(2);
`;
  fs.writeFileSync(executable, script, "utf8");
  fs.chmodSync(executable, 0o755);
  return executable;
}

describe("external Antigravity (agy) adapter package", () => {
  it("discovers from the installed home without BATON_ADAPTER_PATHS", () => {
    const { home, env } = isolatedEnv();
    try {
      const dest = path.join(home, ".baton", "adapters", "agy");
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(packageSource, dest, { recursive: true });
      const manifests = discoverAdapterManifests(env);
      assert.deepEqual(manifests.map((manifest) => manifest.adapter.id), ["agy"]);
      assert.equal(manifests[0].catalog.command, "catalog.mjs");
      assert.equal(manifests[0].invocation.signal, "ANTIGRAVITY_CONVERSATION_ID");
      assert.equal(manifests[0].native.execution_handle_kind, "swarm_worker_name");
      assert.equal(manifests[0].runtime_skill.destination, ".gemini/config/skills/baton/SKILL.md");
      assert.equal(manifests[0].subagent_test, undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("detects Antigravity from ANTIGRAVITY_CONVERSATION_ID and fails closed on signal collisions", () => {
    const { home, cwd, env } = isolatedEnv();
    try {
      fs.mkdirSync(path.join(home, ".baton", "adapters", "agy"), { recursive: true });
      fs.cpSync(packageSource, path.join(home, ".baton", "adapters", "agy"), { recursive: true });
      fs.mkdirSync(path.join(home, ".baton", "adapters", "codex"), { recursive: true });
      fs.cpSync(codexSource, path.join(home, ".baton", "adapters", "codex"), { recursive: true });

      assert.deepEqual(detectInvokingHosts(env), []);

      env.ANTIGRAVITY_CONVERSATION_ID = "conv-agy-test";
      assert.deepEqual(detectInvokingHosts(env), ["agy"]);
      const out: string[] = [];
      assert.equal(runHost(["detect", "--json"], { cwd, env, stdout: { write: (chunk) => out.push(chunk) } }), 0);
      const payload = JSON.parse(out.join(""));
      assert.equal(payload.invoking, "agy");
      assert.deepEqual(payload.matches, ["agy"]);
      assert.equal(payload.resolved, "agy");
      assert.equal(payload.source, "runtime_signal");

      env.CODEX_THREAD_ID = "codex-thread-test";
      assert.throws(() => resolveNativeHost(undefined, env), /HOST_MISMATCH/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("normalizes agy models output, deduplicates IDs, and fails closed on missing or empty catalogs", async () => {
    const { home, cwd, env } = isolatedEnv();
    const fakeCli = fakeAgyExecutable();
    const emptyCli = fakeAgyExecutable({ stdout: "Fetching available models...\n" });
    try {
      fs.mkdirSync(path.join(home, ".baton", "adapters", "agy"), { recursive: true });
      fs.cpSync(packageSource, path.join(home, ".baton", "adapters", "agy"), { recursive: true });

      env.BATON_AGY_PATH = fakeCli;
      const catalog = await getCliAdapter("agy", env).discoverModels({ cwd, env });
      assert.equal(catalog.adapter_id, "agy");
      assert.equal(catalog.version, "1.5.21");
      assert.deepEqual(catalog.models.map((item) => item.id), [
        "gemini-4-carbon-low",
        "claude-sonnet-5-5-high",
        "cursor/custom-model",
      ]);
      assert.equal(catalog.models[1].display_name, "Claude Sonnet 5.5 (High Updated)");
      assert.deepEqual(catalog.models[1].reasoning_efforts, []);
      assert.equal(catalog.models[1].default_reasoning_effort, null);

      env.BATON_AGY_PATH = path.join(home, "missing-agy-binary");
      await assert.rejects(
        () => getCliAdapter("agy", env).discoverModels({ cwd, env }),
        /AGY_CLI_NOT_AVAILABLE/,
      );

      env.BATON_AGY_PATH = emptyCli;
      await assert.rejects(
        () => getCliAdapter("agy", env).discoverModels({ cwd, env }),
        /AGY_CATALOG_INVALID/,
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(path.dirname(fakeCli), { recursive: true, force: true });
      fs.rmSync(path.dirname(emptyCli), { recursive: true, force: true });
    }
  });

  it("parses single-column model IDs while ignoring blank lines, space-separated prompt lines, and keeping the last duplicate", () => {
    const parsed = parseAgyModelsOutput([
      "",
      "   ",
      "\r\x1b[2K   ",
      "Fetching available models...",
      "Available models:",
      "Select a model from the list",
      "gemini-4-neon-high",
      "gemini-4-neon-high",
      "claude-sonnet-5-5-high",
      "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    ].join("\n"));

    assert.deepEqual(
      parsed.map((item) => ({
        id: item.id,
        model: item.model,
        display_name: item.display_name,
      })),
      [
        {
          id: "gemini-4-neon-high",
          model: "gemini-4-neon-high",
          display_name: "gemini-4-neon-high",
        },
        {
          id: "claude-sonnet-5-5-high",
          model: "claude-sonnet-5-5-high",
          display_name: "Claude Sonnet 5.5 (High)",
        },
      ],
    );
  });

  it("supports end-to-end match, single spawn, batch spawn, and effort constraints", async () => {
    const { home, cwd, env } = isolatedEnv();
    const fakeCli = fakeAgyExecutable();
    try {
      await initProject(cwd, { env });
      env.BATON_AGY_PATH = fakeCli;
      env.ANTIGRAVITY_CONVERSATION_ID = "conv-e2e";

      const config = loadConfig(cwd, { env });
      config.cli.agy = {
        enabled: true,
        max_concurrent_subagents: 3,
        execution_models: ["gemini-4-carbon-low"],
        implementation_models: ["claude-sonnet-5-5-high"],
      };
      saveConfig(cwd, config, { env });

      const matchOut: string[] = [];
      const matchCode = await run(
        ["match", "--host", "agy", "--work-mode", "implementation", "--json"],
        { cwd, env, stdout: { write: (chunk) => matchOut.push(chunk) }, stderr: { write() {} } },
      );
      assert.equal(matchCode, 0);
      const matched = JSON.parse(matchOut.join(""));
      assert.equal(matched.host, "agy");
      assert.equal(matched.model_id, "claude-sonnet-5-5-high");
      assert.equal("reasoning_effort" in matched, false);

      const briefFile = path.join(cwd, "brief.json");
      fs.writeFileSync(briefFile, JSON.stringify({
        goal: "Implement bounded adapter helper",
        decisions: ["Preserve exact model IDs"],
        scope: ["adapters/agy/catalog.mjs"],
        acceptance: ["All unit tests pass"],
        context: ["Compound model IDs encode effort"],
        constraints: ["No unrelated edits"],
        mode: "write",
      }));

      const spawnOut: string[] = [];
      const spawnCode = await run(
        ["spawn", "--brief", briefFile, "--host", "agy", "--work-mode", "implementation", "--json"],
        { cwd, env, stdout: { write: (chunk) => spawnOut.push(chunk) }, stderr: { write() {} } },
      );
      assert.equal(spawnCode, 0);
      const handoff = JSON.parse(spawnOut.join(""));
      assert.equal(handoff.host, "agy");
      assert.equal(handoff.model_id, "claude-sonnet-5-5-high");
      assert.equal(handoff.spawned, false);
      assert.equal(handoff.fork_context, false);
      assert.equal(handoff.max_concurrent_subagents, 3);
      assert.equal("reasoning_effort" in handoff, false);
      assert.ok(Array.isArray(handoff.disclosures) && handoff.disclosures.some((item: string) => /host default/i.test(item)));
      assert.equal(handoff.execution_contract.model_id_policy, "pass_through_exactly");

      const effortErr: string[] = [];
      const effortCode = await run(
        ["spawn", "--brief", briefFile, "--host", "agy", "--work-mode", "implementation", "--model", "claude-sonnet-5-5-high", "--effort", "high", "--live-catalog", "--json"],
        { cwd, env, stdout: { write() {} }, stderr: { write: (chunk) => effortErr.push(chunk) } },
      );
      assert.equal(effortCode, 1);
      assert.match(effortErr.join(""), /EFFORT_UNSUPPORTED/);

      const briefsFile = path.join(cwd, "briefs.json");
      fs.writeFileSync(briefsFile, JSON.stringify([
        {
          brief: { goal: "Run settled check", scope: ["src/cli.ts"], acceptance: ["Passes"], mode: "read-only" },
          selection: { work_mode: "execution" },
        },
        {
          brief: { goal: "Write scoped module", scope: ["src/lib/hosts.ts"], acceptance: ["Passes"], mode: "write" },
          selection: { work_mode: "implementation" },
        },
      ]));
      const batchOut: string[] = [];
      const batchErr: string[] = [];
      const batchCode = await run(
        ["spawn", "--briefs", briefsFile, "--host", "agy", "--json"],
        { cwd, env, stdout: { write: (chunk) => batchOut.push(chunk) }, stderr: { write: (chunk) => batchErr.push(chunk) } },
      );
      assert.equal(batchCode, 0, batchErr.join(""));
      const batch = JSON.parse(batchOut.join(""));
      assert.equal(batch.handoffs.length, 2);
      assert.equal(batch.handoffs[0].model_id, "gemini-4-carbon-low");
      assert.equal(batch.handoffs[1].model_id, "claude-sonnet-5-5-high");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(path.dirname(fakeCli), { recursive: true, force: true });
    }
  });

  it("installs runtime skill to .gemini/config, protects user edits, and cleans up unmodified files", async () => {
    const { home, cwd, env } = isolatedEnv();
    try {
      await initProject(cwd, { env });
      const installedSkill = hostSkillDest("agy", { cwd, env });
      assert.equal(installedSkill, path.join(home, ".gemini", "config", "skills", "baton", "SKILL.md"));
      assert.deepEqual(
        fs.readFileSync(installedSkill),
        fs.readFileSync(path.join(packageSource, "runtime", "SKILL.md")),
      );
      assert.ok(readInstallManifest(env)?.files.some((entry) => entry.path === installedSkill));
      assert.equal(fs.existsSync(path.join(adapterInstallDir("agy", env), "adapter.json")), true);

      fs.appendFileSync(installedSkill, "\n# user edit\n");
      await initProject(cwd, { env });
      assert.match(fs.readFileSync(installedSkill, "utf8"), /# user edit/);
      assert.equal(await runUninstall(["--clean"], { cwd, env, stdout: { write() {} } }), 1);
      assert.match(fs.readFileSync(installedSkill, "utf8"), /# user edit/);

      fs.copyFileSync(path.join(packageSource, "runtime", "SKILL.md"), installedSkill);
      assert.equal(await runUninstall(["--clean"], { cwd, env, stdout: { write() {} } }), 0);
      assert.equal(fs.existsSync(installedSkill), false);
      assert.equal(fs.existsSync(adapterInstallDir("agy", env)), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("prunes stale absent entries from install-manifest during incremental init and update", async () => {
    const { home, cwd, env } = isolatedEnv();
    try {
      const ghostAdapter = path.join(home, ".baton", "adapters", "grok");
      const ghostSkill = path.join(home, ".grok", "skills", "baton", "SKILL.md");
      fs.mkdirSync(path.join(home, ".baton"), { recursive: true });
      fs.writeFileSync(installManifestPath(env), JSON.stringify({
        schema: 1,
        generated_at: "2026-09-22T03:05:23.176Z",
        files: [
          {
            path: ghostAdapter,
            kind: "adapter-package",
            host: null,
            adapter: "grok",
            fingerprint: "c".repeat(64),
          },
          {
            path: ghostSkill,
            kind: "host-skill",
            host: "grok",
            fingerprint: "b".repeat(64),
          },
        ],
      }, null, 2));

      await initProject(cwd, { env });
      updateProject(cwd, { env });

      const updated = readInstallManifest(env);
      assert.ok(updated);
      assert.equal(updated.files.some((entry) => entry.path === ghostAdapter || entry.path === ghostSkill), false);
      assert.equal(updated.files.some((entry) => entry.adapter === "agy"), true);
      assert.equal(updated.files.some((entry) => entry.adapter === "codex"), true);
      assert.equal(updated.files.some((entry) => entry.host === "agy"), true);
      assert.equal(updated.files.some((entry) => entry.host === "codex"), true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
