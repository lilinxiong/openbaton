import { expect, test } from "bun:test";
import { runGoogle } from "../src/lib/agent/google.js";
import type { AgentRequest } from "../src/lib/agent/types.js";

function fixture(responses: object[][], onModelRequest?: () => void) {
  const requests: { path: string; headers: Headers; body: any }[] = [];
  const chunks: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const path = new URL(request.url).pathname;
      const body = await request.json() as any;
      requests.push({ path, headers: request.headers, body });
      if (path === "/mcp") {
        if (body.id == null) return new Response(null, { status: 202 });
        const result = body.method === "initialize"
          ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : body.method === "tools/list"
            ? { tools: ["lookup", "write"].map(name => ({ name, inputSchema: { type: "object", properties: {} } })) }
            : { content: [{ type: "text", text: "tool result" }] };
        return Response.json({ jsonrpc: "2.0", id: body.id, result });
      }
      onModelRequest?.();
      const parts = responses.shift();
      if (!parts) return new Response("unexpected request", { status: 400 });
      return Response.json({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 35 } });
    },
  });
  const request: AgentRequest = {
    baseUrl: server.url.origin + "/gateway/v1beta/",
    apiKey: "test-key",
    model: "custom-model",
    prompt: "review please",
    system: "literal {variable}",
    maxTurns: 2,
    signal: new AbortController().signal,
    onText: text => chunks.push(text),
    mcp: { url: server.url.origin + "/mcp", token: "test-token", tools: ["lookup"] },
  };
  return { request, requests, chunks, [Symbol.dispose]: () => server.stop(true) };
}

test("Google ADK only offers review tools and emits the final non-thought text", async () => {
  using f = fixture([
    [{ text: "intermediate" }, { functionCall: { name: "lookup", args: {} } }],
    [{ thought: true, text: "private" }, { text: "final" }, { text: " answer" }],
  ]);
  let activities = 0;
  const phases: string[] = [];
  const usage: number[][] = [];
  f.request.onOutputUsage = (output, reasoning) => usage.push([output, reasoning ?? 0]);
  f.request.onAgentActivity = phase => phases.push(phase);
  f.request.onActivity = () => activities++;
  expect(await runGoogle(f.request)).toBe("final answer");
  expect(activities).toBeGreaterThanOrEqual(3);
  expect(phases).toEqual(["generating", "reasoning", "generating"]);
  expect(usage).toEqual([[50, 10]]);
  expect(f.chunks).toEqual(["final answer"]);
  const model = f.requests.filter(item => item.path !== "/mcp");
  expect(model).toHaveLength(2);
  expect(model[0].path).toBe("/gateway/v1beta/models/custom-model:generateContent");
  expect(model[0].headers.get("x-goog-api-key")).toBe("test-key");
  expect(JSON.stringify(model[0].body.systemInstruction)).toContain("literal {variable}");
  expect(model[0].body.tools[0].functionDeclarations.map((tool: any) => tool.name)).toEqual(["lookup"]);
  const call = f.requests.find(item => item.body.method === "tools/call");
  expect(call?.headers.get("authorization")).toBe("Bearer test-token");
  expect(call?.body.params.name).toBe("lookup");
  expect(JSON.stringify(model[1].body.contents)).toContain("tool result");
});

test("Google ADK skips empty tool lists and rejects empty answers", async () => {
  using f = fixture([[{ text: " " }]]);
  f.request.mcp!.tools = [];
  f.request.authMode = "bearer";
  await expect(runGoogle(f.request)).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].headers.get("authorization")).toBe("Bearer test-key");
  expect(f.requests[0].headers.get("x-goog-api-key")).toBeFalsy();
  expect(f.chunks).toEqual([]);
});

test("Google ADK honours cancellation before contacting either service", async () => {
  using f = fixture([]);
  f.request.signal = AbortSignal.abort(new Error("cancelled"));
  await expect(runGoogle(f.request)).rejects.toThrow("cancelled");
  expect(f.requests).toEqual([]);
});

test("Google ADK stops at the requested turn limit without publishing partial text", async () => {
  using f = fixture([
    [{ text: "partial" }, { functionCall: { name: "lookup", args: {} } }],
    [{ text: "should never run" }],
  ]);
  f.request.maxTurns = 1;
  await expect(runGoogle(f.request)).rejects.toThrow();
  expect(f.requests.filter(item => item.path !== "/mcp")).toHaveLength(1);
  expect(f.chunks).toEqual([]);
});

test("Google ADK discards a response cancelled in flight", async () => {
  const controller = new AbortController();
  using f = fixture([[{ text: "late answer" }]], () => controller.abort(new Error("cancelled")));
  f.request.signal = controller.signal;
  f.request.mcp = undefined;
  await expect(runGoogle(f.request)).rejects.toThrow("cancelled");
  expect(f.chunks).toEqual([]);
});

test("Google review can finish after more than 24 tool calls", async () => {
  using f = fixture([
    ...Array.from({ length: 25 }, () => [{ functionCall: { name: "lookup", args: {} } }]),
    [{ text: "done" }],
  ]);
  delete f.request.maxTurns;
  expect(await runGoogle(f.request)).toBe("done");
  expect(f.requests.filter(item => item.body.method === "tools/call")).toHaveLength(25);
});
