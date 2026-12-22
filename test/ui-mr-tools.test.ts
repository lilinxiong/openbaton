import { expect, test } from "bun:test";
import { finishTokenSpeeds, nextTokenSpeeds } from "../ui/src/components/mr/workspace/TokenSpeedPanel";
import { nextReviewPlan } from "../ui/src/components/mr/workspace/ReviewPlanPanel";
import type { TokenSpeedEvent, ToolActivity } from "../ui/src/types/mr-stream";

const tools: ToolActivity = {
  count: 1, elapsedMs: 100, active: [{ id: "tool-1", name: "read_file", startedAt: Date.now() - 1000 }],
};
const call: TokenSpeedEvent = {
  type: "token_speed", stage: "review", engineId: "engine", callId: "first",
  outputTokensPerSecond: 40, outputSpeedEstimated: true, done: false, tools,
};

test("concurrent calls retain completed tool totals and clear active tools on cancellation", () => {
  const second = { ...call, callId: "second" };
  const completed: TokenSpeedEvent = { ...call, done: true, tools: { ...tools, active: [], elapsedMs: 1100 } };
  const concurrent = nextTokenSpeeds(nextTokenSpeeds([call], second), completed);
  expect(concurrent).toHaveLength(2);
  const updated = nextTokenSpeeds(concurrent, { ...second, tools: undefined });
  expect(updated[1].tools).toEqual(tools);
  const frozen = finishTokenSpeeds(updated);
  expect(frozen[0]).toEqual(completed);
  expect(frozen[1].tools?.active).toEqual([]);
  expect(frozen[1].tools?.elapsedMs).toBeGreaterThanOrEqual(1100);
  expect(frozen[1].done).toBe(true);
});

test("planner retains final activity on completion and clears it for a new attempt", () => {
  const start = nextReviewPlan(null, { type: "planner_start", totalFiles: 1, model: "model", providerId: "provider" });
  const active = nextReviewPlan(start, { type: "planner_activity", tools });
  const completed = nextReviewPlan(active, { type: "planner_done", plan: { inputHash: "hash", tasks: [] } });
  expect(completed?.tools?.count).toBe(1);
  expect(completed?.tools?.active).toEqual([]);
  expect(completed?.tools?.elapsedMs).toBeGreaterThanOrEqual(1100);
  const retry = nextReviewPlan(completed, { type: "planner_start", totalFiles: 1, model: "model", providerId: "provider" });
  expect(retry?.tools).toBeUndefined();
});
