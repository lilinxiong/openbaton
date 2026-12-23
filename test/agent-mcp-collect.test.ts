import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startReviewMcp } from "../src/lib/agent/mcp.js";
import { fixtureAdapterEnv } from "./home.js";

const path = "app.ts";
const read = { tool: "read_file", path, startLine: 1, endLine: 2 };
const search = { tool: "search_code", path, query: "new Example" };
const riskToolBudget = { maxCalls: 5, maxChars: 6000, maxTurns: 4 };

async function fixture(run: (service: Awaited<ReturnType<typeof startReviewMcp>>,
  call: (name: string, args: object, fails?: boolean) => Promise<string>, counts: number[]) => Promise<void>,
  overrides: Partial<Parameters<typeof startReviewMcp>[0]> = {}) {
  const repoDir = mkdtempSync(join(tmpdir(), "baton-collect-"));
  const client = new Client({ name: "test", version: "1" });
  const env = fixtureAdapterEnv({ HOME: repoDir, GIT_CONFIG_NOSYSTEM: "1" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.org",
    ...args], { cwd: repoDir, encoding: "utf8", env }).trim();
  const counts: number[] = [];
  let service: Awaited<ReturnType<typeof startReviewMcp>> | undefined;
  try {
    git("init", "-q");
    writeFileSync(join(repoDir, path), "class Example {}\nnew Example()\nfoo()\n" + "a".repeat(30000));
    git("add", path);
    git("commit", "-qm", "pinned");
    const headSha = git("rev-parse", "HEAD");
    writeFileSync(join(repoDir, path), "dirty");
    service = await startReviewMcp({
      repoDir, headSha, baseSha: headSha, signal: new AbortController().signal, riskToolBudget,
      telemetry: { runtime: "codex", env, onToolActivity(activity) { counts.push(activity.count); } },
      ...overrides,
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { Authorization: "Bearer " + service.token } },
    }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(service.tools);
    await run(service, async (name, args, fails) => {
      const result = await client.callTool({ name, arguments: { ...args } });
      if (fails !== undefined) expect(!!result.isError).toBe(fails);
      return (result.content as { text: string }[])[0].text;
    }, counts);
  } finally {
    await client.close();
    await service?.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
}

test("collect_evidence merges operations before charging, traces children and reuses pinned Git results", () =>
  fixture(async (service, call, counts) => {
    const events: Record<string, unknown>[] = [];
    service.setTrace({ id: "test", event(type, data) { events.push({ type, ...data }); }, finish() {} });
    const text = await call("collect_evidence", { requests: [
      { ...read, startLine: 2, endLine: 3 }, read, read, search, search,
      { tool: "find_definition", symbol: "Example", path }, { tool: "find_references", symbol: "Example", path },
    ] }, false);
    expect(text).toContain("1:class Example {}\n2:new Example()\n3:foo()");
    expect(text).not.toContain("dirty");
    expect(counts.at(-1)).toBe(4);
    const children = events.filter(event => event.parentId === events[0].id);
    expect(children).toHaveLength(4);
    expect(children.find(event => event.name === "read_file")?.arguments).toEqual({ path, startLine: 1, endLine: 3 });
    expect(await call("collect_evidence", { requests: [read, search] }, true)).toContain("Remaining calls: 1.");
    expect(await call("read_file", { path, endLine: 1 }, false)).toBe("class Example {}");
    expect(events.at(-1)?.cache).toBe("hit");
    expect(await call("list_files", {}, true)).toContain("Remaining calls: 0.");
    expect(counts.at(-1)).toBe(5);
  }));

test("collect_evidence validates the entire batch before dispatch and respects the allowlist", () =>
  fixture(async (_, call, counts) => {
    for (const request of [{ ...read, path: "../bad" }, { ...read, endLine: 201 }, { ...read, startLine: 4 },
      { ...read, command: "invalid" }, { tool: "list_files" }, { tool: "find_definition", symbol: ".*" }, search]) {
      await call("collect_evidence", { requests: [read, request] }, true);
    }
    expect(counts).toEqual([]);
    await call("collect_evidence", { requests: [read] }, false);
    expect(counts.at(-1)).toBe(1);
  }, { allowedTools: ["read_file", "collect_evidence"] }));

test("parallel MCP requests share one call and character budget", () =>
  fixture(async (_, call, counts) => {
    const responses = await Promise.all([1, 2, 3].map(() => call("collect_evidence", {
      requests: [{ ...read, endLine: 4 }],
    })));
    expect(counts.at(-1)).toBe(1);
    expect(responses.filter(text => text.includes("budget"))).toHaveLength(2);
    expect(responses.find(text => text.endsWith("[truncated]"))).toHaveLength(160);
  }, { riskToolBudget: { ...riskToolBudget, maxCalls: 1, maxChars: 160 } }));

test("legacy MCP never registers collect_evidence", () =>
  fixture(async (service, call, counts) => {
    expect(service.tools).not.toContain("collect_evidence");
    await call("collect_evidence", { requests: [read] }, true);
    expect(counts).toEqual([]);
  }, { riskToolBudget: undefined }));

test("only complete returned evidence is shared, with the unnumbered source and merged range", async () => {
  const records: unknown[] = [];
  await fixture(async (_, call) => {
    await call("collect_evidence", { requests: [read, { ...read, startLine: 2, endLine: 3 }] }, false);
    const partial = await call("collect_evidence", { requests: [{ ...read, startLine: 4, endLine: 4 }] }, false);
    expect(partial).toContain("0 result characters left");
    expect(partial).toEndWith("[truncated]");
    expect(await call("read_file", { path }, true)).toContain("Remaining result characters: 0.");
    expect(records).toEqual([["read_file", { path, startLine: 1, endLine: 3 }, "class Example {}\nnew Example()\nfoo()"]]);
  }, { evidence: { record(...args) { records.push(args); } } });
});

test("batch reads carry the path once and preserve absolute line numbers at the 200-line boundary", () =>
  fixture(async (_, call) => {
    const text = await call("collect_evidence", { requests: [{ ...read, startLine: 2, endLine: 201 }] }, false);
    expect(text.split(path)).toHaveLength(2);
    expect(text).toContain('"path":"app.ts"');
    expect(text).toContain("\n2:new Example()\n3:foo()\n4:");
    expect(text).toHaveLength(6000);
  }));

test("a single response cap does not imply that the total character budget is exhausted", () =>
  fixture(async (_, call) => {
    const text = await call("collect_evidence", { requests: [{ ...read, endLine: 4 }] }, false);
    expect(text).toHaveLength(24000);
    expect(text).toEndWith("[truncated]");
    expect(text).not.toContain("0 result characters left");
    expect(await call("read_file", { path, endLine: 1 }, false)).toBe("class Example {}");
  }, { riskToolBudget: { ...riskToolBudget, maxChars: 25000 } }));
