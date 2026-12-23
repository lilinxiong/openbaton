import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureAdapterEnv } from "./home.js";
import { runHolisticSynthesisStage } from "../src/lib/mr/reviewer/holistic-synthesis.js";
import type { ReviewMrOptions, ReviewStreamEvent } from "../src/lib/mr/reviewer/types.js";
import type { ResolvedReviewEngine } from "../src/lib/mr/engines.js";
import type { ReviewHunkItem, SynthesizedReviewResult } from "../src/lib/mr/types.js";

type Batch = { topic: string; candidates: { findingId: string; path: string; item: ReviewHunkItem; diff: [number | null, number | null, string][]; relatedEvidence: string[] }[] };
const finding = (title: string): ReviewHunkItem => ({
  hunk: 1, newLine: 1, title, reason: "trigger", suggestion: "fix", risk: "high",
});
const adopt = (...sourceFindingIds: string[]) => ({
  sourceFindingIds, reason: "evidence", suggestion: "fix", risk: "medium", verdict: "adopted",
});

async function run(
  items: ReviewHunkItem[][], answer: (batch: Batch) => unknown, duration = 5000, signal?: AbortSignal, patches?: string[],
) {
  const home = mkdtempSync(join(tmpdir(), "mr-risk-synthesis-"));
  const engine: ResolvedReviewEngine = {
    id: "judge", kind: "local-cli", name: "Judge", command: "mock-judge",
    model: "test", enabled: true, available: true, candidateModels: ["test"],
  };
  const files = items.map((_, i) => ({
    path: i + ".ts", oldPath: i + ".ts", status: "M", plus: 1, minus: 1, patch: patches?.[i] ?? "@@ -1 +1 @@\n-old\n+new",
  }));
  const saved = new Map<string, SynthesizedReviewResult>();
  const events: ReviewStreamEvent[] = [];
  const batches: Batch[] = [];
  const startedAt = Date.now();
  const options: ReviewMrOptions = {
    signal, riskReview: true, riskBudget: { startedAt, reviewUntil: startedAt, deadlineAt: startedAt + duration },
    canonicalUrl: "https://example.test/mr/1", headSha: "head", baseSha: "base", files,
    config: { providers: { judge: { max_concurrency: 2 } } } as unknown as ReviewMrOptions["config"],
    env: fixtureAdapterEnv({ HOME: home, BATON_HOME: join(home, ".baton") }),
    store: {
      getSynthesis: () => null,
      saveSynthesis: ({ path, result }) => saved.set(path, result),
    } as unknown as ReviewMrOptions["store"],
    cliRunnerOverride: async ({ stdin }) => {
      const batch = JSON.parse(stdin.split("\n\n---\n\n").at(-1)!);
      batches.push(batch);
      return { exitCode: 0, stdout: JSON.stringify({ items: await answer(batch) }), stderr: "" };
    },
  };
  try {
    const stage = runHolisticSynthesisStage({
      options, synthesizerEngineId: engine.id, byId: new Map([[engine.id, engine]]),
      reviewables: files.map(file => ({ file, fingerprint: file.path, patchBytes: 100, isLfs: false, annotatedPatch: "unused" })),
      resultsByPath: new Map(files.map((file, index) => [file.path, new Map([["review", {
        engineId: "review", engineName: "Review", model: "test", engineKind: "local-cli",
        items: items[index], updatedAt: startedAt,
      }]])])),
      ensureStageDir: () => home,
      timeoutMs: 5000, idleTimeoutMs: 5000, totalTimeoutMs: 5000,
      emitEvent: async event => { events.push(event); },
    });
    const yielded: ReviewStreamEvent[] = [];
    for await (const event of stage) yielded.push(event);
    expect(yielded).toEqual(events);
    return { events, batches, saved };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("candidate topics run concurrently, merging by ID and preserving original anchors", async () => {
  let active = 0;
  let peak = 0;
  const { events, batches, saved } = await run([
    [finding("race"), finding("并发"), finding("performance")],
    [finding("race"), finding("lifecycle")],
  ], async batch => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    return [...new Set(batch.candidates.map(c => c.path))].map(path =>
      adopt(...batch.candidates.filter(c => c.path === path).map(c => c.findingId)));
  });
  expect(peak).toBe(2);
  expect(batches).toHaveLength(3);
  expect(batches.find(b => b.topic === "concurrency")?.candidates).toHaveLength(3);
  expect(saved.get("0.ts")?.items).toHaveLength(2);
  expect(saved.get("1.ts")?.items[0]).toMatchObject({
    path: "1.ts", newLine: 1, originalRisk: "high", sourceEngines: ["Review"], verdict: "adopted",
  });
  expect(events.filter(e => e.type === "synthesis_file_done")).toHaveLength(2);
  expect(events.filter(e => e.type === "risk_progress").at(-1)).toMatchObject({ completed: 5, total: 5 });
  expect(events.at(-1)?.type).toBe("synthesis_done");
});

test("invalid, ambiguous, missing, invented and cross-path IDs never turn into successful votes", async () => {
  const { events, saved } = await run([
    Array.from({ length: 6 }, () => finding("race")), [finding("race")],
  ], () => [
    adopt("F1"), adopt("F2"), adopt("F2"), adopt("F3", "F7"), adopt("F4", "F8"),
    { ...adopt("F5"), verdict: undefined },
  ]);
  const items = [...saved.values()].flatMap(result => result.items);
  expect(items).toHaveLength(7);
  expect(items.filter(i => i.verdict === "adopted")).toHaveLength(1);
  expect(items.filter(i => i.verdict === "needs_verification")).toHaveLength(6);
  expect(saved.get("0.ts")?.inputsHash).toStartWith("incomplete:");
  expect(events.at(-1)?.type).toBe("synthesis_error");
  expect(events.some(e => e.type === "synthesis_done")).toBe(false);
});

test("split by candidate budget, preserve failed batch and unresolved questions", async () => {
  const { events, batches, saved } = await run([[
    ...Array.from({ length: 9 }, () => finding("race")),
    { ...finding("待核验"), risk: "unknown" },
  ]], batch => {
    if (batch.candidates.length === 1) throw Error("provider failed");
    return batch.candidates.map(c => adopt(c.findingId));
  });
  expect(batches).toHaveLength(2);
  expect(saved.get("0.ts")?.items.filter(i => i.verdict === "needs_verification")).toHaveLength(2);
  expect(events.filter(e => e.type === "risk_progress").at(-1)).toMatchObject({ completed: 9, total: 10, pending: 2 });
  expect(events.at(-1)?.type).toBe("synthesis_error");
});

test("explicit unanswered questions count as processed and remain pending without a vote", async () => {
  const question: ReviewHunkItem = { ...finding("待核验"), risk: "unknown" };
  const { events, batches, saved } = await run([[question, question], [finding("race")]], batch =>
    batch.candidates.map(c => adopt(c.findingId)));
  expect(batches.flatMap(b => b.candidates.map(c => c.findingId))).toEqual(["F3"]);
  expect(events.filter(e => e.type === "risk_progress").at(-1)).toMatchObject({ completed: 3, total: 3, pending: 2 });
  expect(saved.get("0.ts")?.items.map(i => i.verdict)).toEqual(["needs_verification", "needs_verification"]);
  expect(saved.get("0.ts")?.inputsHash).toStartWith("incomplete:");
  const onlyQuestions = await run([[question]], () => { throw new Error("unexpected vote"); });
  expect(onlyQuestions.batches).toHaveLength(0);
  expect(onlyQuestions.events.filter(e => e.type === "risk_progress").at(-1)).toMatchObject({ completed: 1, total: 1, pending: 1 });
  expect(onlyQuestions.saved.get("0.ts")?.inputsHash).toStartWith("incomplete:");
});

test("expired deadline does not dispatch requests", async () => {
  const { events, saved, batches } = await run([[finding("race")]], () => [], -1);
  expect(batches).toHaveLength(0);
  expect(saved.get("0.ts")?.items[0].verdict).toBe("needs_verification");
  expect(events.at(-1)?.type).toBe("synthesis_error");
});

test("an interrupted request propagates cancellation and cannot complete successfully", async () => {
  const controller = new AbortController();
  await expect(run([[finding("race")]], () => {
    controller.abort();
    return [adopt("F1")];
  }, 5000, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});

test("oversized evidence is held for verification without truncating a candidate or blocking peers", async () => {
  const { batches, saved, events } = await run([[
    { ...finding("race"), reason: "变".repeat(30_000) }, finding("race"),
  ]], () => [adopt("F2")]);
  expect(batches[0].candidates.map(c => c.findingId)).toEqual(["F2"]);
  expect(saved.get("0.ts")?.items.map(i => i.verdict)).toEqual(["adopted", "needs_verification"]);
  expect(events.at(-1)?.type).toBe("synthesis_error");
});

test("an explicit needs_verification decision remains eligible for another synthesis", async () => {
  const { saved, events } = await run([[finding("race")]], () => [
    { ...adopt("F1"), verdict: "needs_verification", risk: "unknown" },
  ]);
  expect(saved.get("0.ts")?.inputsHash).toStartWith("incomplete:");
  expect(events.filter(event => event.type === "risk_progress").at(-1)).toMatchObject({ completed: 1, pending: 1 });
});

test("candidate evidence includes its changed line, wider local context and another changed file", async () => {
  const call = { ...finding("SessionRegistry registration race"), newLine: 26, reason: "SessionRegistry may retain the old session" };
  const callerPatch = "@@ -20,15 +20,15 @@\n" +
    Array.from({ length: 6 }, (_, i) => " before" + i).join("\n") +
    "\n-SessionRegistry.remove(sessionId)\n+SessionRegistry.register(sessionId)\n" +
    Array.from({ length: 8 }, (_, i) => " after" + i).join("\n");
  const implementationPatch = "@@ -1 +1,2 @@\n-class SessionRegistry {}\n+class SessionRegistry {\n+  register(sessionId: string) {}\n";
  const { batches } = await run([[call], []], batch => batch.candidates.map(candidate => adopt(candidate.findingId)),
    5000, undefined, [callerPatch, implementationPatch]);
  const candidate = batches[0].candidates[0];
  expect(candidate.diff).toContainEqual([null, 26, "SessionRegistry.register(sessionId)"]);
  expect(candidate.diff).toContainEqual([20, 20, "before0"]);
  expect(candidate.diff).toContainEqual([34, 34, "after7"]);
  expect(candidate.relatedEvidence.join("\n")).toContain("1.ts");
  expect(candidate.relatedEvidence.join("\n")).toContain("register(sessionId");
});
