import assert from "node:assert/strict";
import { test } from "bun:test";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs";
import { nextReviewPlan, ReviewPlanPanel } from "../ui/src/components/mr/workspace/ReviewPlanPanel";
import { applyMrReviewStreamEvent, type ReviewStreamReducerContext } from "../ui/src/components/mr/workspace/reviewStreamReducer";
import { TokenSpeedPanel } from "../ui/src/components/mr/workspace/TokenSpeedPanel";
import { createTranslator } from "../ui/src/i18n";
import type { MrConfigResponse, ReviewStreamEvent } from "../ui/src/types";

const tasks = ["one", "two"].map(id => ({
  id, title: "Title " + id, priority: 1, primaryPaths: [id + ".ts"], contextPaths: [],
  dependsOn: [], reason: "reason", estimatedTokens: 1,
}));
const plan = nextReviewPlan(null, { type: "planner_done", plan: { inputHash: "hash", tasks } });
const t = createTranslator("en");

test("plan summaries and dependencies use titles while details retain IDs", () => {
  const state = nextReviewPlan(null, { type: "planner_done", plan: { inputHash: "hash", tasks: [
    { ...tasks[0], id: "hash-abc" }, { ...tasks[1], dependsOn: ["hash-abc"] },
  ] } });
  const panel = ReviewPlanPanel({ state, t, covered: () => false, onSelect: () => {} });
  const text = JSON.stringify(panel, ["props", "children"]);
  assert.equal(text.split("hash-abc").length - 1, 1);
  assert.equal(text.split("Title one").length - 1, 2);
});

test("parallel plan keeps other tasks and engines active until their own terminal events", () => {
  const one = nextReviewPlan(plan, { type: "engine_progress", engineId: "a", taskId: "one" });
  const both = nextReviewPlan(one, { type: "engine_progress", engineId: "a", taskId: "two" });
  assert.equal(nextReviewPlan(both, { type: "engine_progress", engineId: "a", taskId: "one" }), both);
  const shared = nextReviewPlan(both, { type: "engine_progress", engineId: "b", taskId: "two" });
  const count = (state: typeof shared) => JSON.stringify(ReviewPlanPanel({
    state, t, covered: () => true, onSelect: () => {},
  })).split(t("plannerActive")).length - 1;
  assert.equal(count(both), 2);
  const remaining = nextReviewPlan(shared, { type: "engine_task_done", engineId: "a", taskId: "two" });
  assert.equal(count(remaining), 2);
  const failed = nextReviewPlan(remaining, { type: "engine_error", engineId: "b", engineName: "B", error: "failed" });
  assert.equal(count(failed), 1);
  assert.equal(count(nextReviewPlan(failed, { type: "engine_done", engineId: "a" })), 0);
  assert.equal(count(nextReviewPlan(shared, { type: "cancelled", reviewedCount: 0, totalFiles: 2, remainingCount: 2 })), 0);
  assert.equal(count(nextReviewPlan(shared, { type: "error", error: "disconnected" })), 0);
  assert.equal(count(nextReviewPlan(shared, { type: "done" })), 0);
});

test("out-of-order batches preserve aggregate progress and trace rows through engine failure and retry", () => {
  const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
  store.reviewPlan.value = plan;
  store.mrReviewSession.value = {
    scope: "mr", running: true, paused: false, engines: {}, synthesizing: null,
    synthesisError: null, reviewedFiles: 0, totalFiles: 2, streamError: null,
  };
  const ctx: ReviewStreamReducerContext = {
    seq: store.refs.activeReviewSeq, controller: new AbortController(), cfg: {} as MrConfigResponse,
    isLoadBalance: false, targetSet: new Set(), engineNameById: new Map(), engineKindById: new Map(),
    seenFindingKeysByEngine: new Map(), donePathsByEngine: new Map(), synthesizedPaths: new Set(),
  };
  const emit = (event: ReviewStreamEvent) => applyMrReviewStreamEvent(store, ctx, event);
  const engine = () => store.mrReviewSession.peek()?.engines.a;
  for (const [index, task] of tasks.entries()) {
    emit({ type: "engine_progress", engineId: "a", taskId: task.id, paths: task.primaryPaths,
      clusterIndex: index + 1, totalClusters: 2, done: index, total: 2 });
    emit({ type: "token_speed", stage: "review", engineId: "a", callId: task.id,
      traceId: task.id, done: false, outputTokensPerSecond: null, outputSpeedEstimated: false });
  }
  emit({ type: "engine_progress", engineId: "a", taskId: "one", clusterIndex: 1, done: 0 });
  emit({ type: "engine_task_done", engineId: "a", taskId: "two" });
  assert.equal(engine()?.clusterIndex, 2);
  assert.equal(engine()?.doneFiles, 1);
  assert.equal(engine()?.currentPath, "one.ts");
  emit({ type: "engine_error", engineId: "a", engineName: "A", error: "offline" });
  emit({ type: "engine_retry", engineId: "a" });
  assert.deepEqual(store.tokenSpeeds.peek().map(sample => sample.done), [true, true]);
  const panel = TokenSpeedPanel({ samples: store.tokenSpeeds.peek(), t });
  assert.equal(JSON.stringify(panel).split("mr-trace-request").length - 1, 2);
});
