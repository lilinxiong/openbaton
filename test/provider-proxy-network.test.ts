import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type { ApiProviderConfig, Config } from "../src/lib/config.js";
import { fetchProviderModels, testProviderConnection } from "../src/lib/providers/models-client.js";
import { fetchProviderBalance } from "../src/lib/providers/balance.js";
import { fetchProviderQuota } from "../src/lib/providers/quota.js";
import { invokeReviewEngine } from "../src/lib/mr/engines.js";
import { createSdkFetch } from "../src/lib/mr/engines/api-fetch.js";
import { resolveProviderEffectiveProxy } from "../src/lib/proxy.js";

describe("API provider network routing", () => {
  it("isolates custom and direct requests across models, balance, quota and inference", async () => {
    const hits: string[] = [];
    const serve = (label: string) => Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const route = new URL(req.url).pathname;
        hits.push(`${label}:${route}`);
        if (route.endsWith("/models")) {
          return Response.json({ data: [{ id: label }] });
        }
        if (route.endsWith("/balance")) {
          return Response.json({
            is_available: true,
            balance_infos: [{ currency: "USD", total_balance: "10" }],
          });
        }
        const body = await req.json() as { stream?: boolean };
        if (!body.stream && route.endsWith("/chat/completions")) {
          return Response.json({
            id: "mock", object: "chat.completion", model: "mock",
            choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          });
        }
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const target = serve("direct");
    const custom = serve("custom");
    const global = serve("global");
    const envProxy = serve("env");
    const config = { proxy: { enabled: true, http_proxy: String(global.url) } } as Config;
    const env = {
      PATH: process.env.PATH,
      http_proxy: String(envProxy.url),
      HTTP_PROXY: String(envProxy.url),
      NO_PROXY: "*",
      no_proxy: "*",
    };
    const base = String(target.url).replace(/\/$/, "") + "/v1";
    const provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url" | "proxy"> = {
      id: "deepseek", preset: "deepseek", protocol: "openai-compatible", base_url: base,
      proxy: { mode: "custom", http_proxy: String(custom.url) },
    };
    const opts = { config, env, timeoutMs: 3000 };
    try {
      assert.deepEqual(await fetchProviderModels(provider, "test-key", opts), ["custom"]);
      assert.equal((await testProviderConnection(provider, "test-key", opts)).ok, true);
      assert.equal((await fetchProviderBalance({ provider, apiKey: "test-key", ...opts })).ok, true);
      assert.equal((await fetchProviderQuota(provider, "test-key", opts)).ok, true);
      assert.deepEqual(await fetchProviderModels({ ...provider, proxy: { mode: "direct" } }, "test-key", opts), ["direct"]);
      assert.deepEqual(await fetchProviderModels({ ...provider, proxy: { mode: "inherit" } }, "test-key", opts), ["global"]);
      await assert.rejects(
        fetchProviderModels({ ...provider, proxy: { mode: "custom" } }, "test-key", opts),
        /requires at least one proxy URL/,
      );
      assert.deepEqual(await fetchProviderModels({
        ...provider, proxy: { mode: "custom", http_proxy: String(custom.url), no_proxy: "127.0.0.1" },
      }, "test-key", opts), ["direct"]);
      for (const mode of ["custom", "direct"] as const) {
        const sdkFetch = createSdkFetch({
          protocol: "openai-compatible",
          model: "mock",
          wantsStream: true,
          effectiveProxy: resolveProviderEffectiveProxy(config.proxy, { mode, http_proxy: String(custom.url) }),
          timeoutMs: 3000,
          baseEnv: env,
          attemptState: {},
        });
        const result = await sdkFetch(base + "/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }) });
        assert.match(await result.text(), /data: .*ok/);
      }
      const mrProvider = {
        ...provider, name: "Mock", mr_enabled: true,
        disclaimer_accepted_at: "2026-01-01", allowed_hosts: ["example.invalid"],
        models: ["mock"], execution_models: [], implementation_models: [],
        investigation_models: [], review_models: [], triage_models: [],
      };
      for (const mode of ["custom", "direct"] as const) {
        const result = await invokeReviewEngine({
          engine: {
            id: "provider:deepseek", name: "Mock", kind: "api-key",
            enabled: true, protocol: "openai-compatible", preset: "custom",
            baseUrl: base, model: "mock",
          },
          config: { ...config, providers: { deepseek: { ...mrProvider, proxy: { mode, http_proxy: String(custom.url) } } } },
          secrets: { engineApiKeys: { "provider:deepseek": "test-key" }, hostCookies: {}, hostTokens: {} },
          env,
          timeoutMs: 3000,
          canonicalUrl: "https://example.invalid/org/repo/pull/1",
          systemPrompt: "sys", userPrompt: "user", jsonSchema: { type: "object" },
        });
        assert.deepEqual(result.parsed, {});
      }
      assert.deepEqual(hits, [
        "custom:/v1/models", "custom:/v1/models", "custom:/user/balance", "custom:/user/balance",
        "direct:/v1/models", "global:/v1/models", "direct:/v1/models",
        "custom:/v1/chat/completions", "direct:/v1/chat/completions",
        "custom:/v1/chat/completions", "direct:/v1/chat/completions",
      ]);
    } finally {
      for (const server of [target, custom, global, envProxy]) server.stop(true);
    }
  });
});
