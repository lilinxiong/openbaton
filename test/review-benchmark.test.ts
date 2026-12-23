import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptDiff, loadCases, runCase, smokeSetup, type BenchmarkCase } from "../scripts/review-benchmark.js";

const item: BenchmarkCase = {
  id: "fixture",
  language: "typescript",
  diff: {
    format: "unified_diff",
    unified_diff: [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1 @@",
      "+export const value = 1;",
      "diff --git a/src/modified.ts b/src/modified.ts",
      "--- a/src/modified.ts",
      "+++ b/src/modified.ts",
      "@@ -1 +1 @@",
      "-export const value = 1;",
      "+export const value = 2;",
      "diff --git a/src/deleted.ts b/src/deleted.ts",
      "deleted file mode 100644",
      "--- a/src/deleted.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const value = 1;",
      "diff --git a/src/old.ts b/src/renamed.ts",
      "similarity index 100%",
      "rename from src/old.ts",
      "rename to src/renamed.ts",
    ].join("\n") + "\n",
  },
  context: { required_scope: "diff" },
};

test("benchmark reads explicit JSONL input and preserves git file changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openbaton-benchmark-input-"));
  try {
    const input = join(dir, "cases.jsonl");
    await writeFile(input, JSON.stringify(item) + "\n");
    const cases = await loadCases(input);
    expect(cases).toEqual([item]);
    expect(adaptDiff(cases[0])).toMatchObject([
      { path: "src/new.ts", status: "A", plus: 1, minus: 0 },
      { path: "src/modified.ts", status: "M", plus: 1, minus: 1 },
      { path: "src/deleted.ts", status: "D", plus: 0, minus: 1 },
      { path: "src/renamed.ts", oldPath: "src/old.ts", status: "R" },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline diff-only benchmark runs initial review, verification, and final risk synthesis", async () => {
  const { config, secrets, engineId } = smokeSetup();
  const result = await runCase(item, config, secrets, engineId, true);
  expect(result).toMatchObject({
    status: "completed", offline: true,
    progress: { riskReview: true, status: "completed" },
  });
  expect(result.syntheses?.flatMap(row => row.result.items).some(finding => finding.verdict === "adopted")).toBe(true);
  expect(new Set(result.riskEvents?.map(event => event.phase))).toEqual(new Set(["initial", "verify", "synthesis"]));
});
