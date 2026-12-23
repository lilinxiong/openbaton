import { expect, test } from "bun:test";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { resolveTargetReviewEngines, reviewMr, type ReviewMrOptions, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { computeMrCustomPromptHash, engineCacheFields } from "../src/lib/mr/reviewer/helpers.js";
import { createRiskBudget, startRiskDeadline } from "../src/lib/mr/reviewer/risk-budget.js";
import { markRiskConfig } from "../src/lib/mr/reviewer/risk-cache.js";
import { openMrStore } from "../src/lib/mr/store.js";
import {
  makeTempDir, makeTwoEngineConfig, mrIncrementalFiles as files, mrIncrementalUrl as canonicalUrl,
  registerMrReviewerTestCleanup,
} from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

async function setup() {
  const home = makeTempDir();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const store = await openMrStore({ env });
  const config = makeTwoEngineConfig();
  const events: ReviewStreamEvent[] = [];
  const options: ReviewMrOptions = {
    canonicalUrl, files, config, headSha: "head", baseSha: "base", store, env, riskReview: true,
    onEvent(event) { events.push(event); },
    fetchOverride: async () => { throw new Error("unexpected network"); },
  };
  store.saveFileIndex({ canonicalUrl, files, headSha: "head", baseSha: "base" });
  const seed = (index: number, kind: "clean" | "question" | "finding" = "clean") => {
    const file = files[index];
    const engine = resolveTargetReviewEngines(config, { env }).targetEngines[0];
    const hash = computeMrCustomPromptHash(config.mr?.custom_prompt);
    store.saveEngineReview({
      canonicalUrl, path: file.path, fingerprint: computeFileFingerprint(canonicalUrl, file),
      promptHash: engineCacheFields(markRiskConfig(config), engine, hash).promptHash,
      result: {
        engineId: engine.id, engineName: engine.name, engineKind: engine.kind, model: "deepseek-chat",
        updatedAt: Date.now(),
        items: kind === "clean" ? [] : [{
          risk: kind === "question" ? "unknown" : "high", title: kind === "question" ? "待核验" : "check",
          hunk: 1, reason: "pending", suggestion: "fix",
        }],
        ...(kind === "question" ? { context: { mode: "risk-review", complete: false } } : {}),
      },
    });
  };
  return { store, options, seed, events };
}

test("risk budget uses one start time for the full MR and reserves the last fifth for synthesis", () => {
  expect(createRiskBudget(files, 123)).toEqual({ startedAt: 123, deadlineAt: 600123, reviewUntil: 480123 });
  for (const large of [
    Array(100).fill(files[0]), [{ ...files[0], plus: 2999 }], [{ ...files[0], patch: "a".repeat(512000) }],
  ]) {
    expect(createRiskBudget(large, 123)).toEqual({ startedAt: 123, deadlineAt: 900123, reviewUntil: 720123 });
  }
});

test("the outer signal cancels work independently of the review timer", async () => {
  const { store, options } = await setup();
  const controller = new AbortController();
  const deadline = startRiskDeadline({ ...options, signal: controller.signal });
  try {
    controller.abort("user");
    expect(deadline.options.signal.aborted).toBe(true);
    expect(deadline.expired()).toBe(false);
    expect(() => deadline.check()).toThrow("user");
  } finally {
    deadline.close();
    store.close();
  }
});

test("time spent waiting is charged before dispatch and a deadline preserves the checkpoint", async () => {
  const { store, options, events } = await setup();
  try {
    store.upsertMrReviewProgress(canonicalUrl, {
      status: "cancelled", headSha: "head", totalFiles: 2, reviewedPaths: [files[0].path],
      remainingCount: 1, updatedAt: new Date().toISOString(),
    });
    await expect(reviewMr({
      ...options, resume: true, riskBudget: createRiskBudget(files, Date.now() - 600001),
    })).rejects.toThrow("deadline");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "cancelled", reason: "deadline", reviewedCount: 1 });
    expect(store.getMrReviewProgress(canonicalUrl, "head")).toMatchObject({
      status: "cancelled", reason: "deadline", riskReview: true, reviewedPaths: [files[0].path],
    });
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
  } finally {
    store.close();
  }
});

test("resume revalidates reported paths and only promotes a complete review", async () => {
  const { store, options, events, seed } = await setup();
  try {
    seed(0);
    store.upsertMrReviewProgress(canonicalUrl, {
      status: "cancelled", headSha: "head", totalFiles: 2, reviewedPaths: files.map(f => f.path),
      remainingCount: 0, updatedAt: new Date().toISOString(),
    });
    await reviewMr({ ...options, resume: true });
    expect(events[0]).toMatchObject({ type: "risk_progress", phase: "initial", completed: 0, total: 2 });
    expect(store.getMrReviewProgress(canonicalUrl, "head")).toMatchObject({
      status: "error", reviewedPaths: [files[0].path], remainingCount: 1,
    });
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
    seed(1);
    await reviewMr({ ...options, resume: true });
    expect(store.getMrReviewProgress(canonicalUrl, "head")?.status).toBe("completed");
    expect(store.getSuccessfulReview(canonicalUrl)?.headSha).toBe("head");
  } finally {
    store.close();
  }
});

test("the absolute timer cancels midstream without discarding saved files", async () => {
  const { store, options, events, seed } = await setup();
  try {
    seed(0);
    seed(1);
    const startedAt = Date.now();
    await expect(reviewMr({
      ...options,
      riskBudget: { startedAt, reviewUntil: startedAt + 180, deadlineAt: startedAt + 200 },
      async onEvent(event) {
        events.push(event);
        if (event.type === "engine_cached" && event.path === files[0].path) {
          await Bun.sleep(225);
        }
      },
    })).rejects.toThrow("deadline");
    expect(events.at(-1)).toMatchObject({ type: "cancelled", reason: "deadline" });
    expect(store.getMrReviewProgress(canonicalUrl, "head")?.reviewedPaths).toContain(files[0].path);
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
  } finally {
    store.close();
  }
});

test("the synthesis reserve only counts as a timeout when review files were omitted", async () => {
  const { store, options, events, seed } = await setup();
  try {
    seed(0);
    const now = Date.now();
    await expect(reviewMr({
      ...options, secrets: { engineApiKeys: { "provider:ds": "fixture" }, hostTokens: {}, hostCookies: {} },
      riskBudget: { startedAt: now - 1000, reviewUntil: now - 1, deadlineAt: now + 5000 },
    })).rejects.toThrow("deadline");
    expect(events.at(-1)).toMatchObject({ type: "cancelled", reason: "deadline", remainingCount: 1 });
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
  } finally {
    store.close();
  }
});

test("synthesis-only preserves pending questions, retries resolved paths and never certifies unseen files", async () => {
  const { store, options, events, seed } = await setup();
  try {
    options.config.mr!.synthesizer_enabled = true;
    options.secrets = { engineApiKeys: { "provider:ds": "fixture" }, hostTokens: {}, hostCookies: {} };
    options.synthesisOnly = true;
    seed(0);
    seed(1, "question");
    await reviewMr(options);
    expect(events.some(e => e.type === "synthesis_error")).toBe(false);
    expect(store.getSynthesis({
      canonicalUrl, path: files[1].path, fingerprint: computeFileFingerprint(canonicalUrl, files[1]),
    })).toMatchObject({
      items: [{ title: "待核验", verdict: "needs_verification", risk: "unknown" }],
      inputsHash: expect.stringMatching(/^incomplete:/),
    });
    expect(store.getMrReviewProgress(canonicalUrl, "head")).toMatchObject({
      status: "error", reason: "needs_verification", pendingPaths: [files[1].path],
      reviewedPaths: [files[0].path], remainingCount: 1,
    });
    expect(store.listEngineReviews({ canonicalUrl })).toHaveLength(2);
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
    seed(1);
    await reviewMr({ ...options, targetPaths: [files[1].path] });
    const done = store.getMrReviewProgress(canonicalUrl, "head")!;
    expect(done).toMatchObject({ status: "completed", remainingCount: 0, reviewedPaths: files.map(f => f.path) });
    expect(done.pendingPaths).toBeUndefined();
    expect(done.reason).toBeUndefined();
    store.upsertMrReviewProgress(canonicalUrl, {
      ...done, status: "cancelled", reviewedPaths: [files[0].path], remainingCount: 1,
    });
    await reviewMr(options);
    const incomplete = store.getMrReviewProgress(canonicalUrl, "head")!;
    expect(incomplete).toMatchObject({ status: "error", reviewedPaths: [files[0].path], remainingCount: 1 });
    expect(incomplete.reason).toBeUndefined();
    expect(incomplete.pendingPaths).toBeUndefined();
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
  } finally {
    store.close();
  }
});

test("a normal pending vote reopens just that path and a fresh vote completes resume", async () => {
  const { store, options, events, seed } = await setup();
  try {
    options.config.mr!.synthesizer_enabled = true;
    options.secrets = { engineApiKeys: { "provider:ds": "fixture" }, hostTokens: {}, hostCookies: {} };
    seed(0);
    seed(1, "finding");
    const paths: string[] = [];
    options.fetchOverride = async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const [candidate] = JSON.parse(request.messages[1].content).candidates;
      paths.push(candidate.path);
      const content = JSON.stringify({ items: [{
        sourceFindingIds: [candidate.findingId], reason: "evidence", suggestion: "fix",
        verdict: paths.length === 1 ? "needs_verification" : "rejected",
        risk: paths.length === 1 ? "unknown" : "none",
      }] });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } });
    };
    await reviewMr(options);
    expect(events.some(e => e.type === "synthesis_error")).toBe(false);
    expect(store.getMrReviewProgress(canonicalUrl, "head")).toMatchObject({
      status: "error", reason: "needs_verification", pendingPaths: [files[1].path],
      reviewedPaths: [files[0].path], remainingCount: 1,
    });
    expect(store.getSuccessfulReview(canonicalUrl)).toBeNull();
    await reviewMr({ ...options, resume: true });
    expect(paths).toEqual([files[1].path, files[1].path]);
    expect(store.getMrReviewProgress(canonicalUrl, "head")?.status).toBe("completed");
    expect(store.getSuccessfulReview(canonicalUrl)?.headSha).toBe("head");
  } finally {
    store.close();
  }
});
