import { afterAll, expect, spyOn, test } from "bun:test";
import * as engines from "../src/lib/mr/engines.js";
import { makeTwoEngineConfig } from "./helpers/batch-a-mr-reviewer.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureAdapterEnv } from "./home.js";
import { formatAnnotatedPatchForPrompt } from "../src/lib/mr/context.js";
import { verifyRiskGroup } from "../src/lib/mr/reviewer/risk-verify.js";
import type { RiskAssessment, RiskEvidence, RiskOptions } from "../src/lib/mr/reviewer/risk-contract.js";
import type { CliRunRequest } from "../src/lib/mr/engines.js";

const home = mkdtempSync(join(tmpdir(), "risk-verify-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function assessment(path: string, ...questions: string[]): RiskAssessment {
  const file = { path, oldPath: path, status: "M", patch: "@@ -7 +7 @@\n-await flush()\n+flush()", plus: 1, minus: 1 };
  const annotatedPatch = formatAnnotatedPatchForPrompt(file);
  return {
    file: { file, annotatedPatch, isLfs: false, patchBytes: annotatedPatch.length, fingerprint: path },
    questions, model: "first", priority: "high", findings: [], summary: "initial", facts: [], symbols: ["flush"],
  };
}

function setup(reply: (req: CliRunRequest) => unknown): RiskOptions {
  const now = Date.now();
  return {
    engine: { id: "fixture", name: "fixture", kind: "local-cli", command: "mock", cliPreset: "custom",
      enabled: true, available: true, candidateModels: [], model: "verify" },
    config: {} as RiskOptions["config"], stageDir: home, env: fixtureAdapterEnv({ HOME: home }), dirtyFiles: [], emit() {},
    timeoutMs: 5000, totalTimeoutMs: 5000, idleTimeoutMs: 5000,
    riskBudget: { startedAt: now, deadlineAt: now + 9000, reviewUntil: now + 6000 },
    mrMeta: { canonicalUrl: "https://github.com/test/project/pull/1", headSha: "head", baseSha: "base", files: [] },
    async cliRunnerOverride(req) {
      const output = await reply(req);
      return { exitCode: 0, stdout: typeof output === "string" ? output : JSON.stringify(output), stderr: "" };
    },
  };
}
const evidence: RiskEvidence = {
  related: () => [], record() {}, forPaths: paths => paths.map(path => ({ path, symbols: ["flush"] })),
};
const confirmed = { id: "Q1", verdict: "confirmed", risk: "high", side: "old", line: 7,
  codeSnippet: "await flush()", reason: "丢失等待会提前退出", suggestion: "恢复等待" };
const rejected = { ...confirmed, id: "Q2", verdict: "rejected", risk: "none", side: "new",
  codeSnippet: "flush()", reason: "仍有 flush 调用", suggestion: "", counterEvidence: "await flush()" };

test("verify targets only open questions and maps out-of-order decisions to exact lines", async () => {
  const first = assessment("a", "等待？");
  first.findings.push({ hunk: 1, risk: "low", reason: "existing", suggestion: "fix" });
  const second = assessment("b", "遗漏调用？", "调用者？");
  const clean = assessment("clean");
  let data;
  const result = await verifyRiskGroup(setup(req => {
    data = JSON.parse(req.stdin.split("\n---\n").at(-1)!);
    return { items: [rejected, { ...confirmed, id: "Q3", verdict: "needs_verification" }, confirmed] };
  }), [first, second, clean], evidence);
  expect(data.files.map(f => f.path)).toEqual(["a", "b"]);
  expect(data.reviewTask.evidence).toEqual(evidence.forPaths(["a", "b"]));
  expect(result[0].questions).toEqual([]);
  expect(result[0].findings).toEqual([first.findings[0], expect.objectContaining({ oldLine: 7, hunk: 1, risk: "high" })]);
  expect(first.findings.length).toBe(1);
  expect(result[1].questions).toEqual(["调用者？"]);
  expect(result[1].summary).toContain(rejected.reason);
  expect(result[2]).toBe(clean);
});

test("duplicate, missing, conflicting, malformed or ungrounded responses never clear questions", async () => {
  const items = [assessment("a", "a", "b", "c", "d", "e", "f")];
  for (const output of [{ items: [
    confirmed, { id: "Q1" }, { ...rejected, codeSnippet: "unrelated" }, { ...rejected, id: "Q3", line: 23 },
    { ...rejected, id: "Q4", risk: "high" }, { ...confirmed, id: "Q5", reason: " " }, { ...confirmed, id: "Q7" },
  ] }, "invalid", "draft " + JSON.stringify({ items: [confirmed] })]) {
    expect(await verifyRiskGroup(setup(() => output), items, evidence)).toEqual(items);
  }
  expect(await verifyRiskGroup(setup(() => { throw Error("provider failed"); }), items, evidence)).toEqual(items);
});

test("bounded excerpt retains late matching lines, excess questions stay open", async () => {
  const item = assessment("large", ...Array(7).fill("flush?"));
  item.file.annotatedPatch = "[H1] +1 | unrelated()\n".repeat(1000) + item.file.annotatedPatch;
  let target;
  const [result] = await verifyRiskGroup(setup(req => {
    target = JSON.parse(req.stdin.split("\n---\n").at(-1)!).files[0];
    return { items: Array.from({ length: 7 }, (_, i) => ({ ...confirmed, id: "Q" + (i + 1) })) };
  }), [item], evidence);
  expect(target.partial).toBe(true);
  expect(target.annotatedDiff).toContain("await flush()");
  expect(target.annotatedDiff.length).toBeLessThanOrEqual(8000);
  expect(target.questions.length).toBe(6);
  expect(result.questions).toHaveLength(1);
  expect(result.findings).toHaveLength(1);
});

test("deadline skips calls and timeout leaves unanswered questions even with an unresponsive driver", async () => {
  const items = [assessment("a", "等待？")];
  let driverSignal: AbortSignal;
  const options = setup(req => {
    driverSignal = req.signal!;
    return new Promise(() => {});
  });
  options.riskBudget.reviewUntil = Date.now();
  expect(await verifyRiskGroup(options, items, evidence)).toEqual(items);
  expect(driverSignal).toBeUndefined();
  options.riskBudget.reviewUntil = Date.now() + 50;
  expect(await verifyRiskGroup(options, items, evidence)).toEqual(items);
  expect(driverSignal.aborted).toBe(true);
});

test("user cancellation propagates before dispatch and during a request", async () => {
  const controller = new AbortController();
  const options = setup(() => {
    controller.abort("stop");
    return { items: [confirmed] };
  });
  options.signal = controller.signal;
  for (let i = 0; i < 2; i++) {
    await expect(verifyRiskGroup(options, [assessment("a", "等待？")], evidence)).rejects.toMatchObject({ name: "AbortError" });
  }
});

test("compact verification preserves context, indentation and hunk anchors without repeating target questions", async () => {
  const item = assessment("a", "等待？");
  item.file.file.patch = "@@ -1 +1 @@\n-first\n+second\n@@ -6,2 +6,2 @@ fn\n context\n-  await flush()\n+  flush()";
  item.file.annotatedPatch = formatAnnotatedPatchForPrompt(item.file.file);
  const rows = [
    { path: "a", assessment: { facts: ["fact"], questions: ["等待？", "其他？"] } },
    { path: "b", assessment: { questions: ["等待？"] } },
  ];
  let data;
  const [result] = await verifyRiskGroup(setup(req => {
    data = JSON.parse(req.stdin.split("\n---\n").at(-1)!);
    return { items: [confirmed] };
  }), [item], { ...evidence, forPaths: () => rows });
  expect(data.files[0].partial).toBe(false);
  expect(data.files[0].annotatedDiff).toBe("@@ -1 +1 @@\n-1|first\n+1|second\n@@ -6,2 +6,2 @@ fn\n context\n-7|  await flush()\n+7|  flush()");
  expect(data.reviewTask.evidence).toEqual([
    { path: "a", assessment: { facts: ["fact"], questions: ["其他？"] } }, rows[1],
  ]);
  expect(rows[0].assessment.questions).toEqual(["等待？", "其他？"]);
  expect(result.findings[0]).toMatchObject({ oldLine: 7, hunk: 2, codeSnippet: "  await flush()" });
});

function apiSetup() {
  const options = setup(() => {});
  options.config = makeTwoEngineConfig();
  options.config.providers!.ds.agent_runtime = "claude";
  options.engine = { id: "provider:ds", kind: "api-key", name: "mock", enabled: true,
    available: true, candidateModels: ["m"], model: "m" };
  return options;
}

function answer(...items: unknown[]) {
  return { model: "m", parsed: { items }, rawText: JSON.stringify({ items }) };
}

test("agent receives the specific unresolved question and missing fact after the tool-free pass", async () => {
  const options = apiSetup();
  const mock = spyOn(engines, "invokeReviewEngine").mockImplementation(async req =>
    req.plainModelOnly ? answer({ ...confirmed, verdict: "needs_verification", reason: "需要调用者的退出条件" })
      : answer(confirmed));
  try {
    const result = await verifyRiskGroup(options, [assessment("a", "first")], evidence);
    expect(mock.mock.calls).toHaveLength(2);
    const [[direct], [agent]] = mock.mock.calls;
    expect(direct).not.toHaveProperty("fastEvidencePass");
    expect(direct.riskToolBudget).toBeUndefined();
    expect(direct.systemPrompt).toContain("禁止凭缺失信息排除");
    expect(agent.reviewPaths).toEqual(["a"]);
    expect(agent.riskToolBudget?.maxTurns).toBe(5);
    expect(JSON.parse(agent.userPrompt).files[0].questions[0].priorGap).toBe("需要调用者的退出条件");
    expect(result[0].findings).toHaveLength(1);
    expect(result[0].questions).toEqual([]);
  } finally { mock.mockRestore(); }
});

test("multi-file or multi-question groups get a single full-budget agent pass", async () => {
  const options = apiSetup();
  const mock = spyOn(engines, "invokeReviewEngine").mockResolvedValue(
    answer(confirmed, { ...rejected, line: 99 }));
  try {
    for (const items of [[assessment("a", "first"), assessment("b", "bad anchor")],
      [assessment("a", "first", "bad anchor")]]) {
      mock.mockClear();
      const result = await verifyRiskGroup(options, items, evidence);
      expect(mock.mock.calls).toHaveLength(1);
      const [[agent]] = mock.mock.calls;
      expect(agent.plainModelOnly).toBeUndefined();
      expect(agent.riskToolBudget?.maxCalls).toBe(12);
      expect(agent.totalTimeoutMs).toBeGreaterThan(4500);
      expect(result[0].findings).toHaveLength(1);
      expect(result.at(-1)?.questions).toEqual(["bad anchor"]);
    }
  } finally { mock.mockRestore(); }
});

test("fully resolved direct pass and API without agent each use one call", async () => {
  const options = apiSetup();
  const mock = spyOn(engines, "invokeReviewEngine").mockResolvedValueOnce(answer(confirmed)).mockResolvedValueOnce(answer());
  try {
    const items = [assessment("a", "first")];
    expect((await verifyRiskGroup(options, items, evidence))[0].questions).toEqual([]);
    delete options.config.providers!.ds.agent_runtime;
    expect(await verifyRiskGroup(options, items, evidence)).toEqual(items);
    expect(mock.mock.calls.map(([req]) => req.plainModelOnly)).toEqual([true, true]);
  } finally { mock.mockRestore(); }
});

test("a stalled evidence pass reserves time for the agent within the original total timeout", async () => {
  const options = apiSetup();
  options.totalTimeoutMs = 300;
  const mock = spyOn(engines, "invokeReviewEngine").mockImplementation(async req =>
    req.plainModelOnly ? new Promise<never>(() => {}) : answer(confirmed));
  try {
    const result = await verifyRiskGroup(options, [assessment("a", "first")], evidence);
    const [[direct], [agent]] = mock.mock.calls;
    expect(direct.signal?.aborted).toBe(true);
    expect(direct.timeoutMs).toBeLessThanOrEqual(150);
    expect(agent.totalTimeoutMs).toBeLessThan(175);
    expect(result[0].questions).toEqual([]);
  } finally { mock.mockRestore(); }
});

test("rejection without independently cited counterevidence remains pending for the agent", async () => {
  const options = apiSetup();
  const mock = spyOn(engines, "invokeReviewEngine").mockImplementation(async req =>
    req.plainModelOnly
      ? answer({ ...rejected, id: "Q1", counterEvidence: "invented guard" })
      : answer({ ...rejected, id: "Q1", counterEvidence: undefined }));
  try {
    const items = [assessment("a", "first")];
    expect(await verifyRiskGroup(options, items, evidence)).toEqual(items);
    const [[direct], [agent]] = mock.mock.calls;
    expect(direct).not.toHaveProperty("fastEvidencePass");
    expect(JSON.parse(agent.userPrompt).files[0].questions[0].priorGap).toContain("缺少可核对的反证");
  } finally { mock.mockRestore(); }
});
