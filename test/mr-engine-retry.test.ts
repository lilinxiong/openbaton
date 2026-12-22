import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "bun:test";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { streamReviewMr } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { makeTwoEngineConfig, mrIncrementalFiles as files, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

it("retries a failed engine while a sibling is still running", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-engine-retry-"));
  const env = { ...process.env, HOME: home };
  const store = await openMrStore({ env });
  const config = makeTwoEngineConfig({ kimiEnabled: true });
  const secrets = { engineApiKeys: { "provider:ds": "fixture-ds", "provider:kimi": "fixture-kimi" }, hostCookies: {}, hostTokens: {} };
  let retry: ((id: string) => boolean) | null = null;
  let dsCalls = 0;
  let kimiCalls = 0;
  let kimiFinished = false;
  let releaseKimi!: () => void;
  const kimiGate = new Promise<void>((resolve) => { releaseKimi = resolve; });
  const timer = setTimeout(releaseKimi, 1000);
  const fetchOverride = async (url: string) => {
    if (url.includes("deepseek")) {
      dsCalls++;
      if (dsCalls === 1) return new Response("fixture failure", { status: 400 });
      assert.equal(kimiFinished, false);
      releaseKimi();
    } else {
      kimiCalls++;
      await kimiGate;
      kimiFinished = true;
    }
    const content = files.map((file) => JSON.stringify({ type: "file_reviewed", path: file.path, risk: "none", summary: "checked" })).join("\n") + "\n";
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    store.saveFileIndex({ canonicalUrl, baseSha: "base", headSha: "head", files: files.map((file) => ({ ...file, fingerprint: computeFileFingerprint(canonicalUrl, file) })) });
    const events = [];
    for await (const event of streamReviewMr({
      canonicalUrl, baseSha: "base", headSha: "head", files, config, secrets, store, env, fetchOverride,
      registerEngineRetry: (handler) => { retry = handler; },
    })) {
      events.push(event);
      if (event.type === "engine_error" && event.engineId === "provider:ds") {
        assert.ok(retry);
        assert.equal((retry as (id: string) => boolean)(event.engineId), true);
        assert.equal((retry as (id: string) => boolean)(event.engineId), false);
      }
    }
    assert.equal(retry, null);
    assert.equal(dsCalls, 2);
    assert.equal(kimiCalls, 1);
    assert.equal(events.filter((event) => event.type === "engine_retry").length, 1);
    assert.equal(events.filter((event) => event.type === "engine_done").length, 2);
    assert.equal(events.find((event) => event.type === "done")?.progress?.status, "completed");
    assert.equal(store.getSuccessfulReview(canonicalUrl)?.headSha, "head");
  } finally {
    clearTimeout(timer);
    releaseKimi();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("retries only the chosen engine after the original run and preserves other failures", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-engine-retry-finished-"));
  const env = { ...process.env, HOME: home };
  const store = await openMrStore({ env });
  const config = makeTwoEngineConfig({ kimiEnabled: true });
  const secrets = { engineApiKeys: { "provider:ds": "fixture-ds", "provider:kimi": "fixture-kimi" }, hostCookies: {}, hostTokens: {} };
  const requested: string[] = [];
  try {
    store.saveFileIndex({ canonicalUrl, baseSha: "base", headSha: "head", files: files.map((file) => ({ ...file, fingerprint: computeFileFingerprint(canonicalUrl, file) })) });
    const events = [];
    for await (const event of streamReviewMr({
      canonicalUrl, baseSha: "base", headSha: "head", files, config, secrets, store, env,
      incremental: true, retryEngineId: "provider:ds",
      fetchOverride: async (url) => {
        requested.push(url);
        const content = files.map((file) => JSON.stringify({ type: "file_reviewed", path: file.path, risk: "none", summary: "checked" })).join("\n") + "\n";
        return Response.json({ choices: [{ message: { content } }] });
      },
    })) events.push(event);
    assert.equal(requested.length, 1);
    assert.ok(requested[0].includes("deepseek"));
    assert.ok(events.some((event) => event.type === "engine_error" && event.engineId === "provider:kimi"));
    assert.equal(events.find((event) => event.type === "done")?.progress?.status, "error");
    assert.equal(store.getSuccessfulReview(canonicalUrl), null);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
