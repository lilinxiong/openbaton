import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentCheckpoints } from "../src/lib/mr/reviewer/agent-checkpoint.js";
import * as agent from "../src/lib/agent/index.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { streamReviewMr } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { collectStream, makeTwoEngineConfig, mrIncrementalFiles as files, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

const verdict = (path: string) => JSON.stringify({ type: "file_reviewed", path, risk: "none" });
const finding = (path: string) => JSON.stringify({ type: "finding", path, hunk: 1, side: "new", newLine: 2, reason: "risk", risk: "medium" });

test("agent confirms a file before failure, restores only that file and suppresses final-answer replay", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-mr-checkpoint-"));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const store = await openMrStore({ env });
  const [a, b] = files;
  const config = makeTwoEngineConfig({ kimiEnabled: false });
  config.providers!.ds.agent_runtime = "claude";
  const secrets = { engineApiKeys: { "provider:ds": "fixture-key" }, hostCookies: {}, hostTokens: {} };
  const calls: string[][] = [];
  const cached = (file: typeof a) => store.getEngineReview({
    canonicalUrl, path: file.path, fingerprint: computeFileFingerprint(canonicalUrl, file), engineId: "provider:ds",
  });
  const run = (retryEngineId?: string) => collectStream(streamReviewMr({
    canonicalUrl, baseSha: "base", headSha: "head", files, config, secrets, store, env,
    ...(retryEngineId ? { incremental: true, retryEngineId } : {}),
  }));
  const mock = spyOn(agent, "runAgent").mockImplementation(async (_, req) => {
    calls.push(JSON.parse(req.prompt).files.map((file: { path: string }) => file.path));
    if (calls.length > 1) {
      const text = finding(b.path) + "\n" + verdict(b.path);
      req.onTextDelta?.(text);
      req.onTextBlockEnd?.();
      expect(cached(b)?.items[0]?.reason).toBe("risk");
      return text;
    }
    req.onTextDelta?.(verdict(b.path) + "\n", "commentary");
    req.onTextBlockEnd?.();
    req.onTextDelta?.("Example:\n" + verdict(b.path) + "\n");
    req.onTextBlockEnd?.();
    req.onTextDelta?.("<think>\n" + verdict(b.path) + "\n</think>");
    req.onTextBlockEnd?.();
    req.onTextDelta?.(finding(b.path) + "\n" + verdict(a.path).slice(0, 12));
    expect(cached(a)).toBeNull();
    req.onTextDelta?.(verdict(a.path).slice(12) + "\n" + verdict(b.path).slice(0, -1));
    expect(cached(a)?.items[0]?.risk).toBe("none");
    throw new Error("fixture interruption");
  });
  try {
    const first = await run();
    expect(first.events.some(e => e.type === "engine_error" && e.error.includes("fixture interruption"))).toBe(true);
    expect(cached(a)?.items[0]?.risk).toBe("none");
    expect(cached(b)).toBeNull();
    const retry = await run("provider:ds");
    expect(calls[1]).toEqual([b.path]);
    expect(retry.events.filter(e => e.type === "engine_file_done")).toHaveLength(1);
    expect(retry.events.filter(e => e.type === "engine_finding")).toHaveLength(1);
    expect(cached(b)?.items).toHaveLength(1);
  } finally {
    mock.mockRestore();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("retains earlier findings when the final message contains only outstanding verdicts", () => {
  const chunks: string[] = [];
  const stream = createAgentCheckpoints(["a", "b"], chunk => chunks.push(chunk));
  stream.push(verdict("a") + "\n" + finding("b") + "\n");
  stream.endBlock();
  expect(chunks).toEqual([verdict("a") + "\n"]);
  stream.finish(verdict("b") + "\n" + verdict("a"));
  expect(chunks).toEqual([verdict("a") + "\n", finding("b") + "\n" + verdict("b") + "\n"]);
});

test("ignores out-of-scope records, fenced examples and late SDK callbacks", () => {
  const chunks: string[] = [];
  const stream = createAgentCheckpoints(["dir/a"], chunk => chunks.push(chunk));
  for (const text of [verdict("a"), verdict("other/a"), "```json\n" + verdict("dir/a") + "\n```", '{"type":"file_reviewed","path":"dir/a"}']) {
    stream.push(text);
    stream.endBlock();
  }
  stream.push(verdict("dir/a"));
  stream.close();
  stream.endBlock();
  stream.push(verdict("dir/a") + "\n");
  expect(chunks).toEqual([]);
});

const reviewed = (path: string, risk = "none") =>
  JSON.stringify({ type: "file_reviewed", path, risk, summary: "Reviewed" });

test("Codex delivers five independent commentary reviews before its sixth final-answer review", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-codex-checkpoint-"));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const store = await openMrStore({ env });
  const config = makeTwoEngineConfig({ kimiEnabled: false, synthesizerEnabled: false });
  config.providers!.ds.agent_runtime = "codex";
  const batch = Array.from({ length: 6 }, (_, i) => ({
    ...files[0], path: `src/${i}.ts`, oldPath: `src/${i}.ts`,
  }));
  const [first, ...rest] = batch;
  const mock = spyOn(agent, "runAgent").mockImplementation(async (_, req) => {
    expect(req.system).toContain("一次业务链审阅");
    expect(req.system).toContain("每个 hunk");
    expect(req.system).toContain("具体风险缺少能改变判断的证据");
    expect(req.system).toContain("同一条消息内连续输出其全部 finding");
    expect(req.system).toContain("恰好一行 file_reviewed");
    expect(req.system).not.toContain("你将获得完整 MR 文件清单");
    for (const file of batch.slice(0, 5)) {
      const text = file === first ? finding(file.path) + "\n" + reviewed(file.path, "medium") : reviewed(file.path);
      req.onTextDelta?.(text.slice(0, 12), "commentary");
      req.onTextDelta?.(text.slice(12), "commentary");
      req.onTextBlockEnd?.();
    }
    expect(store.listEngineReviews({ canonicalUrl })).toHaveLength(5);
    const final = reviewed(rest[4].path) + '\n{"type":"summary","summary":"Complete"}';
    req.onTextDelta?.(final, "final_answer");
    req.onTextBlockEnd?.();
    return final;
  });
  try {
    const { events } = await collectStream(streamReviewMr({
      canonicalUrl, baseSha: "base", headSha: "head", config, store, env, files: batch,
      secrets: { engineApiKeys: { "provider:ds": "fixture-key" }, hostCookies: {}, hostTokens: {} },
    }));
    expect(events.filter(e => e.type === "engine_error")).toHaveLength(0);
    expect(events.filter(e => e.type === "engine_file_done")).toHaveLength(6);
    expect(events.filter(e => e.type === "engine_finding")).toHaveLength(1);
    expect(store.listEngineReviews({ canonicalUrl })).toHaveLength(6);
  } finally {
    mock.mockRestore();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("commentary must be self-contained, scoped and valid through the end of its block", () => {
  const chunks: string[] = [];
  const stream = createAgentCheckpoints(["a", "b"], chunk => chunks.push(chunk));
  for (const text of [
    verdict("a"), reviewed("a", "invalid"), reviewed("unknown"), "Example:\n" + reviewed("a"),
    reviewed("a") + "\nExplanation", "<think>\n" + reviewed("a") + "\n</think>",
    reviewed("a") + "\n" + finding("b"), finding("a"), reviewed("a") + "\n" + reviewed("other"),
    reviewed("a") + "\n" + reviewed("b").slice(0, -1),
  ]) {
    stream.push(text + "\n", "commentary");
    stream.endBlock();
  }
  expect(chunks).toEqual([]);
  const block = finding("a") + "\n" + reviewed("a", "medium") + "\n";
  stream.push(block, "commentary");
  expect(chunks).toEqual([]);
  stream.endBlock();
  stream.push(block, "final_answer");
  stream.endBlock();
  stream.finish(block);
  expect(chunks).toEqual([block]);
});
