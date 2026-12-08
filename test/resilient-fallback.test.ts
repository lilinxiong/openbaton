import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { runConfig } from "../src/commands/config.js";
import { initProject } from "../src/commands/init.js";
import type { CliAdapterProvider, CliModel, CliModelCatalog } from "../src/adapters/contract.js";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  WATCHDOG_INTERVAL_OPTIONS,
  effectiveWatchdogIntervalSec,
  loadConfig,
  normalizeConfig,
  saveConfig,
  validateWatchdogInterval,
} from "../src/lib/config.js";
import { selectNativeModel } from "../src/lib/native.js";
import { configPath } from "../src/lib/paths.js";
import type {
  MultiSelectPromptOptions,
  SelectPrompt,
  SelectPromptOptions,
} from "../src/lib/prompt.js";
import { fixtureAdapterEnv } from "./home.js";

function model(id: string, options: Partial<CliModel & Record<string, unknown>> = {}): CliModel {
  return {
    id,
    model: id,
    display_name: id,
    description: "",
    hidden: false,
    reasoning_efforts: [
      { id: "low", description: "" },
      { id: "medium", description: "" },
      { id: "high", description: "" },
    ],
    default_reasoning_effort: "medium",
    input_modalities: ["text"],
    additional_speed_tiers: [],
    service_tiers: [{ id: "priority", name: "Priority", description: "" }],
    default_service_tier: null,
    is_default: false,
    ...options,
  };
}

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-resilient-"));
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  const env = fixtureAdapterEnv({
    HOME: home,
    USERPROFILE: home,
    ALPHA_HOST: "",
    BETA_HOST: "",
    BATON_HOST: "",
  });
  const catalogs: Record<string, CliModelCatalog> = {
    alpha: {
      cli: "alpha",
      adapter_id: "alpha",
      version: "test",
      models: [
        model("small", {
          context_tokens: 100,
          reasoning_efforts: [{ id: "low", description: "" }],
          default_reasoning_effort: "low",
          service_tiers: [],
        }),
        model("large", { context_tokens: 1_000 }),
        model("fallback-a", { context_tokens: 500 }),
        model("fallback-b", { context_tokens: 2_000 }),
        model("hidden", { hidden: true }),
      ],
    },
  };
  const provider: CliAdapterProvider = (host) => ({
    discoverModels: async () => structuredClone(catalogs[host]),
  });
  return { home, cwd, env, provider, catalogs };
}

async function invoke(argv: string[], context: ReturnType<typeof setup>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    cwd: context.cwd,
    env: context.env,
    adapterProvider: context.provider,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => err.push(text) },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

describe("resilient fallback policy and watchdog config", () => {
  it("normalizes, serializes, and validates fallback_models, fallback_to_root, and fixed watchdog_interval_sec", () => {
    const { home, cwd, env } = setup();
    try {
      assert.equal(CONFIG_SCHEMA_VERSION, 4);
      assert.deepEqual(WATCHDOG_INTERVAL_OPTIONS, [0, 60, 90, 120, 180, 300]);
      assert.equal(DEFAULT_WATCHDOG_INTERVAL_SEC, 90);

      for (const valid of [0, 60, 90, 120, 180, 300] as const) {
        assert.equal(validateWatchdogInterval(valid), valid);
      }
      assert.throws(() => validateWatchdogInterval(undefined), /watchdog_interval_sec must be one of/);
      for (const invalid of [45, 75, -1, 90.5, "90", null, Number.NaN, true]) {
        assert.throws(() => validateWatchdogInterval(invalid), /watchdog_interval_sec must be one of/);
        assert.throws(
          () => normalizeConfig({ cli: { alpha: { enabled: true, watchdog_interval_sec: invalid } } }),
          /watchdog_interval_sec must be one of/,
        );
      }

      // Default / empty values are omitted from TOML so existing configs stay clean
      saveConfig(
        cwd,
        {
          cli: {
            alpha: {
              enabled: true,
              execution_models: ["small"],
              fallback_models: [],
              fallback_to_root: false,
              watchdog_interval_sec: 90,
            },
          },
        },
        { env },
      );
      const defaultToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
      assert.doesNotMatch(defaultToml, /fallback_models|fallback_to_root|watchdog_interval_sec/);
      const loadedDefault = loadConfig(cwd, { env });
      assert.equal(loadedDefault.schema_version, 4);
      assert.equal(effectiveWatchdogIntervalSec(loadedDefault.cli.alpha), 90);
      assert.equal(effectiveWatchdogIntervalSec(undefined), 90);

      // Non-default values are normalized, deduplicated, serialized, and reloaded
      saveConfig(
        cwd,
        {
          cli: {
            alpha: {
              enabled: true,
              execution_models: ["small"],
              fallback_models: [" fallback-a ", "fallback-b", "fallback-a", ""],
              fallback_to_root: true,
              watchdog_interval_sec: 0,
            },
          },
        },
        { env },
      );
      const customToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
      assert.match(customToml, /fallback_models = \[\s*"fallback-a",\s*"fallback-b"\s*\]/);
      assert.match(customToml, /fallback_to_root = true/);
      assert.match(customToml, /watchdog_interval_sec = 0/);

      const loadedCustom = loadConfig(cwd, { env });
      assert.deepEqual(loadedCustom.cli.alpha?.fallback_models, ["fallback-a", "fallback-b"]);
      assert.equal(loadedCustom.cli.alpha?.fallback_to_root, true);
      assert.equal(loadedCustom.cli.alpha?.watchdog_interval_sec, 0);
      assert.equal(effectiveWatchdogIntervalSec(loadedCustom.cli.alpha), 0);

      const templateText = fs.readFileSync(path.resolve("templates/config.toml"), "utf8");
      assert.match(templateText, /fallback_models/);
      assert.match(templateText, /fallback_to_root/);
      assert.match(templateText, /watchdog_interval_sec/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back from exhausted workMode pool to fallback_models with disclosure while keeping strict workMode boundaries", async () => {
    const context = setup();
    try {
      saveConfig(
        context.cwd,
        {
          cli: {
            alpha: {
              enabled: true,
              execution_models: ["small"],
              implementation_models: ["large"],
              fallback_models: ["hidden", "fallback-a", "fallback-b"],
              watchdog_interval_sec: 120,
            },
          },
        },
        { env: context.env },
      );

      // Normal mode selection does not use fallback_models
      const primary = await selectNativeModel({
        cwd: context.cwd,
        env: context.env,
        host: "alpha",
        workMode: "execution",
      });
      assert.equal(primary.model_id, "small");
      assert.equal(primary.fallback_used, undefined);
      assert.equal(primary.fallback_to_root, false);
      assert.equal(primary.watchdog_interval_sec, 120);

      // When target workMode pool is exhausted, auto-selection falls back in list order (config-first)
      const fallbackConfigFirst = await selectNativeModel({
        cwd: context.cwd,
        env: context.env,
        host: "alpha",
        workMode: "execution",
        unavailableModels: ["small"],
      });
      assert.equal(fallbackConfigFirst.model_id, "hidden");
      assert.equal(fallbackConfigFirst.fallback_used, true);
      assert.ok(
        fallbackConfigFirst.disclosures.includes(
          "all execution models were excluded; fell back to fallback_models pool",
        ),
      );

      // With liveCatalog: true, catalog visibility and constraints are enforced on fallback_models
      const fallbackLive = await selectNativeModel({
        cwd: context.cwd,
        env: context.env,
        host: "alpha",
        workMode: "execution",
        unavailableModels: ["small"],
        contextTokens: 1_000,
        liveCatalog: true,
        adapterProvider: context.provider,
      });
      assert.equal(fallbackLive.model_id, "fallback-b");
      assert.equal(fallbackLive.fallback_used, true);
      assert.ok(
        fallbackLive.disclosures.includes(
          "all execution models were excluded; fell back to fallback_models pool",
        ),
      );

      // Empty target workMode pool STILL throws NO_MODE_MODELS even with fallback_models configured
      await assert.rejects(
        selectNativeModel({
          cwd: context.cwd,
          env: context.env,
          host: "alpha",
          workMode: "review",
        }),
        /NO_MODE_MODELS: alpha has no review models configured/,
      );

      // Explicit model STILL must belong to target workMode pool (rejects fallback_models & other mode pools)
      await assert.rejects(
        selectNativeModel({
          cwd: context.cwd,
          env: context.env,
          host: "alpha",
          workMode: "execution",
          model: "fallback-a",
        }),
        /MODEL_NOT_ALLOWED: fallback-a/,
      );
      await assert.rejects(
        selectNativeModel({
          cwd: context.cwd,
          env: context.env,
          host: "alpha",
          workMode: "execution",
          model: "large",
        }),
        /MODEL_NOT_ALLOWED: large/,
      );

      // baton spawn reflects fallback_used, execution_contract.watchdog_interval_sec, and execution_contract.fallback_to_root
      const briefFile = path.join(context.cwd, "brief.json");
      fs.writeFileSync(
        briefFile,
        JSON.stringify({ goal: "Recover stalled worker", acceptance: ["Pass checks"] }),
      );
      const normalSpawn = await invoke(
        ["spawn", "--brief", briefFile, "--host", "alpha", "--work-mode", "execution", "--json"],
        context,
      );
      assert.equal(normalSpawn.code, 0, normalSpawn.stderr);
      const normalPayload = JSON.parse(normalSpawn.stdout);
      assert.equal(normalPayload.model_id, "small");
      assert.equal("fallback_used" in normalPayload, false);
      assert.equal(normalPayload.execution_contract.next_action, "start_native_worker");
      assert.equal(normalPayload.execution_contract.model_id_policy, "pass_through_exactly");
      assert.equal(normalPayload.execution_contract.watchdog_interval_sec, 120);
      assert.equal(normalPayload.execution_contract.fallback_to_root, false);

      const fallbackSpawn = await invoke(
        [
          "spawn",
          "--brief",
          briefFile,
          "--host",
          "alpha",
          "--work-mode",
          "execution",
          "--unavailable-model",
          "small",
          "--live-catalog",
          "--json",
        ],
        context,
      );
      assert.equal(fallbackSpawn.code, 0, fallbackSpawn.stderr);
      const fallbackPayload = JSON.parse(fallbackSpawn.stdout);
      assert.equal(fallbackPayload.model_id, "fallback-a");
      assert.equal(fallbackPayload.fallback_used, true);
      assert.equal(fallbackPayload.execution_contract.watchdog_interval_sec, 120);
      assert.equal(fallbackPayload.execution_contract.fallback_to_root, false);
      assert.ok(
        fallbackPayload.disclosures.includes(
          "all execution models were excluded; fell back to fallback_models pool",
        ),
      );
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });

  it("reports explicit fallback_to_root status in NO_ELIGIBLE_MODEL errors when all candidates fail", async () => {
    const context = setup();
    try {
      saveConfig(
        context.cwd,
        {
          cli: {
            alpha: {
              enabled: true,
              execution_models: ["small"],
              fallback_models: ["fallback-a"],
              fallback_to_root: false,
            },
          },
        },
        { env: context.env },
      );

      for (const liveCatalog of [false, true]) {
        await assert.rejects(
          selectNativeModel({
            cwd: context.cwd,
            env: context.env,
            host: "alpha",
            workMode: "execution",
            unavailableModels: ["small", "fallback-a"],
            liveCatalog,
            adapterProvider: context.provider,
          }),
          /NO_ELIGIBLE_MODEL:.*\[fallback_to_root=disabled: do not silently fall back to root; ask user\]/,
        );
      }

      saveConfig(
        context.cwd,
        {
          cli: {
            alpha: {
              enabled: true,
              execution_models: ["small"],
              fallback_models: ["fallback-a"],
              fallback_to_root: true,
            },
          },
        },
        { env: context.env },
      );

      for (const liveCatalog of [false, true]) {
        await assert.rejects(
          selectNativeModel({
            cwd: context.cwd,
            env: context.env,
            host: "alpha",
            workMode: "execution",
            unavailableModels: ["small", "fallback-a"],
            liveCatalog,
            adapterProvider: context.provider,
          }),
          /NO_ELIGIBLE_MODEL:.*\[fallback_to_root=enabled: root may take over only with explicit user disclosure\]/,
        );
      }
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });

  it("supports new baton config flags, interactive prompts, help docs, and init preservation", async () => {
    const context = setup();
    try {
      await initProject(context.cwd, { env: context.env, cli: "alpha" });

      const help = await invoke(["--help"], context);
      assert.equal(help.code, 0);
      assert.match(help.stdout, /--fallback-model/);
      assert.match(help.stdout, /--fallback-to-root \| --no-fallback-to-root/);
      assert.match(help.stdout, /--watchdog-interval <0\|60\|90\|120\|180\|300>/);

      // Mutually exclusive flags and arbitrary watchdog intervals are rejected
      await assert.rejects(
        runConfig(["--cli", "alpha", "--fallback-to-root", "--no-fallback-to-root"], {
          cwd: context.cwd,
          env: context.env,
          stdout: { write() {} },
        }),
        /--fallback-to-root and --no-fallback-to-root are mutually exclusive/,
      );

      for (const badInterval of ["45", "75", "-1", "90.5", "abc", ""]) {
        await assert.rejects(
          runConfig(["--cli", "alpha", "--watchdog-interval", badInterval], {
            cwd: context.cwd,
            env: context.env,
            stdout: { write() {} },
          }),
          /must be one of 0, 60, 90, 120, 180, 300/,
        );
      }

      // Configure repeatable/comma-separated fallback models, fallback_to_root, and watchdog_interval
      const out: string[] = [];
      await runConfig(
        [
          "--cli",
          "alpha",
          "--execution-model",
          "small",
          "--fallback-model",
          "fallback-a,fallback-b",
          "--fallback-model",
          "large",
          "--fallback-to-root",
          "--watchdog-interval",
          "180",
          "--enable",
          "--json",
        ],
        {
          cwd: context.cwd,
          env: context.env,
          stdout: { write: (chunk) => out.push(chunk) },
          adapterProvider: context.provider,
        },
      );
      const parsed = JSON.parse(out.join(""));
      assert.deepEqual(parsed.fallback_models, ["fallback-a", "fallback-b", "large"]);
      assert.equal(parsed.fallback_to_root, true);
      assert.equal(parsed.watchdog_interval_sec, 180);

      // init --cli preserves fallback_models, fallback_to_root, and watchdog_interval_sec
      await initProject(context.cwd, { env: context.env, cli: "alpha" });
      const afterReinit = loadConfig(context.cwd, { env: context.env }).cli.alpha;
      assert.deepEqual(afterReinit?.fallback_models, ["fallback-a", "fallback-b", "large"]);
      assert.equal(afterReinit?.fallback_to_root, true);
      assert.equal(afterReinit?.watchdog_interval_sec, 180);

      // Clear fallback_models with "none", disable fallback_to_root, reset watchdog to 90
      await runConfig(
        [
          "--cli",
          "alpha",
          "--fallback-model",
          "none",
          "--no-fallback-to-root",
          "--watchdog-interval",
          "90",
        ],
        {
          cwd: context.cwd,
          env: context.env,
          stdout: { write() {} },
          adapterProvider: context.provider,
        },
      );
      const cleared = loadConfig(context.cwd, { env: context.env }).cli.alpha;
      assert.equal(cleared?.fallback_models, undefined);
      assert.equal(cleared?.fallback_to_root, undefined);
      assert.equal(cleared?.watchdog_interval_sec, undefined);

      // "all" selects all visible models for fallback_models
      await runConfig(["--cli", "alpha", "--fallback-model", "all"], {
        cwd: context.cwd,
        env: context.env,
        stdout: { write() {} },
        adapterProvider: context.provider,
      });
      assert.deepEqual(loadConfig(context.cwd, { env: context.env }).cli.alpha?.fallback_models, [
        "small",
        "large",
        "fallback-a",
        "fallback-b",
      ]);

      // Interactive TTY prompts configure fallback_models, fallback_to_root, and fixed-enum watchdog choices
      let capturedWatchdogLabels: string[] = [];
      let capturedFallbackToRootInitial: unknown;
      const prompt: SelectPrompt = {
        select: async <T>(options: SelectPromptOptions<T>): Promise<T> => {
          if (options.message.includes("Allow root takeover")) {
            capturedFallbackToRootInitial = options.initial;
            return true as T;
          }
          if (options.message.includes("watchdog check interval")) {
            capturedWatchdogLabels = options.choices.map((c) => c.label);
            assert.deepEqual(
              options.choices.map((c) => c.value),
              [0, 60, 90, 120, 180, 300],
            );
            return 300 as T;
          }
          if (options.message.includes("Test subagent capacity")) {
            return false as T;
          }
          return (options.initial ?? options.choices[0].value) as T;
        },
        multiSelect: async <T>(options: MultiSelectPromptOptions<T>): Promise<T[]> => {
          if (options.message === "Select CLI") return ["alpha"] as T[];
          if (options.message.includes("fallback models")) return ["fallback-b"] as T[];
          return (options.initial || []) as T[];
        },
      };
      await runConfig([], {
        cwd: context.cwd,
        env: context.env,
        prompt,
        stdout: { write() {} },
        adapterProvider: context.provider,
      });
      assert.equal(capturedFallbackToRootInitial, false);
      assert.deepEqual(capturedWatchdogLabels, [
        "Off (0s)",
        "60s",
        "90s (default)",
        "120s",
        "180s",
        "300s",
      ]);
      const afterInteractive = loadConfig(context.cwd, { env: context.env }).cli.alpha;
      assert.deepEqual(afterInteractive?.fallback_models, ["fallback-b"]);
      assert.equal(afterInteractive?.fallback_to_root, true);
      assert.equal(afterInteractive?.watchdog_interval_sec, 300);
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });

  it("documents watchdog, 503/Error auto-recovery, and non-silent fallback_to_root in AGY and Codex runtime skills", () => {
    const agySkill = fs.readFileSync(path.resolve("adapters/agy/runtime/SKILL.md"), "utf8");
    const codexSkill = fs.readFileSync(path.resolve("adapters/codex/runtime/SKILL.md"), "utf8");

    for (const skill of [agySkill, codexSkill]) {
      assert.match(skill, /## Worker Watchdog, 503\/Error Auto-Recovery, and Fallback/);
      assert.match(skill, /execution_contract\.watchdog_interval_sec/);
      assert.match(skill, /503 No capacity/);
      assert.match(skill, /--unavailable-model/);
      assert.match(skill, /accumulate every model that has already failed/i);
      assert.match(skill, /fallback_models/);
      assert.match(skill, /NO_ELIGIBLE_MODEL/);
      assert.match(skill, /NEVER silently/);
      assert.match(skill, /fallback_to_root=enabled/);
      assert.match(skill, /fallback_to_root=disabled/);
    }

    assert.match(agySkill, /schedule\(DurationSeconds=/);
    assert.match(agySkill, /swarm\(action="status"\)/);
    assert.match(agySkill, /swarm\(action="model"/);

    assert.match(codexSkill, /baton spawn --host codex --unavailable-model/);
    assert.match(codexSkill, /close the failed worker/);
  });
});
