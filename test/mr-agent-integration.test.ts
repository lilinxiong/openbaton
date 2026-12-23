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
  const linked: string[] = [];
  let calls = 0;
  const run = (url: string) => invokeReviewEngine({ ...opts, canonicalUrl: url, outputMode: "ndjson",
    parentTraceId: "parent", onSdkTrace: (id, runtime) => linked.push(runtime + "/" + id),
    onTextChunk: text => chunks.push(text),
    agentRunnerOverride: async request => {
      calls++;
      expect(request.model).toBe("test/exact");
      expect(request.authMode).toBe("bearer");
      expect(request.mcp).toBeUndefined();
      expect(request.traceContext?.parentTraceId).toBe("parent");
      request.onTraceStart?.({ id: "child", event() {}, finish() {} });
      return '{"ok":true}';
    },
  });
  await run(canonicalUrl);
  expect(chunks).toEqual(['{"ok":true}\n']);
  await expect(run("https://unlisted.invalid/org/repo/pull/123")).rejects.toThrow();
  expect(calls).toBe(1);
  expect(linked).toEqual(["claude/child"]);
  await expect(invokeReviewEngine({ ...opts, agentRunnerOverride: async () => { throw new Error("bad fake-key"); } }))
    .rejects.toThrow(/^bad (?!fake-key)/);
  await expect(invokeReviewEngine({ ...opts, signal: AbortSignal.abort(), agentRunnerOverride: async () => "{}" }))
    .rejects.toThrow();
});

test("provider probe requires an actual MCP read from an isolated test repository", async () => {
  const { config } = setup();
  const provider = config.providers!.ds;
  const result = await probeAgent(provider, "fake", "chosen", config, async request => {
    expect(request.traceContext).toMatchObject({ stage: "probe", timeoutMs: 60_000 });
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

test("review tools reach the live meter and the matching redacted log without a turn budget", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const home = mkdtempSync(join(tmpdir(), "baton-tool-events-"));
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, env, encoding: "utf8" }).trim();
  const recorded: Array<{ type: string; data: Record<string, unknown> }> = [];
  const samples: import("../src/lib/mr/token-speed.js").TokenSpeedSample[] = [];
  try {
    git("init", "-q");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base");
    const headSha = git("rev-parse", "HEAD");
    await invokeReviewEngine({
      ...setup(), env, repoDir: home, headSha, baseSha: headSha, reviewStage: "review",
      onTokenSpeed: sample => samples.push(sample),
      agentRunnerOverride: async request => {
        expect(request.maxTurns).toBeUndefined();
        expect(request.traceContext).toMatchObject({ stage: "review", headSha, engineId: "provider:ds" });
        request.onTraceStart!({ id: "test", event(type, data) { recorded.push({ type, data }); }, finish() {} });
        const client = new Client({ name: "test", version: "1" });
        const { url, token } = request.mcp!;
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: "Bearer " + token } },
          }));
          await client.callTool({ name: "list_files", arguments: {} });
          expect(samples.at(-1)?.tools?.count).toBe(1);
          return "{}";
        } finally { await client.close(); }
      },
    });
    expect(recorded).toMatchObject([
      { type: "mcp.start", data: { name: "list_files", arguments: {} } },
      { type: "mcp.end", data: { name: "list_files", failed: false, id: recorded[0].data.id } },
    ]);
    expect(samples.some(s => s.tools?.active[0]?.name === "list_files")).toBe(true);
    const done = samples.at(-1)!;
    expect(done).toMatchObject({ done: true, tools: { count: 1, active: [] } });
    const rows = readFileSync(join(home, ".baton/logs/review-tools.jsonl"), "utf8").trim().split("\n");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[1])).toMatchObject({
      stage: "review", engineId: "provider:ds", name: "list_files", event: "end", callId: done.callId,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
