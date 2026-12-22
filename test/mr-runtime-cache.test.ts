import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "bun:test";
import { resolveAvailableEngines } from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { streamReviewMr } from "../src/lib/mr/reviewer.js";
import { buildCurrentMrReviewConfigSnapshot, computeMrReviewDrift, engineCacheFields } from "../src/lib/mr/reviewer/config-drift.js";
import { computeSynthesisInputsHash } from "../src/lib/mr/reviewer/merge.js";
import { countSynthesisCandidateFiles, preloadResumeEngineReviews } from "../src/lib/mr/reviewer/multi-engine.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { makeTwoEngineConfig, mrIncrementalFiles as files, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

it("isolates runtime changes in L2 resume, L3 drift and incremental API review", async () => {
  const home = mkdtempSync(join(tmpdir(), "baton-runtime-cache-"));
  const env = { ...process.env, HOME: home };
  const store = await openMrStore({ env });
  const config = makeTwoEngineConfig({ kimiEnabled: true });
  const secrets = { engineApiKeys: { "provider:ds": "fixture-ds", "provider:kimi": "fixture-kimi" }, hostCookies: {}, hostTokens: {} };
  const requested: string[] = [];
  const options = { canonicalUrl, baseSha: "base", headSha: "head", files, config, secrets, store, env };
  async function runApi() {
    assert.equal(config.providers!.ds.agent_runtime, undefined);
    requested.length = 0;
    for await (const event of streamReviewMr({
      ...options, incremental: true,
      fetchOverride: async (url) => {
        requested.push(url);
        const content = files.map((file) => JSON.stringify({ type: "file_reviewed", path: file.path, risk: "none", summary: "checked" })).join("\n") + "\n";
        return Response.json({ choices: [{ message: { content } }] });
      },
    })) assert.notEqual(event.type, "engine_error");
  }
  try {
    const reviewables = files.map(file => ({
      file, fingerprint: computeFileFingerprint(canonicalUrl, file), isLfs: false, annotatedPatch: "", patchBytes: 0,
    }));
    store.saveFileIndex({ canonicalUrl, baseSha: "base", headSha: "head", files: reviewables.map(({ file, fingerprint }) => ({ ...file, fingerprint })) });
    await runApi();
    assert.equal(requested.length, 2);
    config.mr!.synthesizer_enabled = true;
    const before = buildCurrentMrReviewConfigSnapshot(config, secrets);
    config.providers!.ds.agent_runtime = "codex";
    const after = buildCurrentMrReviewConfigSnapshot(config, secrets);
    const drift = computeMrReviewDrift(before, after);
    assert.deepEqual(drift.changedModelEngineIds, ["provider:ds"]);
    assert.equal(drift.willRerunL1, false);
    assert.ok(drift.changes.includes("synthesis_changed"));
    assert.equal(before.synthesizerModel, after.synthesizerModel);
    const targetEngines = resolveAvailableEngines(config, secrets).filter(e => e.enabled);
    const ds = targetEngines.find(e => e.id === "provider:ds")!;
    const customPromptHash = before.customPromptHash;
    function cachedIds() {
      const resultsByEngineId = new Map();
      preloadResumeEngineReviews({
        options, reviewables, reviewedPathSet: new Set(files.map(file => file.path)), targetEngines, customPromptHash,
        resultsByPath: new Map(files.map(file => [file.path, new Map()])), resultsByEngineId,
      });
      return [...resultsByEngineId.keys()].sort();
    }
    assert.deepEqual(cachedIds(), ["provider:kimi"]);
    for (const row of store.listEngineReviews({ canonicalUrl })) {
      if (row.engineId !== ds.id) continue;
      assert.equal(row.promptHash, customPromptHash);
      store.saveEngineReview({ ...row, canonicalUrl, promptHash: engineCacheFields(config, ds, customPromptHash).promptHash });
    }
    assert.deepEqual(cachedIds(), ["provider:ds", "provider:kimi"]);
    // Keep the input findings fixed so only the synthesizer runtime invalidates L3.
    const row = store.listEngineReviews({ canonicalUrl }).find(r => r.engineId === "provider:kimi")!;
    const result = { ...row.result, items: [{ hunk: 1, risk: "high" as const, reason: "fixture", suggestion: "fix" }] };
    const resultsByPath = new Map([[row.path, new Map([[row.engineId, result]])]]);
    const model = ds.candidateModels[0];
    const inputsHash = computeSynthesisInputsHash(ds.id, [result], {
      synthesizerModel: model, customPromptHash: engineCacheFields(config, ds, customPromptHash).promptHash,
    });
    store.saveSynthesis({
      canonicalUrl, path: row.path, fingerprint: row.fingerprint,
      result: { synthesizerEngineId: ds.id, synthesizerName: ds.name, model, items: [], inputsHash, updatedAt: Date.now() },
    });
    const pending = () => countSynthesisCandidateFiles({ options, synthesizer: ds, reviewables, resultsByPath, customPromptHash });
    assert.equal(pending(), 0);
    config.providers!.ds.agent_runtime = "claude";
    assert.equal(pending(), 1);
    assert.deepEqual(cachedIds(), ["provider:kimi"]);
    delete config.providers!.ds.agent_runtime;
    config.mr!.synthesizer_enabled = false;
    await runApi();
    assert.equal(requested.length, 1);
    assert.match(requested[0], /deepseek/);
    await runApi();
    assert.equal(requested.length, 0);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
