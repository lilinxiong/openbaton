import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { traceDir } from "../src/lib/trace/index.js";
import { invokeReviewEngine, resolveAvailableEngines } from "../src/lib/mr/engines.js";
import { invokeApiKeyEngine } from "../src/lib/mr/engines/api-sdk.js";
import type { InvokeReviewEngineOptions } from "../src/lib/mr/engines/types.js";
import { makeTwoEngineConfig, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";
import { fixtureAdapterEnv } from "./home.js";

async function outgoingBody({
  baseUrl = "https://api.deepseek.com/v1",
  preset = "deepseek",
  protocol = "openai-compatible",
  stream = false,
  ...options
}: Pick<InvokeReviewEngineOptions, "fastInitialPass" | "fastEvidencePass" | "plainModelOnly" | "reviewStage"> & {
  baseUrl?: string;
  preset?: "deepseek" | "custom";
  protocol?: "openai-compatible" | "anthropic";
  stream?: boolean;
}) {
  const home = mkdtempSync(join(tmpdir(), "mr-risk-fast-"));
  try {
    const config = makeTwoEngineConfig({ dsModel: "opaque-model" });
    Object.assign(config.providers!.ds, { base_url: baseUrl, preset, protocol });
    const secrets = { engineApiKeys: { "provider:ds": "fake-key" }, hostCookies: {}, hostTokens: {} };
    const engine = resolveAvailableEngines(config, secrets).find(e => e.id === "provider:ds")!;
    let body: Record<string, unknown>;
    await invokeApiKeyEngine({
      ...options, config, engine, secrets, canonicalUrl,
      env: fixtureAdapterEnv({ HOME: home }),
      systemPrompt: "review", userPrompt: "test", jsonSchema: {},
      onTextChunk: stream ? () => {} : undefined,
      fetchOverride: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json(protocol === "anthropic"
          ? { content: [{ type: "text", text: "{}" }] }
          : { choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] });
      },
    });
    return body!;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const initial = { fastInitialPass: true, plainModelOnly: true, reviewStage: "prefilter" } as const;

test("only the explicit tool-free evidence check gets fast review settings", async () => {
  const check = { fastEvidencePass: true, plainModelOnly: true, reviewStage: "review" } as const;
  expect((await outgoingBody(check)).thinking).toEqual({ type: "disabled" });
  for (const override of [{ plainModelOnly: false }, { reviewStage: "synthesis" }, { preset: "custom" }] as const) {
    expect(await outgoingBody({ ...check, ...override })).not.toHaveProperty("thinking");
  }
});

test("official DeepSeek risk initial pass disables thinking for any model", async () => {
  for (const stream of [false, true]) {
    const body = await outgoingBody({ ...initial, stream });
    expect(body.model).toBe("opaque-model");
    expect(body.thinking).toEqual({ type: "disabled" });
  }
});

test("legacy prefilter, tool-enabled calls and other stages preserve default thinking", async () => {
  expect(await outgoingBody({ plainModelOnly: true, reviewStage: "prefilter" })).not.toHaveProperty("thinking");
  expect(await outgoingBody({ ...initial, plainModelOnly: false })).not.toHaveProperty("thinking");
  for (const reviewStage of ["planner", "review", "synthesis", "reconcile"] as const) {
    expect(await outgoingBody({ ...initial, reviewStage })).not.toHaveProperty("thinking");
  }
});

test("fast initial pass requires DeepSeek preset, OpenAI protocol and official HTTPS origin", async () => {
  for (const baseUrl of ["http://api.deepseek.com", "https://api.deepseek.com:8443", "https://api.deepseek.com.example.org"]) {
    expect(await outgoingBody({ ...initial, baseUrl })).not.toHaveProperty("thinking");
  }
  expect(await outgoingBody({ ...initial, preset: "custom" })).not.toHaveProperty("thinking");
  expect(await outgoingBody({ ...initial, protocol: "anthropic" })).not.toHaveProperty("thinking");
});

async function usageTrace(usage: unknown, buffered = false) {
  const home = mkdtempSync(join(tmpdir(), "mr-usage-trace-"));
  const env = fixtureAdapterEnv({ HOME: home, BATON_TRACE: "1" });
  try {
    const config = makeTwoEngineConfig();
    const secrets = { engineApiKeys: { "provider:ds": "fake-key" }, hostCookies: {}, hostTokens: {} };
    const engine = resolveAvailableEngines(config, secrets).find(e => e.id === "provider:ds")!;
    const outputs: [number, number | undefined][] = [];
    await invokeReviewEngine({
      ...initial, config, engine, secrets, canonicalUrl, env,
      systemPrompt: "review", userPrompt: "test", jsonSchema: {},
      onTokenSpeed() {},
      onOutputUsage: (tokens, reasoning) => outputs.push([tokens, reasoning]),
      fetchOverride: async () => {
        if (buffered) return Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage });
        const chunks = [
          { choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] },
          { choices: [], usage },
        ].map(value => "data: " + JSON.stringify(value) + "\n\n").join("");
        return new Response(chunks + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const dir = traceDir(env);
    const events = readFileSync(join(dir, readdirSync(dir)[0]), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(event => event.type === "usage").map(event => event.data);
    return { outputs, events };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("API usage is traced once with cache reads included in the input total", async () => {
  const usage = { prompt_tokens: 100, prompt_cache_hit_tokens: 80, completion_tokens: 15,
    completion_tokens_details: { reasoning_tokens: 5 } };
  const events = [{ input_tokens: 100, cached_input_tokens: 80, output_tokens: 15, reasoning_output_tokens: 5 }];
  expect(await usageTrace(usage)).toEqual({ outputs: [[15, 5]], events });
  expect((await usageTrace({ ...usage, prompt_tokens_details: { cached_tokens: 0 } })).events)
    .toEqual([{ ...events[0], cached_input_tokens: 0 }]);
  expect((await usageTrace({ prompt_tokens: 4, completion_tokens: 2 })).events)
    .toEqual([{ input_tokens: 4, output_tokens: 2 }]);
  expect(await usageTrace(undefined)).toEqual({ outputs: [], events: [] });
  expect((await usageTrace(usage, true)).events).toEqual(events);
});
