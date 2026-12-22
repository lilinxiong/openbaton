import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type { Config } from "../src/lib/config.js";
import { createSdkFetch, type AttemptFailureState } from "../src/lib/mr/engines/api-fetch.js";
import {
  clearOpenAiTemperatureCompatCache,
  invokeApiKeyEngine,
} from "../src/lib/mr/engines/api-sdk.js";
import {
  extractApiResponseText,
  extractGeminiApiCliOutput,
  stripLeadingSseComments,
  unwrapStreamingEventText,
} from "../src/lib/mr/engines/extractors.js";
import { httpJsonRequest } from "../src/lib/mr/engines/http.js";
import type { MrReviewEngineConfig } from "../src/lib/mr/types.js";

function makeTestConfig(): Config {
  return {
    version: 2,
    host: "agy",
    models: [],
    modes: {},
    mr: {
      timeout_sec: 30,
    },
  } as unknown as Config;
}

function makeMimoEngine(): MrReviewEngineConfig {
  return {
    id: "mimo",
    kind: "api",
    preset: "mimo",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    model: "mimo-v2-flash",
    enabled: true,
  };
}

describe("MR engine SSE keep-alive comment handling and transient retries", () => {
  it("stripLeadingSseComments removes only leading SSE comment lines", () => {
    assert.equal(
      stripLeadingSseComments(': PROCESSING\n\ndata: {"choices":[]}\n\n'),
      'data: {"choices":[]}\n\n',
    );
    assert.equal(
      stripLeadingSseComments(': PROCESSING\r\n\r\n: keepalive\r\n{"ok":true}'),
      '{"ok":true}',
    );
    assert.equal(stripLeadingSseComments(": PROCESSING\n\n   \n"), "");

    const jsonWithColon = '{"msg":": PROCESSING inside body"}';
    assert.equal(stripLeadingSseComments(jsonWithColon), jsonWithColon);

    const midStreamSse = 'data: {"a":1}\n\n: keepalive\n\ndata: [DONE]\n\n';
    assert.equal(stripLeadingSseComments(midStreamSse), midStreamSse);
  });

  it("extractApiResponseText strips leading SSE comments and surfaces error payloads", () => {
    const text = extractApiResponseText(
      "openai-compatible",
      ': PROCESSING\n\n{"choices":[{"message":{"content":"review ok"}}]}',
    );
    assert.equal(text, "review ok");

    assert.throws(
      () =>
        extractApiResponseText(
          "openai-compatible",
          ': PROCESSING\n\n{"error":{"message":"upstream overloaded","code":503}}',
        ),
      /API returned error payload: upstream overloaded/,
    );
  });

  it("createSdkFetch sniffs SSE after : PROCESSING when wantsStream is true", async () => {
    const attemptState: AttemptFailureState = {};
    const sdkFetch = createSdkFetch({
      protocol: "openai-compatible",
      model: "mimo-v2-flash",
      wantsStream: true,
      effectiveProxy: { source: "direct" },
      baseEnv: {},
      timeoutMs: 5000,
      attemptState,
      fetchOverride: async () =>
        new Response(': PROCESSING\n\ndata: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
        }),
    });

    const res = await sdkFetch("https://api.xiaomimimo.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "mimo-v2-flash", messages: [] }),
    });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const body = await res.text();
    assert.equal(
      body,
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
    );
  });

  it("reports only model SSE activity, including split records", async () => {
    let activity = 0;
    const chunks = [
      ": keepalive\n\n",
      'data: {"type":"ping"}\n\n',
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"think',
      '"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetcher = createSdkFetch({
      protocol: "openai-compatible",
      model: "model",
      wantsStream: true,
      effectiveProxy: { source: "direct" },
      baseEnv: {},
      timeoutMs: 5000,
      attemptState: {},
      onActivity: () => activity++,
      fetchOverride: async () => new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }),
    });
    const response = await fetcher("https://example.test");
    await response.text();
    assert.equal(activity, 1);
  });

  it("createSdkFetch parses JSON after : PROCESSING for both stream and non-stream modes", async () => {
    const streamFetch = createSdkFetch({
      protocol: "openai-compatible",
      model: "mimo-v2-flash",
      wantsStream: true,
      effectiveProxy: { source: "direct" },
      baseEnv: {},
      timeoutMs: 5000,
      attemptState: {},
      fetchOverride: async () =>
        new Response(': PROCESSING\n\n{"choices":[{"message":{"content":"ok-stream"}}]}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    const streamRes = await streamFetch("https://api.xiaomimimo.com/v1/chat/completions", {
      method: "POST",
    });
    assert.equal(streamRes.headers.get("content-type"), "text/event-stream");
    const synthBody = await streamRes.text();
    assert.ok(synthBody.includes("ok-stream"));

    const jsonFetch = createSdkFetch({
      protocol: "openai-compatible",
      model: "mimo-v2-flash",
      wantsStream: false,
      effectiveProxy: { source: "direct" },
      baseEnv: {},
      timeoutMs: 5000,
      attemptState: {},
      fetchOverride: async () =>
        new Response(': PROCESSING\n\n{"choices":[{"message":{"content":"ok-json"}}]}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    const jsonRes = await jsonFetch("https://api.xiaomimimo.com/v1/chat/completions", {
      method: "POST",
    });
    const jsonBody = await jsonRes.text();
    assert.equal(jsonBody, '{"choices":[{"message":{"content":"ok-json"}}]}');
  });

  it("createSdkFetch throws a clear error when body is empty after : PROCESSING", async () => {
    const sdkFetch = createSdkFetch({
      protocol: "openai-compatible",
      model: "mimo-v2-flash",
      wantsStream: true,
      effectiveProxy: { source: "direct" },
      baseEnv: {},
      timeoutMs: 5000,
      attemptState: {},
      fetchOverride: async () =>
        new Response(": PROCESSING\n\n: PROCESSING\n", {
          status: 200,
        }),
    });

    await assert.rejects(
      () => sdkFetch("https://api.xiaomimimo.com/v1/chat/completions", { method: "POST" }),
      /returned empty response body after keep-alive comments/,
    );
  });

  it("httpJsonRequest forwards chunks when response starts with SSE comments without event-stream header", async () => {
    const chunks: string[] = [];
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": PROCESSING\n\n"));
        controller.enqueue(encoder.encode('data: {"ok":true}\n\n'));
        controller.close();
      },
    });

    const result = await httpJsonRequest({
      url: "https://api.xiaomimimo.com/v1/chat/completions",
      headers: { "Content-Type": "application/json" },
      effectiveProxy: { source: "direct" },
      baseEnv: {},
      timeoutMs: 5000,
      onRawChunk: (chunk) => chunks.push(chunk),
      fetchOverride: async () => new Response(stream, { status: 200 }),
    });

    assert.equal(result.status, 200);
    assert.deepEqual(chunks, [": PROCESSING\n\n", 'data: {"ok":true}\n\n']);
  });

  it("invokeApiKeyEngine retries transient failures up to 2 times and succeeds", async () => {
    clearOpenAiTemperatureCompatCache();
    let calls = 0;

    const result = await invokeApiKeyEngine({
      engine: makeMimoEngine(),
      config: makeTestConfig(),
      secrets: { engineApiKeys: { mimo: "test-key" }, hostCookies: {}, hostTokens: {} },
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      fetchOverride: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
        if (calls === 2) {
          return new Response(": PROCESSING\n\n", { status: 200 });
        }
        return new Response(
          ': PROCESSING\n\n{"id":"c1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"{\\"ok\\":true}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}',
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    assert.equal(calls, 3);
    assert.deepEqual(result.parsed, { ok: true });
  });


  it("reports streaming usage and separates API attempts", async () => {
    const attempts: number[] = [];
    const usage: [number, number | undefined][] = [];
    const chunks: string[] = [];
    let calls = 0;
    const response = await invokeApiKeyEngine({
      engine: makeMimoEngine(), config: makeTestConfig(),
      secrets: { engineApiKeys: { mimo: "test-key" }, hostCookies: {}, hostTokens: {} },
      systemPrompt: "sys", userPrompt: "usr",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      onAttemptStart: () => attempts.push(calls),
      onTextChunk: chunk => chunks.push(chunk),
      onOutputUsage: (output, reasoning) => usage.push([output, reasoning]),
      fetchOverride: async () => {
        calls++;
        if (calls === 1) return new Response("Unavailable", { status: 503 });
        const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        return new Response([
          event({ choices: [{ index: 0, delta: { content: '{"ok":' } }] }),
          event({ choices: [{ index: 0, delta: { content: 'true}' }, finish_reason: "stop" }] }),
          event({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 15, total_tokens: 17, completion_tokens_details: { reasoning_tokens: 5 } } }),
          "data: [DONE]\n\n",
        ].join(""), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    assert.deepEqual(response.parsed, { ok: true });
    assert.deepEqual(attempts, [0, 1]);
    assert.deepEqual(chunks, ['{"ok":', 'true}']);
    assert.deepEqual(usage, [[15, 5]]);
  });

  it("invokeApiKeyEngine preserves HTTP 400 temperature retry", async () => {
    clearOpenAiTemperatureCompatCache();
    const seenTemperatures: Array<unknown> = [];

    const result = await invokeApiKeyEngine({
      engine: makeMimoEngine(),
      config: makeTestConfig(),
      secrets: { engineApiKeys: { mimo: "test-key" }, hostCookies: {}, hostTokens: {} },
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      fetchOverride: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenTemperatures.push(body.temperature);
        if (seenTemperatures.length === 1) {
          return new Response('{"error":{"message":"Only 1 is allowed for temperature"}}', {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          '{"id":"c2","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"{\\"ok\\":true}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}',
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    assert.deepEqual(seenTemperatures, [0.1, 1]);
    assert.deepEqual(result.parsed, { ok: true });
  });

  it("invokeApiKeyEngine aborts immediately during transient retry backoff", async () => {
    clearOpenAiTemperatureCompatCache();
    const ac = new AbortController();
    let calls = 0;

    setTimeout(() => ac.abort(new Error("user cancelled")), 50);

    await assert.rejects(
      () =>
        invokeApiKeyEngine({
          engine: makeMimoEngine(),
          config: makeTestConfig(),
          secrets: { engineApiKeys: { mimo: "test-key" }, hostCookies: {}, hostTokens: {} },
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
          signal: ac.signal,
          fetchOverride: async () => {
            calls += 1;
            return new Response("Rate limit", { status: 429 });
          },
        }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    assert.equal(calls, 1);
  });

  it("unwrapStreamingEventText and extractGeminiApiCliOutput unwrap data envelopes and ignore thought deltas", () => {
    assert.deepEqual(
      unwrapStreamingEventText({
        data: { type: "step.delta", delta: { type: "text", text: "hello " } },
      }),
      { delta: "hello " },
    );
    assert.deepEqual(
      unwrapStreamingEventText({
        data: { type: "step.delta", delta: { type: "thought", thought: "secret reasoning" } },
      }),
      {},
    );
    assert.deepEqual(
      unwrapStreamingEventText({
        data: { type: "step.delta", delta: { type: "thought", text: "should ignore" } },
      }),
      {},
    );
    assert.deepEqual(
      unwrapStreamingEventText({
        data: { type: "content.delta", delta: { type: "text", text: "world" } },
      }),
      { delta: "world" },
    );
    assert.deepEqual(
      unwrapStreamingEventText({
        data: { type: "content.delta", text: "!" },
      }),
      { delta: "!" },
    );
    assert.deepEqual(
      unwrapStreamingEventText({
        data: {
          type: "interaction.complete",
          interaction: {
            id: "v1_1",
            status: "completed",
            outputs: [{ type: "text", text: "final output" }],
          },
        },
      }),
      { full: "final output" },
    );
    // Direct unwrapped shapes preserved
    assert.deepEqual(
      unwrapStreamingEventText({ type: "content_block_delta", delta: { text: "anth" } }),
      { delta: "anth" },
    );
    assert.deepEqual(
      unwrapStreamingEventText({ type: "finding", path: "a.ts" }),
      { directLine: true },
    );

    const ndjson = [
      JSON.stringify({ data: { type: "interaction.start", interaction: { id: "v1_1", status: "in_progress" } } }),
      JSON.stringify({ data: { type: "step.delta", delta: { type: "thought", thought: "thinking" } } }),
      JSON.stringify({ data: { type: "step.delta", delta: { type: "text", text: '{"items":[' } } }),
      JSON.stringify({ data: { type: "content.delta", delta: { type: "text", text: '{"hunk":1}' } } }),
      JSON.stringify({ data: { type: "step.delta", delta: { type: "text", text: "]}" } } }),
      JSON.stringify({
        data: {
          type: "interaction.complete",
          interaction: {
            id: "v1_1",
            status: "completed",
            steps: [{ type: "model_output", content: [{ type: "text", text: '{"items":[{"hunk":1}]}' }] }],
          },
        },
      }),
    ].join("\n");
    assert.equal(extractGeminiApiCliOutput(ndjson), '{"items":[{"hunk":1}]}');

    const completedOnlyNdjson = [
      JSON.stringify({ data: { type: "interaction.start", interaction: { id: "v1_2", status: "in_progress" } } }),
      JSON.stringify({
        data: {
          type: "interaction.complete",
          interaction: {
            id: "v1_2",
            status: "completed",
            outputs: [{ type: "text", text: '{"items":[]}' }],
          },
        },
      }),
    ].join("\n");
    assert.equal(extractGeminiApiCliOutput(completedOnlyNdjson), '{"items":[]}');

    const failedNdjson = [
      JSON.stringify({ data: { type: "step.delta", delta: { type: "text", text: "partial" } } }),
      JSON.stringify({
        data: {
          type: "interaction.complete",
          interaction: { id: "v1_3", status: "failed", error: { message: "quota exceeded" } },
        },
      }),
    ].join("\n");
    assert.throws(() => extractGeminiApiCliOutput(failedNdjson), /failed: quota exceeded/);
  });
});
