import { expect, test } from "bun:test";
import { createTranslator } from "../ui/src/i18n";
import { finishTokenSpeeds, nextTokenSpeeds, TokenSpeedPanel } from "../ui/src/components/mr/workspace/TokenSpeedPanel";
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

test("renders reliable output speed in both locales and marks missing speed", () => {
  for (const lang of ["en", "zh-CN"] as const) {
    const t = createTranslator(lang);
    const render = (samples: TokenSpeedEvent[]) => JSON.stringify(TokenSpeedPanel({ samples, t }));
    expect(render([call])).toContain(t("plannerEstimatedOutputSpeed", { count: 40 }));
    expect(render([{ ...call, done: true, outputSpeedEstimated: false }])).toContain(t("plannerOutputSpeed", { count: 40 }));
    expect(render([{ ...call, outputTokensPerSecond: null }])).toContain("— tok/s");
    expect(render([{ ...call, outputTokensPerSecond: Infinity }])).toContain("— tok/s");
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
