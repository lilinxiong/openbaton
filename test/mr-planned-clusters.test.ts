import { describe, expect, it } from "bun:test";
import type { ReviewTask } from "../src/lib/mr/planner/index.js";
import { buildPlannedClusters, taskEvidence } from "../src/lib/mr/reviewer/planned-clusters.js";
import { matchClusterFile } from "../src/lib/mr/reviewer/holistic.js";
import type { ReviewableMrFile } from "../src/lib/mr/reviewer/types.js";
import { streamReviewMr, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { setProviderApiKey } from "../src/lib/mr/secrets.js";
import { makeTempDir, makeTwoEngineConfig, mrIncrementalUrl, registerMrReviewerTestCleanup } from "./helpers/batch-a-mr-reviewer.js";


function file(path: string): ReviewableMrFile {
  return {
    file: { path, oldPath: path, status: "M", patch: "@@ -1 +1 @@\n-old\n+new", plus: 1, minus: 1 },
    fingerprint: path, isLfs: false, annotatedPatch: "patch", patchBytes: 5,
  };
}

function task(id: string, primaryPaths: string[], priority: number, dependsOn: string[] = [], contextPaths: string[] = []): ReviewTask {
  return { id, title: id, reason: id, priority, primaryPaths, dependsOn, contextPaths, estimatedTokens: 2 };
}

describe("planned review clusters", () => {
  it("schedules dependencies before dependents and skips cache-only primary files", () => {
    const tasks = [task("dependent", ["b", "cached"], 100, ["prerequisite"]), task("prerequisite", ["a"], 1), task("ready", ["c"], 20)];
    const plan = { inputHash: "test", tasks };
    expect(buildPlannedClusters(plan, [file("a"), file("b"), file("c")], "b").map(c => c.task?.id)).toEqual(["ready", "prerequisite", "dependent"]);
    const clusters = buildPlannedClusters(plan, [file("b"), file("c")], "b");
    expect(clusters.map(c => c.files.map(item => item.file.path))).toEqual([["b"], ["c"]]);
    expect(matchClusterFile("unrelated/b", clusters[0].files, true)).toBeNull();
    expect(matchClusterFile(undefined, clusters[0].files, true)).toBeNull();
    expect(matchClusterFile("cached", clusters[0].files, true)).toBeNull();
    expect(taskEvidence(tasks[0], plan, ["b"], [file("a").file, file("b").file, file("cached").file]).contextPaths.sort()).toEqual(["a", "cached"]);
  });
});

registerMrReviewerTestCleanup();

it("uses the plan for both deep review and synthesis, without rereviewing the cached context file", async () => {
  const env = { ...process.env, HOME: makeTempDir() };
  const config = makeTwoEngineConfig({ synthesizerEnabled: true });
  const funnel = config.mr!.funnel!;
  Object.assign(funnel, { planner_enabled: true, planner_provider_id: "ds", planner_model: "deepseek-chat" });
  setProviderApiKey("ds", "test-api-key", { env });
  const store = await openMrStore({ env });
  const allFiles = [file("a.ts").file, file("b.ts").file];
  let planCalls = 0;
  const reviewCalls: string[][] = [];
  const synthesisCalls: string[][] = [];
  const events: ReviewStreamEvent[] = [];
  try {
    const run = async () => {
      for await (const event of streamReviewMr({
        canonicalUrl: mrIncrementalUrl, baseSha: "base", headSha: "head", files: allFiles,
        config, store, secrets: { env }, env,
        fetchOverride: async (_url, init) => {
          const request = JSON.parse(String(init?.body));
          const prompt = JSON.parse(request.messages[1].content);
          if (prompt.budgetTokens) {
            planCalls++;
            return Response.json({ choices: [{ message: { content: JSON.stringify({ tasks: [
              task("a", ["a.ts"], 1), task("b", ["b.ts"], 10, ["a"], ["a.ts"]),
            ] }) } }] });
          }
          const paths = prompt.files.map(item => item.path);
          const synthesis = prompt.files[0].engineFindings !== undefined;
          (synthesis ? synthesisCalls : reviewCalls).push(paths);
          if (paths[0] === "b.ts") expect(prompt.reviewTask.contextPaths).toContain("a.ts");
          const lines = paths.flatMap(path => [
            { type: "finding", path, hunk: 1, side: "new", newLine: 1, risk: "medium", reason: "review issue", suggestion: "fix" },
            { type: "file_reviewed", path, risk: "medium", summary: "Reviewed" },
          ]).map(value => JSON.stringify(value)).join("\n") + "\n";
          return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: lines } }] })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
        },
      })) events.push(event);
    };
    await run();
    expect(planCalls).toBe(1);
    expect(store.getLatestReviewPlan(mrIncrementalUrl)?.revision).toEqual({ headSha: "head", baseSha: "base" });
    expect(reviewCalls).toEqual([["a.ts"], ["b.ts"]]);
    expect(synthesisCalls).toEqual([["a.ts"], ["b.ts"]]);
    const row = store.listEngineReviews({ canonicalUrl: mrIncrementalUrl }).find(item => item.path === "b.ts")!;
    store.deleteEngineReviews({ canonicalUrl: mrIncrementalUrl, path: row.path, fingerprint: row.fingerprint, isLfs: row.isLfs, engineId: row.engineId });
    await run();
    expect(planCalls).toBe(1);
    expect(reviewCalls).toEqual([["a.ts"], ["b.ts"], ["b.ts"]]);
    expect(events.filter(event => event.type === "planner_done")).toHaveLength(2);
  } finally {
    store.close();
  }
});

it("retries a failed plan after reopening the store without calling L1-A twice", async () => {
  const env = { ...process.env, HOME: makeTempDir() };
  const config = makeTwoEngineConfig({ l1Enabled: true, synthesizerEnabled: false });
  Object.assign(config.mr!.funnel!, { planner_enabled: true, planner_provider_id: "ds", planner_model: "deepseek-chat" });
  setProviderApiKey("ds", "test-api-key", { env });
  let store = await openMrStore({ env });
  let extracted = 0;
  const events: string[] = [];
  async function run(retryPlanner: boolean) {
    for await (const event of streamReviewMr({
      canonicalUrl: mrIncrementalUrl, baseSha: "base", headSha: "head", files: [file("a.ts").file],
      config, store, secrets: { env }, env, retryPlanner, incremental: true,
      fetchOverride: async (_url, init) => {
        const prompt = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
        const answer = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
        if (prompt.budgetTokens) return answer({ tasks: retryPlanner ? [task("a", ["a.ts"], 1)] : [] });
        if (prompt.files[0].diffSnippet !== undefined) {
          extracted++;
          return answer({ files: [{ path: "a.ts", category: "real_code", priority: "medium", reason: "logic",
            summary: "logic", symbols: [], relations: [], certain: true }] });
        }
        const content = JSON.stringify({ type: "file_reviewed", path: "a.ts", risk: "none", summary: "Reviewed" }) + "\n";
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "Content-Type": "text/event-stream" } });
      },
    })) events.push(event.type === "funnel_stage" ? event.stage : event.type);
  }
  try {
    await expect(run(false)).rejects.toThrow();
    expect(events).toContain("planner_error");
    expect(events).not.toContain("l2_start");
    store.close();
    store = await openMrStore({ env });
    await run(true);
    expect(extracted).toBe(1);
    expect(events).toContain("planner_done");
    expect(events).toContain("l2_start");
    expect(store.getLatestReviewPlan(mrIncrementalUrl)?.tasks[0].primaryPaths).toEqual(["a.ts"]);
  } finally {
    store.close();
  }
});
