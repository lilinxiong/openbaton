import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { describe, it } from "bun:test";
import type { ApiProviderConfig, Config } from "../src/lib/config.js";
import { fetchProviderModels, testProviderConnection } from "../src/lib/providers/models-client.js";
import { fetchProviderBalance } from "../src/lib/providers/balance.js";
import { fetchProviderQuota } from "../src/lib/providers/quota.js";
import { invokeReviewEngine } from "../src/lib/mr/engines.js";
import { createIsolatedFetch } from "../src/lib/mr/engines/isolated-fetch.js";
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
  it("delivers incremental SSE in direct and custom modes without idle timeouts", async () => {
    const encoder = new TextEncoder();
    let firstChunkRead = false;
    let completed = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        let timer: ReturnType<typeof setInterval>;
        let sent = 0;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            const send = () => {
              controller.enqueue(encoder.encode(`data: event-${++sent}\n\n`));
              if (sent >= 12 && firstChunkRead) {
                completed = true;
                clearInterval(timer);
                controller.close();
              }
            };
            send();
            timer = setInterval(send, 40);
          },
          cancel() {
            clearInterval(timer);
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const baseEnv = { PATH: process.env.PATH, HTTP_PROXY: "http://127.0.0.1:1" };
    const makeFetch = (source: "direct" | "custom") => createSdkFetch({
      protocol: "openai-compatible",
      model: "mock",
      wantsStream: true,
      effectiveProxy: source === "direct" ? { source } : {
        source, http_proxy: String(server.url),
      },
      timeoutMs: 3000,
      idleTimeoutMs: 250,
      totalTimeoutMs: 3000,
      baseEnv,
      attemptState: {},
    });
    try {
      for (const mode of ["direct", "custom"] as const) {
        firstChunkRead = false;
        completed = false;
        const response = await makeFetch(mode)(new URL("/stream", server.url));
        const reader = response.body!.getReader();
        const first = await reader.read();
        assert.match(new TextDecoder().decode(first.value), /data: event-1/);
        assert.equal(completed, false);
        firstChunkRead = true;
        let remaining = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          remaining += new TextDecoder().decode(value);
        }
        assert.match(remaining, /data: event-12/);
        assert.equal(completed, true);
      }
    } finally {
      server.stop(true);
    }
  });

  it("preserves direct response status, idle timeout and cancellation", async () => {
    const encoder = new TextEncoder();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/error") {
          return new Response("rate limited", { status: 429 });
        }
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("data: initial\n\n"));
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const attemptState: { httpFailure?: { status: number; text: string } } = {};
    const makeFetch = (signal?: AbortSignal) => createSdkFetch({
      protocol: "openai-compatible",
      model: "mock",
      wantsStream: true,
      effectiveProxy: { source: "direct" },
      timeoutMs: 3000,
      idleTimeoutMs: 250,
      totalTimeoutMs: 3000,
      baseEnv: {},
      externalSignal: signal,
      attemptState,
    });
    try {
      const error = await makeFetch()(new URL("/error", server.url));
      assert.equal(error.status, 429);
      assert.deepEqual(attemptState.httpFailure, { status: 429, text: "rate limited" });

      const stalled = await makeFetch()(server.url);
      const stalledReader = stalled.body!.getReader();
      assert.match(new TextDecoder().decode((await stalledReader.read()).value), /initial/);
      await assert.rejects(stalledReader.read(), /timed out after 250ms/);

      const abort = new AbortController();
      const streaming = await makeFetch(abort.signal)(server.url);
      const reader = streaming.body!.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /initial/);
      abort.abort();
      await assert.rejects(reader.read(), /abort/i);
    } finally {
      server.stop(true);
    }
  });

  it("fails closed for missing scheme proxies and follows only bounded same-origin redirects", async () => {
    let externalHits = 0;
    let receivedBody = "";
    const external = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        ++externalHits;
        return new Response("unexpected");
      },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/redirect") return new Response(null, { status: 307, headers: { Location: "/done" } });
        if (path === "/external") return new Response(null, { status: 307, headers: { Location: external.url.toString() } });
        if (path === "/loop") return new Response(null, { status: 307, headers: { Location: "/loop" } });
        receivedBody = await req.text();
        return Response.json({ data: [{ id: req.headers.get("Authorization") }] });
      },
    });
    const makeFetch = (source: "direct" | "custom") => createSdkFetch({
      protocol: "openai-compatible",
      model: "mock",
      wantsStream: false,
      effectiveProxy: source === "direct" ? { source } : { source, http_proxy: String(server.url) },
      timeoutMs: 3000,
      baseEnv: { PATH: "" },
      attemptState: {},
    });
    try {
      for (const mode of ["direct", "custom"] as const) {
        const fetch = makeFetch(mode);
        const init = { method: "POST", headers: { Authorization: "Bearer secret" }, body: "payload" };
        const response = await fetch(new URL("/redirect", server.url), init);
        assert.deepEqual(await response.json(), { data: [{ id: "Bearer secret" }] });
        assert.equal(receivedBody, "payload");
        await assert.rejects(fetch(new URL("/external", server.url), init), /cross-origin/i);
        await assert.rejects(fetch(new URL("/loop", server.url), init), /too many/i);
      }
      assert.equal(externalHits, 0);
      await assert.rejects(makeFetch("custom")("https://example.invalid"), /no applicable URL for https:/);
    } finally {
      server.stop(true);
      external.stop(true);
    }
  });

  it("uses SOCKS5 and HTTPS CONNECT proxy routes", async () => {
    const hits: string[] = [];
    const target = http.createServer((_req, res) => {
      hits.push("target");
      res.end("ok");
    });
    const httpProxy = http.createServer();
    httpProxy.on("connect", (req, socket) => {
      hits.push(req.url ?? "");
      assert.equal(req.headers.authorization, undefined);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    const socksProxy = net.createServer(client => {
      client.once("data", greeting => {
        assert.equal(greeting[0], 5);
        client.write(Buffer.from([5, 0]));
        client.once("data", connect => {
          assert.equal(connect[0], 5);
          assert.equal(connect[1], 1);
          hits.push("socks");
          const upstream = net.connect((target.address() as net.AddressInfo).port, "127.0.0.1", () => {
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            client.pipe(upstream);
            upstream.pipe(client);
          });
          client.on("close", () => upstream.destroy());
        });
      });
    });
    for (const server of [target, httpProxy, socksProxy]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const localUrl = (server: net.Server, scheme = "http") =>
      `${scheme}://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      const socksFetch = createIsolatedFetch({ source: "custom", all_proxy: localUrl(socksProxy, "socks5h") });
      assert.equal(await (await socksFetch(localUrl(target), { signal: AbortSignal.timeout(3000) })).text(), "ok");
      const httpsFetch = createIsolatedFetch({ source: "custom", https_proxy: localUrl(httpProxy) });
      const rejected = await httpsFetch("https://example.invalid/", {
        signal: AbortSignal.timeout(3000),
        headers: { Authorization: "Bearer secret" },
      });
      assert.equal(rejected.status, 403);
      await rejected.text();
      assert.deepEqual(hits, ["socks", "target", "example.invalid:443"]);
    } finally {
      for (const server of [target, httpProxy, socksProxy]) server.close();
    }
  });

});
