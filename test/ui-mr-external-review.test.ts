import assert from "node:assert/strict";
import { test } from "bun:test";
import type { MrReviewActivity } from "../ui/src/api";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals";
import { checkpointLabel, externalReviewLabel, syncExternalReview } from "../ui/src/components/mr/workspace/useExternalReview";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs";
import { createTranslator } from "../ui/src/i18n";
import type { MrConfigResponse, MrSnapshot } from "../ui/src/types";

const activity: MrReviewActivity = {
  stage: "planner", runId: "external", headSha: "head", traceId: "trace", done: 13, total: 283,
};

function workspace() {
  const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
  store.snapshot.value = {
    canonicalUrl: "https://example.test/a/b/-/merge_requests/1",
    head: { sha: "head" }, base: { sha: "base" }, files: [],
  } as unknown as MrSnapshot;
  store.configData.value = { config: { enabled: true }, engines: [] } as unknown as MrConfigResponse;
  store.reviewProgress.value = {
    headSha: "head", status: "in_progress", totalFiles: 283, reviewedPaths: ["a.ts"],
    remainingCount: 282, updatedAt: new Date().toISOString(),
  };
  return store;
}

test("external planner disables resume, keeps the trace and refreshes results once on completion", async () => {
  const store = workspace();
  const original = globalThis.fetch;
  const sync = () => syncExternalReview(store, "token", new AbortController().signal);
  let running = true;
  let loads = 0;
  globalThis.fetch = (async (url, init) => {
    const request = new URL(String(url), "http://localhost");
    assert.equal(new Headers(init?.headers).get("X-Baton-Token"), "token");
    if (request.pathname === "/api/mr/activity") {
      assert.equal(request.searchParams.get("headSha"), "head");
      assert.equal(request.searchParams.get("url"), store.snapshot.peek()!.canonicalUrl);
      return Response.json({ activity: running ? activity : null });
    }
    assert.equal(request.pathname, "/api/mr/load");
    assert.equal(JSON.parse(String(init?.body)).expectedHeadSha, "head");
    loads++;
    return Response.json({
      snapshot: store.snapshot.peek(), state: { engineReviews: [], syntheses: [], readFiles: [] },
      reviewProgress: { ...store.reviewProgress.peek(), status: "completed", remainingCount: 0 },
      reviewPlan: { inputHash: "plan", tasks: [] },
    });
  }) as typeof fetch;
  try {
    assert.equal(store.canResumeReview.value, true);
    await sync();
    assert.equal(store.canResumeReview.value, false);
    assert.equal(store.externalReview.peek()?.traceId, "trace");
    assert.match(externalReviewLabel(activity, createTranslator("zh-CN")), /正在审阅规划.*13\/283/);
    assert.equal(loads, 0);
    running = false;
    await sync();
    await sync();
    assert.equal(loads, 1);
    assert.equal(store.reviewPlan.peek()?.type, "planner_done");
    assert.equal(store.reviewProgress.peek()?.status, "completed");
    assert.equal(store.externalReview.peek(), null);
    assert.equal(store.canResumeReview.value, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("ignores stale activity checks and never interprets connection loss as completion", async () => {
  const store = workspace();
  const original = globalThis.fetch;
  const sync = () => syncExternalReview(store, "token", new AbortController().signal);
  try {
    globalThis.fetch = (async () => Response.json({ activity: { ...activity, headSha: "elsewhere" } })) as typeof fetch;
    await sync();
    assert.equal(store.externalReview.peek(), null);
    globalThis.fetch = (async () => Response.json({ activity })) as typeof fetch;
    const old = sync();
    store.refs.activeReviewSeq++;
    await old;
    assert.equal(store.externalReview.peek(), null);
    const switched = sync();
    store.snapshot.value = null;
    await switched;
    assert.equal(store.externalReview.peek(), null);
    store.snapshot.value = workspace().snapshot.peek();
    await sync();
    globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
    await assert.rejects(sync(), /offline/);
    assert.equal(store.externalReview.peek()?.runId, "external");
    assert.equal(store.canResumeReview.value, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("external planner failure shows checkpoint progress and retains its trace for inspection", async () => {
  const store = workspace();
  store.externalReview.value = activity;
  const original = globalThis.fetch;
  const t = createTranslator("zh-CN");
  const checkpoint = {
    ...store.reviewProgress.peek()!, reviewedPaths: Array.from({ length: 13 }, (_, i) => String(i)), remainingCount: 270,
  };
  assert.match(checkpointLabel(checkpoint, t)!, /审阅中断.*13\/283/);
  try {
    globalThis.fetch = (async url => String(url).startsWith("/api/mr/activity?")
      ? Response.json({ activity: null }) : Response.json({
        snapshot: store.snapshot.peek(), state: { engineReviews: [], syntheses: [], readFiles: [] },
        reviewProgress: { ...checkpoint, status: "error" },
      })) as typeof fetch;
    await syncExternalReview(store, "token", new AbortController().signal);
    assert.match(checkpointLabel(store.reviewProgress.peek(), t)!, /审阅异常.*13\/283/);
    assert.equal(store.interruptedTraceId.peek(), "trace");
    assert.equal(store.canResumeReview.value, true);
  } finally {
    globalThis.fetch = original;
  }
});
