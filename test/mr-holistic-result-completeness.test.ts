import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "bun:test";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { streamReviewMr } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { collectStream, makeTwoEngineConfig, mrIncrementalFiles, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

it("caches explicit summary-free verdicts and finding-only results, then retries only omitted files", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-holistic-results-"));
  const env = { ...process.env, HOME: home };
  const store = await openMrStore({ env });
  const files = [
    ...mrIncrementalFiles,
    { ...mrIncrementalFiles[0], path: "src/omitted.ts", oldPath: "src/omitted.ts" },
    { ...mrIncrementalFiles[0], path: "src/risk.ts", oldPath: "src/risk.ts" },
  ];
  const [clean, finding, omitted, risky] = files;
  const config = makeTwoEngineConfig();
  const secrets = { engineApiKeys: { "provider:ds": "fixture-key" }, hostCookies: {}, hostTokens: {} };
  const calls: string[][] = [];
  const response = (events: object[]) => Response.json({ choices: [{ message: { content: events.map((e) => JSON.stringify(e)).join("\n") + "\n" } }] });
  const run = (retryEngineId?: string) => collectStream(streamReviewMr({
    canonicalUrl, baseSha: "base", headSha: "head", files, config, secrets, store, env,
    ...(retryEngineId ? { incremental: true, retryEngineId } : {}),
    fetchOverride: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const prompt = JSON.parse(body.messages.find((m: { role: string }) => m.role === "user").content);
      calls.push(prompt.files.map((file: { path: string }) => file.path));
      if (retryEngineId) return response([{ type: "file_reviewed", path: omitted.path, risk: "none" }]);
      return response([
        { type: "file_reviewed", path: clean.path, risk: "none" },
        { type: "finding", path: finding.path, hunk: 1, side: "new", newLine: 2, risk: "medium", reason: "Fixture finding", suggestion: "Fix fixture" },
        { type: "file_reviewed", path: risky.path, risk: "high" },
      ]);
    },
  }));
  const getCached = (file: typeof files[number]) => store.getEngineReview({
    canonicalUrl, path: file.path, fingerprint: computeFileFingerprint(canonicalUrl, file), engineId: "provider:ds",
  });
  try {
    const initial = await run();
    assert.ok(initial.events.some((event) => event.type === "engine_error" && event.error.includes(omitted.path)));
    assert.equal(getCached(clean)?.items[0]?.risk, "none");
    assert.equal(getCached(risky)?.items[0]?.risk, "high");
    assert.equal(getCached(finding)?.items[0]?.reason, "Fixture finding");
    assert.equal(getCached(omitted), null);
    const retry = await run("provider:ds");
    assert.deepEqual(calls[1], [omitted.path]);
    assert.equal(getCached(omitted)?.items[0]?.risk, "none");
    assert.equal(retry.events.find((event) => event.type === "done")?.progress?.status, "completed");
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
