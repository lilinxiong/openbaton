import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { buildAdoptFindingInput } from "../ui/src/components/mr/HunkReviewCard.tsx";
import {
  computeMrReviewDrift,
  formatMrReviewDriftSummary,
  shouldShowMrUpdateReview,
} from "../ui/src/components/mr/workspace/helpers.ts";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals.ts";
import {
  applyMrReviewStreamEvent,
  type ReviewStreamReducerContext,
} from "../ui/src/components/mr/workspace/reviewStreamReducer.ts";
import { canRetryMrEngine, retryMrEngine } from "../ui/src/components/mr/workspace/retryMrEngine.ts";
import { prepareMrReviewStreamStart } from "../ui/src/components/mr/workspace/useMrReviewStream.ts";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs.ts";
import { createTranslator, I18N } from "../ui/src/i18n.ts";
import type {
  MrConfigResponse,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrSnapshot,
} from "../ui/src/types.ts";

describe("MR incremental update, live config drift, and comment/review pruning", () => {
  const UI_ROOT = path.resolve(import.meta.dir, "../ui/src");

  function makeConfigSnapshot(
    overrides: Partial<MrReviewConfigSnapshot> = {},
  ): MrReviewConfigSnapshot {
    return {
      l0Enabled: true,
      l0Categories: ["doc_only", "generated_or_noise"],
      l1Enabled: true,
      l1ProviderId: "provider:deepseek",
      l1Model: "deepseek-chat",
      l1CustomPromptHash: "l1-hash-1",
      mode: "cross_review",
      engines: [
        { id: "codex", model: "gpt-5" },
        { id: "provider:kimi", model: "kimi-k2" },
      ],
      customPromptHash: "cp-hash-1",
      synthesizerEnabled: true,
      synthesizerEngineId: "codex",
      synthesizerModel: "gpt-5",
      ...overrides,
    };
  }

  function makeMrConfigResponse(
    snapshotOverride?: MrReviewConfigSnapshot,
  ): MrConfigResponse {
    const currentSnapshot = snapshotOverride ?? makeConfigSnapshot();
    return {
      config: {
        enabled: true,
        auto_review: false,
        mode: currentSnapshot.mode,
        synthesizer_enabled: currentSnapshot.synthesizerEnabled,
        synthesizer_engine_id: currentSnapshot.synthesizerEngineId ?? "codex",
        max_concurrency: 2,
        timeout_sec: 120,
        workspace_dirs: [],
        engines: [],
        funnel: {
          l0_enabled: currentSnapshot.l0Enabled,
          l1_enabled: currentSnapshot.l1Enabled,
          l1_provider_id: currentSnapshot.l1ProviderId ?? undefined,
          l1_model: currentSnapshot.l1Model ?? undefined,
          filter_categories: currentSnapshot.l0Categories as Array<
            "doc_only" | "rename_or_move" | "generated_or_noise"
          >,
        },
      },
      engines: currentSnapshot.engines.map((e) => ({
        id: e.id,
        name: e.id === "codex" ? "Codex" : e.id,
        kind: e.id.startsWith("provider:") ? "api-key" : "builtin-cli",
        enabled: true,
        model: e.model ?? undefined,
        hasApiKey: true,
        maskedApiKey: "***",
        batonReviewModels: [],
        fallbackModels: [],
        cliAvailable: true,
        available: true,
      })),
      presets: {} as MrConfigResponse["presets"],
      authSessions: [],
      history: [],
      currentReviewConfigSnapshot: currentSnapshot,
    };
  }

  function makeMrSnapshot(): MrSnapshot {
    return {
      url: "https://gitlab.example.com/group/repo/-/merge_requests/12",
      canonicalUrl: "https://gitlab.example.com/group/repo/-/merge_requests/12",
      platform: "gitlab",
      host: "gitlab.example.com",
      projectPath: "group/repo",
      iid: 12,
      title: "Incremental review update",
      webUrl: "https://gitlab.example.com/group/repo/-/merge_requests/12",
      base: { sha: "base-sha-1" },
      head: { sha: "head-sha-1" },
      fetchedAt: Date.now(),
      source: "remote-api",
      files: [
        {
          path: "src/a.ts",
          oldPath: "src/a.ts",
          status: "M",
          plus: 3,
          minus: 1,
          patch: "@@ -1,3 +1,5 @@\n const a = 1;\n+const b = 2;\n",
        },
        {
          path: "src/b.ts",
          oldPath: "src/b.ts",
          status: "M",
          plus: 2,
          minus: 0,
          patch: "@@ -1,2 +1,4 @@\n export const x = 1;\n+export const y = 2;\n",
        },
      ],
    };
  }

  function makeComment(overrides: Partial<MrReviewComment> = {}): MrReviewComment {
    return {
      id: "c-1",
      canonicalUrl: "https://gitlab.example.com/group/repo/-/merge_requests/12",
      path: "src/a.ts",
      hunkIndex: 1,
      side: "new",
      newLine: 2,
      body: "Issue body",
      sourceEngine: "Codex",
      sourceEngineId: "codex",
      risk: "medium",
      createdAt: 1000,
      updatedAt: 1000,
      ...overrides,
    };
  }

  it("retries a terminal failed engine only and preserves other engines", async () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const config = makeMrConfigResponse();
    const snapshot = makeMrSnapshot();
    store.configData.value = config;
    store.snapshot.value = snapshot;
    const failed = { engineId: "codex", engineName: "Codex", status: "error" as const, findingsCount: 1, doneFiles: 1, error: "failed" };
    const successful = { engineId: "provider:kimi", engineName: "Kimi", status: "done" as const, findingsCount: 2 };
    store.mrReviewSession.value = {
      reviewId: "review", headSha: snapshot.head.sha, scope: "mr", running: false, paused: false,
      engines: { codex: failed, "provider:kimi": successful }, synthesizing: null,
      synthesisError: null, reviewedFiles: 1, totalFiles: 2, streamError: null,
      startedWithConfigSnapshot: config.currentReviewConfigSnapshot,
    };
    assert.equal(canRetryMrEngine(store, "codex"), true);
    assert.equal(canRetryMrEngine(store, "provider:kimi"), false);
    await retryMrEngine(store, "", "codex", (opts) => {
      assert.equal(opts.retryEngineId, "codex");
      assert.equal(opts.force, false);
      assert.equal(opts.resume, false);
      prepareMrReviewStreamStart(store, snapshot, config, opts, "retry-review");
    });
    assert.equal(store.mrReviewSession.value?.engines.codex.status, "pending");
    assert.deepEqual(store.mrReviewSession.value?.engines["provider:kimi"], successful);
  });

  it("posts one retry request for repeated clicks and exposes a server rejection", async () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const config = makeMrConfigResponse();
    const snapshot = makeMrSnapshot();
    store.configData.value = config;
    store.snapshot.value = snapshot;
    store.mrReviewSession.value = {
      reviewId: "review", headSha: snapshot.head.sha, scope: "mr", running: true, paused: false,
      engines: { codex: { engineId: "codex", engineName: "Codex", status: "error", findingsCount: 0 } },
      synthesizing: null, synthesisError: null, reviewedFiles: 0, totalFiles: 2, streamError: null,
      startedWithConfigSnapshot: config.currentReviewConfigSnapshot,
    };
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let respond!: (response: Response) => void;
    try {
      globalThis.fetch = (async (url, init) => {
        calls++;
        assert.equal(url, "/api/mr/review/retry");
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init?.body)), { reviewId: "review", engineId: "codex" });
        return await new Promise<Response>((resolve) => { respond = resolve; });
      }) as typeof fetch;
      const run = () => { assert.fail("running review must not start a new stream"); };
      const pending = retryMrEngine(store, "", "codex", run);
      await retryMrEngine(store, "", "codex", run);
      assert.equal(calls, 1);
      assert.equal(store.mrReviewSession.value?.engines.codex.retryPending, true);
      respond(new Response(JSON.stringify({ error: "retry rejected" }), { status: 409 }));
      await pending;
      assert.equal(store.mrReviewSession.value?.engines.codex.retryError, "retry rejected");
      assert.equal(store.mrReviewSession.value?.engines.codex.retryPending, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not retry with a changed configuration or HEAD, and resets a running failed engine on stream acknowledgement", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const config = makeMrConfigResponse();
    const snapshot = makeMrSnapshot();
    store.configData.value = config;
    store.snapshot.value = snapshot;
    const failed = { engineId: "codex", engineName: "Codex", status: "error" as const, findingsCount: 1, doneFiles: 1, error: "failed" };
    const running = { engineId: "provider:kimi", engineName: "Kimi", status: "running" as const, findingsCount: 2 };
    store.mrReviewSession.value = {
      reviewId: "review", headSha: snapshot.head.sha, scope: "mr", running: true, paused: false,
      engines: { codex: failed, "provider:kimi": running }, synthesizing: null,
      synthesisError: null, reviewedFiles: 1, totalFiles: 2, streamError: null,
      startedWithConfigSnapshot: config.currentReviewConfigSnapshot,
    };
    store.configData.value = makeMrConfigResponse(makeConfigSnapshot({ customPromptHash: "changed" }));
    assert.equal(canRetryMrEngine(store, "codex"), false);
    store.configData.value = config;
    store.snapshot.value = { ...snapshot, head: { ...snapshot.head, sha: "other" }};
    assert.equal(canRetryMrEngine(store, "codex"), false);
    store.snapshot.value = snapshot;
    assert.equal(canRetryMrEngine(store, "codex"), true);
    store.refs.activeReviewSeq = 1;
    const ctx: ReviewStreamReducerContext = {
      seq: 1, controller: new AbortController(), cfg: config, isLoadBalance: false,
      targetSet: new Set(), engineNameById: new Map(), engineKindById: new Map(),
      seenFindingKeysByEngine: new Map(), donePathsByEngine: new Map(), synthesizedPaths: new Set(),
    };
    applyMrReviewStreamEvent(store, ctx, { type: "engine_retry", engineId: "codex" });
    const retry = store.mrReviewSession.value?.engines.codex;
    assert.equal(retry?.status, "pending");
    assert.equal(retry?.error, undefined);
    assert.equal(retry?.doneFiles, 1);
    assert.deepEqual(store.mrReviewSession.value?.engines["provider:kimi"], running);
  });

  it("computes all 9 config drift kinds deterministically and formats concise summaries", () => {
    const base = makeConfigSnapshot();
    assert.equal(computeMrReviewDrift(null, base), null);
    assert.equal(computeMrReviewDrift(base, null), null);

    // Same config (different category order / updatedAt) => no drift
    const reordered = makeConfigSnapshot({
      l0Categories: ["generated_or_noise", "doc_only"],
      updatedAt: "2026-12-18T12:00:00Z",
    });
    const noDrift = computeMrReviewDrift(base, reordered);
    assert.ok(noDrift);
    assert.equal(noDrift.hasDrift, false);
    assert.deepEqual(noDrift.changes, []);

    // All drift kinds together
    const mutated = makeConfigSnapshot({
      l0Enabled: false,
      l1Enabled: false,
      mode: "load_balance",
      engines: [
        { id: "codex", model: "gpt-5-mini" },
        { id: "agy", model: "gemini-pro" },
      ],
      customPromptHash: "cp-hash-2",
      synthesizerEnabled: false,
    });
    const drift = computeMrReviewDrift(base, mutated)!;
    assert.equal(drift.hasDrift, true);
    assert.deepEqual(drift.addedEngineIds, ["agy"]);
    assert.deepEqual(drift.removedEngineIds, ["provider:kimi"]);
    assert.deepEqual(drift.changedModelEngineIds, ["codex"]);
    for (const kind of [
      "l0_changed",
      "l1_toggled",
      "engines_added",
      "engines_removed",
      "engine_model_changed",
      "mode_changed",
      "custom_prompt_changed",
      "synthesis_changed",
    ] as const) {
      assert.ok(drift.changes.includes(kind), `expected drift kind ${kind}`);
    }
    assert.equal(drift.willRerunL0, true);
    assert.equal(drift.willRerunL1, false);
    assert.equal(drift.willRerunL2, true);
    assert.equal(drift.willRerunSynthesis, false);

    // l1_config_changed when L1 stays enabled
    const l1Changed = computeMrReviewDrift(
      base,
      makeConfigSnapshot({ l1Model: "deepseek-reasoner" }),
    )!;
    assert.deepEqual(l1Changed.changes, ["l1_config_changed"]);
    assert.equal(l1Changed.willRerunL1, true);
    assert.equal(l1Changed.willRerunL2, true);

    const tZh = createTranslator("zh-CN");
    const tEn = createTranslator("en");
    const zhSummary = formatMrReviewDriftSummary(drift, tZh);
    const enSummary = formatMrReviewDriftSummary(drift, tEn);
    assert.ok(zhSummary.includes("+1 引擎"));
    assert.ok(zhSummary.includes("-1 引擎"));
    assert.ok(zhSummary.includes("增量复用已有结果"));
    assert.ok(enSummary.includes("+1 engine(s)"));
    assert.ok(enSummary.includes("-1 engine(s)"));
  });

  it("updates live reviewDrift signal immediately on config changes and clears it on done.reviewConfigSnapshot", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const snap = makeMrSnapshot();
    const v1 = makeConfigSnapshot();
    const v2 = makeConfigSnapshot({
      engines: [...v1.engines, { id: "agy", model: "gemini-pro" }],
    });

    store.snapshot.value = snap;
    store.configData.value = makeMrConfigResponse(v1);
    store.lastReviewConfigSnapshot.value = v1;

    assert.equal(store.reviewDrift.value?.hasDrift, false);
    assert.equal(
      shouldShowMrUpdateReview({
        snapshot: snap,
        configData: store.configData.value,
        reviewDrift: store.reviewDrift.value,
        lastReviewConfigSnapshot: store.lastReviewConfigSnapshot.value,
        mrReviewSession: store.mrReviewSession.value,
        reviewedCount: 2,
        canRunWholeMr: true,
      }),
      false,
    );

    // Auto-save / keepalive refresh updates configData -> live drift immediately appears
    store.configData.value = makeMrConfigResponse(v2);
    assert.equal(store.reviewDrift.value?.hasDrift, true);
    assert.deepEqual(store.reviewDrift.value?.addedEngineIds, ["agy"]);
    assert.equal(
      shouldShowMrUpdateReview({
        snapshot: snap,
        configData: store.configData.value,
        reviewDrift: store.reviewDrift.value,
        lastReviewConfigSnapshot: store.lastReviewConfigSnapshot.value,
        mrReviewSession: store.mrReviewSession.value,
        reviewedCount: 2,
        canRunWholeMr: true,
      }),
      true,
    );

    // Start incremental review stream -> shouldShowMrUpdateReview hides while same-config incremental runs
    const controller = new AbortController();
    store.refs.activeReviewSeq = 1;
    prepareMrReviewStreamStart(
      store,
      snap,
      store.configData.value,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], incremental: true, force: false },
      "rev-1",
    );
    assert.equal(
      shouldShowMrUpdateReview({
        snapshot: snap,
        configData: store.configData.value,
        reviewDrift: store.reviewDrift.value,
        lastReviewConfigSnapshot: store.lastReviewConfigSnapshot.value,
        mrReviewSession: store.mrReviewSession.value,
        reviewedCount: 2,
        canRunWholeMr: true,
      }),
      false,
    );

    // Config changes again mid-stream -> button reappears so user can abort & restart incremental
    const v3 = makeConfigSnapshot({
      engines: [...v2.engines, { id: "provider:anthropic", model: "claude-sonnet" }],
    });
    store.configData.value = makeMrConfigResponse(v3);
    assert.equal(
      shouldShowMrUpdateReview({
        snapshot: snap,
        configData: store.configData.value,
        reviewDrift: store.reviewDrift.value,
        lastReviewConfigSnapshot: store.lastReviewConfigSnapshot.value,
        mrReviewSession: store.mrReviewSession.value,
        reviewedCount: 2,
        canRunWholeMr: true,
      }),
      true,
    );

    // Apply done event with reviewConfigSnapshot -> drift clears immediately
    const ctx: ReviewStreamReducerContext = {
      seq: 1,
      controller,
      cfg: store.configData.value,
      isLoadBalance: false,
      targetSet: new Set(["src/a.ts", "src/b.ts"]),
      engineNameById: new Map(),
      engineKindById: new Map(),
      seenFindingKeysByEngine: new Map(),
      donePathsByEngine: new Map(),
      synthesizedPaths: new Set(),
    };
    applyMrReviewStreamEvent(store, ctx, {
      type: "done",
      scope: "mr",
      reviewConfigSnapshot: v3,
    });
    assert.deepEqual(store.lastReviewConfigSnapshot.value, v3);
    assert.equal(store.reviewDrift.value?.hasDrift, false);
  });

  it("clears comments on full force re-review and preserves readPaths & unaffected reviews on incremental update with live pruning", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const snap = makeMrSnapshot();
    const v1 = makeConfigSnapshot();
    const v2 = makeConfigSnapshot({
      engines: [{ id: "codex", model: "gpt-5" }],
      synthesizerEnabled: false,
    });

    store.snapshot.value = snap;
    store.configData.value = makeMrConfigResponse(v2);
    store.lastReviewConfigSnapshot.value = v1;
    store.readPaths.value = new Set(["src/a.ts"]);
    store.markdownPath.value = "/tmp/review-old.md";
    store.comments.value = [
      makeComment({ id: "c-keep", path: "src/a.ts", sourceEngineId: "codex" }),
      makeComment({
        id: "c-prune-engine",
        path: "src/a.ts",
        sourceEngine: "Kimi",
        sourceEngineId: "provider:kimi",
      }),
      makeComment({ id: "c-prune-path", path: "src/b.ts", sourceEngineId: "codex" }),
    ];
    store.focusedCommentId.value = "c-prune-engine";
    store.reviewsByPath.value = {
      "src/a.ts": {
        reviewing: false,
        engineStates: [
          {
            engineId: "codex",
            engineName: "Codex",
            model: "gpt-5",
            status: "cached",
            result: {
              engineId: "codex",
              engineName: "Codex",
              engineKind: "builtin-cli",
              model: "gpt-5",
              items: [{ hunk: 1, risk: "medium", reason: "bug", suggestion: "fix" }],
              updatedAt: 1,
            },
          },
          {
            engineId: "provider:kimi",
            engineName: "Kimi",
            model: "kimi-k2",
            status: "cached",
            result: {
              engineId: "provider:kimi",
              engineName: "Kimi",
              engineKind: "api-key",
              model: "kimi-k2",
              items: [{ hunk: 1, risk: "high", reason: "race", suggestion: "lock" }],
              updatedAt: 1,
            },
          },
        ],
        synthesis: {
          synthesizerEngineId: "codex",
          synthesizerName: "Codex",
          model: "gpt-5",
          items: [{ hunk: 1, risk: "high", reason: "synthesized", suggestion: "fix" }],
          inputsHash: "h1",
          updatedAt: 1,
        },
        synthesizing: null,
        synthesisError: null,
        streamError: null,
      },
      "src/b.ts": {
        reviewing: false,
        engineStates: [
          {
            engineId: "codex",
            engineName: "Codex",
            model: "gpt-5",
            status: "cached",
            result: {
              engineId: "codex",
              engineName: "Codex",
              engineKind: "builtin-cli",
              model: "gpt-5",
              items: [{ hunk: 1, risk: "low", reason: "nit", suggestion: "rename" }],
              updatedAt: 1,
            },
          },
        ],
        synthesis: null,
        synthesizing: null,
        synthesisError: null,
        streamError: null,
      },
    };

    // Incremental update preserves readPaths and existing comments before stream events arrive
    store.refs.activeReviewSeq = 2;
    const controller = new AbortController();
    prepareMrReviewStreamStart(
      store,
      snap,
      store.configData.value,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], incremental: true, force: false },
      "rev-inc",
    );
    assert.deepEqual(Array.from(store.readPaths.value), ["src/a.ts"]);
    assert.equal(store.comments.value.length, 3);

    const ctx: ReviewStreamReducerContext = {
      seq: 2,
      controller,
      cfg: store.configData.value,
      isLoadBalance: false,
      targetSet: new Set(["src/a.ts", "src/b.ts"]),
      engineNameById: new Map([["codex", "Codex"]]),
      engineKindById: new Map([["codex", "builtin-cli"]]),
      seenFindingKeysByEngine: new Map(),
      donePathsByEngine: new Map(),
      synthesizedPaths: new Set(),
    };

    // reviews_pruned removes src/b.ts, removes provider:kimi, clears synthesis, recomputes risk & findings
    applyMrReviewStreamEvent(store, ctx, {
      type: "reviews_pruned",
      removedPaths: ["src/b.ts"],
      removedEngineIds: ["provider:kimi"],
      clearedSynthesis: true,
    });
    assert.equal(store.reviewsByPath.value["src/b.ts"], undefined);
    assert.deepEqual(
      store.reviewsByPath.value["src/a.ts"]?.engineStates.map((e) => e.engineId),
      ["codex"],
    );
    assert.equal(store.reviewsByPath.value["src/a.ts"]?.synthesis, null);
    assert.equal(store.riskByPath.value.get("src/a.ts"), "medium");
    assert.equal(store.totalFindingsCount.value, 1);

    // comments_synced replaces comments, updates markdownPath, and clears focusedCommentId if pruned
    const keptComment = makeComment({ id: "c-keep", path: "src/a.ts", sourceEngineId: "codex" });
    applyMrReviewStreamEvent(store, ctx, {
      type: "comments_synced",
      comments: [keptComment],
      markdownPath: "/tmp/review-new.md",
      prunedCommentIds: ["c-prune-engine", "c-prune-path"],
    });
    assert.deepEqual(store.comments.value, [keptComment]);
    assert.equal(store.markdownPath.value, "/tmp/review-new.md");
    assert.equal(store.focusedCommentId.value, null);

    // Full force re-review immediately clears store.comments and focusedCommentId
    store.focusedCommentId.value = "c-keep";
    prepareMrReviewStreamStart(
      store,
      snap,
      store.configData.value,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], force: true, resume: false },
      "rev-full",
    );
    assert.deepEqual(store.comments.value, []);
    assert.equal(store.focusedCommentId.value, null);
    assert.equal(store.reviewsByPath.value["src/a.ts"]?.reviewing, true);
    assert.equal(store.reviewsByPath.value["src/a.ts"]?.synthesis, null);
    assert.equal(store.reviewsByPath.value["src/a.ts"]?.engineStates[0]?.status, "pending");
    assert.equal(store.reviewsByPath.value["src/a.ts"]?.engineStates[0]?.result, undefined);
    assert.equal(store.reviewsByPath.value["src/b.ts"]?.reviewing, true);
    assert.equal(store.reviewsByPath.value["src/b.ts"]?.engineStates[0]?.status, "pending");
  });

  it("wires sourceEngineId on adopted findings, keepalive config refresh, and incremental UI triggers", () => {
    const tEn = createTranslator("en");
    const l2Input = buildAdoptFindingInput(
      { hunk: 1, risk: "high", reason: "null deref", suggestion: "check null", newLine: 10 },
      1,
      "Codex",
      "gpt-5",
      tEn,
      "codex",
    );
    assert.equal(l2Input.sourceEngineId, "codex");

    const synInput = buildAdoptFindingInput(
      { hunk: 1, risk: "medium", reason: "race", suggestion: "guard", newLine: 12 },
      1,
      "Codex (Synthesis)",
      "gpt-5",
      tEn,
      "__synthesis__",
    );
    assert.equal(synInput.sourceEngineId, "__synthesis__");

    const workspaceSrc = fs.readFileSync(path.join(UI_ROOT, "components/mr/MrWorkspace.tsx"), "utf8");
    assert.ok(workspaceSrc.includes("void refreshConfig();"), "MrWorkspace must refreshConfig on tab activation");

    const headerSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/MrHeaderBar.tsx"),
      "utf8",
    );
    assert.ok(headerSrc.includes('id="btn-mr-update-review"'));
    assert.ok(headerSrc.includes("incremental: true"));
    assert.ok(headerSrc.includes('id="btn-mr-full-rereview"'));

    const popoverSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/MrFunnelPopover.tsx"),
      "utf8",
    );
    assert.ok(popoverSrc.includes("mr-update-review-btn"));
    assert.ok(popoverSrc.includes("mr-drift-notice"));
    assert.ok(popoverSrc.includes("incremental: true"));
    assert.ok(popoverSrc.includes("mrRereviewAllBtn"));

    const diffCommentsSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/diff/use-diff-comments.ts"),
      "utf8",
    );
    assert.ok(diffCommentsSrc.includes("sourceEngineId: input.sourceEngineId"));

    const streamSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/useMrReviewStream.ts"),
      "utf8",
    );
    assert.ok(streamSrc.includes("incremental: opts.incremental"));
    assert.ok(streamSrc.includes("cancelMrReview(token, { reviewId: prevReviewId })"));
  });

  it("maintains 100% key and placeholder parity between zh-CN and en i18n dictionaries", () => {
    const zhKeys = Object.keys(I18N["zh-CN"]).sort();
    const enKeys = Object.keys(I18N.en).sort();
    assert.deepEqual(zhKeys, enKeys);

    const extractPlaceholders = (s: string) =>
      Array.from(s.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();

    for (const key of zhKeys) {
      const zhVal = I18N["zh-CN"][key];
      const enVal = I18N.en[key];
      assert.ok(zhVal.trim().length > 0, `empty zh-CN.${key}`);
      assert.ok(enVal.trim().length > 0, `empty en.${key}`);
      assert.deepEqual(
        extractPlaceholders(zhVal),
        extractPlaceholders(enVal),
        `placeholder mismatch for key ${key}`,
      );
    }
  });
});
