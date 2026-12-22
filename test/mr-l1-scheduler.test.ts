import { expect, test } from "bun:test";
import { runAdaptiveL1Scheduler, type L1SegmentInput } from "../src/lib/mr/funnel/l1-scheduler.js";

function item(path: string, patch: string) {
  return { file: { path, oldPath: path, status: "M", plus: 1, minus: 1, patch } };
}
function result(input: L1SegmentInput) {
  return {
    path: input.path, category: "real_code", priority: "medium",
    reason: "reason", summary: input.diffSnippet, symbols: [], relations: [], certain: true,
  };
}

test("lossless segments, concurrent requests, and independent malformed retries", async () => {
  const items = [item("large", "𐐷\n".repeat(20_000)), ...Array.from({ length: 80 }, (_, index) => item("file" + index, "test".repeat(200)))];
  let active = 0;
  let peak = 0;
  const counts = new Map<string, number>();
  const completed = new Map<string, string>();
  await runAdaptiveL1Scheduler({
    items, hasCustomPrompt: false,
    invoke: async inputs => {
      expect(new Set(inputs.map(input => input.path)).size).toBe(inputs.length);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { parsed: { files: inputs.flatMap(input => {
        const key = input.path + ":" + input.segmentIndex;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return input.path === "file0" && count === 1 ? [] : [result(input)];
      }) } };
    },
    onFileComplete: ({ item, complete, evidence }) => {
      expect(complete).toBe(true);
      completed.set(item.file.path, evidence.map(entry => entry.summary).join(""));
    },
  });
  expect(peak).toBeGreaterThanOrEqual(5);
  expect(completed.size).toBe(items.length);
  // The parser trims returned summaries, so compare split payload coverage independently.
  expect(completed.get("large")?.replaceAll("\n", "")).toBe(items[0].file.patch.replaceAll("\n", ""));
  expect(counts.get("file0:1")).toBe(2);
  expect(counts.get("file1:1")).toBe(1);
});

test("starts at five, grows the request budget and concurrency, and drains progress", async () => {
  const stats: { requestsDone: number; requestsTotal: number; concurrency: number; inFlight: number }[] = [];
  const sizes: number[] = [];
  const items = Array.from({length: 240}, (_, i) => item("f" + i, "x".repeat(6000)));
  await runAdaptiveL1Scheduler({
    items, hasCustomPrompt: false, contextWindowTokens: 1_048_576, maxOutputTokens: 131_072,
    invoke: async inputs => {
      sizes.push(inputs.length);
      return { parsed: { files: inputs.map(result) } };
    },
    onFileComplete() {},
    onProgress(s) { stats.push(s); },
  });
  expect(stats[0]).toMatchObject({ concurrency: 5, inFlight: 5, requestsDone: 0 });
  expect(Math.max(...stats.map(s => s.concurrency))).toBeGreaterThan(5);
  expect(Math.max(...sizes)).toBeGreaterThan(sizes[0]);
  expect(stats.at(-1)).toMatchObject({ requestsDone: sizes.length, requestsTotal: sizes.length, inFlight: 0, etaSeconds: 0 });
});

test("limits output per request and lowers concurrency after a 429", async () => {
  const limits: number[] = [];
  const done = new Set<string>();
  let calls = 0;
  await runAdaptiveL1Scheduler({
    items: Array.from({length: 16}, (_, i) => item("f" + i, "x")),
    maxOutputTokens: 1024, hasCustomPrompt: false,
    invoke: async inputs => {
      expect(inputs.length).toBeLessThanOrEqual(2);
      if (++calls === 1) throw new Error("HTTP 429");
      return { parsed: { files: inputs.map(result) } };
    },
    onFileComplete({ item, complete }) {
      expect(complete).toBe(true);
      done.add(item.file.path);
    },
    onProgress(s) { limits.push(s.concurrency); },
  });
  expect(Math.min(...limits)).toBeLessThan(5);
  expect(done.size).toBe(16);
});

test("splits oversized requests losslessly and reassembles in source order", async () => {
  const patch = "A😄B".repeat(301) + "z".repeat(800);
  let text = "";
  await runAdaptiveL1Scheduler({
    items: [item("file", patch)], hasCustomPrompt: false,
    invoke: async ([input]) => {
      if (input.diffSnippet.length > 1500) throw new Error("HTTP 413");
      if (!input.segmentOffset) await new Promise(resolve => setTimeout(resolve, 10));
      return { parsed: { files: [result(input)] } };
    },
    onFileComplete({ complete, evidence }) {
      expect(complete).toBe(true);
      text = evidence.map(e => e.summary).join("");
    },
  });
  expect(text).toBe(patch);
});

test("cancellation stops dispatch and prevents late file completion", async () => {
  const controller = new AbortController();
  let launched = 0;
  let completed = 0;
  const promise = runAdaptiveL1Scheduler({
    items: Array.from({ length: 80 }, (_, i) => item("f" + i, "x".repeat(9000))),
    hasCustomPrompt: false, signal: controller.signal,
    invoke: async (inputs, signal) => {
      launched++;
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { parsed: { files: inputs.map(result) } };
    },
    onFileComplete() { completed++; },
  });
  controller.abort();
  await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  expect(launched).toBe(5);
  expect(completed).toBe(0);
});

test("a small reported context window constrains even a single escaped Unicode diff", async () => {
  const patch = ("中😃\n\t" + String.fromCharCode(1)).repeat(4000);
  const sent: L1SegmentInput[] = [];
  await runAdaptiveL1Scheduler({
    items: [item("unicode", patch)], hasCustomPrompt: false, contextWindowTokens: 8192, promptTokens: 2048,
    invoke: async inputs => {
      expect(Buffer.byteLength(JSON.stringify(inputs)) / 2 + 512 * inputs.length + 2048).toBeLessThanOrEqual(8192);
      sent.push(...inputs);
      return { parsed: { files: inputs.map(result) } };
    },
    onFileComplete({ complete }) { expect(complete).toBe(true); },
  });
  sent.sort((a, b) => a.segmentIndex - b.segmentIndex || (a.segmentOffset ?? 0) - (b.segmentOffset ?? 0));
  expect(sent.map(input => input.diffSnippet).join("")).toBe(patch);
});
