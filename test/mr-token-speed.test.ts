import { expect, test } from "bun:test";
import { createTokenSpeedMeter, type TokenSpeedSample } from "../src/lib/mr/token-speed.js";

test("meters spaced output, measured usage, retry and completion independently", async () => {
  const samples: TokenSpeedSample[] = [];
  const meter = createTokenSpeedMeter(sample => samples.push(sample));
  meter.reset();
  meter.text("a".repeat(40));
  expect(samples.at(-1)?.outputTokensPerSecond).toBeNull();
  await Bun.sleep(120);
  meter.text("b".repeat(40));
  expect(samples.at(-1)?.outputTokensPerSecond).toBeGreaterThan(0);
  expect(samples.at(-1)?.outputSpeedEstimated).toBe(true);
  meter.usage(30, 10);
  expect(samples.at(-1)?.outputSpeedEstimated).toBe(false);
  meter.reset();
  expect(samples.at(-1)?.outputTokensPerSecond).toBeNull();
  meter.finish();
  expect(samples.at(-1)?.done).toBe(true);
  expect(new Set(samples.map(sample => sample.callId)).size).toBe(1);
  createTokenSpeedMeter(sample => samples.push(sample)).finish();
  expect(new Set(samples.map(sample => sample.callId)).size).toBe(2);
});

test("reports reasoning before any text and retains actual usage without a throughput sample", () => {
  const samples: TokenSpeedSample[] = [];
  const meter = createTokenSpeedMeter(sample => samples.push(sample));
  meter.agentActivity("reasoning");
  meter.agentActivity("reasoning");
  expect(samples).toHaveLength(1);
  expect(samples[0]?.agentPhase).toBe("reasoning");
  expect(samples[0]?.outputTokensPerSecond).toBeNull();
  meter.usage(100, 80);
  meter.finish();
  expect(samples.at(-1)).toMatchObject({ outputTokens: 100, reasoningTokens: 80, done: true });
  meter.reset();
  expect(samples.at(-1)?.outputTokens).toBeUndefined();
  expect(samples.at(-1)?.agentPhase).toBeUndefined();
});
