import { describe, expect, test } from "bun:test";
import { createPlannerDeadline, PLANNER_IDLE_MS, PLANNER_TOTAL_MS } from "../src/lib/mr/reviewer/planner-deadline.js";

describe("planner deadline", () => {
  test("sets planner-specific idle and total limits", () => {
    expect(PLANNER_IDLE_MS).toBe(180_000);
    expect(PLANNER_TOTAL_MS).toBe(1_200_000);
  });

  test("activity extends idle deadline but cannot extend total limit", async () => {
    const limit = createPlannerDeadline(undefined, 100, 180);
    const activityTimer = setInterval(limit.activity, 15);
    try {
      await new Promise<void>(resolve => limit.signal.addEventListener("abort", () => resolve(), { once: true }));
      expect(limit.signal.reason.message).toContain("(total)");
    } finally {
      clearInterval(activityTimer);
      limit.close();
    }
  });

  test("silence hits idle deadline and user cancellation retains its reason", async () => {
    const limit = createPlannerDeadline(undefined, 20, 150);
    try {
      await new Promise<void>(resolve => limit.signal.addEventListener("abort", () => resolve(), { once: true }));
      expect(limit.signal.reason.message).toContain("(idle)");
    } finally {
      limit.close();
    }
    const controller = new AbortController();
    const canceled = createPlannerDeadline(controller.signal, 100, 200);
    controller.abort("user canceled");
    expect(canceled.signal.reason).toBe("user canceled");
    canceled.close();
  });
});
