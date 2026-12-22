import assert from "node:assert/strict";
import { it } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import { getCachedMrSnapshot } from "../src/lib/mr/export.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { isolatedEnv, openServers, parseNdjson, registerMrRoutesTestCleanup } from "./helpers/batch-a-mr-routes.js";

registerMrRoutesTestCleanup();

it("rejects stale guarded hydration before events, remote diffs or snapshot/index mutations", async () => {
  const { cwd, env } = isolatedEnv();
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const canonicalUrl = "https://github.com/guard/project/pull/1";
  let providerBase = baseSha;
  let providerHead = headSha;
  let metadataCalls = 0;
  let diffCalls = 0;
  const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false,
    mrFetchImpl: async (input) => {
      const url = String(input);
      if (url.includes("/files")) {
        diffCalls++;
        return Response.json([{ filename: "file.txt", status: "modified", additions: 1, deletions: 1,
          patch: "@@ -1 +1 @@\n-old\n+new" }]);
      }
      metadataCalls++;
      return Response.json({ title: "Guarded", html_url: canonicalUrl,
        base: { sha: providerBase, ref: "main" }, head: { sha: providerHead, ref: "feature" } });
    },
  });
  openServers.push(ui);
  const post = (body: Record<string, unknown>, ndjson = false) => fetch(`${ui.origin}/api/mr/load`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token,
      ...(ndjson ? { Accept: "application/x-ndjson" } : {}) },
    body: JSON.stringify({ url: canonicalUrl, ...body }),
  });
  assert.equal((await post({ remoteFirst: true })).status, 200);
  const before = getCachedMrSnapshot(canonicalUrl)!;
  assert.equal(before.snapshot.head.sha, headSha);
  const expected = { expectedHeadSha: headSha, expectedBaseSha: baseSha };
  providerHead = "c".repeat(40);
  // Non-refresh loads must still fetch metadata rather than reusing stale cache.
  const staleHead = await post(expected);
  assert.equal(staleHead.status, 409);
  assert.match(await staleHead.text(), /MR revision changed/);
  providerHead = headSha;
  providerBase = "d".repeat(40);
  const staleBase = await post(expected, true);
  assert.equal(staleBase.status, 200);
  const events = parseNdjson(await staleBase.text());
  assert.equal(events.at(-1)?.type, "error");
  assert.equal(events.at(-1)?.code, "MR_REVISION_MISMATCH");
  assert.ok(events.every((event) => !["meta", "files_chunk", "done"].includes(String(event.type))));
  providerBase = baseSha;
  // Matching metadata but no local repository: do not fetch another remote diff.
  const unavailable = await post(expected, true);
  const unavailableEvents = parseNdjson(await unavailable.text());
  assert.equal(unavailableEvents.at(-1)?.type, "error");
  assert.match(String(unavailableEvents.at(-1)?.error), /Local MR diff is unavailable/);
  assert.ok(unavailableEvents.every((event) => !["meta", "files_chunk", "done"].includes(String(event.type))));
  assert.equal(metadataCalls, 4);
  assert.equal(diffCalls, 1);
  assert.equal(getCachedMrSnapshot(canonicalUrl), before);
  const store = await openMrStore({ env });
  try {
    const index = store.getFileIndex(canonicalUrl);
    assert.equal(index?.headSha, headSha);
    assert.equal(index?.baseSha, baseSha);
    assert.equal(index?.files[0].path, "file.txt");
  } finally {
    store.close();
  }
});
