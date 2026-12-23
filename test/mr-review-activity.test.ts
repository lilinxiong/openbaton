import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { expect, test } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import { saveConfig } from "../src/lib/config.js";
import { reviewMr, streamReviewMr } from "../src/lib/mr/reviewer.js";
import { readReviewActivity, reserveReview } from "../src/lib/mr/reviewer/activity.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { isolatedEnv, openServers, registerMrRoutesTestCleanup } from "./helpers/batch-a-mr-routes.js";
import { makeTwoEngineConfig, mrIncrementalFiles as files, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

registerMrRoutesTestCleanup();

async function setup() {
  const { home, cwd, env } = isolatedEnv();
  env.USERPROFILE = home;
  const config = makeTwoEngineConfig();
  const store = await openMrStore({ env });
  const headSha = "head";
  const baseSha = "base";
  store.saveFileIndex({ canonicalUrl, baseSha, headSha, files });
  store.upsertMrReviewProgress(canonicalUrl, {
    headSha, status: "error", totalFiles: files.length, reviewedPaths: [files[0].path],
    remainingCount: files.length - 1, updatedAt: new Date().toISOString(),
  });
  return { cwd, options: { canonicalUrl, files, baseSha, headSha, config, env, store } };
}

test("authenticated activity tracks a child process, rejects force before cleanup, and ignores snapshots after SIGKILL", async () => {
  const { cwd, options } = await setup();
  const { env, store, headSha, config } = options;
  saveConfig(cwd, config, { env });
  const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
  openServers.push(ui);
  const headers = { "X-Baton-Token": ui.token, "Content-Type": "application/json" };
  const query = ui.origin + "/api/mr/activity?url=" + encodeURIComponent(canonicalUrl) + "&headSha=";
  const activity = async (sha = headSha) => (await fetch(query + sha, { headers })).json();
  const moduleDir = path.resolve(import.meta.dir, "../src/lib/mr");
  const child = spawn(process.execPath, ["-e", `
    import { openMrStore } from ${JSON.stringify(moduleDir + "/store.ts")};
    import { reserveReview } from ${JSON.stringify(moduleDir + "/reviewer/activity.ts")};
    const store = await openMrStore();
    const lease = await reserveReview(store, ${JSON.stringify(canonicalUrl)}, "head", 2);
    lease.update({ type: "planner_start", traceId: "trace", totalFiles: 2 });
    process.stdout.write("ready\\n");
    setInterval(() => lease.update({type: "planner_activity"}), 60000);
  `], { env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  try {
    const [chunk] = await Promise.race([once(child.stdout!, "data"), exited]);
    expect(String(chunk)).toContain("ready");
    expect((await fetch(query + headSha)).status).toBe(401);
    const current = await activity();
    expect(current).toEqual({ activity: {
      stage: "planner", headSha, traceId: "trace", runId: expect.any(String), done: 1, total: 2,
    } });
    expect(await activity("other")).toEqual({ activity: null });
    await expect(reviewMr({ ...options, forceRefresh: true })).rejects.toThrow("already running");
    const duplicate = await fetch(ui.origin + "/api/mr/review", {
      method: "POST", headers, body: JSON.stringify({ canonicalUrl, force: true }),
    });
    expect(duplicate.status).toBe(409);
    expect(store.getMrReviewProgress(canonicalUrl, headSha)?.reviewedPaths).toEqual([files[0].path]);
    expect(await activity()).toEqual(current);
    child.kill("SIGKILL");
    await exited;
    expect(await activity()).toEqual({ activity: null });
    const lease = await reserveReview(store, canonicalUrl, headSha, files.length);
    try {
      expect(lease).toBeTruthy();
      expect((await activity()).activity.runId).not.toEqual(current.activity.runId);
      lease!.update({ type: "funnel_stage", stage: "l2_start", totalFiles: 2, deepCrFiles: 2, l0Filtered: 0, l1Filtered: 0 });
      expect((await activity()).activity).toMatchObject({ stage: "review", done: 1, total: 2 });
      lease!.update({ type: "synthesis_start", synthesizerName: "s", synthesizerEngineId: "s", totalFiles: 1 });
      expect((await activity()).activity).toMatchObject({ stage: "synthesis", done: 0, total: 1 });
    } finally {
      lease?.release();
    }
    expect(await activity()).toEqual({ activity: null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    store.close();
  }
});

test("stream locking spans yielded events and releases on early return or exceptions", async () => {
  const { options } = await setup();
  const { store, headSha } = options;
  const activity = () => readReviewActivity(store.dbPath, canonicalUrl, headSha);
  const iterator = streamReviewMr({ ...options, forceRefresh: true });
  try {
    expect((await iterator.next()).done).toBe(false);
    expect(await activity()).toMatchObject({ stage: "prefilter", headSha });
    await expect(reviewMr({ ...options, headSha: "other" })).rejects.toThrow("already running");
    const independent = await reserveReview(store, canonicalUrl + "1", headSha, 2);
    expect(independent).toBeTruthy();
    independent?.release();
    await iterator.return(undefined!);
    expect(await activity()).toBeNull();
    await expect(reviewMr({ ...options, forceRefresh: true, onEvent() { throw new Error("consumer"); } })).rejects.toThrow("consumer");
    expect(await activity()).toBeNull();
  } finally {
    await iterator.return(undefined!);
    store.close();
  }
});

test("a resumed planner exposes its trace and filtered checkpoint before the first provider call", async () => {
  const { options } = await setup();
  const { store, headSha, config } = options;
  Object.assign(config.mr!.funnel!, { planner_enabled: true, planner_provider_id: "ds", planner_model: "deepseek-chat" });
  const iterator = streamReviewMr({
    ...options, resume: true,
    secrets: { engineApiKeys: { "provider:ds": "fixture-key" }, hostCookies: {}, hostTokens: {} },
    fetchOverride: async () => { throw new Error("unexpected request"); },
  });
  try {
    let observed = false;
    for await (const event of iterator) {
      if (event.type !== "planner_start") continue;
      const snapshot = await readReviewActivity(store.dbPath, canonicalUrl, headSha);
      expect(snapshot).toMatchObject({ stage: "planner", traceId: event.traceId, headSha, done: 1, total: 2 });
      observed = true;
      break;
    }
    expect(observed).toBe(true);
    expect(await readReviewActivity(store.dbPath, canonicalUrl, headSha)).toBeNull();
  } finally {
    await iterator.return(undefined!);
    store.close();
  }
});
