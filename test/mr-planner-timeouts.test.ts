import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultCliRunner } from "../src/lib/mr/engines/cli-runner.js";
import { createSdkFetch } from "../src/lib/mr/engines/api-fetch.js";
import { postJsonViaCurl } from "../src/lib/mr/engines/http.js";
import { invokeAgentReview } from "../src/lib/mr/engines/agent-review.js";
import type { InvokeReviewEngineOptions } from "../src/lib/mr/engines/types.js";

const tinyTimeout = { timeoutMs: 5, idleTimeoutMs: 5, totalTimeoutMs: 5 };
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("planner API transport waits past configured deadlines and still supports manual cancellation", async () => {
  const controller = new AbortController();
  const params = {
    protocol: "openai-compatible" as const,
    model: "test-model",
    wantsStream: false,
    effectiveProxy: { source: "direct" as const },
    baseEnv: {},
    attemptState: {},
    ...tinyTimeout,
    externalSignal: controller.signal,
  };
  const mockFetch = async (_url, init) => {
    await wait(40);
    init?.signal?.throwIfAborted();
    return new Response('{"ok":true}');
  };
  const timedFetch = createSdkFetch({ ...params, fetchOverride: mockFetch });
  await expect(timedFetch("https://example.test")).rejects.toThrow("timed out");
  const untimedFetch = createSdkFetch({ ...params, disableTimeouts: true, fetchOverride: mockFetch });
  expect(await (await untimedFetch("https://example.test")).json()).toEqual({ ok: true });
  const canceled = untimedFetch("https://example.test");
  controller.abort("manual cancellation");
  await expect(canceled).rejects.toThrow("manual cancellation");
});

test("planner CLI transport ignores deadlines and remains cancellable", async () => {
  const params = { ...tinyTimeout, disableTimeouts: true, cli: "test", command: process.execPath,
    args: ["-e", "setTimeout(() => console.log('finished'), 40)"], stdin: "", env: process.env, model: "test" };
  expect((await defaultCliRunner(params)).stdout.trim()).toBe("finished");
  const controller = new AbortController();
  const pending = defaultCliRunner({ ...params, args: ["-e", "setTimeout(() => {}, 30000)"], signal: controller.signal });
  await wait(30);
  controller.abort("manual cancellation");
  await expect(pending).rejects.toThrow("manual cancellation");
});

test("planner curl transport omits maximum runtime and preserves manual cancellation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-planner-curl-"));
  try {
    const curl = path.join(dir, "curl");
    fs.writeFileSync(curl, `#!${process.execPath}
if (process.argv.includes("--max-time")) process.exit(1);
setTimeout(() => process.stdout.write('{"ok":true}\\n200'), 80);
`, { mode: 0o700 });
    const params = { url: "https://example.test", headers: {}, env: { PATH: dir }, disableTimeouts: true, ...tinyTimeout };
    expect(await postJsonViaCurl(params)).toEqual({ status: 200, text: '{"ok":true}' });
    const controller = new AbortController();
    const pending = postJsonViaCurl({ ...params, signal: controller.signal });
    await wait(15);
    controller.abort("manual cancellation");
    await expect(pending).rejects.toThrow("manual cancellation");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("planner agent receives a cancellable signal without a deadline", async () => {
  const controller = new AbortController();
  const fields = { model: "test", baseUrl: "https://example.test", apiKey: "fake", timeoutMs: 5 };
  const opts = {
    disableTimeouts: true,
    ...tinyTimeout,
    signal: controller.signal,
    userPrompt: "test",
    systemPrompt: "test",
    jsonSchema: {},
    agentRunnerOverride: async request => {
      await wait(40);
      request.signal.throwIfAborted();
      return '{"ok":true}';
    },
  } as InvokeReviewEngineOptions;
  expect((await invokeAgentReview(opts, "claude", fields)).parsed).toEqual({ ok: true });
  const pending = invokeAgentReview(opts, "claude", fields);
  controller.abort(new Error("manual cancellation"));
  await expect(pending).rejects.toThrow("manual cancellation");
});
