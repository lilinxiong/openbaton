import assert from "node:assert/strict";
import { test } from "bun:test";
import { createTranslator } from "../ui/src/i18n.js";
import { streamMrReview } from "../ui/src/api/mr.js";
import { DEFAULT_MR_VIEW_PREFS, MR_VIEW_PREFS_STORAGE_KEY, readMrViewPrefs, writeMrViewPrefs } from "../ui/src/components/mr/viewPrefs.js";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals.js";
import { applyMrReviewStreamEvent, type ReviewStreamReducerContext } from "../ui/src/components/mr/workspace/reviewStreamReducer.js";
import { checkpointLabel } from "../ui/src/components/mr/workspace/useExternalReview.js";
import { FunnelPrefilterTab } from "../ui/src/components/mr/workspace/FunnelPrefilterTab.js";
import { FunnelDeepReviewTab } from "../ui/src/components/mr/workspace/FunnelDeepReviewTab.js";
import { TokenSpeedPanel } from "../ui/src/components/mr/workspace/TokenSpeedPanel.js";
import { RiskReviewPanel, engineSpeedSamples, riskRequest, riskStage, riskTranslator, riskUncovered, showRiskWorkflow, supportsRiskReview } from "../ui/src/components/mr/workspace/RiskReview.js";
import type { MrConfigResponse, MrReviewProgress, MrSnapshot, ReviewStreamEvent } from "../ui/src/types.js";
import type { RiskProgress } from "../ui/src/types/mr-stream.js";

const cfg = {
  config: { enabled: true },
  engines: [{ id: "api", enabled: true, kind: "api-key" }],
} as MrConfigResponse;
const opts = { scope: "mr", targetPaths: ["a.ts"] } as const;
const request = { ...opts, targetPaths: [...opts.targetPaths] };
const checkpoint: MrReviewProgress = {
  headSha: "head", totalFiles: 1, reviewedPaths: [], remainingCount: 1, status: "cancelled", updatedAt: "",
};
const event: RiskProgress = {
  type: "risk_progress", phase: "initial", total: 8, completed: 3, pending: 5,
  startedAt: 1000, deadlineAt: 121000, reviewUntil: 100000,
};

test("new API reviews use classic mode until opted in, while retries and resumes retain their original workflow", () => {
  const defaultEnabled = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false).riskReviewEnabled.peek();
  assert.equal(defaultEnabled, false);
  assert.deepEqual(riskRequest(request, cfg, defaultEnabled, null, null), {});
  const enabled = createMrWorkspaceStore({ ...DEFAULT_MR_VIEW_PREFS, riskReview: true }, false).riskReviewEnabled.peek();
  assert.deepEqual(riskRequest(request, cfg, enabled, null, null), { riskReview: true });
  assert.deepEqual(riskRequest(request, cfg, false, null, null), {});
  assert.deepEqual(riskRequest({ ...request, scope: "file" }, cfg, enabled, null, null), {});
  assert.deepEqual(riskRequest({ ...request, retryPlanner: true }, cfg, enabled, null, null), {});
  assert.deepEqual(riskRequest({ ...request, retryEngineId: "api" }, cfg, enabled, null, null), {});
  assert.deepEqual(riskRequest({ ...request, resume: true }, cfg, enabled, checkpoint, null), {});
  assert.deepEqual(riskRequest({ ...request, resume: true }, cfg, false, { ...checkpoint, riskReview: true }, null), { riskReview: true });
  for (const kind of ["local-cli", "builtin-cli", "plugin"] as const) {
    const engine = { ...cfg.engines[0], id: "other", kind };
    assert.equal(supportsRiskReview({ ...cfg, engines: [...cfg.engines, engine] }), false);
    assert.equal(supportsRiskReview({ ...cfg, engines: [...cfg.engines, { ...engine, enabled: false }],
      config: { ...cfg.config, synthesizer_enabled: true, synthesizer_engine_id: "other" } }), false);
  }
});

test("risk review preferences default to classic and restore explicitly saved choices", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const storage = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    } });
    assert.equal(readMrViewPrefs().riskReview, false);
    storage.set(MR_VIEW_PREFS_STORAGE_KEY, JSON.stringify({ wrapLines: true }));
    assert.equal(readMrViewPrefs().riskReview, false);
    assert.equal(readMrViewPrefs().wrapLines, true);
    for (const riskReview of [true, false]) {
      writeMrViewPrefs({ riskReview });
      const prefs = writeMrViewPrefs({ diffMode: "unified" });
      assert.equal(prefs.riskReview, riskReview);
      assert.equal(readMrViewPrefs().riskReview, riskReview);
      assert.equal(createMrWorkspaceStore(readMrViewPrefs(), false).riskReviewEnabled.peek(), riskReview);
    }
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("risk phases and budget render in both languages", () => {
  for (const [lang, labels] of [
    ["en", ["Initial review", "Verification", "Adjudication", "5 uncovered", "5 pending"]],
    ["zh-CN", ["初审", "核验", "裁决", "未覆盖 5 个", "待处理 5 项"]],
  ] as const) {
    const t = createTranslator(lang);
    (["initial", "verify", "synthesis"] as const).forEach((phase, i) => {
      assert.equal(riskStage({ ...event, phase }, t), labels[i] + " 3/8");
    });
    const panel = RiskReviewPanel({
      session: { running: true, riskProgress: event } as Parameters<typeof RiskReviewPanel>[0]["session"],
      progress: checkpoint, t,
    });
    const text = JSON.stringify(panel);
    assert.ok(text.includes("2:00"));
    assert.ok(text.includes(labels[3]));
    assert.ok(text.includes(labels[4]));
    assert.equal(RiskReviewPanel({ session: null, progress: checkpoint, t }), null);
  }
});

test("review POST reads deadline from the stream and allows a resume even before any file finishes", async () => {
  const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
  store.snapshot.value = { head: { sha: "head" }, files: [] } as unknown as MrSnapshot;
  store.configData.value = cfg;
  store.mrReviewSession.value = {
    scope: "mr", running: true, paused: false, engines: {}, synthesizing: null,
    synthesisError: null, reviewedFiles: 0, totalFiles: 1, streamError: null,
  };
  const ctx: ReviewStreamReducerContext = {
    seq: store.refs.activeReviewSeq, controller: new AbortController(), cfg,
    isLoadBalance: false, targetSet: new Set(), engineNameById: new Map(), engineKindById: new Map(),
    seenFindingKeysByEngine: new Map(), donePathsByEngine: new Map(), synthesizedPaths: new Set(),
  };
  const events: ReviewStreamEvent[] = [event, { type: "cancelled", reason: "deadline", reviewedCount: 0,
    totalFiles: 1, remainingCount: 1, progress: checkpoint }];
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = (async (url, init) => {
      assert.equal(url, "/api/mr/review");
      assert.equal(init?.method, "POST");
      assert.equal(JSON.parse(String(init?.body)).riskReview, true);
      return new Response(events.map(ev => JSON.stringify(ev)).join("\n") + "\n");
    }) as typeof fetch;
    await streamMrReview("", { scope: "mr", ...riskRequest(request, cfg, true, null, null) },
      { onEvent: ev => applyMrReviewStreamEvent(store, ctx, ev) });
  } finally {
    globalThis.fetch = previous;
  }
  assert.equal(store.canResumeReview.peek(), true);
  assert.equal(store.reviewProgress.peek()?.reason, "deadline");
  assert.equal(store.reviewProgress.peek()?.riskReview, true);
  const panel = RiskReviewPanel({ session: null, progress: store.reviewProgress.peek(), t: createTranslator("zh-CN") });
  assert.ok(JSON.stringify(panel).includes("已超时 · 可续审"));
});

test("ready API risk view suppresses classic stages and never reports 0 uncovered at initial 0/510", () => {
  const enabled = { ...cfg, config: { ...cfg.config, funnel: { ...cfg.config.funnel, planner_enabled: true } } } as MrConfigResponse;
  assert.equal(showRiskWorkflow(enabled, true, null, null), true);
  assert.equal(showRiskWorkflow(enabled, false, null, null), false);
  assert.equal(showRiskWorkflow(enabled, true, null, checkpoint), false);
  const session = {
    running: true, scope: "mr", riskReview: true, riskProgress: { ...event, completed: 0, total: 510, pending: 0 },
  } as NonNullable<Parameters<typeof RiskReviewPanel>[0]["session"]>;
  const progress = { ...checkpoint, remainingCount: 0 };
  const t = riskTranslator(createTranslator("zh-CN"));
  assert.equal(showRiskWorkflow(enabled, false, session, null), true);
  assert.match(JSON.stringify(RiskReviewPanel({ session, progress, t })), /未覆盖 510 个/);
  assert.equal(riskUncovered({ ...session, running: false }, progress), 0);
  assert.equal(riskUncovered({ ...session, riskProgress: { ...event, phase: "verify" } }, progress), 5);
  assert.equal(riskUncovered({ ...session, riskProgress: { ...event, phase: "synthesis" } }, progress), 0);
  const rules = FunnelPrefilterTab({
    rulesOnly: true, t, l0Filtered: 4, l1Filtered: 0,
    funnelInspection: { l0Breakdown: [], l1Files: [] },
    resolvedL1Diagnostics: { status: "skipped", reason: "Risk review uses its own initial assessment" },
  } as unknown as Parameters<typeof FunnelPrefilterTab>[0]);
  assert.doesNotMatch(JSON.stringify(rules), /已跳过|初筛已跳过|Risk review uses|L1/);
  const review = FunnelDeepReviewTab({
    t, deepCrFiles: 510, reviewedCount: 0, fileRiskCounts: { high: 0, medium: 0, low: 0, none: 0 },
    enabledEngines: cfg.engines, onApplySidebarStageFilter: () => {},
  });
  assert.match(JSON.stringify(review), /初审/);
  assert.doesNotMatch(JSON.stringify(review), /深度 CR/);
  for (const label of ["mrL2RoundPlan", "mrFunnelStatDeep", "mrFunnelSynthDescDone", "mrFunnelSynthDescWaiting", "mrFunnelSynthInputRunning"]) {
    assert.doesNotMatch(t(label), /深度 CR/);
  }
});

test("initial prefilter speed appears with the active risk engine, separate from classic review", () => {
  const sample = { stage: "prefilter", type: "token_speed", engineId: "api", callId: "a",
    outputTokensPerSecond: 34, outputSpeedEstimated: false, done: false, traceId: "abc" } as const;
  const samples = [sample, { ...sample, engineId: "other" }];
  assert.deepEqual(engineSpeedSamples(samples, "api", false), []);
  const panel = TokenSpeedPanel({ samples: engineSpeedSamples(samples, "api", true), t: riskTranslator(createTranslator("zh-CN")) });
  assert.match(JSON.stringify(panel), /初审 · 输出速度：34 tok\/s/);
});

test("risk checkpoints separate unreviewed files from pending verification and offer resume with zero confirmed files", () => {
  const progress: MrReviewProgress = {
    ...checkpoint, status: "error", riskReview: true, reason: "needs_verification",
    totalFiles: 5, remainingCount: 5, pendingPaths: ["a.ts", "b.ts"],
  };
  const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
  store.snapshot.value = { head: { sha: "head" }, files: [] } as unknown as MrSnapshot;
  store.configData.value = cfg;
  store.mrReviewSession.value = {
    scope: "mr", running: true, paused: false, engines: {}, synthesizing: null, riskReview: true,
    synthesisError: null, reviewedFiles: 5, totalFiles: 5, streamError: null,
  };
  applyMrReviewStreamEvent(store, {
    seq: store.refs.activeReviewSeq, controller: new AbortController(), cfg,
    isLoadBalance: false, targetSet: new Set(), engineNameById: new Map(), engineKindById: new Map(),
    seenFindingKeysByEngine: new Map(), donePathsByEngine: new Map(), synthesizedPaths: new Set(),
  }, { type: "done", reviewedFiles: 5, progress });
  assert.equal(store.mrReviewSession.peek()?.reviewedFiles, 0);
  assert.equal(store.canResumeReview.peek(), true);
  assert.equal(riskUncovered(null, progress), 3);
  const t = createTranslator("zh-CN");
  assert.equal(checkpointLabel(progress, t), "2 个文件待核验");
  assert.equal(checkpointLabel(progress, createTranslator("en")), "Pending verification · 2");
  const panel = JSON.stringify(RiskReviewPanel({ session: store.mrReviewSession.peek(), progress, t }));
  assert.match(panel, /未覆盖 3 个/);
  assert.match(panel, /a\.ts/);
  assert.doesNotMatch(panel, /审阅失败|已完成/);
  const expired = { ...progress, reason: "deadline" as const, status: "cancelled" as const };
  const timeout = JSON.stringify(RiskReviewPanel({ session: null, progress: expired, t }));
  assert.match(timeout, /已超时 · 可续审/);
  assert.match(timeout, /查看待核验文件（2）/);
  assert.match(timeout, /未覆盖 3 个/);
  assert.equal(riskUncovered(null, { ...progress, remainingCount: 2 }), 0);
  assert.equal(riskUncovered(null, { ...progress, pendingPaths: undefined }), undefined);
  assert.equal(checkpointLabel({ ...progress, riskReview: undefined }, t)?.includes("待核验"), false);
});
