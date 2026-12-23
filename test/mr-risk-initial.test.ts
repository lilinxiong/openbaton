import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixtureAdapterEnv } from "./home.js";
import { CONFIG_SCHEMA_VERSION, normalizeMrConfig } from "../src/lib/config.js";
import { saveModelLimits } from "../src/lib/providers/model-limit-cache.js";
import { runRiskInitial } from "../src/lib/mr/reviewer/risk-initial.js";
import type { InitialPart } from "../src/lib/mr/reviewer/risk-initial-schema.js";
import type { RiskOptions, RiskEvidence, RiskAssessment } from "../src/lib/mr/reviewer/risk-contract.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const evidence: RiskEvidence = { related: () => [], record() {}, forPaths: () => ({}) };
const baseUrl = "https://mock.invalid/v1";
const ok = ({ id }: InitialPart) => ({ id, p: "ok", s: "检查完成" });
function fixture(patches: string[], reply: (files: InitialPart[], prompt: string, signal?: AbortSignal) => unknown) {
  const home = mkdtempSync(join(tmpdir(), "baton-risk-"));
  homes.push(home);
  const env = fixtureAdapterEnv({ HOME: home, BATON_HOME: join(home, ".baton") });
  const calls: InitialPart[][] = [];
  const completed: RiskAssessment[] = [];
  let speed = false;
  const dirtyFiles = patches.map((annotatedPatch, i) => ({
    file: { path: i + ".ts", oldPath: i + ".ts", status: "M", plus: 1, minus: 0, patch: annotatedPatch },
    annotatedPatch, fingerprint: String(i), patchBytes: Buffer.byteLength(annotatedPatch), isLfs: false,
  }));
  const options: RiskOptions = {
    env, dirtyFiles, stageDir: home,
    riskBudget: { startedAt: Date.now(), reviewUntil: Date.now() + 180000, deadlineAt: Date.now() + 300000 },
    timeoutMs: 5000, idleTimeoutMs: 5000, totalTimeoutMs: 5000,
    mrMeta: { canonicalUrl: "https://github.com/org/repo/pull/1", files: dirtyFiles.map(f => f.file), baseSha: "a", headSha: "b" },
    config: {
      schema_version: CONFIG_SCHEMA_VERSION, cli: {},
      mr: { ...normalizeMrConfig({}), custom_prompt: "检查释放顺序", funnel: {
        l0_enabled: true, l1_enabled: true, filter_categories: ["doc_only"], custom_prompt: "忽略测试文件",
      } },
      providers: { mock: {
        id: "mock", name: "Mock", preset: "custom", protocol: "openai-compatible",
        base_url: baseUrl, models: ["m"], review_models: ["m"], execution_models: [], investigation_models: [],
        implementation_models: [], triage_models: [], allowed_hosts: ["github.com"], max_concurrency: 3,
        disclaimer_accepted_at: "2026-01-01T00:00:00.000Z", mr_enabled: true, agent_runtime: "codex",
      } },
    },
    secrets: { hostTokens: {}, hostCookies: {}, engineApiKeys: { "provider:mock": "mock-key" } },
    engine: {
      id: "provider:mock", name: "Mock", providerId: "mock", kind: "api-key", protocol: "openai-compatible",
      model: "m", candidateModels: ["m"], available: true, enabled: true, baseUrl, useProxy: false,
    },
    emit(event) { if (event.type === "token_speed" && event.stage === "prefilter") speed = true; },
    fetchOverride: async (_, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.tools, undefined);
      const files = JSON.parse(request.messages.at(-1).content).files;
      calls.push(files);
      const payload = await reply(files, request.messages[0].content, init?.signal);
      if (payload instanceof Response) return payload;
      const content = JSON.stringify({ files: payload });
      const chunk = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    },
  };
  const run = () => runRiskInitial(options, evidence, item => completed.push(item));
  return { options, env, calls, completed, run, speed: () => speed };
}

test("plain initial review checks anchors, custom filters and unresolved risks, retries only invalid rows", async () => {
  const patch = "[H1] +5 | close()\n[H1] -3 | open()";
  let first = true;
  const f = fixture([patch, patch, patch, patch], (files, prompt) => {
    assert.match(prompt, /检查释放顺序/);
    assert.match(prompt, /忽略测试文件/);
    if (!first) return files.map(ok);
    first = false;
    return [
      { id: files[0].id, p: "medium", s: "删除初始化", f: ["缺少初始化"], y: ["open"], q: ["上游已初始化？"],
        d: [{ h: 1, line: -3, risk: "high", title: "未初始化", reason: "读取失败", fix: "恢复初始化" }] },
      { ...ok(files[1]), p: "custom_exclusion" }, { ...ok(files[2]), p: "doc_only" },
      { ...ok(files[3]), p: "rename_or_move" },
    ];
  });
  await f.run();
  assert.equal(f.speed(), true);
  assert.deepEqual(f.calls.map(c => c.length), [4, 1]);
  assert.equal(f.completed.length, 4);
  const [firstItem, second, third, fourth] = f.completed;
  assert.equal(firstItem.findings[0].oldLine, 3);
  assert.equal(firstItem.findings[0].codeSnippet, "open()");
  assert.deepEqual(firstItem.questions, ["上游已初始化？"]);
  assert.equal(firstItem.priority, "high");
  assert.ok(second.excluded && third.excluded && !fourth.excluded);
});

test("noisy metadata and contradictory ok rows retain risks without retrying", async () => {
  const f = fixture(["a", "b", "c"], files => [
    { ...ok(files[0]), y: [" leave ", { h: 7, line: 219, symbol: " join " }, null, " "],
      f: [" 释放前解绑 ", {}, 1], q: ["是否先解绑？"] },
    { ...ok(files[1]), y: null, f: {}, d: [
      { line: 99, src: "leave()", risk: "high", title: "未解绑", reason: "回调越界", fix: "解绑" },
    ] },
    { ...ok(files[2]), p: "medium", y: [{}], q: [{ q: "是否先释放？" }] },
  ]);
  await f.run();
  assert.equal(f.calls.length, 1);
  const [a, b, c] = f.completed;
  assert.deepEqual(a.symbols, ["leave", "join"]);
  assert.deepEqual(a.facts, ["释放前解绑"]);
  assert.deepEqual(a.questions, ["是否先解绑？"]);
  assert.equal(a.priority, "medium");
  assert.equal(b.priority, "high");
  assert.match(b.questions[0], /未解绑/);
  assert.deepEqual(c.questions, ["是否先释放？"]);
  assert.ok(f.completed.every(item => !item.excluded));
});

test("invalid issue fields and exclusions with questions still require retry", async () => {
  const f = fixture(["a", "b", "c"], files => files.map(file => ({
    ...ok(file), y: [{}], ...[
      { q: [" "] }, { d: [{ risk: "high" }] }, { p: "doc_only", q: ["需核验"] },
    ][Number(file.path[0])],
  })));
  await assert.rejects(f.run(), /missing or invalid for 3 files/);
  assert.equal(f.completed.length, 0);
});

test("missing, ambiguous and malformed rows never imply a clean result", async () => {
  const f = fixture(["a", "b", "c", "d"], files => files.flatMap(file => {
    if (file.path === "0.ts") return [ok(file)];
    if (file.path === "1.ts") return [ok(file), ok(file)];
    if (file.path === "2.ts") return [{ ...ok(file), p: "high" }];
    return [];
  }));
  await assert.rejects(f.run(), /missing or invalid for 3 files/);
  assert.deepEqual(f.completed.map(row => row.file.file.path), ["0.ts"]);
  assert.equal(f.calls.flat().filter(file => file.path === "0.ts").length, 1);
});

test("context-sensitive splitting preserves exact annotated text and merges results in source order", async () => {
  const patch = "[H1] +1 | " + "😄中文\t".repeat(6000);
  const f = fixture([patch], files => files.map(({ id, part }) => ({
    id, s: String(part), p: part === 1 ? "doc_only" : "ok", y: ["Open"],
  })));
  saveModelLimits("mock", baseUrl, new Map([["m", { context: 8192 }]]), f.env);
  await f.run();
  const inputs = f.calls.flat().sort((a, b) => a.part - b.part);
  assert.ok(inputs.length > 1);
  assert.ok(inputs.every(part => part.annotatedPatch.startsWith("[H1]\n+1|")));
  assert.equal(inputs.map(part => part.annotatedPatch.slice("[H1]\n+1|".length)).join(""), patch.slice("[H1] +1 | ".length));
  assert.equal(f.completed.length, 1);
  assert.equal(f.completed[0].summary, inputs.map(row => row.part).join("；"));
  assert.deepEqual(f.completed[0].symbols, ["Open"]);
  assert.ok(!f.completed[0].excluded);
});

test("510 synthetic files use three provider slots and retain every input", async () => {
  let active = 0, peak = 0;
  const f = fixture(Array(510).fill("x".repeat(6000)), async files => {
    peak = Math.max(++active, peak);
    await delay(3);
    active--;
    return files.map(ok);
  });
  await f.run();
  assert.equal(f.completed.length, 510);
  assert.equal(new Set(f.calls.flat().map(file => file.id)).size, 510);
  assert.equal(peak, 3);
  assert.ok(f.calls.length <= 25);
  const first = f.calls.filter(files => Number(files[0].id) <= 12);
  assert.equal(first.length, 3);
  assert.ok(first.every(files => files.length <= 6 && Buffer.byteLength(JSON.stringify(files)) <= 32 * 1024));
  assert.ok(f.calls.every(files => files.length <= 24 && Buffer.byteLength(JSON.stringify(files)) <= 160 * 1024));
});

test("abort stops review before starting any request", async () => {
  const f = fixture(["a"], files => files.map(ok));
  f.options.signal = AbortSignal.abort();
  await assert.rejects(f.run(), { name: "AbortError" });
  assert.equal(f.calls.length, 0);
});

test("time budget increases batch size without exceeding known output limits", async () => {
  const patches = Array(90).fill("tiny");
  const normal = fixture(patches, files => files.map(ok));
  const short = fixture(patches, files => files.map(ok));
  short.options.riskBudget.reviewUntil = Date.now() + 20_000;
  saveModelLimits("mock", baseUrl, new Map([["m", { output: 3200 }]]), short.env);
  await normal.run();
  await short.run();
  assert.ok(normal.calls.length > short.calls.length);
  assert.equal(Math.max(...short.calls.map(call => call.length)), 20);
  assert.equal(short.completed.length, 90);
});

test("a provider refusing an oversized single patch triggers lossless re-splitting", async () => {
  const patch = "[H1] +1 | a\n[H1] +2 | b";
  const f = fixture([patch], files => {
    if (files[0].annotatedPatch === "[H1]\n+1|a\n+2|b") {
      return new Response(JSON.stringify({ error: { message: "maximum context length exceeded" } }),
        { status: 413, headers: { "content-type": "application/json" } });
    }
    return files.map(ok);
  });
  await f.run();
  assert.equal(f.completed.length, 1);
  assert.equal(f.calls.slice(1).flat().map(item => item.annotatedPatch.replace("[H1]\n", "")).join(""), "+1|a\n+2|b");
});

test("an individual timeout splits only that batch while later requests continue", async () => {
  let interrupted = false;
  const f = fixture(Array(40).fill("a"), async (files, _, signal) => {
    if (files[0].id === "1" && files.length === 6) {
      await new Promise<void>((_, reject) => signal!.addEventListener("abort", () => {
        interrupted = true;
        reject(signal!.reason);
      }, { once: true }));
    }
    return files.map(ok);
  });
  f.options.timeoutMs = 200;
  await f.run();
  assert.ok(interrupted);
  assert.equal(f.completed.length, 40);
  assert.deepEqual(f.calls.filter(batch => batch[0].id === "1").map(batch => batch.length), [6, 3]);
});

test("permanent network failure leaves only the affected paths incomplete", async () => {
  const f = fixture(Array(38).fill("a"), files => {
    if (files[0].id === "1") throw new Error("connection reset");
    return files.map(ok);
  });
  f.options.config.providers.mock.max_concurrency = 1;
  await assert.rejects(f.run(), /missing or invalid for 3 files/);
  assert.equal(f.completed.length, 35);
  assert.ok(f.completed.some(item => item.file.file.path === "37.ts"));
});

test("an expired absolute deadline cannot be extended by a request timeout", async () => {
  const f = fixture(["a"], files => files.map(ok));
  f.options.riskBudget.deadlineAt = Date.now() - 1;
  await assert.rejects(f.run(), { name: "TimeoutError" });
  assert.equal(f.calls.length, 0);
});

test("warmup favors complete files and the byte ceiling also applies to very large context models", async () => {
  const patch = "x".repeat(500_000);
  const f = fixture([patch, ...Array(30).fill("small")], files => files.map(ok));
  saveModelLimits("mock", baseUrl, new Map([["m", { context: 1_000_000 }]]), f.env);
  await f.run();
  assert.ok(f.calls.slice(0, 3).every(batch => batch.every(file => file.path !== "0.ts")));
  assert.ok(f.calls.every(batch => Buffer.byteLength(JSON.stringify(batch)) < 160 * 1024));
  const large = f.calls.flat().filter(file => file.path === "0.ts").sort((a, b) => a.part - b.part);
  assert.equal(large.map(part => part.annotatedPatch).join(""), patch);
  assert.equal(f.completed.length, 31);
});

test("single-key question wrappers are normalized and other object shapes stay unresolved", async () => {
  const f = fixture(["a", "b", "c"], (files, prompt) => {
    assert.match(prompt, /"q":\["离房后/);
    return files.map(file => ({
      ...ok(file), p: "medium",
      q: file.path === "0.ts" ? [{ q: "需核验释放顺序" }] :
        file.path === "1.ts" ? [{ q: "问题", extra: true }] : [{ text: "未知" }],
    }));
  });
  await assert.rejects(f.run(), /missing or invalid for 2 files/);
  assert.equal(f.completed.length, 1);
  assert.deepEqual(f.completed[0].questions, ["需核验释放顺序"]);
});

test("compact patch preserves indentation, contextual text, hunk headers, and signed line anchors", async () => {
  const patch = [
    "[H1] @@ -7,2 +7,1 @@ run", "[H1] 7 7 | \t+41| literal", "[H1] -8 |   old(foo)",
    "[H2] @@ -40 +40,2 @@", "[H2] 40 40 | [H2] +5 | data", "[H2] +41 |   close()  ", "[H2] +42 | ",
  ].join("\n");
  const issue = { risk: "high", title: "未初始化", reason: "读取失败", fix: "恢复初始化" };
  const f = fixture([patch], files => files.map(({ id }) => ({
    id, p: "high", s: "检查", d: [
      { ...issue, line: -8, src: "old(foo)" }, { ...issue, line: "+41", src: "close()" },
      { ...issue, line: 40, src: "data" }, { ...issue, line: 41, src: "open()" }, { ...issue, line: -41, src: "close()" },
    ],
  })));
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0].annotatedPatch, [
    "[H1] @@ -7,2 +7,1 @@ run", " \t+41| literal", "-8|  old(foo)",
    "[H2] @@ -40 +40,2 @@", " [H2] +5 | data", "+41|  close()  ", "+42|",
  ].join("\n"));
  const { findings, questions } = f.completed[0];
  assert.deepEqual(findings.map(item => [item.hunk, item.oldLine ?? item.newLine, item.codeSnippet]),
    [[1, 8, "  old(foo)"], [2, 41, "  close()  "]]);
  assert.equal(questions.length, 3);
  for (const question of questions) assert.match(question, /high.*未初始化.*读取失败.*恢复初始化/);
});

test("fragment anchors must be visible locally and duplicate signed lines stay questions", async () => {
  const patch = "[H3] +5 | " + "x".repeat(40000) + "end\n[H3] +6 | done()\n[H4] +6 | done()";
  const issue = { risk: "high", title: "风险", reason: "证据", fix: "修复" };
  const f = fixture([patch], files => files.map(({ id, part, parts }) => ({
    id, p: part === 1 || part === parts ? "high" : "ok", s: "检查",
    d: part === 1 ? [{ ...issue, line: 5, src: "end" }] : part === parts ?
      [{ ...issue, line: 5, src: "end" }, { ...issue, line: 6, src: "done()" }] : [],
  })));
  await f.run();
  assert.ok(f.calls.length > 1);
  assert.equal(f.completed[0].questions.length, 2);
  assert.equal(f.completed[0].findings.length, 1);
  assert.equal(f.completed[0].findings[0].hunk, 3);
});
