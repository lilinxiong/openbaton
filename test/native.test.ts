import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import type { CliAdapterProvider, CliModel, CliModelCatalog } from "../src/adapters/contract.js";
import { saveConfig, loadConfig } from "../src/lib/config.js";
import { fixtureAdapterEnv } from "./home.js";
import {
  NATIVE_RESULT_STATUSES,
  appendNativeResult,
  recentNativeResults,
  resultsPath,
} from "../src/lib/native.js";

function model(id: string, options: Partial<CliModel & Record<string, unknown>> = {}): CliModel {
  return {
    id,
    model: id,
    display_name: id,
    description: "",
    hidden: false,
    reasoning_efforts: [{ id: "low", description: "" }, { id: "medium", description: "" }, { id: "high", description: "" }],
    default_reasoning_effort: "medium",
    input_modalities: ["text"],
    additional_speed_tiers: [],
    service_tiers: [{ id: "priority", name: "Priority", description: "" }],
    default_service_tier: null,
    is_default: false,
    ...options,
  };
}

function assertExecutionContract(contract: unknown) {
  const value = contract as { next_action?: unknown; model_id_policy?: unknown; instructions?: unknown };
  assert.equal(value.next_action, "start_native_worker");
  assert.equal(value.model_id_policy, "pass_through_exactly");
  const instructions = value.instructions;
  assert.ok(Array.isArray(instructions) && instructions.length > 0);
  const text = instructions.join("\n");
  assert.match(text, /[Aa]ttempt the native start/);
  assert.match(text, /family, provider, or name/);
  assert.match(text, /host capability failure/);
  assert.match(text, /proves the model unavailable/);
  assert.match(text, /exact requested model ID/);
}

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-native-"));
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  const env = fixtureAdapterEnv({ HOME: home, USERPROFILE: home, ALPHA_HOST: "", BETA_HOST: "", BATON_HOST: "" });
  saveConfig(cwd, {
    cli: {
      alpha: {
        enabled: true,
        execution_models: ["small", "large", "hidden"],
        implementation_models: ["large", "small"],
      },
      beta: { enabled: true, execution_models: ["beta-model"] },
    },
  }, { env });
  const catalogs: Record<string, CliModelCatalog> = {
    alpha: {
      cli: "alpha",
      adapter_id: "alpha",
      version: "test",
      models: [
        model("small", { context_tokens: 100, reasoning_efforts: [{ id: "low", description: "" }], default_reasoning_effort: "low", service_tiers: [] }),
        model("large", { context_tokens: 1_000 }),
        model("hidden", { hidden: true }),
      ],
    },
    beta: { cli: "beta", adapter_id: "beta", version: "test", models: [model("beta-model")] },
  };
  const provider: CliAdapterProvider = (host) => ({ discoverModels: async () => structuredClone(catalogs[host]) });
  return { home, cwd, env, provider };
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

describe("native Baton CLI", () => {
  it("selects mixed tasks from one discovery and respects overrides, defaults and exclusions", async () => {
    const context = setup();
    const file = path.join(context.cwd, "mixed.json");
    const brief = { goal: "Check", acceptance: ["Report"] };
    fs.writeFileSync(file, JSON.stringify([
      { brief, selection: { model: null, effort: null, service_tier: null, context_tokens: null, work_mode: "execution" } },
      { brief, selection: { work_mode: "implementation" } },
      brief,
    ]));
    let discoveries = 0;
    const provider = context.provider;
    context.provider = (host) => ({ discoverModels: async (options) => {
      discoveries += 1;
      return provider(host).discoverModels(options);
    } });
    const result = await invoke(["spawn", "--briefs", file, "--host", "alpha", "--model", "large", "--effort", "high", "--context-tokens", "200", "--service-tier", "priority", "--live-catalog", "--json"], context);
    assert.equal(result.code, 0, result.stderr);
    const { handoffs } = JSON.parse(result.stdout);
    assert.equal(discoveries, 1);
    assert.deepEqual(handoffs.map((item) => item.model_id), ["small", "large", "large"]);
    assert.deepEqual(handoffs.map((item) => item.work_mode), ["execution", "implementation", "execution"]);
    for (const key of ["reasoning_effort", "service_tier", "context_tokens"]) assert.equal(key in handoffs[0], false);
    assert.equal(handoffs[1].reasoning_effort, "high");
    assert.equal(handoffs[1].context_tokens, 200);

    fs.writeFileSync(file, JSON.stringify([
      { brief, selection: { work_mode: "execution" } },
      { brief, selection: { work_mode: "implementation" } },
    ]));
    const perMode = await invoke(["spawn", "--briefs", file, "--host", "alpha", "--json"], context);
    assert.equal(perMode.code, 0, perMode.stderr);
    assert.deepEqual(JSON.parse(perMode.stdout).handoffs.map((item) => item.model_id), ["small", "large"]);

    fs.writeFileSync(file, JSON.stringify([{ brief, selection: { model: "small", unavailable_models: [] } }]));
    const excluded = await invoke(["spawn", "--briefs", file, "--host", "alpha", "--unavailable-model", "small", "--json"], context);
    assert.equal(excluded.code, 1);
    assert.match(excluded.stderr, /MODEL_UNAVAILABLE/);
    assert.equal(excluded.stdout, "");

    discoveries = 0;
    fs.writeFileSync(file, JSON.stringify([brief, { brief, selection: { model: "small", effort: "high" } }]));
    const lateFailure = await invoke(["spawn", "--briefs", file, "--host", "alpha", "--live-catalog", "--json"], context);
    assert.equal(lateFailure.code, 1);
    assert.match(lateFailure.stderr, /EFFORT_UNSUPPORTED/);
    assert.equal(lateFailure.stdout, "");
    assert.equal(discoveries, 1);

    discoveries = 0;
    fs.writeFileSync(file, JSON.stringify([{ brief, selection: { work_mode: "investigation" } }]));
    assert.equal((await invoke(["spawn", "--briefs", file, "--host", "alpha"], context)).code, 1);
    assert.equal(discoveries, 0);
    for (const selection of [{ host: "beta" }, { effort: "" }, { context_tokens: 0 }, { work_mode: "other" }, { unavailable_models: [3] }, null]) {
      fs.writeFileSync(file, JSON.stringify([brief, { brief, selection }]));
      const invalid = await invoke(["spawn", "--briefs", file, "--host", "alpha"], context);
      assert.equal(invalid.code, 1);
      assert.match(invalid.stderr, /WORKER_SELECTION_INVALID/);
      assert.equal(invalid.stdout, "");
    }
    assert.equal(discoveries, 0);
    fs.rmSync(context.home, { recursive: true, force: true });
  });

  it("bounds status output and reads full UTF-8 records across reverse chunk boundaries", async () => {
    const context = setup();
    try {
      const record = { cwd: context.cwd, host: "alpha", model: "small", native_handle: "old", status: "completed", timestamp: "2026-09-07T00:00:00Z", result: "中文😀".repeat(4000) };
      const history = Array.from({ length: 100 }, (_, index) => JSON.stringify({ ...record, native_handle: `task-${index}` }));
      history.splice(history.length - 1, 0, "{broken");
      history.push(JSON.stringify({ ...record, host: "beta" }), "null", "{partial");
      fs.writeFileSync(resultsPath(context.env), history.join("\n"));
      const latest = recentNativeResults(context.cwd, "alpha", context.env, 2);
      assert.deepEqual(latest.map((item) => item.native_handle), ["task-99", "task-98"]);
      assert.equal(latest[0].result, record.result);
      const short = await invoke(["status", "--host", "alpha", "--limit", "1", "--json"], context);
      const item = JSON.parse(short.stdout).results[0];
      assert.equal(Array.from(item.result).length, 240);
      assert.equal(item.result_truncated, true);
      const full = await invoke(["status", "--host", "alpha", "--handle", "task-0", "--json"], context);
      assert.equal(JSON.parse(full.stdout).results[0].result, record.result);
      fs.appendFileSync(resultsPath(context.env), `\n${JSON.stringify({ ...record, native_handle: "task-0", result: "latest task-0" })}\n`);
      const latestHandle = await invoke(["status", "--host", "alpha", "--handle", "task-0", "--json"], context);
      assert.equal(JSON.parse(latestHandle.stdout).results[0].result, "latest task-0");
      const explicitFull = await invoke(["status", "--host", "alpha", "--limit", "1", "--full", "--json"], context);
      assert.equal(JSON.parse(explicitFull.stdout).results[0].result, "latest task-0");
      const missing = await invoke(["status", "--host", "alpha", "--handle", "missing", "--json"], context);
      assert.deepEqual(JSON.parse(missing.stdout).results, []);
      for (const args of [["--limit", "0"], ["--limit", "1.5"], ["--handle", "task-0", "--limit", "2"]]) {
        assert.equal((await invoke(["status", "--host", "alpha", ...args], context)).code, 1);
      }
      // Tail queries must not parse/read the entire multi-megabyte history.
      const original = fs.readSync;
      let bytesRead = 0;
      fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
        const count = original(...args); bytesRead += count; return count;
      }) as typeof fs.readSync;
      try { assert.equal(recentNativeResults(context.cwd, "alpha", context.env, 1).length, 1); }
      finally { fs.readSync = original; }
      assert.ok(bytesRead < fs.statSync(resultsPath(context.env)).size / 10);
    } finally { fs.rmSync(context.home, { recursive: true, force: true }); }
  });

  it("never falls back to another mode pool or accepts an explicit foreign-pool model", async () => {
    const context = setup();
    saveConfig(context.cwd, { cli: { alpha: {
      enabled: true,
      execution_models: ["small"],
      implementation_models: ["large"],
    } } }, { env: context.env });
    const empty = await invoke(["match", "--host", "alpha", "--work-mode", "investigation"], context);
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /NO_MODE_MODELS.*investigation/);
    const unavailable = await invoke(["match", "--host", "alpha", "--unavailable-model", "small"], context);
    assert.equal(unavailable.code, 1);
    assert.match(unavailable.stderr, /NO_ELIGIBLE_MODEL/);
    const explicit = await invoke(["match", "--host", "alpha", "--model", "large"], context);
    assert.equal(explicit.code, 1);
    assert.match(explicit.stderr, /MODEL_NOT_ALLOWED/);
    const unsupported = await invoke(["match", "--host", "alpha", "--effort", "high", "--live-catalog"], context);
    assert.equal(unsupported.code, 1);
    assert.match(unsupported.stderr, /NO_ELIGIBLE_MODEL/);
  });

  it("uses caller effort independently of all four work modes", async () => {
    const context = setup();
    saveConfig(context.cwd, { cli: { alpha: {
      enabled: true,
      execution_models: ["large"],
      implementation_models: ["large"],
      investigation_models: ["large"],
      review_models: ["large"],
    } } }, { env: context.env });
    for (const mode of ["execution", "implementation", "investigation", "review"]) {
      const omitted = await invoke(["match", "--host", "alpha", "--work-mode", mode, "--json"], context);
      assert.equal(omitted.code, 0);
      assert.equal("reasoning_effort" in JSON.parse(omitted.stdout), false);
      for (const effort of ["low", "medium", "high"]) {
        const chosen = await invoke(["match", "--host", "alpha", "--work-mode", mode, "--effort", effort, "--json"], context);
        assert.equal(chosen.code, 0);
        assert.equal(JSON.parse(chosen.stdout).reasoning_effort, effort);
      }
    }
  });

  it("uses mode priority and skips candidates that fail explicit constraints", async () => {
    const context = setup();
    const byMode = await invoke(["match", "--host", "alpha", "--work-mode", "implementation", "--json"], context);
    assert.equal(byMode.code, 0);
    assert.equal(JSON.parse(byMode.stdout).model_id, "large");

    const byContext = await invoke(["match", "--host", "alpha", "--context-tokens", "200", "--live-catalog", "--json"], context);
    assert.equal(JSON.parse(byContext.stdout).model_id, "large");
    const byEffort = await invoke(["match", "--host", "alpha", "--effort", "high", "--live-catalog", "--json"], context);
    assert.equal(JSON.parse(byEffort.stdout).model_id, "large");
    const byTier = await invoke(["match", "--host", "alpha", "--service-tier", "priority", "--live-catalog", "--json"], context);
    assert.equal(JSON.parse(byTier.stdout).model_id, "large");
    const unavailable = await invoke(["match", "--host", "alpha", "--unavailable-model", "small", "--json"], context);
    assert.equal(JSON.parse(unavailable.stdout).model_id, "large");

    const mismatch = await invoke(["match", "--host", "alpha", "--model", "small", "--effort", "high", "--live-catalog"], context);
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.stderr, /EFFORT_UNSUPPORTED/);
  });

  it("prevents cross-host execution when native invocation evidence exists", async () => {
    const context = setup();
    context.env.ALPHA_HOST = "native-alpha";
    const result = await invoke(["models", "--host", "beta", "--json"], context);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /HOST_MISMATCH/);

    context.env.BATON_HOST = "beta";
    const conflicting = await invoke(["match", "--json"], context);
    assert.equal(conflicting.code, 1);
    assert.match(conflicting.stderr, /invocation signals disagree/);
  });

  it("emits native spawn arguments with the exact catalog model id and no ticket", async () => {
    const context = setup();
    const brief = path.join(context.cwd, "brief.json");
    fs.writeFileSync(brief, JSON.stringify({
      goal: "Implement selection",
      acceptance: ["Focused tests pass"],
      scope: ["src/lib/native.ts"],
      mode: "write",
    }));
    const result = await invoke(["spawn", "--brief", brief, "--host", "alpha", "--model", "large", "--effort", "high", "--json"], context);
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.model_id, "large");
    assert.equal(payload.reasoning_effort, "high");
    assert.equal(payload.fork_context, false);
    assert.equal(payload.spawned, false);
    assert.equal(payload.max_concurrent_subagents, 3);
    assert.equal(payload.mode, "write");
    assert.match(payload.prompt, /Implement selection/);
    assert.equal("ticket" in payload || "ticket_id" in payload || "reservation" in payload, false);
    assert.equal(fs.existsSync(path.join(context.home, ".baton", "spawns")), false);
    const config = loadConfig(context.cwd, { env: context.env });
    config.cli.alpha!.max_concurrent_subagents = 6;
    saveConfig(context.cwd, config, { env: context.env });
    const updated = await invoke(["spawn", "--brief", brief, "--host", "alpha", "--json"], context);
    assert.equal(updated.code, 0);
    assert.equal(JSON.parse(updated.stdout).max_concurrent_subagents, 6);
  });

  it("prepares batch handoffs with one catalog selection and preserves single-brief payloads", async () => {
    const context = setup();
    const first = { goal: "Implement selection", acceptance: ["Focused tests pass"], scope: ["src/lib/native.ts"], mode: "write" };
    const second = { goal: "Review result", acceptance: ["Return findings"] };
    const singleFile = path.join(context.cwd, "single.json");
    const batchFile = path.join(context.cwd, "batch.json");
    fs.writeFileSync(singleFile, JSON.stringify(first));
    fs.writeFileSync(batchFile, JSON.stringify([first, second]));
    let discoveries = 0;
    const provider = context.provider;
    context.provider = (host) => ({ discoverModels: async (options) => {
      discoveries += 1;
      return provider(host).discoverModels(options);
    } });

    const single = await invoke(["spawn", "--brief", singleFile, "--host", "alpha", "--json"], context);
    assert.equal(single.code, 0, single.stderr);
    const singlePayload = JSON.parse(single.stdout);
    assert.equal("brief_diagnostics" in singlePayload, false);

    discoveries = 0;
    const batch = await invoke(["spawn", "--briefs", batchFile, "--host", "alpha", "--live-catalog", "--json"], context);
    assert.equal(batch.code, 0, batch.stderr);
    const batchPayload = JSON.parse(batch.stdout);
    assert.deepEqual(Object.keys(batchPayload), ["handoffs"]);
    assert.equal(batchPayload.handoffs.length, 2);
    assert.deepEqual(batchPayload.handoffs[0], singlePayload);
    assert.match(batchPayload.handoffs[1].prompt, /Review result/);
    assert.equal(discoveries, 1);

    const overBudget = await invoke(["spawn", "--brief", singleFile, "--brief-budget-chars", "1", "--host", "alpha", "--json"], context);
    assert.equal(overBudget.code, 0, overBudget.stderr);
    assert.equal(JSON.parse(overBudget.stdout).brief_diagnostics.over_budget, true);
  });

  it("passes non-GPT provider-prefixed model IDs through selection and handoffs unchanged", async () => {
    const context = setup();
    const prefixed = ["cursor/claude-fable-5-1", "kimi/k3-256k"];
    const config = loadConfig(context.cwd, { env: context.env });
    config.cli.alpha!.execution_models = [...prefixed];
    config.cli.alpha!.implementation_models = [...prefixed];
    saveConfig(context.cwd, config, { env: context.env });
    context.provider = (host) => ({ discoverModels: async () => ({
      cli: host,
      adapter_id: host,
      version: "test",
      models: prefixed.map((id) => model(id)),
    }) });

    const matched = await invoke(["match", "--host", "alpha", "--model", prefixed[0], "--json"], context);
    assert.equal(matched.code, 0, matched.stderr);
    assert.equal(JSON.parse(matched.stdout).model_id, prefixed[0]);

    const briefFile = path.join(context.cwd, "prefixed-single.json");
    fs.writeFileSync(briefFile, JSON.stringify({ goal: "Investigate", acceptance: ["Report"] }));
    const single = await invoke(["spawn", "--brief", briefFile, "--host", "alpha", "--model", prefixed[0], "--json"], context);
    assert.equal(single.code, 0, single.stderr);
    const singlePayload = JSON.parse(single.stdout);
    assert.equal(singlePayload.model_id, prefixed[0]);
    assert.equal("reasoning_effort" in singlePayload, false);

    const batchFile = path.join(context.cwd, "prefixed-batch.json");
    fs.writeFileSync(batchFile, JSON.stringify([
      { brief: { goal: "First", acceptance: ["Report"] }, selection: { model: prefixed[0] } },
      { brief: { goal: "Second", acceptance: ["Report"] }, selection: { model: prefixed[1] } },
    ]));
    const batch = await invoke(["spawn", "--briefs", batchFile, "--host", "alpha", "--json"], context);
    assert.equal(batch.code, 0, batch.stderr);
    const handoffs = JSON.parse(batch.stdout).handoffs;
    assert.deepEqual(handoffs.map((item: { model_id: string }) => item.model_id), prefixed);
    for (const handoff of handoffs) {
      assert.equal("reasoning_effort" in handoff, false);
      assert.equal("effort" in handoff, false);
      assert.equal(handoff.spawned, false);
      assertExecutionContract(handoff.execution_contract);
    }
    assertExecutionContract(singlePayload.execution_contract);
  });

  it("rejects empty and malformed batches before catalog discovery", async () => {
    const context = setup();
    let discoveries = 0;
    const provider = context.provider;
    context.provider = (host) => ({ discoverModels: async (options) => {
      discoveries += 1;
      return provider(host).discoverModels(options);
    } });
    for (const [name, contents, expected] of [
      ["empty", "[]", /non-empty JSON array/],
      ["object", "{}", /non-empty JSON array/],
      ["invalid", JSON.stringify([{ goal: "", acceptance: [] }]), /WORKER_BRIEF_INVALID/],
      ["too-many", JSON.stringify(Array.from({ length: 129 }, () => ({ goal: "Check", acceptance: ["Report"] }))), /at most 128/],
    ] as const) {
      const file = path.join(context.cwd, `${name}.json`);
      fs.writeFileSync(file, contents);
      const result = await invoke(["spawn", "--briefs", file, "--host", "alpha"], context);
      assert.equal(result.code, 1);
      assert.match(result.stderr, expected);
    }
    const singleFile = path.join(context.cwd, "single.json");
    const batchFile = path.join(context.cwd, "valid-batch.json");
    fs.writeFileSync(singleFile, JSON.stringify({ goal: "Check", acceptance: ["Report"] }));
    fs.writeFileSync(batchFile, JSON.stringify([{ goal: "Check", acceptance: ["Report"] }]));
    const exclusive = await invoke(["spawn", "--brief", singleFile, "--briefs", batchFile, "--host", "alpha"], context);
    assert.equal(exclusive.code, 1);
    assert.match(exclusive.stderr, /mutually exclusive/);
    const invalidBudget = await invoke(["spawn", "--brief", singleFile, "--brief-budget-chars", "0", "--host", "alpha"], context);
    assert.equal(invalidBudget.code, 1);
    assert.match(invalidBudget.stderr, /brief-budget-chars must be a positive integer/);
    assert.equal(discoveries, 0);
  });

  it("reads each installed manifest once for a batch using the default provider", async () => {
    const context = setup();
    saveConfig(context.cwd, { cli: { alpha: { enabled: true, execution_models: ["alpha-model"] } } }, { env: context.env });
    const batchFile = path.join(context.cwd, "default-provider-batch.json");
    fs.writeFileSync(batchFile, JSON.stringify([
      { goal: "Check catalog", acceptance: ["Report"] },
      { goal: "Check catalog again", acceptance: ["Report"] },
    ]));
    const output: string[] = [];
    const errors: string[] = [];
    const mutableFs = fs as typeof fs & { readFileSync: (...args: any[]) => any };
    const originalReadFileSync = mutableFs.readFileSync;
    let manifestReads = 0;
    mutableFs.readFileSync = (...args: any[]) => {
      if (String(args[0]).endsWith("adapter.json")) manifestReads += 1;
      return originalReadFileSync(...args);
    };
    try {
      const code = await run(["spawn", "--briefs", batchFile, "--host", "alpha", "--json"], {
        cwd: context.cwd,
        env: context.env,
        stdout: { write: (text) => output.push(text) },
        stderr: { write: (text) => errors.push(text) },
      });
      assert.equal(code, 0, errors.join(""));
      assert.equal(JSON.parse(output.join("")).handoffs.length, 2);
      assert.equal(manifestReads, 2);
    } finally {
      mutableFs.readFileSync = originalReadFileSync;
    }
  });

  it("records append-only terminal results and status returns the latest 20 for cwd and host", async () => {
    const context = setup();
    for (let index = 0; index < 22; index += 1) {
      const result = await invoke([
        "record", "--host", "alpha", "--handle", `task-${index}`, "--model", "large",
        "--status", "completed", "--text", `result ${index}`, "--json",
      ], context);
      assert.equal(result.code, 0);
    }
    const status = await invoke(["status", "--host", "alpha", "--json"], context);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.results.length, 20);
    assert.equal(payload.results[0].native_handle, "task-21");
    assert.equal(payload.results.at(-1).native_handle, "task-2");
    assert.deepEqual(Object.keys(payload.results[0]).sort(), ["cwd", "host", "model", "native_handle", "result", "status", "timestamp"]);
  });

  it("accepts all six NativeResultStatus values in appendNativeResult and recentNativeResults and rejects unknown ones", () => {
    const context = setup();
    try {
      assert.deepEqual(NATIVE_RESULT_STATUSES, [
        "completed",
        "checkpoint",
        "needs_decision",
        "stalled",
        "blocked",
        "failed",
      ]);
      for (const status of NATIVE_RESULT_STATUSES) {
        const record = appendNativeResult({
          cwd: context.cwd,
          host: "alpha",
          model: "large",
          native_handle: `handle-${status}`,
          status,
          result: `outcome ${status}`,
        }, context.env);
        assert.equal(record.status, status);
      }

      assert.throws(
        () => appendNativeResult({
          cwd: context.cwd,
          host: "alpha",
          model: "large",
          native_handle: "handle-invalid",
          status: "unknown" as never,
          result: "bad status",
        }, context.env),
        /INVALID_RESULT_STATUS/,
      );

      fs.appendFileSync(
        resultsPath(context.env),
        `${JSON.stringify({
          cwd: context.cwd,
          host: "alpha",
          model: "large",
          native_handle: "handle-foreign",
          status: "unknown",
          result: "should be ignored",
          timestamp: new Date().toISOString(),
        })}\n`,
        "utf8",
      );

      const records = recentNativeResults(context.cwd, "alpha", context.env, 20);
      assert.equal(records.length, 6);
      assert.deepEqual(
        records.map((item) => item.status),
        [...NATIVE_RESULT_STATUSES].reverse(),
      );
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });
  it("rejects unavailable or hidden explicit models and retired commands without creating runtime state", async () => {
    const context = setup();
    for (const args of [
      ["--model", "hidden"],
      ["--model", "foreign"],
      ["--model", "small", "--unavailable-model", "small"],
      ["--model", "small", "--service-tier", "fast"],
    ]) {
      assert.equal((await invoke(["match", "--host", "alpha", "--live-catalog", ...args], context)).code, 1);
    }
    assert.equal((await invoke(["dispatch", "next", "--host", "alpha"], context)).code, 2);
    assert.deepEqual(fs.readdirSync(path.join(context.home, ".baton")), ["config.toml"]);
  });

  it("leaves omitted effort to the host even when the catalog advertises a default", async () => {
    const context = setup();
    const provider = context.provider;
    context.provider = (host) => ({ discoverModels: async () => {
      const catalog = await provider(host).discoverModels();
      catalog.models = [model("small", { reasoning_efforts: [{ id: "medium", description: "" }] })];
      return catalog;
    } });
    const result = await invoke(["match", "--host", "alpha", "--context-tokens", "1000000", "--json"], context);
    assert.equal(result.code, 0, result.stderr);
    const selected = JSON.parse(result.stdout);
    assert.equal(selected.context_capacity, "unknown");
    assert.equal("reasoning_effort" in selected, false);
    assert.ok(selected.disclosures.some((text) => text.includes("effort not specified")));
    assert.ok(selected.disclosures.some((text) => text.includes("capacity unknown")));
    const brief = path.join(context.cwd, "brief.json");
    fs.writeFileSync(brief, JSON.stringify({ goal: "Check facts", acceptance: ["Report findings"] }));
    const spawned = await invoke(["spawn", "--brief", brief, "--host", "alpha", "--context-tokens", "1000000", "--json"], context);
    assert.equal(spawned.code, 0, spawned.stderr);
    const payload = JSON.parse(spawned.stdout);
    assert.equal(payload.context_capacity, "unknown");
    assert.deepEqual(payload.disclosures, selected.disclosures);

  });

  it("selects directly from config.toml without live discovery even when adapter login fails", async () => {
    const context = setup();
    try {
      let discoveries = 0;
      context.provider = () => ({
        discoverModels: async () => {
          discoveries += 1;
          throw new Error("CLI session requires login");
        },
      });
      const brief = path.join(context.cwd, "offline-brief.json");
      fs.writeFileSync(brief, JSON.stringify({ goal: "Run offline", acceptance: ["Works"] }));

      const spawnRes = await invoke(["spawn", "--brief", brief, "--host", "alpha", "--json"], context);
      assert.equal(spawnRes.code, 0, spawnRes.stderr);
      assert.equal(discoveries, 0);
      assert.equal(JSON.parse(spawnRes.stdout).model_id, "small");

      const fallbackRes = await invoke(
        ["spawn", "--brief", brief, "--host", "alpha", "--unavailable-model", "small", "--json"],
        context,
      );
      assert.equal(fallbackRes.code, 0, fallbackRes.stderr);
      assert.equal(discoveries, 0);
      assert.equal(JSON.parse(fallbackRes.stdout).model_id, "large");

      const liveRes = await invoke(
        ["spawn", "--brief", brief, "--host", "alpha", "--live-catalog", "--json"],
        context,
      );
      assert.equal(liveRes.code, 1);
      assert.equal(discoveries, 1);
      assert.match(liveRes.stderr, /CLI session requires login/);
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });

  it("uses locally cached catalog metadata populated by baton models without re-discovering", async () => {
    const context = setup();
    try {
      let discoveries = 0;
      const baseProvider = context.provider;
      context.provider = (host) => ({
        discoverModels: async (opts) => {
          discoveries += 1;
          return baseProvider(host).discoverModels(opts);
        },
      });

      const modelsRes = await invoke(["models", "--host", "alpha", "--json"], context);
      assert.equal(modelsRes.code, 0, modelsRes.stderr);
      assert.equal(discoveries, 1);

      // Subsequent match uses cached metadata for constraints with zero live discoveries
      const byContext = await invoke(["match", "--host", "alpha", "--context-tokens", "200", "--json"], context);
      assert.equal(byContext.code, 0, byContext.stderr);
      assert.equal(JSON.parse(byContext.stdout).model_id, "large");
      assert.equal(discoveries, 1);

      const mismatch = await invoke(["match", "--host", "alpha", "--model", "small", "--effort", "high"], context);
      assert.equal(mismatch.code, 1);
      assert.match(mismatch.stderr, /EFFORT_UNSUPPORTED/);
      assert.equal(discoveries, 1);
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });

  it("supports review as the 4th independent work mode across match, spawn, config, and init", async () => {
    const context = setup();
    try {
      const emptyReview = await invoke(["match", "--host", "alpha", "--work-mode", "review"], context);
      assert.equal(emptyReview.code, 1);
      assert.match(emptyReview.stderr, /NO_MODE_MODELS.*review/);

      const batchFile = path.join(context.cwd, "review-batch.json");
      const brief = { goal: "Inspect diff", acceptance: ["Report findings"] };
      fs.writeFileSync(batchFile, JSON.stringify([
        { brief, selection: { work_mode: "review" } },
      ]));
      const emptyBatch = await invoke(["spawn", "--briefs", batchFile, "--host", "alpha", "--json"], context);
      assert.equal(emptyBatch.code, 1);
      assert.match(emptyBatch.stderr, /NO_MODE_MODELS.*review/);

      const configured = await invoke([
        "config", "--cli", "alpha", "--review-model", "large,small", "--review-model", "large",
      ], context);
      assert.equal(configured.code, 0, configured.stderr);
      assert.match(configured.stdout, /review=large > small/);
      assert.deepEqual(loadConfig(context.cwd, { env: context.env }).cli.alpha?.review_models, ["large", "small"]);

      const matchReview = await invoke(["match", "--host", "alpha", "--work-mode", "review", "--json"], context);
      assert.equal(matchReview.code, 0, matchReview.stderr);
      const selected = JSON.parse(matchReview.stdout);
      assert.equal(selected.work_mode, "review");
      assert.equal(selected.model_id, "large");

      const spawnBatch = await invoke(["spawn", "--briefs", batchFile, "--host", "alpha", "--json"], context);
      assert.equal(spawnBatch.code, 0, spawnBatch.stderr);
      const handoffs = JSON.parse(spawnBatch.stdout).handoffs;
      assert.equal(handoffs.length, 1);
      assert.equal(handoffs[0].work_mode, "review");
      assert.equal(handoffs[0].model_id, "large");

      const reinit = await invoke(["init", "--cli", "alpha"], context);
      assert.equal(reinit.code, 0, reinit.stderr);
      assert.deepEqual(loadConfig(context.cwd, { env: context.env }).cli.alpha?.review_models, ["large", "small"]);

      const allReview = await invoke(["config", "--cli", "alpha", "--review-model", "all", "--json"], context);
      assert.equal(allReview.code, 0, allReview.stderr);
      assert.deepEqual(JSON.parse(allReview.stdout).review_models, ["small", "large"]);

      const clearReview = await invoke(["config", "--cli", "alpha", "--review-model", "none", "--json"], context);
      assert.equal(clearReview.code, 0, clearReview.stderr);
      assert.equal("review_models" in JSON.parse(clearReview.stdout), false);
      assert.equal(loadConfig(context.cwd, { env: context.env }).cli.alpha?.review_models, undefined);

      const prompts: string[] = [];
      const interactiveOut: string[] = [];
      const interactiveErr: string[] = [];
      const interactiveCode = await run(["config"], {
        cwd: context.cwd,
        env: context.env,
        adapterProvider: context.provider,
        stdout: { write: (text) => interactiveOut.push(text) },
        stderr: { write: (text) => interactiveErr.push(text) },
        prompt: {
          select: async (opts) => (opts.initial ?? opts.choices[0].value) as never,
          multiSelect: async (opts) => {
            prompts.push(opts.message);
            if (opts.message === "Select CLI") return ["alpha"] as never;
            if (opts.message.includes("review")) return ["large"] as never;
            return (opts.initial || []) as never;
          },
        },
      });
      assert.equal(interactiveCode, 0, interactiveErr.join(""));
      assert.deepEqual(prompts.slice(1, 5), [
        "Select execution models in priority order",
        "Select implementation models in priority order",
        "Select investigation models in priority order",
        "Select review models in priority order",
      ]);
      assert.deepEqual(loadConfig(context.cwd, { env: context.env }).cli.alpha?.review_models, ["large"]);
    } finally {
      fs.rmSync(context.home, { recursive: true, force: true });
    }
  });

});
