import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { invokeReviewEngine, resolveAvailableEngines } from "../src/lib/mr/engines.js";
import { probeAgent } from "../src/lib/providers/agent-probe.js";
import { makeTwoEngineConfig, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

function setup() {
  const config = makeTwoEngineConfig({ kimiEnabled: false });
  const secrets = { engineApiKeys: { "provider:ds": "fake-key" }, hostCookies: {}, hostTokens: {} };
  const provider = config.providers!.ds;
  provider.agent_runtime = "claude";
  provider.anthropic_auth = "bearer";
  const engine = resolveAvailableEngines(config, secrets).find(e => e.id === "provider:ds")!;
  return { config, secrets, engine: { ...engine, model: "test/exact" }, canonicalUrl,
    systemPrompt: "review", userPrompt: "test", jsonSchema: {} };
}

test("agent keeps the provider model and host checks, emits NDJSON once and never falls back", async () => {
  const opts = setup();
  const chunks: string[] = [];
  let calls = 0;
  const run = (url: string) => invokeReviewEngine({ ...opts, canonicalUrl: url, outputMode: "ndjson",
    onTextChunk: text => chunks.push(text),
    agentRunnerOverride: async request => {
      calls++;
      expect(request.model).toBe("test/exact");
      expect(request.authMode).toBe("bearer");
      expect(request.mcp).toBeUndefined();
      return '{"ok":true}';
    },
  });
  await run(canonicalUrl);
  expect(chunks).toEqual(['{"ok":true}\n']);
  await expect(run("https://unlisted.invalid/org/repo/pull/123")).rejects.toThrow();
  expect(calls).toBe(1);
  await expect(invokeReviewEngine({ ...opts, agentRunnerOverride: async () => { throw new Error("bad fake-key"); } }))
    .rejects.toThrow(/^bad (?!fake-key)/);
  await expect(invokeReviewEngine({ ...opts, signal: AbortSignal.abort(), agentRunnerOverride: async () => "{}" }))
    .rejects.toThrow();
});

test("provider probe requires an actual MCP read from an isolated test repository", async () => {
  const { config } = setup();
  const provider = config.providers!.ds;
  const result = await probeAgent(provider, "fake", "chosen", config, async request => {
    const client = new Client({ name: "probe", version: "1" });
    const { url, token } = request.mcp!;
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }));
      const result = await client.callTool({ name: "read_file", arguments: { path: "probe.txt" } });
      return (result.content as {text:string}[])[0].text;
    } finally { await client.close(); }
  });
  expect(result.ok).toBe(true);
  expect((await probeAgent(provider, "fake", "chosen", config, async () => "ok")).ok).toBe(false);
});
