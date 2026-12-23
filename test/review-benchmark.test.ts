import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptDiff, loadCases, runCase, smokeSetup, type BenchmarkCase } from "../scripts/review-benchmark.js";
import { reviewMetrics } from "../scripts/review-metrics.js";
import { startTrace } from "../src/lib/trace/index.js";

const item: BenchmarkCase = {
  id: "fixture",
  language: "typescript",
  diff: {
    format: "unified_diff",
    unified_diff: [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1 @@",
      "+export const value = 1;",
      "diff --git a/src/modified.ts b/src/modified.ts",
      "--- a/src/modified.ts",
      "+++ b/src/modified.ts",
      "@@ -1 +1 @@",
      "-export const value = 1;",
      "+export const value = 2;",
      "diff --git a/src/deleted.ts b/src/deleted.ts",
      "deleted file mode 100644",
      "--- a/src/deleted.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const value = 1;",
      "diff --git a/src/old.ts b/src/renamed.ts",
      "similarity index 100%",
      "rename from src/old.ts",
      "rename to src/renamed.ts",
    ].join("\n") + "\n",
  },
  context: { required_scope: "diff" },
};

test("benchmark reads explicit JSONL input and preserves git file changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openbaton-benchmark-input-"));
  try {
    const input = join(dir, "cases.jsonl");
    await writeFile(input, JSON.stringify(item) + "\n");
    const cases = await loadCases(input);
    expect(cases).toEqual([item]);
    expect(adaptDiff(cases[0])).toMatchObject([
      { path: "src/new.ts", status: "A", plus: 1, minus: 0 },
      { path: "src/modified.ts", status: "M", plus: 1, minus: 1 },
      { path: "src/deleted.ts", status: "D", plus: 0, minus: 1 },
      { path: "src/renamed.ts", oldPath: "src/old.ts", status: "R" },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline diff-only benchmark runs initial review, verification, and final risk synthesis", async () => {
  const { config, secrets, engineId } = smokeSetup();
  const result = await runCase(item, config, secrets, engineId, true);
  expect(result).toMatchObject({
    status: "completed", offline: true, strategy: "risk",
    metrics: { retries: 0, totalTokens: null, stages: {
      initial: { requests: expect.any(Number) }, verify: { requests: expect.any(Number) },
      synthesis: { requests: expect.any(Number) },
    } },
    progress: { riskReview: true, status: "completed" },
  });
  if (!("syntheses" in result)) throw new Error(result.error);
  expect(result.syntheses.flatMap(row => row.result.items).some(finding => finding.verdict === "adopted")).toBe(true);
  expect(new Set(result.riskEvents?.map(event => event.phase))).toEqual(new Set(["initial", "verify", "synthesis"]));
});

test("classic smoke exercises NDJSON review and synthesis without inventing usage", async () => {
  const { config, secrets, engineId } = smokeSetup();
  const result = await runCase(item, config, secrets, engineId, true, "classic");
  expect(result).toMatchObject({
    status: "completed", strategy: "classic", riskEvents: [],
    metrics: { retries: 0, inputTokens: null, outputTokens: null, cachedInputTokens: null,
      reasoningTokens: null, totalTokens: null, stages: {
        review: { requests: expect.any(Number) }, synthesis: { requests: expect.any(Number) },
      } },
  });
  if (!("syntheses" in result)) throw new Error(result.error);
  expect(result.syntheses.flatMap(row => row.result.items).some(finding => finding.verdict === "adopted")).toBe(true);
});

test("metrics count transport and batch retries and invalidate incomplete usage totals", async () => {
  const home = await mkdtemp(join(tmpdir(), "openbaton-benchmark-metrics-"));
  const env = { HOME: home, USERPROFILE: home };
  try {
    const usage = { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20, reasoning_output_tokens: 0 };
    const record = (callId: string, batch: number, attempts: Array<Record<string, number>>) => {
      const trace = startTrace({ runtime: "model", stage: "prefilter", callId, reviewScope: { batch } }, env);
      for (const [index, counters] of attempts.entries()) {
        trace.event("attempt.start", { attempt: index + 1 });
        trace.event("usage", counters);
      }
      trace.finish("success");
    };
    record("first", 1, [usage, usage]);
    record("split", 1, [usage]);
    record("new", 2, [usage]);
    expect(await reviewMetrics(env, "risk", [])).toMatchObject({
      requests: 4, retries: 2, inputTokens: 400, outputTokens: 80,
      cachedInputTokens: 40, reasoningTokens: 0, totalTokens: 480,
      stages: { initial: { requests: 4, retries: 2, totalTokens: 480, elapsedMs: expect.any(Number) } },
    });
    record("partial", 3, [{ input_tokens: 12 }]);
    expect(await reviewMetrics(env, "risk", [])).toMatchObject({
      requests: 5, retries: 2, inputTokens: 412, outputTokens: null,
      cachedInputTokens: null, reasoningTokens: null, totalTokens: null,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("replay uses its own revisions, requires a runtime online and keeps smoke offline", async () => {
  const { execFileSync } = await import("node:child_process");
  const repoDir = await mkdtemp(join(tmpdir(), "openbaton-benchmark-replay-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture",
      "-c", "user.email=test@example.invalid", ...args], {
      cwd: repoDir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repoDir, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
    git("init", "-q", "--template=", "-b", "replay-head");
    git("commit", "-q", "--allow-empty", "-m", "Base");
    git("branch", "replay-base");
    git("commit", "-q", "--allow-empty", "-m", "Head");
    const replay = { repoDir, kind: "repository" as const, baseSha: git("rev-parse", "replay-base"), headSha: git("rev-parse", "HEAD") };
    const { config, secrets, engineId } = smokeSetup();
    expect(await runCase(item, config, secrets, engineId, false, "risk", replay)).toMatchObject({
      status: "error", error: "Repository replay requires an agent runtime",
    });
    config.providers!.benchmark.agent_runtime = "codex";
    const result = await runCase(item, config, secrets, engineId, true, "risk", replay);
    expect(result).toMatchObject({
      status: "completed", replay: { baseSha: replay.baseSha, headSha: replay.headSha },
      metrics: { agentCalls: 0, toolCalls: 0 },
    });
    expect(JSON.stringify(result)).not.toContain(repoDir);
    const wrong = await runCase(item, config, secrets, engineId, true, "risk", { ...replay, headSha: replay.baseSha });
    expect(wrong.status).toBe("error");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("agent metrics count executed Git lookups once and preserve missing usage on SDK failure", async () => {
  const home = await mkdtemp(join(tmpdir(), "openbaton-agent-metrics-"));
  const env = { HOME: home, USERPROFILE: home };
  try {
    const model = startTrace({ runtime: "model", stage: "prefilter", callId: "first" }, env);
    model.event("attempt.start", {});
    model.event("usage", { input_tokens: 40, output_tokens: 5 });
    model.finish("success");
    const agent = startTrace({ runtime: "codex", stage: "review", callId: "verify" }, env);
    agent.event("tool.start", { name: "collect_evidence" });
    agent.event("mcp.start", { name: "collect_evidence", subcalls: 2 });
    agent.event("mcp.start", { name: "read_file" });
    agent.event("mcp.start", { name: "find_definition" });
    agent.event("usage", { input_tokens: 100, output_tokens: 20 });
    agent.finish("success");
    expect(await reviewMetrics(env, "risk", [])).toMatchObject({
      requests: null, retries: null, totalTokens: 165, toolCalls: 2, agentCalls: 1, agentFailures: 0,
      stages: { initial: { requests: 1, toolCalls: 0 }, verify: { toolCalls: 2, totalTokens: 120 } },
    });
    const claude = startTrace({ runtime: "claude", stage: "review", callId: "other" }, env);
    claude.event("usage", { input_tokens: 50, output_tokens: 10 });
    claude.event("usage", { total: true, input_tokens: 50, output_tokens: 10,
      cache_read_input_tokens: 20, cache_creation_input_tokens: 5 });
    claude.finish("success");
    expect((await reviewMetrics(env, "risk", [])).totalTokens).toBe(250);
    const failed = startTrace({ runtime: "codex", stage: "review", callId: "failed" }, env);
    failed.finish("error", { error: "SDK error" });
    expect(await reviewMetrics(env, "risk", [])).toMatchObject({
      totalTokens: null, agentCalls: 3, agentFailures: 1, agentErrors: ["SDK error"], toolCalls: 2,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
