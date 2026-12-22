import assert from "node:assert/strict";
import { it } from "bun:test";
import { streamReviewMrFile } from "../src/lib/mr/reviewer.js";
import { setEngineApiKey } from "../src/lib/mr/secrets.js";
import {
  collectStream,
  makeTempDir,
  makeTwoEngineConfig,
  mrIncrementalFiles,
  mrIncrementalUrl,
  registerMrReviewerTestCleanup,
} from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

it("streams independent token speed samples for single-file review and synthesis", async () => {
  const home = makeTempDir();
  setEngineApiKey("provider:ds", "test-key", home);
  setEngineApiKey("provider:kimi", "test-key", home);
  const { events } = await collectStream(streamReviewMrFile({
    canonicalUrl: mrIncrementalUrl,
    baseSha: "aaa1",
    headSha: "bbb2",
    file: mrIncrementalFiles[0],
    fingerprint: "speed",
    config: makeTwoEngineConfig({ kimiEnabled: true, synthesizerEnabled: true }),
    secrets: home,
    fetchOverride: async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        items: [{ hunk: 1, risk: "low", reason: "test finding", suggestion: "test fix" }],
      }) } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
    env: { HOME: home },
  }));
  const speed = events.filter((event) => event.type === "token_speed");
  const done = speed.filter((event) => event.done);
  assert.equal(done.filter((event) => event.stage === "review").length, 2);
  assert.equal(done.filter((event) => event.stage === "synthesis").length, 1);
  assert.equal(new Set(done.map((event) => event.callId)).size, 3);
  assert.ok(events.findIndex((event) => event.type === "token_speed" && event.stage === "synthesis")
    < events.findIndex((event) => event.type === "synthesis_done"));
});

it("reports positive rates from chunked SSE before both review and synthesis finish", async () => {
  const home = makeTempDir();
  setEngineApiKey("provider:ds", "test-key", home);
  setEngineApiKey("provider:kimi", "test-key", home);
  const content = JSON.stringify({
    items: [{ hunk: 1, risk: "low", reason: "test finding", suggestion: "test fix" }],
  });
  const { events } = await collectStream(streamReviewMrFile({
    canonicalUrl: mrIncrementalUrl,
    baseSha: "aaa1",
    headSha: "bbb2",
    file: mrIncrementalFiles[0],
    fingerprint: "streaming-speed",
    config: makeTwoEngineConfig({ kimiEnabled: true, synthesizerEnabled: true }),
    secrets: home,
    fetchOverride: async () => {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const write = (value: unknown) => controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(value)}\n\n`),
          );
          const midpoint = Math.floor(content.length / 2);
          write({ choices: [{ index: 0, delta: { content: content.slice(0, midpoint) } }] });
          await Bun.sleep(200);
          write({ choices: [{ index: 0, delta: { content: content.slice(midpoint) } }] });
          await Bun.sleep(50);
          write({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    },
    env: { HOME: home },
  }));

  const speed = events.filter((event) => event.type === "token_speed");
  const done = speed.filter((event) => event.done);
  assert.equal(done.length, 3);
  for (const completion of done) {
    const positiveIndex = events.findIndex((event) =>
      event.type === "token_speed" && event.callId === completion.callId &&
      !event.done && (event.outputTokensPerSecond ?? 0) > 0
    );
    assert.ok(positiveIndex >= 0, `Expected live positive speed for ${completion.stage} ${completion.engineId}`);
    assert.ok(positiveIndex < events.indexOf(completion));
  }
  assert.ok(events.some((event) => event.type === "synthesis_done"));
});
