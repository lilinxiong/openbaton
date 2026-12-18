import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "bun:test";
import { run } from "../src/cli.js";
import { appendDispatches } from "../src/lib/dispatch-log.js";
import { buildInsightsReport } from "../src/lib/insights.js";
import {
  aggregateInsightsReport,
  normalizeHostFilter,
  resolveStatusFromResults,
} from "../src/lib/insights-aggregation.js";
import type { InsightRun } from "../src/lib/insights-types.js";
import { appendNativeResult, type NativeResultRecord } from "../src/lib/native.js";
import {
  makeEnv,
  registerInsightsCleanup,
  writeJsonl,
} from "./helpers/batch-b-insights.js";

const { makeTempDir } = registerInsightsCleanup();

describe("Antigravity and Codex host aggregation and ranking", () => {
  it("aggregates per-host-agent daily runs and tokens into trend_hosts and by_host_*", async () => {
    const root = makeTempDir();
    const env = makeEnv(root);
    const codexSessions = path.join(env.BATON_CODEX_HOME!, "sessions", "2026", "12", "07");
    const now = new Date("2026-12-07T12:00:00.000Z");

    writeJsonl(path.join(codexSessions, "rollout-1.jsonl"), [
      {
        timestamp: "2026-12-07T09:00:00Z",
        type: "session_meta",
        payload: {
          id: "thread-w1",
          parent_thread_id: "thread-parent",
          cwd: "/workspace/repo",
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

    writeJsonl(path.join(codexSessions, "rollout-2.jsonl"), [
      {
        timestamp: "2026-12-07T09:05:00Z",
        type: "session_meta",
        payload: {
          id: "thread-w2",
          parent_thread_id: "thread-parent",
          cwd: "/workspace/repo",
        },
      },
      {
        timestamp: "2026-12-07T09:05:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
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

    appendDispatches(
      [
        {
          id: "disp-codex-host-1",
          timestamp: "2026-12-07T08:59:55Z",
          cwd: "/workspace/repo",
          host: "codex",
          work_mode: "investigation",
          model_id: "gpt-5.4-mini",
          reasoning_effort: "low",
          brief_chars: 600,
          goal: "Investigate host aggregation",
          batch_size: 2,
        },
        {
          id: "disp-claude-host-1",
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

    const report = await buildInsightsReport({ env, range: "7d", host: "all", now });
    assert.deepEqual(report.trend_hosts, ["codex", "claude"]);

    const dayPoint = report.trend.find((pt) => pt.day === "2026-12-07");
    assert.ok(dayPoint);
    assert.deepEqual(dayPoint.by_host_runs, { codex: 2, claude: 1 });
    assert.deepEqual(dayPoint.by_host_tokens, { codex: 2100, claude: 0 });

    const emptyDayPoint = report.trend.find((pt) => pt.day === "2026-12-06");
    assert.ok(emptyDayPoint);
    assert.deepEqual(emptyDayPoint.by_host_runs, { codex: 0, claude: 0 });
    assert.deepEqual(emptyDayPoint.by_host_tokens, { codex: 0, claude: 0 });

    const claudeFiltered = await buildInsightsReport({ env, range: "7d", host: "claude", now });
    assert.equal(claudeFiltered.host, "claude");
    assert.deepEqual(claudeFiltered.trend_hosts, ["claude"]);
    assert.equal(claudeFiltered.runs.length, 1);
  });

  it("ranks trend_hosts by tokens/runs and normalizes dynamic host filters", () => {
    assert.equal(normalizeHostFilter("Claude"), "claude");
    assert.equal(normalizeHostFilter("  "), "all");
    assert.equal(normalizeHostFilter(null), "all");

    const now = new Date("2026-12-07T12:00:00.000Z");
    const makeHostRun = (
      idx: number,
      host: string,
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
          work_mode: "execution",
          timestamp: "2026-12-07T10:00:00.000Z",
        },
      ],
    });

    const runs: InsightRun[] = [
      makeHostRun(1, "agy", "gemini-3-flash", 9000),
      makeHostRun(2, "codex", "gpt-5.4-mini", 8000),
      makeHostRun(3, "agy", "gemini-3-flash", 7000),
      makeHostRun(4, "codex", "gpt-5.4-mini", 6000),
      makeHostRun(5, "agy", "gemini-3-flash", 5000),
      makeHostRun(6, "claude", "claude-haiku-4", 4000),
      makeHostRun(7, "codex", "gpt-5.4-mini", 300),
      makeHostRun(8, "  ", "gemini-2.5-flash", 200),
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

    assert.deepEqual(report.trend_hosts, ["agy", "codex", "claude", "unknown"]);
    const pt = report.trend.find((item) => item.day === "2026-12-07");
    assert.ok(pt);
    assert.deepEqual(pt.by_host_runs, { agy: 3, codex: 3, claude: 1, unknown: 1 });
    assert.deepEqual(pt.by_host_tokens, { agy: 21000, codex: 14300, claude: 4000, unknown: 200 });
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
