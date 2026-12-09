import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import { run } from "../src/cli.js";
import { saveConfig } from "../src/lib/config.js";
import {
  appendDispatches,
  dispatchesPath,
  readDispatches,
  tryAppendDispatches,
} from "../src/lib/dispatch-log.js";
import {
  buildInsightsReport,
  scanAntigravitySessions,
  scanCodexSessions,
} from "../src/lib/insights.js";
import { aggregateInsightsReport, resolveStatusFromResults } from "../src/lib/insights-aggregation.js";
import type { DispatchRecord, InsightRun, TokenUsage } from "../src/lib/insights-types.js";
import { appendNativeResult, resultsPath, type NativeResultRecord } from "../src/lib/native.js";
import {
  calculateEquivalentSaving,
  calculateTokenCostUsd,
  classifyModelTier,
  lookupModelPricing,
  normalizeModelId,
} from "../src/lib/pricing.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "baton-insights-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(rootDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = path.join(rootDir, "home");
  const agyDir = path.join(rootDir, "agy");
  const codexHome = path.join(rootDir, "codex");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  return fixtureAdapterEnv({
    HOME: home,
    USERPROFILE: home,
    BATON_AGY_DATA_DIR: agyDir,
    BATON_CODEX_HOME: codexHome,
    ...extra,
  });
}

function captureOutput() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (chunk: string) => { out += chunk; } },
    stderr: { write: (chunk: string) => { err += chunk; } },
    text: () => ({ out, err }),
  };
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n")}\n`,
    "utf8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pricing lookup and equivalent saving", () => {
  it("resolves OpenAI/Codex, Gemini/Antigravity, and Claude models with normalized prefix matching", () => {
    const cases: Array<[string, string, "light" | "balanced" | "flagship"]> = [
      ["gpt-5.4", "gpt-5.4", "flagship"],
      ["openai/gpt-5.4-high", "gpt-5.4", "flagship"],
      ["gpt-5.4-mini-2026-03-01", "gpt-5.4-mini", "light"],
      ["gpt-5-2025-08-07", "gpt-5", "flagship"],
      ["gpt-5-mini-low", "gpt-5-mini", "light"],
      ["o3-high", "o3", "flagship"],
      ["o4-mini-2025-04-16", "o4-mini", "balanced"],
      ["gpt-4.1", "gpt-4.1", "balanced"],
      ["gpt-4.1-mini", "gpt-4.1-mini", "light"],
      ["codex-mini-latest", "codex-mini", "light"],
      ["google/gemini-3-pro-preview", "gemini-3-pro", "flagship"],
      ["gemini-3-flash-high", "gemini-3-flash", "light"],
      ["gemini-2.5-pro", "gemini-2.5-pro", "flagship"],
      ["gemini-2.5-flash", "gemini-2.5-flash", "light"],
      ["gemini-2.5-flash-lite", "gemini-2.5-flash-lite", "light"],
      ["gemini-4-neon-xhigh", "gemini-4-neon", "light"],
      ["anthropic/claude-opus-4-1-20250805", "claude-opus-4", "flagship"],
      ["claude-sonnet-4-5-20250929", "claude-sonnet-4", "balanced"],
      ["claude-haiku-4-5-20251001", "claude-haiku-4", "light"],
    ];

    for (const [rawId, expectedKey, expectedTier] of cases) {
      const pricing = lookupModelPricing(rawId);
      assert.ok(pricing, `expected pricing match for ${rawId}`);
      assert.equal(pricing.matched_key, expectedKey);
      assert.equal(pricing.tier, expectedTier);
      assert.equal(classifyModelTier(rawId), expectedTier);
    }

    assert.equal(normalizeModelId("OpenAI/GPT-5.4-Mini-XHigh"), "gpt-5.4-mini");
    assert.equal(lookupModelPricing("custom-unknown-model"), null);
    assert.equal(classifyModelTier("custom-mini-v2"), "light");
    assert.equal(classifyModelTier("custom-pro-v2"), "flagship");
    assert.equal(classifyModelTier("custom-unknown-model"), "balanced");
  });

  it("computes token costs with cached discount and equivalent flagship savings", () => {
    const usage: TokenUsage = {
      input_tokens: 1_000_000,
      cached_input_tokens: 800_000,
      output_tokens: 100_000,
      total_tokens: 1_100_000,
    };
    const miniPricing = lookupModelPricing("gpt-5.4-mini")!;
    // uncached 200k * 0.75 + cached 800k * 0.075 + output 100k * 4.5 = 0.15 + 0.06 + 0.45 = 0.66
    assert.equal(calculateTokenCostUsd(usage, miniPricing), 0.66);

    const saving = calculateEquivalentSaving({
      workerModel: "gpt-5.4-mini-high",
      workerUsage: usage,
      baselineModel: "gpt-5.4",
      host: "codex",
    });
    // baseline gpt-5.4: uncached 200k * 2.5 + cached 800k * 0.25 + output 100k * 15 = 0.5 + 0.2 + 1.5 = 2.2
    assert.equal(saving.baseline_model, "gpt-5.4");
    assert.equal(saving.actual_usd, 0.66);
    assert.equal(saving.baseline_usd, 2.2);
    assert.equal(saving.saved_usd, 1.54);
    assert.equal(saving.saved_pct, 70);

    const unpriced = calculateEquivalentSaving({
      workerModel: "mystery-model",
      workerUsage: usage,
      host: "codex",
    });
    assert.deepEqual(unpriced, {
      actual_usd: null,
      baseline_usd: null,
      saved_usd: null,
      saved_pct: null,
      baseline_model: null,
    });
  });
});

describe("dispatch log and spawn hook", () => {
  it("appends and reads dispatches newest-first while skipping malformed lines", () => {
    const root = makeTempDir();
    const env = makeEnv(root);

    const d1: DispatchRecord = {
      id: "d-1",
      timestamp: "2026-12-01T10:00:00.000Z",
      cwd: "/repo/app",
      host: "codex",
      work_mode: "execution",
      model_id: "gpt-5.4-mini",
      reasoning_effort: "low",
      brief_chars: 320,
      goal: "Run unit checks",
      batch_size: 1,
    };
    const d2: DispatchRecord = {
      id: "d-2",
      timestamp: "2026-12-05T12:00:00.000Z",
      cwd: "/repo/app",
      host: "agy",
      work_mode: "investigation",
      model_id: "gemini-3-flash",
      reasoning_effort: null,
      brief_chars: 480,
      goal: "Trace API paths",
      batch_size: 2,
    };

    appendDispatches([d1], env);
    fs.appendFileSync(dispatchesPath(env), "{corrupt-json\n", "utf8");
    appendDispatches([d2], env);

    const all = readDispatches({ env });
    assert.equal(all.length, 2);
    assert.equal(all[0].id, "d-2");
    assert.equal(all[1].id, "d-1");

    const codexOnly = readDispatches({ env, host: "codex" });
    assert.equal(codexOnly.length, 1);
    assert.equal(codexOnly[0].id, "d-1");

    const recentOnly = readDispatches({ env, since: new Date("2026-12-03T00:00:00.000Z") });
    assert.equal(recentOnly.length, 1);
    assert.equal(recentOnly[0].id, "d-2");
  });

  it("never throws when ~/.baton is unwritable during tryAppendDispatches or baton spawn", async () => {
    const root = makeTempDir();
    const blockingFile = path.join(root, "not-a-dir");
    fs.writeFileSync(blockingFile, "lock", "utf8");
    const env = fixtureAdapterEnv({ HOME: blockingFile, USERPROFILE: blockingFile });

    const sample: DispatchRecord = {
      id: "d-fail",
      timestamp: new Date().toISOString(),
      cwd: root,
      host: "alpha",
      work_mode: "execution",
      model_id: "small",
      reasoning_effort: null,
      brief_chars: 100,
      goal: "Test unwritable home",
      batch_size: 1,
    };
    assert.equal(tryAppendDispatches([sample], env), false);

    // Prepare a valid project config and writable home first, then verify spawn JSON parity + dispatch logging
    const writableRoot = makeTempDir();
    const writableEnv = makeEnv(writableRoot);
    const projectDir = path.join(writableRoot, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    saveConfig(
      projectDir,
      {
        cli: {
          alpha: {
            enabled: true,
            execution_models: ["small", "large"],
            implementation_models: ["large", "small"],
          },
        },
      },
      { env: writableEnv },
    );

    const briefFile = path.join(writableRoot, "brief.json");
    fs.writeFileSync(
      briefFile,
      JSON.stringify({
        goal: "Implement cache layer",
        acceptance: ["Unit tests pass"],
        mode: "write",
        scope: ["src/cache.ts"],
      }),
      "utf8",
    );

    const spawnIo = captureOutput();
    const exitCode = await run(
      ["spawn", "--brief", briefFile, "--host", "alpha", "--work-mode", "implementation", "--json"],
      { cwd: projectDir, env: writableEnv, ...spawnIo },
    );
    assert.equal(exitCode, 0, spawnIo.text().err);
    const payload = JSON.parse(spawnIo.text().out);
    assert.equal(payload.host, "alpha");
    assert.equal(payload.spawned, false);
    assert.equal(payload.work_mode, "implementation");

    const logged = readDispatches({ env: writableEnv });
    assert.equal(logged.length, 1);
    assert.equal(logged[0].host, "alpha");
    assert.equal(logged[0].work_mode, "implementation");
    assert.equal(logged[0].model_id, payload.model_id);
    assert.equal(logged[0].goal, "Implement cache layer");
    assert.equal(logged[0].batch_size, 1);

    // Now simulate unwritable HOME for spawn and confirm spawn still succeeds with identical JSON shape
    const configSrc = path.join(writableEnv.HOME!, ".baton", "config.toml");
    assert.ok(fs.existsSync(configSrc));
    const readOnlyHome = path.join(writableRoot, "ro-home");
    fs.mkdirSync(path.join(readOnlyHome, ".baton"), { recursive: true });
    fs.copyFileSync(configSrc, path.join(readOnlyHome, ".baton", "config.toml"));
    fs.chmodSync(path.join(readOnlyHome, ".baton"), 0o500);
    try {
      const roEnv = fixtureAdapterEnv({ HOME: readOnlyHome, USERPROFILE: readOnlyHome });
      const roIo = captureOutput();
      const roCode = await run(
        ["spawn", "--brief", briefFile, "--host", "alpha", "--json"],
        { cwd: projectDir, env: roEnv, ...roIo },
      );
      assert.equal(roCode, 0, roIo.text().err);
      const roPayload = JSON.parse(roIo.text().out);
      assert.equal(roPayload.host, "alpha");
      assert.equal(roPayload.spawned, false);
    } finally {
      fs.chmodSync(path.join(readOnlyHome, ".baton"), 0o700);
    }
  });
});

describe("Antigravity and Codex local session scanning", () => {
  it("parses Antigravity transcript_full.jsonl without SQLite and degrades cleanly on corrupt SQLite", async () => {
    const root = makeTempDir();
    const env = makeEnv(root);
    const agyDir = env.BATON_AGY_DATA_DIR!;

    writeJsonl(
      path.join(agyDir, "brain", "conv-no-db", ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-06T10:00:00Z",
          content: "Inspect login flow",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:05Z",
          model: "gemini-3-flash-high",
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 200,
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-06T10:00:15Z",
          model: "gemini-3-flash-high",
          input_tokens: 500,
          cache_read_tokens: 1000,
          output_tokens: 300,
        },
      ],
    );

    const sessions = await scanAntigravitySessions(env);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, "conv-no-db");
    assert.equal(sessions[0].title, "Inspect login flow");
    assert.equal(sessions[0].model, "gemini-3-flash-high");
    assert.equal(sessions[0].effort, "high");
    assert.deepEqual(sessions[0].usage, {
      input_tokens: 2500,
      cached_input_tokens: 1000,
      output_tokens: 500,
      total_tokens: 3000,
    });

    // Corrupt SQLite file should never throw
    fs.writeFileSync(path.join(agyDir, "conversation_summaries.db"), "not-a-sqlite-db", "utf8");
    const withCorruptDb = await scanAntigravitySessions(env);
    assert.equal(withCorruptDb.length, 1);
    assert.equal(withCorruptDb[0].usage?.total_tokens, 3000);
  });

  it("enriches Antigravity sessions from readonly SQLite (conversation_summaries.db & conversations/<id>.db)", async () => {
    const root = makeTempDir();
    const env = makeEnv(root);
    const agyDir = env.BATON_AGY_DATA_DIR!;
    const now = new Date("2026-12-07T12:00:00.000Z");

    const db = new Database(path.join(agyDir, "conversation_summaries.db"));
    db.run(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT
      )
    `);
    db.run(`
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      )
    `);
    db.run(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)`,
      "agy-root",
      "Build Insights Core",
      "2026-12-07T11:00:00Z",
      JSON.stringify(["file:///workspace/openbaton"]),
      "",
      "",
    );
    db.run(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)`,
      "agy-child-1",
      "",
      "2026-12-07T11:05:00Z",
      JSON.stringify(["file:///workspace/openbaton"]),
      "parser-worker",
      "agy-root",
    );
    db.run(`INSERT INTO conversation_parents VALUES (?, ?)`, "agy-child-2", "agy-root");
    db.close();

    // Fallback conversations/<id>.db for agy-child-2 (not in conversation_summaries row)
    fs.mkdirSync(path.join(agyDir, "conversations"), { recursive: true });
    const conv2Db = new Database(path.join(agyDir, "conversations", "agy-child-2.db"));
    conv2Db.run(`
      CREATE TABLE conversation_meta (
        title TEXT,
        cwd TEXT,
        parent_id TEXT,
        model TEXT
      )
    `);
    conv2Db.run(
      `INSERT INTO conversation_meta VALUES (?, ?, ?, ?)`,
      "Verify Insights Tests",
      "/workspace/openbaton",
      "agy-root",
      "gemini-3-flash",
    );
    conv2Db.close();

    writeJsonl(
      path.join(agyDir, "brain", "agy-root", ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-07T11:00:00Z",
          model: "gemini-3-pro-high",
          input_tokens: 20_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
        },
      ],
    );
    writeJsonl(
      path.join(agyDir, "brain", "agy-child-1", ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-07T11:00:50Z",
          content: "[Baton worker brief]\nGoal: Implement pricing",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-07T11:01:00Z",
          model: "gemini-3-flash",
          input_tokens: 200_000,
          cache_read_tokens: 800_000,
          output_tokens: 50_000,
        },
      ],
    );
    writeJsonl(
      path.join(agyDir, "brain", "agy-child-2", ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-07T11:01:50Z",
          content: "[Baton worker brief]\nGoal: Write tests",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-07T11:02:00Z",
          input_tokens: 100_000,
          cache_read_tokens: 400_000,
          output_tokens: 50_000,
        },
      ],
    );

    const report = await buildInsightsReport({ env, range: "7d", host: "agy", now });
    assert.equal(report.usage_available, true);
    assert.deepEqual(report.hosts_with_usage, ["agy"]);
    assert.equal(report.runs.length, 1);

    const run = report.runs[0];
    assert.equal(run.source, "host-session");
    assert.equal(run.title, "Build Insights Core");
    assert.equal(run.cwd, "/workspace/openbaton");
    assert.equal(run.root_model, "gemini-3-pro-high");
    assert.equal(run.tasks.length, 3);
    assert.equal(run.worker_usage?.input_tokens, 1_500_000);
    assert.equal(run.worker_usage?.cached_input_tokens, 1_200_000);
    assert.equal(run.worker_usage?.output_tokens, 100_000);
    assert.equal(run.saving.baseline_model, "gemini-3-pro");
    assert.ok((run.saving.saved_usd ?? 0) > 0);
    assert.equal(report.kpis.worker_tokens, 1_600_000);
    assert.equal(report.kpis.total_tokens, 1_621_000);
    assert.equal(report.kpis.cache_hit_pct, 80);
  });

  it("parses Codex rollout JSONL logs (root + child thread) and correlates dispatches + results", async () => {
    const root = makeTempDir();
    const env = makeEnv(root);
    const codexSessions = path.join(env.BATON_CODEX_HOME!, "sessions", "2026", "12", "07");
    const now = new Date("2026-12-07T12:00:00.000Z");

    writeJsonl(path.join(codexSessions, "rollout-root.jsonl"), [
      {
        timestamp: "2026-12-07T10:00:00Z",
        type: "session_meta",
        payload: {
          id: "thread-root",
          session_id: "thread-root",
          cwd: "/workspace/repo",
          source: "vscode",
        },
      },
      {
        timestamp: "2026-12-07T10:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4", cwd: "/workspace/repo" },
      },
      {
        timestamp: "2026-12-07T10:00:02Z",
        type: "event_msg",
        payload: { type: "user_message", message: "Refactor telemetry module" },
      },
      {
        timestamp: "2026-12-07T10:00:10Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100_000,
              cached_input_tokens: 50_000,
              output_tokens: 2_000,
              total_tokens: 102_000,
            },
          },
        },
      },
      {
        timestamp: "2026-12-07T10:05:00Z",
        type: "event_msg",
        payload: { type: "task_complete" },
      },
    ]);

    writeJsonl(path.join(codexSessions, "rollout-child.jsonl"), [
      {
        timestamp: "2026-12-07T10:00:30Z",
        type: "session_meta",
        payload: {
          id: "thread-child-1",
          session_id: "thread-root",
          parent_thread_id: "thread-root",
          cwd: "/workspace/repo",
          source: { subagent: { thread_spawn: { parent_thread_id: "thread-root" } } },
        },
      },
      {
        timestamp: "2026-12-07T10:00:31Z",
        type: "turn_context",
        payload: { model: "gpt-5.4-mini", reasoning_effort: "low" },
      },
      {
        timestamp: "2026-12-07T10:01:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: null,
        },
      },
      {
        timestamp: "2026-12-07T10:02:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 500_000,
              cached_input_tokens: 400_000,
              output_tokens: 10_000,
              total_tokens: 510_000,
            },
          },
        },
      },
      {
        timestamp: "2026-12-07T10:04:00Z",
        type: "event_msg",
        payload: { type: "task_complete" },
      },
    ]);

    const parsed = await scanCodexSessions(env);
    assert.equal(parsed.length, 2);

    appendDispatches(
      [
        {
          id: "disp-codex-1",
          timestamp: "2026-12-07T10:00:25Z",
          cwd: "/workspace/repo",
          host: "codex",
          work_mode: "execution",
          model_id: "gpt-5.4-mini",
          reasoning_effort: "low",
          brief_chars: 1200,
          goal: "Write parser unit tests",
          batch_size: 1,
        },
      ],
      env,
    );

    const report = await buildInsightsReport({ env, range: "7d", host: "codex", now });
    assert.equal(report.usage_available, true);
    assert.deepEqual(report.hosts_with_usage, ["codex"]);
    assert.equal(report.kpis.total_dispatches, 1);
    assert.equal(report.kpis.offload_pct, 100);
    assert.equal(report.kpis.avg_brief_chars, 1200);
    assert.equal(report.kpis.worker_tokens, 510_000);
    assert.equal(report.kpis.total_tokens, 612_000);
    assert.equal(report.kpis.cached_tokens, 400_000);
    assert.equal(report.kpis.cache_hit_pct, 80);
    assert.equal(report.kpis.est_saved_pct, 70);
    assert.ok((report.kpis.est_saved_usd ?? 0) > 0);
    assert.equal(report.runs.length, 1);
    assert.equal(report.runs[0].source, "baton+host");
    assert.equal(report.runs[0].work_mode, "execution");
    assert.equal(report.runs[0].tasks.length, 2);
    assert.equal(report.distribution.by_tier[0].key, "light");
    assert.equal(report.distribution.by_mode[0].key, "execution");
  });

  it("extracts Codex agentName (agent_role > agent_path leaf > agent_nickname > null) and propagates agent_name to InsightTask", async () => {
    const root = makeTempDir();
    const env = makeEnv(root);
    const codexSessions = path.join(env.BATON_CODEX_HOME!, "sessions", "2026", "12", "07");
    const now = new Date("2026-12-07T12:00:00.000Z");

    writeJsonl(path.join(codexSessions, "rollout-role.jsonl"), [
      {
        timestamp: "2026-12-07T09:00:00Z",
        type: "session_meta",
        payload: {
          id: "thread-role",
          parent_thread_id: "thread-parent",
          cwd: "/workspace/repo",
          agent_role: "research",
          agent_path: "/root/browser",
          agent_nickname: "scout",
        },
      },
      {
        timestamp: "2026-12-07T09:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4-mini" },
      },
      {
        timestamp: "2026-12-07T09:01:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200, total_tokens: 1200 } },
        },
      },
    ]);

    writeJsonl(path.join(codexSessions, "rollout-path.jsonl"), [
      {
        timestamp: "2026-12-07T09:05:00Z",
        type: "session_meta",
        payload: {
          id: "thread-path",
          parent_thread_id: "thread-parent",
          cwd: "/workspace/repo",
          agent_path: "/root/subagents/verifier/",
          agent_nickname: "nick-ignored",
        },
      },
      {
        timestamp: "2026-12-07T09:05:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4-mini" },
      },
      {
        timestamp: "2026-12-07T09:06:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 800, cached_input_tokens: 0, output_tokens: 100, total_tokens: 900 } },
        },
      },
    ]);

    writeJsonl(path.join(codexSessions, "rollout-nick.jsonl"), [
      {
        timestamp: "2026-12-07T09:10:00Z",
        type: "session_meta",
        payload: {
          id: "thread-nick",
          parent_thread_id: "thread-parent",
          cwd: "/workspace/repo",
          agent_nickname: "explorer",
        },
      },
      {
        timestamp: "2026-12-07T09:10:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4-mini" },
      },
      {
        timestamp: "2026-12-07T09:11:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, total_tokens: 550 } },
        },
      },
    ]);

    writeJsonl(path.join(codexSessions, "rollout-unnamed.jsonl"), [
      {
        timestamp: "2026-12-07T09:15:00Z",
        type: "session_meta",
        payload: {
          id: "thread-unnamed",
          parent_thread_id: "thread-parent",
          cwd: "/workspace/repo",
        },
      },
      {
        timestamp: "2026-12-07T09:15:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      },
      {
        timestamp: "2026-12-07T09:16:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 50, total_tokens: 250 } },
        },
      },
    ]);

    const parsed = await scanCodexSessions(env);
    const byId = new Map(parsed.map((item) => [item.id, item]));
    assert.equal(byId.get("thread-role")?.agentName, "research");
    assert.equal(byId.get("thread-path")?.agentName, "verifier");
    assert.equal(byId.get("thread-nick")?.agentName, "explorer");
    assert.equal(byId.get("thread-unnamed")?.agentName, null);

    appendDispatches(
      [
        {
          id: "disp-codex-agent-1",
          timestamp: "2026-12-07T08:59:55Z",
          cwd: "/workspace/repo",
          host: "codex",
          work_mode: "investigation",
          model_id: "gpt-5.4-mini",
          reasoning_effort: "low",
          brief_chars: 600,
          goal: "Investigate agent dimensions",
          batch_size: 4,
        },
        {
          id: "disp-unmatched-handle",
          timestamp: "2026-12-07T09:20:00Z",
          cwd: "/workspace/other",
          host: "claude",
          work_mode: "review",
          model_id: "claude-sonnet-4",
          reasoning_effort: null,
          brief_chars: 400,
          goal: "Review diff",
          batch_size: 1,
        },
      ],
      env,
    );
    writeJsonl(resultsPath(env), [
      {
        cwd: "/workspace/other",
        host: "claude",
        model: "claude-sonnet-4",
        native_handle: "reviewer-handle",
        status: "completed",
        result: "Looks good",
        timestamp: "2026-12-07T09:21:00Z",
      },
    ]);

    const report = await buildInsightsReport({ env, range: "7d", host: "all", now });
    assert.deepEqual(report.trend_hosts, ["codex", "claude"]);
    assert.deepEqual(report.trend_agents, [
      "research",
      "verifier",
      "explorer",
      "unnamed",
      "reviewer-handle",
    ]);

    const codexGroup = report.runs.find((r) => r.id === "thread-parent");
    assert.ok(codexGroup);
    assert.deepEqual(
      codexGroup.tasks.map((t) => t.agent_name),
      ["research", "verifier", "explorer", null],
    );
    const claudeRun = report.runs.find((r) => r.host === "claude");
    assert.equal(claudeRun?.tasks[0]?.agent_name, "reviewer-handle");

    const dayPoint = report.trend.find((pt) => pt.day === "2026-12-07");
    assert.ok(dayPoint);
    assert.deepEqual(dayPoint.by_host_runs, { codex: 4, claude: 1 });
    assert.deepEqual(dayPoint.by_host_tokens, { codex: 2900, claude: 0 });
    assert.deepEqual(dayPoint.by_host_models?.codex, [
      { model: "gpt-5.4-mini", runs: 3, tokens: 2650 },
      { model: "gpt-5.4", runs: 1, tokens: 250 },
    ]);
    assert.deepEqual(dayPoint.by_agent_runs, {
      research: 1,
      verifier: 1,
      explorer: 1,
      unnamed: 1,
      "reviewer-handle": 1,
    });
    assert.deepEqual(dayPoint.by_agent_tokens, {
      research: 1200,
      verifier: 900,
      explorer: 550,
      unnamed: 250,
      "reviewer-handle": 0,
    });
  });

  it("aggregates agent trend with Top-6 + other bucketing and preserves unnamed fallback", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const makeWorkerRun = (
      idx: number,
      host: string,
      agentName: string | null,
      model: string,
      tokens: number,
    ): InsightRun => ({
      id: `run-${idx}`,
      timestamp: "2026-12-07T10:00:00.000Z",
      host,
      cwd: "/repo",
      title: `Task ${idx}`,
      source: "baton+host",
      work_mode: "execution",
      root_model: null,
      worker_model: model,
      worker_tier: "light",
      effort: null,
      brief_chars: 100,
      accepted: true,
      retries: 0,
      elapsed_ms: 1000,
      usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: tokens },
      worker_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: tokens },
      saving: { actual_usd: null, baseline_usd: null, saved_usd: null, saved_pct: null, baseline_model: null },
      tasks: [
        {
          id: `task-${idx}`,
          role: "worker",
          model,
          tier: "light",
          effort: null,
          status: "completed",
          note: `Task ${idx}`,
          usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: tokens },
          agent_name: agentName,
          work_mode: "execution",
          timestamp: "2026-12-07T10:00:00.000Z",
        },
      ],
    });

    const runs: InsightRun[] = [
      makeWorkerRun(1, "agy", "agent-a", "gemini-3-flash", 9000),
      makeWorkerRun(2, "codex", "agent-b", "gpt-5.4-mini", 8000),
      makeWorkerRun(3, "agy", null, "gemini-3-flash", 7000), // becomes 'unnamed' in top 6
      makeWorkerRun(4, "codex", "agent-c", "gpt-5.4-mini", 6000),
      makeWorkerRun(5, "agy", "agent-d", "gemini-3-flash", 5000),
      makeWorkerRun(6, "claude", "agent-e", "claude-haiku-4", 4000),
      // Overflow agents -> 'other'
      makeWorkerRun(7, "codex", "agent-f", "gpt-5.4-mini", 300),
      makeWorkerRun(8, "agy", "agent-g", "gemini-2.5-flash", 200),
    ];

    const report = aggregateInsightsReport({
      runs,
      dispatches: [],
      results: [],
      range: "7d",
      host: "all",
      now,
      maxRuns: 50,
      observedRunIds: new Set(),
    });

    assert.deepEqual(report.trend_hosts, ["agy", "codex", "claude"]);
    assert.deepEqual(report.trend_agents, [
      "agent-a",
      "agent-b",
      "unnamed",
      "agent-c",
      "agent-d",
      "agent-e",
      "other",
    ]);

    const pt = report.trend.find((item) => item.day === "2026-12-07");
    assert.ok(pt);
    assert.equal(pt.by_agent_runs?.unnamed, 1);
    assert.equal(pt.by_agent_tokens?.unnamed, 7000);
    assert.equal(pt.by_agent_runs?.other, 2);
    assert.equal(pt.by_agent_tokens?.other, 500);
    assert.deepEqual(pt.by_agent_models?.other, [
      { model: "gpt-5.4-mini", runs: 1, tokens: 300 },
      { model: "gemini-2.5-flash", runs: 1, tokens: 200 },
    ]);
    assert.deepEqual(pt.by_host_runs, { agy: 4, codex: 3, claude: 1 });
    assert.deepEqual(pt.by_host_tokens, { agy: 21200, codex: 14300, claude: 4000 });
  });
});

describe("graceful degradation and tuning hints", () => {
  it("falls back cleanly to dispatches.jsonl when no host usage exists", async () => {
    const root = makeTempDir();
    const env = makeEnv(root);
    const now = new Date("2026-12-07T12:00:00.000Z");

    appendDispatches(
      [
        {
          id: "d-light",
          timestamp: "2026-12-06T09:00:00Z",
          cwd: "/repo",
          host: "codex",
          work_mode: "execution",
          model_id: "gpt-5.4-mini",
          reasoning_effort: "low",
          brief_chars: 1000,
          goal: "Task A",
          batch_size: 2,
        },
        {
          id: "d-heavy",
          timestamp: "2026-12-07T09:00:00Z",
          cwd: "/repo",
          host: "codex",
          work_mode: "implementation",
          model_id: "gpt-5.4",
          reasoning_effort: "high",
          brief_chars: 2000,
          goal: "Task B",
          batch_size: 2,
        },
        {
          id: "d-old",
          timestamp: "2026-11-01T09:00:00Z",
          cwd: "/repo",
          host: "codex",
          work_mode: "review",
          model_id: "gpt-5.4-mini",
          reasoning_effort: null,
          brief_chars: 900,
          goal: "Old task outside 7d",
          batch_size: 1,
        },
      ],
      env,
    );

    const report7d = await buildInsightsReport({ env, range: "7d", host: "all", now });
    assert.equal(report7d.usage_available, false);
    assert.deepEqual(report7d.hosts_with_usage, []);
    assert.equal(report7d.kpis.total_dispatches, 2);
    assert.equal(report7d.kpis.offload_pct, 50);
    assert.equal(report7d.kpis.avg_brief_chars, 1500);
    assert.equal(report7d.kpis.total_tokens, null);
    assert.equal(report7d.kpis.worker_tokens, null);
    assert.equal(report7d.kpis.cached_tokens, null);
    assert.equal(report7d.kpis.cache_hit_pct, null);
    assert.equal(report7d.kpis.est_saved_pct, null);
    assert.equal(report7d.kpis.est_saved_usd, null);
    assert.equal(report7d.runs.length, 2);
    assert.equal(report7d.runs[0].source, "baton-dispatch");
    assert.equal(report7d.trend.length, 7);
    assert.equal(report7d.trend.filter((pt) => pt.light_runs + pt.heavy_runs > 0).length, 2);
    assert.deepEqual(
      report7d.distribution.by_tier.map((item) => ({ key: item.key, runs: item.runs, pct: item.pct })),
      [
        { key: "flagship", runs: 1, pct: 50 },
        { key: "light", runs: 1, pct: 50 },
      ],
    );

    const reportAll = await buildInsightsReport({ env, range: "all", host: "all", now });
    assert.equal(reportAll.kpis.total_dispatches, 3);
  });

  it("emits tuning_hint when retry/failure rate >= 25% across >= 3 observed runs and returns empty report when clean", async () => {
    const emptyRoot = makeTempDir();
    const emptyEnv = makeEnv(emptyRoot);
    const emptyReport = await buildInsightsReport({ env: emptyEnv });
    assert.equal(emptyReport.usage_available, false);
    assert.equal(emptyReport.kpis.total_dispatches, 0);
    assert.equal(emptyReport.runs.length, 0);
    assert.equal(emptyReport.trend.length, 7);
    assert.equal(emptyReport.trend.every((pt) => pt.light_runs === 0 && pt.heavy_runs === 0), true);
    assert.equal(emptyReport.tuning_hint, null);

    const root = makeTempDir();
    const env = makeEnv(root);
    const baseMs = Date.now() - 3 * 60 * 60 * 1000;
    for (let i = 0; i < 3; i += 1) {
      const dispatchAt = new Date(baseMs + i * 600_000).toISOString();
      appendDispatches(
        [
          {
            id: `hint-${i}`,
            timestamp: dispatchAt,
            cwd: root,
            host: "alpha",
            work_mode: "implementation",
            model_id: "small",
            reasoning_effort: "low",
            brief_chars: 800,
            goal: `Task ${i}`,
            batch_size: 1,
          },
        ],
        env,
      );
      appendNativeResult(
        {
          cwd: root,
          host: "alpha",
          model: "small",
          native_handle: `h-${i}`,
          status: i === 0 ? "blocked" : "completed",
          result: i === 0 ? "Needs stronger model" : "Done",
        },
        env,
      );
    }

    const report = await buildInsightsReport({ env, range: "7d", host: "all" });
    assert.equal(report.kpis.accepted_rate_pct, 66.7);
    assert.deepEqual(report.tuning_hint, {
      host: "alpha",
      work_mode: "implementation",
      retry_rate_pct: 33.3,
      sample_count: 3,
    });
  });

  it("parses and aggregates checkpoint, needs_decision, and stalled native results without dropping them", async () => {
    const baseRecord = (status: NativeResultRecord["status"], offsetSec: number): NativeResultRecord => ({
      cwd: "/repo",
      host: "alpha",
      model: "small",
      native_handle: `h-${status}`,
      status,
      result: `status=${status}`,
      timestamp: new Date(Date.UTC(2026, 11, 7, 10, 0, offsetSec)).toISOString(),
    });

    for (const status of ["checkpoint", "needs_decision", "stalled", "blocked"] as const) {
      assert.deepEqual(resolveStatusFromResults([baseRecord(status, 0)]), {
        accepted: false,
        retries: 1,
        status: "retry",
      });
    }
    assert.deepEqual(resolveStatusFromResults([baseRecord("failed", 0)]), {
      accepted: false,
      retries: 1,
      status: "failed",
    });
    assert.deepEqual(
      resolveStatusFromResults([
        baseRecord("checkpoint", 0),
        baseRecord("needs_decision", 10),
        baseRecord("completed", 20),
      ]),
      {
        accepted: true,
        retries: 2,
        status: "completed",
      },
    );

    const root = makeTempDir();
    const env = makeEnv(root);
    const earlyStatuses = ["checkpoint", "needs_decision", "stalled"] as const;
    const baseMs = Date.now() - 2 * 60 * 60 * 1000;
    for (const [index, status] of earlyStatuses.entries()) {
      appendDispatches(
        [
          {
            id: `early-${index}`,
            timestamp: new Date(baseMs + index * 600_000).toISOString(),
            cwd: root,
            host: "alpha",
            work_mode: "implementation",
            model_id: "small",
            reasoning_effort: null,
            brief_chars: 700,
            goal: `Early stop ${status}`,
            batch_size: 1,
          },
        ],
        env,
      );
      appendNativeResult(
        {
          cwd: root,
          host: "alpha",
          model: "small",
          native_handle: `h-early-${index}`,
          status,
          result: `Stopped at ${status}`,
        },
        env,
      );
    }

    const report = await buildInsightsReport({ env, range: "7d", host: "all" });
    assert.equal(report.runs.length, 3);
    assert.equal(report.kpis.accepted_rate_pct, 0);
    for (const run of report.runs) {
      assert.equal(run.accepted, false);
      assert.equal(run.retries, 1);
      assert.equal(run.tasks[0].status, "retry");
    }
    assert.deepEqual(report.tuning_hint, {
      host: "alpha",
      work_mode: "implementation",
      retry_rate_pct: 100,
      sample_count: 3,
    });
  });
});
