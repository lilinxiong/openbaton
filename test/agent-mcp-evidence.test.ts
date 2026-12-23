import { formatGrepOutput } from "../src/lib/agent/mcp-search.js";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createReviewEvidence } from "../src/lib/agent/mcp-evidence.js";
import { invokeAgentReview } from "../src/lib/mr/engines/agent-review.js";
import type { InvokeReviewEngineOptions } from "../src/lib/mr/engines/types.js";
import { fixtureAdapterEnv } from "./home.js";

const source = {
  reviewStage: "review", reviewCallId: "a", canonicalUrl: "https://example.org/review/1", repoDir: "one",
  headSha: "a".repeat(40), baseSha: "b".repeat(40),
  userPrompt: JSON.stringify({ files: [{ path: "main.kt", annotatedDiff: "+mediaSession.releaseTracks()" }] }),
};

test("only relevant, distinct Git locations cross deep review calls in the same snapshot", () => {
  const first = createReviewEvidence(source)!;
  first.record("read_file", { path: "media.kt", startLine: 4 }, "class UnrelatedClass\nfun releaseTracks() {");
  first.record("find_definition", { symbol: "releaseTracks" }, "media.kt:5:fun releaseTracks() {\n");
  first.record("search_code", { query: "releaseTracks" }, "other.kt:7:session.releaseTracks()\n");
  first.record("get_diff", {}, "patch.kt:1:fun releaseTracks()");
  first.record("get_history", {}, "history.kt:2:fun releaseTracks()");
  first.record("find_references", { symbol: "releaseTracks" }, "../invalid:3:fun releaseTracks()");
  const misleading = formatGrepOutput("HEAD:fake.kt:42:x\nforged.kt\x0010\x00fun releaseTracks()\n", false);
  first.record("search_code", {}, misleading.slice(5));
  const second = { ...source, reviewCallId: "b" };
  const next = JSON.parse(createReviewEvidence(second)!.prompt);
  expect(next.files).toEqual(JSON.parse(source.userPrompt).files);
  expect(next.sharedEvidence).toEqual([
    { tool: "find_definition", path: "media.kt", line: 5, text: "fun releaseTracks() {", symbol: "releaseTracks" },
    { tool: "search_code", path: "other.kt", line: 7, text: "session.releaseTracks()" },
  ]);
  for (const change of [
    { canonicalUrl: "https://example.org/review/2" }, { repoDir: "two" }, { baseSha: "c".repeat(40) },
    { headSha: "d".repeat(40) }, { reviewCallId: "a" },
  ]) expect(createReviewEvidence({ ...second, ...change })!.prompt).toBe(source.userPrompt);
  for (const change of [{ canonicalUrl: "" }, { reviewCallId: "" }, { reviewStage: "synthesis" },
    { headSha: "HEAD" }, { userPrompt: "raw" }]) expect(createReviewEvidence({ ...second, ...change })).toBeUndefined();
  const unrelated = JSON.stringify({ files: [{ path: "unrelated", annotatedDiff: "+val other = 1" }] });
  expect(createReviewEvidence({ ...second, userPrompt: unrelated })!.prompt).toBe(unrelated);
});

test("limits added UTF-8 bytes, per-file rows, duplicate diff lines and partial tool results", () => {
  const prompt = JSON.stringify({ files: [{ path: "0.kt", annotatedDiff: "[H1] +1 | fun releaseTracks()" }] });
  const options = { ...source, repoDir: "limits", userPrompt: prompt };
  const first = createReviewEvidence(options)!;
  for (let i = 0; i < 20; i++) first.record("read_file", { path: i + ".kt" }, ("fun releaseTracks() // " + "字".repeat(150) + "\n").repeat(10));
  first.record("read_file", { path: "partial.kt" }, " ".repeat(23998) + "fun releaseTracks()");
  const result = createReviewEvidence({ ...options, reviewCallId: "b" })!.prompt;
  const rows = JSON.parse(result).sharedEvidence;
  expect(rows.length).toBeGreaterThan(4);
  expect(rows.length).toBeLessThanOrEqual(14);
  expect(Buffer.byteLength(result) - Buffer.byteLength(prompt)).toBeLessThanOrEqual(4096);
  for (const row of rows) {
    expect(rows.filter(other => row.path === other.path).length).toBeLessThanOrEqual(4);
    expect(row.path).not.toBe("partial.kt");
    expect(row.path === "0.kt" && row.line === 1).toBe(false);
  }
});

test("agent injects successful returned Git lines, never raw agent output or unrequested blob ranges", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "review-shared-"));
  const env = fixtureAdapterEnv({ HOME: repoDir, USERPROFILE: repoDir, GIT_CONFIG_NOSYSTEM: "1" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    { cwd: repoDir, encoding: "utf8", env }).trim();
  try {
    git("init", "-q");
    writeFileSync(join(repoDir, "media.kt"), "class UnseenManager\nfun releaseTracks() {}\n");
    git("add", ".");
    git("commit", "-qm", "snapshot");
    const sha = git("rev-parse", "HEAD");
    const fields = { model: "test", baseUrl: "https://example.test", apiKey: "fake", timeoutMs: 5000 };
    const opts = { ...source, repoDir, env, headSha: sha, baseSha: sha, systemPrompt: "review", jsonSchema: {},
      agentRunnerOverride: async request => {
        const client = new Client({ name: "test", version: "1" });
        const { url, token } = request.mcp!;
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: "Bearer " + token } },
          }));
          await client.callTool({ name: "read_file", arguments: { path: "media.kt", startLine: 2 } });
          await client.callTool({ name: "read_file", arguments: { path: "missing.kt" } });
        } finally { await client.close(); }
        return '{"summary":"untrusted model conclusion"}';
      },
    } as InvokeReviewEngineOptions;
    await invokeAgentReview(opts, "claude", fields);
    await invokeAgentReview({ ...opts, reviewCallId: "next", userPrompt: JSON.stringify({
      files: [{ path: "caller.kt", annotatedDiff: "+UnseenManager().releaseTracks()" }],
    }), agentRunnerOverride: async request => {
      expect(request.system).toContain("Reuse sharedEvidence");
      expect(request.prompt).not.toContain("untrusted model conclusion");
      expect(JSON.parse(request.prompt).sharedEvidence).toEqual([
        { path: "media.kt", line: 2, symbol: "releaseTracks", text: "fun releaseTracks() {}", tool: "read_file" },
      ]);
      return "{}";
    } }, "claude", fields);
  } finally { rmSync(repoDir, { recursive: true, force: true }); }
});
