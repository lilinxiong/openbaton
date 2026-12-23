import assert from "node:assert/strict";
import { test } from "bun:test";
import { buildConnectionTestPayload, buildSavePayload, draftFromStatus } from "../ui/src/components/providers/draftHelpers";
import { buildMrSettingsPayload, plannerDraft, isMrSettingsDirty } from "../ui/src/components/mr/settings/types";
import { DEFAULT_MR_SHORTCUTS } from "../ui/src/components/mr/shortcuts";
import { resolveFunnelTabs } from "../ui/src/components/mr/workspace/MrFunnelPopover";
import { nextReviewPlan, ReviewPlanPanel } from "../ui/src/components/mr/workspace/ReviewPlanPanel";
import { computeMrReviewDrift } from "../ui/src/components/mr/workspace/helpers";
import type { ApiProviderStatus, MrConfigResponse, MrReviewConfigSnapshot } from "../ui/src/types";
import { createTranslator } from "../ui/src/i18n";

const provider: ApiProviderStatus = {
  id: "test", name: "test", protocol: "anthropic", anthropic_auth: "bearer",
  preset: "custom", base_url: "https://example.invalid", allowed_hosts: [],
  models: [], triage_models: [], review_models: [], execution_models: [],
  implementation_models: [], investigation_models: [], hasApiKey: false, apiKeyHint: "",
};

test("agent probe uses the selected model and ordinary connection checks remain separate", () => {
  const saved = { ...provider, agent_runtime: "codex" as const, triage_models: ["default"] };
  const ordinary = buildConnectionTestPayload(saved);
  assert.equal(ordinary.model, "default");
  assert.equal(ordinary.test_agent, undefined);
  const agent = buildConnectionTestPayload(saved, "custom-model");
  assert.equal(agent.test_agent, true);
  assert.equal(agent.agent_model, "custom-model");
  assert.equal(agent.agent_runtime, "codex");
  assert.equal(agent.model, undefined);
});

test("provider runtime is independent of protocol and can be cleared explicitly", () => {
  for (const agent_runtime of ["codex", "claude", "google"] as const) {
    const draft = draftFromStatus({ ...provider, agent_runtime });
    assert.equal(buildSavePayload(draft).agent_runtime, agent_runtime);
    const cleared = buildSavePayload({ ...draft, agent_runtime: undefined });
    assert.equal(cleared.agent_runtime, "");
    assert.equal(cleared.anthropic_auth, "bearer");
  }
});

test("L1-B round trips independently of disabled L1-A and participates in autosave", () => {
  const params: Parameters<typeof buildMrSettingsPayload>[0] = {
    enabled: true, autoReview: false, mode: "cross_review", diffFontSize: 14,
    synthesizerEnabled: false, synthesizerEngineId: "codex", synthesizableEngines: [],
    shortcuts: DEFAULT_MR_SHORTCUTS, engines: [], providers: [], workspaceDirs: [],
    funnelL0Enabled: true, funnelL1Enabled: false, funnelL1ProviderId: "cli",
    funnelL1Model: "triage", funnelCustomPrompt: "exclude", funnelCategories: [],
    planner: { enabled: true, providerId: "test", model: " plan ", prompt: " group " },
    customPrompt: "", configData: null,
  };
  const config = buildMrSettingsPayload(params);
  assert.equal(config.funnel?.l1_enabled, false);
  assert.equal(config.funnel?.custom_prompt, "exclude");
  assert.deepEqual(plannerDraft(config.funnel), {
    enabled: true, providerId: "test", model: "plan", prompt: "group",
  });
  const saved = {
    ...params, configData: { config, engines: [] } as unknown as MrConfigResponse,
    customPromptDraft: "", customPromptEditing: false,
  };
  assert.equal(isMrSettingsDirty(saved), false);
  assert.equal(isMrSettingsDirty({ ...saved, planner: plannerDraft() }), true);
  assert.equal(buildMrSettingsPayload({ ...saved, planner: plannerDraft() }).funnel?.planner_model, undefined);
  const defaultPlannerPrompt = "Built-in planning instructions";
  const defaults = { ...saved, configData: { ...saved.configData, defaultPlannerPrompt } };
  assert.equal(plannerDraft(config.funnel, defaultPlannerPrompt).prompt, "group");
  const reset = { ...plannerDraft(config.funnel), prompt: defaultPlannerPrompt };
  const resetConfig = buildMrSettingsPayload({ ...defaults, planner: reset });
  assert.equal(resetConfig.funnel?.planner_custom_prompt, undefined);
  assert.equal(isMrSettingsDirty({ ...defaults, planner: reset }), true);
  const resetSaved = { ...defaults, configData: { ...defaults.configData, config: resetConfig } };
  assert.equal(plannerDraft(resetConfig.funnel, defaultPlannerPrompt).prompt, defaultPlannerPrompt);
  assert.equal(isMrSettingsDirty({ ...resetSaved, planner: reset }), false);
  assert.equal(isMrSettingsDirty({ ...resetSaved, planner: { ...reset, prompt: " " } }), false);
  assert.equal(buildMrSettingsPayload({ ...resetSaved, planner: { ...reset, prompt: " " } }).funnel?.planner_custom_prompt, undefined);
  const edited = { ...reset, prompt: `${defaultPlannerPrompt}\nExtra instruction` };
  assert.equal(isMrSettingsDirty({ ...resetSaved, planner: edited }), true);
  assert.equal(buildMrSettingsPayload({ ...resetSaved, planner: edited }).funnel?.planner_custom_prompt, edited.prompt);

});

test("planner drift triggers review even if triage is off", () => {
  const snapshot = { l0Categories: [], l1Enabled: false, engines: [{ id: "test", model: "m" }] } as unknown as MrReviewConfigSnapshot;
  const drift = computeMrReviewDrift(snapshot, { ...snapshot, plannerConfigHash: "changed" });
  assert.ok(drift?.willRerunL1 && drift.willRerunL2);
  const enabled = { ...snapshot, l1Enabled: true };
  assert.ok(computeMrReviewDrift(enabled, { ...enabled, l1AgentRuntime: "google" })?.willRerunL1);
});

test("review plan renders primary and context files, dependencies, progress and synthesis", () => {
  const task = {
    id: "t2", title: "API", priority: 10, primaryPaths: ["a.ts", "b.ts"],
    contextPaths: ["contract.ts"], dependsOn: ["t1"], reason: "shared API", estimatedTokens: 50,
  };
  const plan = nextReviewPlan(null, { type: "planner_done", plan: { inputHash: "abc", tasks: [task] } });
  const running = nextReviewPlan(plan, { type: "engine_progress", engineId: "one", taskId: "t2" });
  const state = nextReviewPlan(running, { type: "synthesis_task", taskId: "t2", paths: [],
    contextPaths: [], dependsOn: [] });
  for (const lang of ["en", "zh-CN"] as const) {
    const panel = ReviewPlanPanel({ state, t: createTranslator(lang), covered: path => path === "a.ts",
      onSelect: () => {} });
    const text = JSON.stringify(panel);
    for (const item of ["shared API", "contract.ts", "t1", "a.ts", "b.ts",
      lang === "en" ? "Synthesizing" : "正在汇总", lang === "en" ? "Reviewing" : "正在审阅"]) {
      assert.ok(text.includes(item), item);
    }
  }
  assert.equal(nextReviewPlan(state, { type: "planner_error", error: "failed" })?.type, "planner_error");
});

test("planner records activity and keeps a retryable failure through stream termination", () => {
  const start = nextReviewPlan(null, { type: "planner_start", totalFiles: 3, providerId: "provider", model: "model" });
  assert.equal(start?.type, "planner_start");
  const activity = nextReviewPlan(start, { type: "planner_activity" });
  assert.ok(activity?.type === "planner_start" && activity.lastActivityAt! >= activity.startedAt);
  const generating = nextReviewPlan(activity, { type: "planner_activity", phase: "generating", outputChars: 37, lastResponseAt: 100 });
  assert.ok(generating?.type === "planner_start" && generating.outputChars === 37 && generating.lastActivityAt === 100);
  const validating = nextReviewPlan(generating, { type: "planner_activity", phase: "validating", outputChars: 37 });
  assert.ok(validating?.type === "planner_start" && validating.phase === "validating" && validating.lastActivityAt === 100);
  const retry = nextReviewPlan(validating, { type: "planner_start", totalFiles: 3, providerId: "provider", model: "model" });
  assert.ok(retry?.type === "planner_start" && retry.outputChars === undefined && retry.lastActivityAt === undefined);
  const failed = nextReviewPlan(activity, { type: "planner_error", error: "timeout" });
  const state = nextReviewPlan(failed, { type: "error", error: "timeout" });
  assert.equal(state, failed);
  for (const lang of ["en", "zh-CN"] as const) {
    const t = createTranslator(lang);
    const panel = ReviewPlanPanel({ state, t, covered: () => false, onSelect: () => {}, onRetry: () => {} });
    const text = JSON.stringify(panel);
    assert.ok(text.includes("timeout"));
    assert.ok(text.includes(t("plannerRetry")));
  }
});

test("funnel follows the current stage until an available tab is selected manually", () => {
  const base = {
    manualTab: null,
    showPlannerStage: true,
    showSynthesisStage: true,
    planner: null,
    synthStatus: "waiting" as const,
    prefilterRunning: true,
  };
  assert.equal(resolveFunnelTabs(base).activeTab, "prefilter");
  const planning = {
    ...base,
    planner: nextReviewPlan(null, { type: "planner_start", totalFiles: 3, providerId: "provider", model: "model" }),
    prefilterRunning: false,
  };
  assert.equal(resolveFunnelTabs(planning).activeTab, "planner");
  const failed = { ...planning, planner: nextReviewPlan(planning.planner, { type: "planner_error", error: "timeout" }) };
  assert.equal(resolveFunnelTabs(failed).activeTab, "planner");
  const deep = { ...base, prefilterRunning: false };
  assert.equal(resolveFunnelTabs(deep).activeTab, "deep");
  const synthesis = { ...deep, synthStatus: "running" as const };
  assert.equal(resolveFunnelTabs(synthesis).activeTab, "synthesis");
  assert.deepEqual(resolveFunnelTabs({ ...synthesis, manualTab: "all" }), { liveTab: "synthesis", activeTab: "all" });
  assert.equal(resolveFunnelTabs({ ...deep, manualTab: "planner", showPlannerStage: false }).activeTab, "deep");
  assert.equal(resolveFunnelTabs({ ...deep, manualTab: "synthesis", showSynthesisStage: false }).activeTab, "deep");
});


test("planner renders estimated and measured throughput and clears it when an attempt restarts", () => {
  const start = nextReviewPlan(null, { type: "planner_start", totalFiles: 3, providerId: "provider", model: "model" });
  const estimated = nextReviewPlan(start, { type: "planner_activity", phase: "generating", outputTokensPerSecond: 45, outputSpeedEstimated: true });
  const measured = nextReviewPlan(estimated, { type: "planner_activity", phase: "validating", outputTokensPerSecond: 47, outputSpeedEstimated: false });
  const reset = nextReviewPlan(measured, { type: "planner_activity", phase: "waiting", outputTokensPerSecond: null });
  for (const lang of ["en", "zh-CN"] as const) {
    const t = createTranslator(lang);
    const render = (state: typeof start) => JSON.stringify(ReviewPlanPanel({ state, t, covered: () => false, onSelect: () => {} }));
    assert.ok(render(estimated).includes(t("plannerEstimatedOutputSpeed", { count: 45 })));
    assert.ok(render(measured).includes(t("plannerOutputSpeed", { count: 47 })));
    assert.ok(render(reset).includes("— tok/s"));
  }
});

test("planner shows reasoning instead of zero characters and retains usage and trace links", () => {
  const t = createTranslator("en");
  const start = nextReviewPlan(null, { type: "planner_start", traceId: "trace", totalFiles: 282, providerId: "provider", model: "model" });
  const reasoning = nextReviewPlan(start, { type: "planner_activity", phase: "reasoning", outputChars: 0 });
  const render = (state: typeof start) => JSON.stringify(ReviewPlanPanel({ state, t, covered: () => false, onSelect: () => {} }));
  assert.ok(render(reasoning).includes(t("plannerReasoning")));
  assert.ok(!render(reasoning).includes(t("plannerOutputChars", { count: 0 })));
  assert.equal(reasoning?.traceId, "trace");
  const validating = nextReviewPlan(reasoning, { type: "planner_activity", phase: "validating", outputTokens: 120, reasoningTokens: 80 });
  const failed = nextReviewPlan(validating, { type: "planner_error", error: "Invalid review task" });
  const done = nextReviewPlan(validating, { type: "planner_done", plan: { inputHash: "hash", tasks: [] } });
  for (const state of [failed, done]) {
    assert.equal(state?.traceId, "trace");
    assert.equal(state?.outputTokens, 120);
    assert.equal(state?.reasoningTokens, 80);
    assert.ok(render(state).includes('"traceId":"trace"'));
  }
});
