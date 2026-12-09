import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "bun:test";
import type { BuildInsightsOptions, InsightsReport } from "../src/lib/insights-types.js";
import { renderUiPage } from "../src/ui/page.js";
import {
  getTooltipHostRows,
  getTrendHostColor,
  getTrendHostLabel,
  getTrendPointValue,
  type InsightTrendPoint,
} from "../ui/src/components/TrendChart.tsx";
import { fixtureAdapterEnv } from "./home.js";

const insightsTsPath = path.resolve(import.meta.dir, "../src/lib/insights.ts");
const insightsJsPath = path.resolve(import.meta.dir, "../src/lib/insights.js");
if (!fs.existsSync(insightsTsPath)) {
  const fallbackReport = (opts: BuildInsightsOptions = {}): InsightsReport => makeSampleReport(opts);
  mock.module(insightsJsPath, () => ({ buildInsightsReport: fallbackReport }));
  mock.module("../src/lib/insights.js", () => ({ buildInsightsReport: fallbackReport }));
}

const { startUiServer } = await import("../src/commands/ui.js");
type UiServer = Awaited<ReturnType<typeof startUiServer>>;

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  while (openServers.length) {
    const server = openServers.pop()!;
    await server.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolated() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-insights-ui-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-insights-ui-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({ HOME: home });
  return { home, cwd, env };
}

function makeSampleReport(overrides: Partial<InsightsReport> & BuildInsightsOptions = {}): InsightsReport {
  const range = overrides.range || "7d";
  const host = overrides.host || "all";
  const usageAvailable = overrides.usage_available ?? true;
  return {
    generated_at: "2026-12-07T08:30:00.000Z",
    range,
    host,
    usage_available: usageAvailable,
    hosts_with_usage: usageAvailable ? ["codex", "agy"] : [],
    kpis: overrides.kpis || {
      total_dispatches: 18,
      offload_pct: 78,
      avg_brief_chars: 420,
      total_tokens: usageAvailable ? 245000 : null,
      worker_tokens: usageAvailable ? 192000 : null,
      cached_tokens: usageAvailable ? 96000 : null,
      cache_hit_pct: usageAvailable ? 62 : null,
      accepted_rate_pct: 89,
      est_saved_pct: usageAvailable ? 71 : null,
      est_saved_usd: usageAvailable ? 4.82 : null,
    },
    tuning_hint:
      overrides.tuning_hint !== undefined
        ? overrides.tuning_hint
        : {
            host: "codex",
            work_mode: "implementation",
            retry_rate_pct: 33,
            sample_count: 6,
          },
    distribution: overrides.distribution || {
      by_tier: [
        { key: "light", runs: 12, tokens: usageAvailable ? 98000 : 0, pct: 67 },
        { key: "balanced", runs: 4, tokens: usageAvailable ? 64000 : 0, pct: 22 },
        { key: "flagship", runs: 2, tokens: usageAvailable ? 30000 : 0, pct: 11 },
      ],
      by_mode: [
        { key: "execution", runs: 9, tokens: usageAvailable ? 70000 : 0, pct: 50 },
        { key: "implementation", runs: 5, tokens: usageAvailable ? 82000 : 0, pct: 28 },
        { key: "investigation", runs: 3, tokens: usageAvailable ? 28000 : 0, pct: 17 },
        { key: "review", runs: 1, tokens: usageAvailable ? 12000 : 0, pct: 5 },
      ],
      by_model: [
        { key: "gpt-5.4-mini", runs: 12, tokens: usageAvailable ? 110000 : 0, pct: 57 },
        { key: "gemini-3-flash", runs: 4, tokens: usageAvailable ? 52000 : 0, pct: 27 },
        { key: "gpt-5.4", runs: 2, tokens: usageAvailable ? 30000 : 0, pct: 16 },
      ],
    },
    trend: overrides.trend || [
      {
        day: "2026-12-06",
        light_runs: 5,
        heavy_runs: 2,
        light_tokens: usageAvailable ? 42000 : 0,
        heavy_tokens: usageAvailable ? 35000 : 0,
      },
      {
        day: "2026-12-07",
        light_runs: 7,
        heavy_runs: 4,
        light_tokens: usageAvailable ? 56000 : 0,
        heavy_tokens: usageAvailable ? 59000 : 0,
      },
    ],
    runs: overrides.runs || [
      {
        id: "run-1",
        timestamp: "2026-12-07T08:15:00.000Z",
        host: "codex",
        cwd: "/tmp/project",
        title: "Refactor UI state normalization",
        source: "baton+host",
        work_mode: "implementation",
        root_model: "gpt-5.4",
        worker_model: "gpt-5.4-mini",
        worker_tier: "light",
        effort: "medium",
        brief_chars: 380,
        accepted: true,
        retries: 0,
        elapsed_ms: 4200,
        usage: usageAvailable
          ? {
              input_tokens: 30000,
              cached_input_tokens: 21000,
              output_tokens: 4500,
              total_tokens: 34500,
            }
          : null,
        worker_usage: usageAvailable
          ? {
              input_tokens: 24000,
              cached_input_tokens: 18000,
              output_tokens: 3200,
              total_tokens: 27200,
            }
          : null,
        saving: {
          actual_usd: usageAvailable ? 0.04 : null,
          baseline_usd: usageAvailable ? 0.22 : null,
          saved_usd: usageAvailable ? 0.18 : null,
          saved_pct: usageAvailable ? 82 : null,
          baseline_model: usageAvailable ? "gpt-5.4" : null,
        },
        tasks: [
          {
            id: "task-root-1",
            role: "root",
            model: "gpt-5.4",
            tier: "flagship",
            effort: "high",
            status: "completed",
            note: "Planned task split",
            usage: usageAvailable
              ? {
                  input_tokens: 6000,
                  cached_input_tokens: 3000,
                  output_tokens: 1300,
                  total_tokens: 7300,
                }
              : null,
          },
          {
            id: "task-worker-1",
            role: "worker",
            model: "gpt-5.4-mini",
            tier: "light",
            effort: "medium",
            status: "completed",
            note: "Implemented module",
            usage: usageAvailable
              ? {
                  input_tokens: 24000,
                  cached_input_tokens: 18000,
                  output_tokens: 3200,
                  total_tokens: 27200,
                }
              : null,
          },
        ],
      },
    ],
  };
}

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method || "GET",
        headers: {
          Host: `127.0.0.1:${options.port}`,
          ...(options.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}


describe("GET /api/insights endpoint", () => {
  it("requires valid X-Baton-Token auth and rejects non-GET methods", async () => {
    const { cwd, env } = isolated();
    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      autoShutdown: false,
      insightsProvider: (opts) => makeSampleReport(opts),
    });
    openServers.push(server);

    const unauth = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
    });
    assert.equal(unauth.status, 401);

    const wrongToken = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
      headers: { "X-Baton-Token": "wrong-token" },
    });
    assert.equal(wrongToken.status, 401);

    const badMethod = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
      method: "POST",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(badMethod.status, 405);
  });

  it("defaults range=7d and host=all, validates query params, and returns InsightsReport JSON", async () => {
    const { cwd, env } = isolated();
    const seenCalls: BuildInsightsOptions[] = [];
    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      autoShutdown: false,
      insightsProvider: (opts) => {
        seenCalls.push({ range: opts.range, host: opts.host });
        return makeSampleReport(opts);
      },
    });
    openServers.push(server);

    const resDefault = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resDefault.status, 200);
    const bodyDefault = JSON.parse(resDefault.body) as InsightsReport;
    assert.equal(bodyDefault.range, "7d");
    assert.equal(bodyDefault.host, "all");
    assert.equal(bodyDefault.kpis.total_dispatches, 18);
    assert.equal(bodyDefault.runs.length, 1);

    const resFiltered = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=30d&host=codex",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resFiltered.status, 200);
    const bodyFiltered = JSON.parse(resFiltered.body) as InsightsReport;
    assert.equal(bodyFiltered.range, "30d");
    assert.equal(bodyFiltered.host, "codex");

    const resAgyAll = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=all&host=agy",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resAgyAll.status, 200);
    const bodyAgyAll = JSON.parse(resAgyAll.body) as InsightsReport;
    assert.equal(bodyAgyAll.range, "all");
    assert.equal(bodyAgyAll.host, "agy");

    const resRegisteredAdapter = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=7d&host=alpha",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resRegisteredAdapter.status, 200);
    const bodyAdapter = JSON.parse(resRegisteredAdapter.body) as InsightsReport;
    assert.equal(bodyAdapter.host, "alpha");

    const badRange = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=90d",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(badRange.status, 400);

    const badHost = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?host=invalid_cli",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(badHost.status, 400);

    assert.deepEqual(seenCalls, [
      { range: "7d", host: "all" },
      { range: "30d", host: "codex" },
      { range: "all", host: "agy" },
      { range: "7d", host: "alpha" },
    ]);
  });

  it("extracts trend values across mode, tier, and model series", () => {
    const pt: InsightTrendPoint = {
      day: "2026-12-07",
      light_runs: 3,
      heavy_runs: 1,
      light_tokens: 1500,
      heavy_tokens: 4000,
      by_mode_runs: { execution: 3, review: 1 },
      by_mode_tokens: { execution: 1500, review: 4000 },
      by_host_runs: { codex: 2, agy: 2 },
      by_host_tokens: { codex: 3200, agy: 2300 },
      by_model_runs: { "gpt-5.4-mini": 3 },
      by_model_tokens: { "gpt-5.4-mini": 1500 },
    };

    assert.equal(getTrendPointValue(pt, { key: "execution", label: "Execution", color: "#000", source: "mode" }, "dispatches"), 3);
    assert.equal(getTrendPointValue(pt, { key: "light", label: "Light", color: "#000", source: "tier" }, "tokens"), 1500);
    assert.equal(getTrendPointValue(pt, { key: "gpt-5.4-mini", label: "gpt-5.4-mini", color: "#000", source: "model" }, "dispatches"), 3);
    assert.equal(getTrendPointValue(pt, { key: "missing", label: "missing", color: "#000", source: "mode" }, "tokens"), 0);
  });

  it("builds tooltip host-agent breakdown for runs, tokens, zero-total days, and missing host data", () => {
    const t = (key: string) => {
      if (key === "insightsHostAgy") return "Antigravity";
      if (key === "insightsHostCodex") return "Codex";
      if (key === "insightsHostUnknown") return "Unknown";
      return key;
    };

    assert.equal(getTrendHostLabel("agy", t), "Antigravity");
    assert.equal(getTrendHostLabel("codex", t), "Codex");
    assert.equal(getTrendHostLabel("claude", t), "Claude");
    assert.equal(getTrendHostLabel("unknown", t), "Unknown");
    assert.equal(getTrendHostColor("agy", 0), "var(--accent)");
    assert.equal(getTrendHostColor("codex", 1), "var(--success)");

    const activePoint: InsightTrendPoint = {
      day: "2026-12-09",
      light_runs: 12,
      heavy_runs: 4,
      light_tokens: 1_200_000,
      heavy_tokens: 400_000,
      by_host_runs: { codex: 4, agy: 12, claude: 0 },
      by_host_tokens: { codex: 400_000, agy: 1_200_000, claude: 0 },
    };

    const runsBreakdown = getTooltipHostRows(activePoint, ["codex", "agy", "claude"], "dispatches");
    assert.equal(runsBreakdown.total, 16);
    assert.deepEqual(runsBreakdown.rows, [
      { host: "agy", runs: 12, tokens: 1_200_000, value: 12, pct: 75 },
      { host: "codex", runs: 4, tokens: 400_000, value: 4, pct: 25 },
    ]);

    const tokensBreakdown = getTooltipHostRows(activePoint, ["codex", "agy", "claude"], "tokens");
    assert.equal(tokensBreakdown.total, 1_600_000);
    assert.deepEqual(tokensBreakdown.rows, [
      { host: "agy", runs: 12, tokens: 1_200_000, value: 1_200_000, pct: 75 },
      { host: "codex", runs: 4, tokens: 400_000, value: 400_000, pct: 25 },
    ]);

    const zeroPoint: InsightTrendPoint = {
      day: "2026-12-08",
      light_runs: 0,
      heavy_runs: 0,
      light_tokens: 0,
      heavy_tokens: 0,
      by_host_runs: { codex: 0, agy: 0 },
      by_host_tokens: { codex: 0, agy: 0 },
    };
    const zeroBreakdown = getTooltipHostRows(zeroPoint, ["agy", "codex"], "dispatches");
    assert.equal(zeroBreakdown.total, 0);
    assert.deepEqual(zeroBreakdown.rows, [
      { host: "agy", runs: 0, tokens: 0, value: 0, pct: null },
      { host: "codex", runs: 0, tokens: 0, value: 0, pct: null },
    ]);

    const noHostPoint: InsightTrendPoint = {
      day: "2026-12-07",
      light_runs: 1,
      heavy_runs: 0,
      light_tokens: 100,
      heavy_tokens: 0,
    };
    assert.deepEqual(getTooltipHostRows(noHostPoint, [], "dispatches"), { total: 0, rows: [] });
  });
});

describe("Insights UI bundle & bootstrap integration", () => {
  it("renders Vite Preact+uPlot shell with zero external CDN URLs and insights prefs in bootstrap", () => {
    const html = renderUiPage({
      token: "test-token",
      version: "2.3.0",
      initialLang: "zh-CN",
      initialInsightsRefreshSec: 60,
      initialInsightsPageSize: 25,
      initialActiveTab: "__insights__",
    });
    assert.match(html, /<html lang="zh-CN" data-theme="system"/);
    assert.match(html, /src="\/assets\/[^"]+\.js"/);
    assert.match(html, /href="\/assets\/[^"]+\.css"/);
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.ok(html.includes(`"insightsRefreshSec":60`));
    assert.ok(html.includes(`"insightsPageSize":25`));
    assert.ok(html.includes(`"activeTab":"__insights__"`));
  });
});
