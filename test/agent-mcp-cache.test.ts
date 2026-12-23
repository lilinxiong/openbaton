import { searchRoots } from "../src/lib/agent/mcp-search.js";
import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { snapshotRead } from "../src/lib/agent/mcp-cache.js";
import { taskEvidence } from "../src/lib/mr/reviewer/planned-clusters.js";

const success = { content: [{ type: "text" as const, text: "value" }] };

test("coalesced snapshot reads retain independent cancellation and skip failures", async () => {
  const key = randomUUID();
  const first = new AbortController();
  const second = new AbortController();
  let finish: () => void;
  let gitSignal: AbortSignal;
  let calls = 0;
  const read = async (signal: AbortSignal) => {
    gitSignal = signal;
    calls++;
    await new Promise<void>(resolve => { finish = resolve; });
    return success;
  };
  const joined = {};
  const a = snapshotRead(key, first.signal, read, {});
  const b = snapshotRead(key, second.signal, read, joined);
  expect(joined).toEqual({ cache: "joined" });
  first.abort();
  expect((await a).isError).toBe(true);
  expect(gitSignal.aborted).toBe(false);
  finish();
  expect(await b).toEqual(success);
  expect((await snapshotRead(key, first.signal, read, {})).isError).toBe(true);
  const hit = {};
  expect(await snapshotRead(key, second.signal, read, hit)).toEqual(success);
  expect(hit).toEqual({ cache: "hit" });
  expect(calls).toBe(1);

  const pending = snapshotRead(key + "2", second.signal, read, {});
  second.abort();
  expect((await pending).isError).toBe(true);
  expect(gitSignal.aborted).toBe(true);
  finish();
  const active = new AbortController().signal;
  const error = { ...success, isError: true };
  expect(await snapshotRead(key + "2", active, async () => error, {})).toEqual(error);
  const retry = {};
  expect(await snapshotRead(key + "2", active, async () => success, retry)).toEqual(success);
  expect(retry).toEqual({ cache: "miss" });
});

test("explicit planned evidence takes precedence over a large prerequisite", () => {
  const primaryPaths = Array.from({ length: 43 }, (_, i) => "contract" + i);
  const prerequisite = { id: "api", title: "API", priority: 2, reason: "contract", estimatedTokens: 1,
    primaryPaths, contextPaths: [], dependsOn: [] };
  const task = { ...prerequisite, id: "caller", title: "Caller", primaryPaths: ["caller"],
    contextPaths: ["contract42"], dependsOn: ["api"] };
  const files = primaryPaths.map(path => ({ path, oldPath: path, status: "M" as const,
    patch: "@@ -1 +1 @@\n-old\n+" + "x".repeat(30_000), plus: 1, minus: 1 }));
  const evidence = taskEvidence(task, { inputHash: "x", tasks: [prerequisite, task] }, ["caller"], files);
  expect(evidence).toMatchObject({ title: "Caller", priority: 2, contextPaths: ["contract42"] });
  expect(evidence.evidence[0].annotatedDiff.length).toBeGreaterThan(12_000);
  expect(evidence.evidence[0].annotatedDiff.length).toBeLessThanOrEqual(24_000);
});

test("task search hints deduplicate modules and stay repository-relative", () => {
  expect(searchRoots(["pkg/rtc/src/commonMain/a.kt", "pkg/rtc/src/commonTest/b.kt", "pkg/rtc/BUILD",
    "src/app/c.ts", "script", "../invalid", "/absolute/foo"])).toEqual(["pkg/rtc", "src/app"]);
});
