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
