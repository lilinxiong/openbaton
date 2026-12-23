import { expect, test } from "bun:test";
import { createTranslator } from "../ui/src/i18n";
import { finishTokenSpeeds, nextTokenSpeeds, renderToolActivity, TokenSpeedPanel } from "../ui/src/components/mr/workspace/TokenSpeedPanel";
import type { TokenSpeedEvent } from "../ui/src/types/mr-stream";

const call: TokenSpeedEvent = {
  type: "token_speed", stage: "review", engineId: "engine-a", callId: "a",
  outputTokensPerSecond: 40, outputSpeedEstimated: true, done: false,
};

test("reports independent concurrent invocations and keeps final measured speed", () => {
  const other = { ...call, callId: "b", engineId: "engine-b", outputTokensPerSecond: 55 };
  const concurrent = nextTokenSpeeds([call], other);
  expect(nextTokenSpeeds(concurrent, { ...call, outputTokensPerSecond: 60 }).map(s => s.callId)).toEqual(["a", "b"]);
  const finished = nextTokenSpeeds(concurrent, { ...call, done: true, outputSpeedEstimated: false });
  expect(finished.find(sample => sample.callId === "a")?.outputSpeedEstimated).toBe(false);
  expect(finished.find(sample => sample.callId === "b")).toEqual(other);
  expect(finishTokenSpeeds(finished)).toHaveLength(1);
  const retry = nextTokenSpeeds(finished, { ...call, callId: "retry", outputTokensPerSecond: null });
  expect(retry.find(sample => sample.callId === "a")).toBeUndefined();
  expect(retry.find(sample => sample.callId === "b")).toEqual(other);
});

test("renders reliable output speed in both locales and hides unavailable rates without losing traces", () => {
  for (const lang of ["en", "zh-CN"] as const) {
    const t = createTranslator(lang);
    const render = (samples: TokenSpeedEvent[]) => JSON.stringify(TokenSpeedPanel({ samples, t }));
    expect(render([call])).toContain(t("plannerEstimatedOutputSpeed", { count: 40 }));
    expect(render([{ ...call, done: true, outputSpeedEstimated: false }])).toContain(t("plannerOutputSpeed", { count: 40 }));
    for (const outputTokensPerSecond of [null, Infinity, 0, -1, 10_001]) {
      const missing = { ...call, outputTokensPerSecond };
      expect(TokenSpeedPanel({ samples: [missing], t })).toBeNull();
      const traced = render([{ ...missing, traceId: "test-trace" }]);
      expect(traced).toContain(t("mrTaskReview"));
      expect(traced).toContain("aria-haspopup");
      expect(traced).not.toMatch(/tok\/s|—| · /);
      const withTokens = render([{ ...missing, outputTokens: 12 }]);
      expect(withTokens).toContain(t("plannerOutputTokens", { count: 12 }));
      expect(withTokens).not.toContain(" · ");
    }
    expect(render([call, { ...call, callId: "parallel", outputTokensPerSecond: 55 }])).toContain("55");
  }
});

test("keeps independent L1 trace links through completion, retries and interrupted streams", () => {
  const t = createTranslator("zh-CN");
  const first = { ...call, stage: "prefilter" as const, traceId: crypto.randomUUID() };
  const second = { ...first, callId: "b", traceId: crypto.randomUUID() };
  const active = nextTokenSpeeds([first], second);
  const completed = nextTokenSpeeds(active, { ...first, traceId: undefined, done: true });
  const retry = nextTokenSpeeds(completed, { ...first, callId: "c", traceId: crypto.randomUUID() });
  expect(retry.map(sample => sample.traceId)).toEqual([first.traceId, second.traceId, retry[2].traceId]);
  const render = (samples: TokenSpeedEvent[]) => JSON.stringify(TokenSpeedPanel({ samples, t }));
  expect(render(retry)).toContain(t("mrTraceHistory", { count: 1 }));
  const stopped = finishTokenSpeeds(retry);
  expect(stopped.every(sample => sample.done)).toBe(true);
  expect(render(stopped).match(/"aria-haspopup":"dialog"/g)).toHaveLength(3);
  expect(render([call])).not.toContain("aria-haspopup");
});

test("only a lone unmetered request shares its trace with the active tool row", () => {
  const tools = { count: 30, elapsedMs: 26_000, active: ["a", "b", "c"].map(id => ({
    id, name: "search_code", startedAt: 1000,
  })) };
  const sample = { ...call, traceId: "trace-1", outputTokensPerSecond: null, tools };
  for (const lang of ["en", "zh-CN"] as const) {
    const t = createTranslator(lang);
    const render = (samples: TokenSpeedEvent[]) => JSON.stringify(TokenSpeedPanel({ samples, t }));
    const caption = t("mrTaskReview");
    expect(render([sample])).toContain(`"taskName":"${caption}"`);
    expect(render([sample])).toContain('"traceId":"trace-1"');
    const row = JSON.stringify(renderToolActivity({ tools, t, traceId: sample.traceId, taskName: caption }, 2000));
    expect(row).toContain(t("mrToolActivityTotal", { count: 30, seconds: "29.0" }));
    expect(row).toContain("search_code ×3");
    expect(row).toContain(`${caption} · ${t("mrToolActivityConcurrent", { name: "search_code", count: 3, seconds: "1.0" })}`);
    expect(row).toContain('"aria-haspopup":"dialog"');
    for (const override of [
      { outputTokensPerSecond: 20 }, { outputTokens: 0 }, { reasoningTokens: 4 },
      { agentPhase: "reasoning" as const }, { tools: { ...tools, active: [] } },
    ]) {
      expect(render([{ ...sample, ...override }])).toContain(caption);
    }
    expect(render([sample, { ...sample, callId: "b", traceId: "trace-2" }]).match(/"aria-haspopup":"dialog"/g)).toHaveLength(2);
  }
});

test("prefers AI titles to distinct batch names in active and historical requests", () => {
  for (const lang of ["en", "zh-CN"] as const) {
    const t = createTranslator(lang);
    const render = (samples: TokenSpeedEvent[]) => JSON.stringify(TokenSpeedPanel({ samples, t }));
    for (const stage of ["prefilter", "review", "synthesis", "reconcile"] as const) {
      const a = { ...call, stage, traceId: "first", reviewScope: { path: "src/android/video/Player.kt", count: 6 } };
      const b = { ...call, stage, callId: "b", traceId: "second", reviewScope: { path: "src/ios/video/Player.kt" } };
      const batch = t("mrTaskFiles", { name: "Player.kt", count: 6 });
      expect(render([a])).toContain(batch);
      const concurrent = render([a, b]);
      expect(concurrent).toContain("android/video/" + batch);
      expect(concurrent).toContain("ios/video/Player.kt · ");
      expect(concurrent).not.toMatch(/src\/|请求 \d|Call \d/);
      const titled = nextTokenSpeeds([a, b], { ...a, taskTitle: "检查播放器生命周期", done: true });
      const history = render(titled);
      expect(history).toContain("检查播放器生命周期 · " + t("plannerEstimatedOutputSpeed", { count: 40 }));
      expect(history).not.toContain("android/video/");
      expect(history).toContain(t("mrTraceHistory", { count: 1 }));
      expect(history.match(/"aria-haspopup":"dialog"/g)).toHaveLength(2);
    }
  }
});

test("the meter immediately updates a running tool title and clears it on retry", async () => {
  const { createTokenSpeedMeter } = await import("../src/lib/mr/token-speed.js");
  const t = createTranslator("zh-CN");
  let samples: TokenSpeedEvent[] = [];
  const meter = createTokenSpeedMeter(sample => {
    samples = nextTokenSpeeds(samples, { type: "token_speed", stage: "review", engineId: call.engineId, ...sample });
  }, { path: "src/Player.kt" });
  const render = () => JSON.stringify(TokenSpeedPanel({ samples, t }));
  meter.bindTrace("first");
  meter.toolActivity({ count: 1, elapsedMs: 0, active: [{ id: "a", name: "search_code", startedAt: 1000 }] });
  expect(render()).toContain('"taskName":"Player.kt"');
  meter.setTaskTitle("检查音频路由");
  expect(render()).toContain('"taskName":"检查音频路由"');
  meter.reset();
  expect(render()).not.toContain("检查音频路由");
  expect(render()).toContain("Player.kt");
  meter.setTaskTitle("核对静音恢复");
  meter.finish();
  expect(render()).toContain("核对静音恢复");
  expect(samples).toHaveLength(1);
  expect(samples[0]).toMatchObject({ done: true, traceId: "first", reviewScope: { path: "src/Player.kt" } });
});
