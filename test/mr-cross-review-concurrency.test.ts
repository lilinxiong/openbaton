import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "bun:test";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { streamReviewMr, streamReviewMrFile } from "../src/lib/mr/reviewer.js";
import {
  collectStream,
  makeTwoEngineConfig,
  mrIncrementalFiles as files,
  mrIncrementalUrl as canonicalUrl,
} from "./helpers/batch-a-mr-reviewer.js";

for (const scope of ["file", "mr"] as const) {
  it(`starts all five cross-review engines concurrently (${scope})`, async () => {
    const config = makeTwoEngineConfig();
    const home = mkdtempSync(join(tmpdir(), "baton-concurrent-"));
    const template = config.providers!.ds;
    config.providers = Object.fromEntries(Array.from({ length: 5 }, (_, index) => {
      const id = `test-${index}`;
      return [id, { ...template, id, name: id }];
    }));
    const engineApiKeys = Object.fromEntries(Object.keys(config.providers).map((id) => [`provider:${id}`, "fixture-key"]));
    const secrets = { engineApiKeys, hostCookies: {}, hostTokens: {} };
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let concurrentlyStarted = 0;
    const finishGate = () => {
      if (concurrentlyStarted === 0) concurrentlyStarted = calls;
      release();
    };
    const timer = setTimeout(finishGate, 1000);
    const fetchOverride = async () => {
      calls++;
      if (calls === 5) finishGate();
      await gate;
      const content = scope === "file" ? JSON.stringify({ items: [{ hunk: 1, risk: "none", reason: "checked", suggestion: "none" }] }) : files.map((file) => JSON.stringify({
        type: "file_reviewed", path: file.path, risk: "none", summary: "checked",
      })).join("\n") + "\n";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const common = { env: { ...process.env, HOME: home }, canonicalUrl, baseSha: "base", headSha: "head", config, secrets, fetchOverride };
      const { events } = await collectStream(scope === "mr"
        ? streamReviewMr({ ...common, files })
        : streamReviewMrFile({ ...common, file: files[0], fingerprint: computeFileFingerprint(canonicalUrl, files[0]) }));
      assert.equal(concurrentlyStarted, 5);
      assert.equal(events.filter((event) => event.type === "engine_done").length, 5);
    } finally {
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
    }
  });
}
