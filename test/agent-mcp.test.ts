import { snapshotText } from "../src/lib/agent/snapshot.js";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import type { ToolActivity } from "../src/lib/mr/token-speed.js";
import { createToolTracker } from "../src/lib/agent/tool-activity.js";
import { mkdirSync, readFileSync, statSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startReviewMcp } from "../src/lib/agent/mcp.js";
import { fixtureAdapterEnv } from "./home.js";

test("review MCP authenticates and confines all tools to the pinned commits", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "baton-review-mcp-"));
  const controller = new AbortController();
  const client = new Client({ name: "test", version: "1" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    { cwd: repoDir, encoding: "utf8", env: fixtureAdapterEnv({ HOME: repoDir, GIT_CONFIG_NOSYSTEM: "1" }) }).trim();
  let service: Awaited<ReturnType<typeof startReviewMcp>> | undefined;
  try {
    git("init", "-q");
    const file = join(repoDir, "index.ts");
    writeFileSync(file, "old\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");
    writeFileSync(file, "class Example {}\nnew Example()\n");
    symlinkSync("index.ts", join(repoDir, "link"));
    writeFileSync(join(repoDir, "unicode.kt"), "中文alpha beta\néalpha beta\n_alpha beta\nalphaÉ beta\nalpha3 beta\nalpha_ beta\n");
    git("add", ".");
    git("commit", "-qm", "feature");
    const headSha = git("rev-parse", "HEAD");
    writeFileSync(file, "later revision\n");
    git("commit", "-qam", "later");
    writeFileSync(file, "dirty\n");
    const options = { repoDir, headSha, baseSha, signal: controller.signal };
    await expect(startReviewMcp({ ...options, headSha: "HEAD" })).rejects.toThrow();
    expect(await snapshotText(options, "index.ts", 200)).toBe("class Example {}\nnew Example()\n");
    expect(await snapshotText(options, "../index.ts", 200)).toBeUndefined();
    const events: ToolActivity[] = [];
    service = await startReviewMcp({ ...options, telemetry: {
      runtime: "codex", env: { HOME: repoDir }, reviewCallId: "test-id",
      onToolActivity: activity => events.push(activity),
    } });
    const { url, token, tools } = service;
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    const headers = { Authorization: "Bearer " + token };
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(tools);
    const path = "index.ts";
    async function call(name: string, args: Record<string, unknown>, fails = false) {
      const result = await client.callTool({ name, arguments: args });
      expect(Boolean(result.isError)).toBe(fails);
      return (result.content as { text: string }[])[0].text;
    }
    expect(await call("list_files", {})).toContain(path);
    expect(await call("read_file", { path, startLine: 2, endLine: 2 })).toBe("new Example()");
    expect(await call("read_file", { path: "link" })).toBe(path);
    expect(await call("get_diff", { path })).toContain("-old\n+class Example");
    expect(await call("search_code", { query: "Example" })).toContain("new Example()");
    expect(await call("find_references", { symbol: "Example" })).toContain("new Example()");
    expect(await call("find_definition", { symbol: "Example" })).toContain("class Example");
    const history = await call("get_history", { path });
    expect(history).toContain("feature");
    expect(history).not.toContain("later");
    for (const bad of ["../index.ts", "/etc/passwd", ".git/config", ":(glob)*", "./index.ts"])
      await call("read_file", { path: bad }, true);
    await call("read_file", { path: "missing-private-file" }, true);
    expect(events).toHaveLength(18);
    expect(events[0]).toMatchObject({ count: 1, active: [{ name: "list_files" }] });
    expect(events.at(-1)).toMatchObject({ count: 9, active: [], last: { name: "read_file", failed: true } });
    const fileName = join(repoDir, ".baton/logs/review-tools.jsonl");
    const log = readFileSync(fileName, "utf8");
    expect(log).not.toMatch(/index\.ts|Example|missing-private-file/);
    expect(log).not.toContain(token);
    expect(statSync(fileName).mode & 0o777).toBe(0o600);
    const records = log.trim().split("\n").map(line => JSON.parse(line));
    expect(records).toHaveLength(18);
    expect(records[0]).toMatchObject({ callId: "test-id", event: "start", runtime: "codex" });
    expect(records[1]).toMatchObject({ id: records[0].id, event: "end", failed: false });
    expect(events.at(-1)?.elapsedMs).toBe(records.reduce((sum, item) => sum + (item.durationMs ?? 0), 0));
    async function probe(overrides: Partial<Parameters<typeof startReviewMcp>[0]> = {}) {
      const other = await startReviewMcp({ ...options, canonicalUrl: "https://example.org/mr/1", ...overrides });
      const reader = new Client({ name: "test", version: "1" });
      const events: unknown[] = [];
      other.setTrace({ id: "test", event(type, data) { if (type === "mcp.end") events.push(data.cache); }, finish() {} });
      try {
        await reader.connect(new StreamableHTTPClientTransport(new URL(other.url), {
          requestInit: { headers: { Authorization: "Bearer " + other.token } },
        }));
        if (overrides.allowedTools) {
          expect((await reader.listTools()).tools.map(t => t.name)).toEqual(overrides.allowedTools);
          expect((await reader.callTool({ name: "read_file", arguments: { path } })).isError).toBe(true);
        } else {
          for (const endLine of [1, 2]) {
            const result = await reader.callTool({ name: "read_file", arguments: { path, endLine } });
            expect(result.isError).toBeFalsy();
            if (overrides.headSha !== baseSha) {
              expect((result.content as { text: string }[])[0].text).toBe(
                endLine === 1 ? "class Example {}" : "class Example {}\nnew Example()");
            }
          }
        }
        return events;
      } finally {
        await reader.close();
        await other.close();
      }
    }
    expect(await probe()).toEqual(["miss", "hit"]);
    expect(await probe()).toEqual(["hit", "hit"]);
    expect(await probe({ allowedTools: ["get_diff"] })).toEqual([]);
    expect(await probe({ canonicalUrl: "https://example.org/mr/2" })).toEqual(["miss", "hit"]);
    expect(await probe({ headSha: baseSha })).toEqual(["miss", "hit"]);
    expect(await probe({ baseSha: headSha })).toEqual(["miss", "hit"]);
    expect(await probe({ canonicalUrl: undefined })).toEqual(["miss", "hit"]);
    expect(await probe({ canonicalUrl: undefined })).toEqual(["miss", "hit"]);
    const batchSizes: unknown[] = [];
    service.setTrace({ id: "test", event(type, data) {
      if (type === "mcp.end" && data.batchSize) batchSizes.push(data.batchSize);
    }, finish() {} });
    const literal = await Promise.all(["class", "new", "index.ts", "Example()", "no:match"].map(query =>
      call("search_code", { query })));
    expect(literal).toEqual(["index.ts:1:class Example {}\n", "index.ts:2:new Example()\n", "(empty)",
      "index.ts:2:new Example()\n", "(empty)"]);
    const words = await Promise.all(["class", "new", "ample"].map(symbol => call("find_references", { symbol })));
    expect(words).toEqual([literal[0], literal[1], "(empty)"]);
    expect(batchSizes).toEqual([5, 3]);
    const symbols = ["alpha", "beta"];
    const combined = await Promise.all(symbols.map(symbol => call("find_references", { symbol })));
    const separate = await Promise.all(symbols.map(symbol => call("find_references", { symbol, path: "unicode.kt" })));
    expect(combined).toEqual(separate);
    expect(batchSizes).toEqual([5, 3, 2]);
    for (const name of ["find_references", "find_definition"]) {
      expect(await call(name, { symbol: "Example", path })).toContain("index.ts:1:class Example");
      expect(await call(name, { symbol: "Example", path: "missing" })).toBe("(empty)");
      await call(name, { symbol: "Example", path: "../index.ts" }, true);
    }
    controller.abort();
    await service.close();
    await expect(fetch(url, { headers })).rejects.toThrow();
    await expect(startReviewMcp(options)).rejects.toThrow();
  } finally {
    await client.close();
    await service?.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("tool tracking handles overlap, rotation and unavailable logs", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-tool-log-"));
  try {
    const dir = join(home, ".baton/logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "review-tools.jsonl");
    writeFileSync(file, Buffer.alloc(1024 * 1024));
    const events: ToolActivity[] = [];
    const track = createToolTracker({
      runtime: "claude", env: { HOME: home }, onToolActivity: activity => events.push(activity),
    });
    await Promise.all(["read_file", "get_diff"].map(name => track(name, async () => ({ isError: false }))));
    expect(events.map(event => event.active.length)).toEqual([1, 2, 1, 0]);
    expect(statSync(file + ".1").size).toBe(1024 * 1024);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(4);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "");
    expect(await track("list_files", async () => ({ isError: false }))).toEqual({ isError: false });
    expect(events.at(-1)?.count).toBe(3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
