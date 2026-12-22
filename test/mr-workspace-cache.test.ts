import { expect, test } from "bun:test";
import { loadMrSnapshot } from "../src/lib/mr/export.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { registerMrProvidersCleanup } from "./helpers/batch-b-mr-providers.js";

const { isolated } = registerMrProvidersCleanup();

test("reopening the same revisions retains the persisted exact diff instead of replacing it with a partial preview", async () => {
  const { env, cwd } = isolated();
  const canonicalUrl = "https://gitlab.example.com/a/b/-/merge_requests/47";
  const store = await openMrStore({ env });
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  try {
    store.saveFileIndex({ canonicalUrl, headSha, baseSha, files: [{
      path: "feature.ts", oldPath: "feature.ts", status: "M", plus: 1, minus: 1,
      patch: "@@ -1 +1 @@\n-a\n+b",
    }] });
    const calls: string[] = [];
    const result = await loadMrSnapshot(canonicalUrl, {
      remoteFirst: true, env, cwd, store,
      auth: { host: "gitlab.example.com", platform: "gitlab", method: "host-token", token: "fixture" },
      fetchImpl: async input => {
        calls.push(String(input));
        return Response.json({ title: "test", web_url: canonicalUrl, source_branch: "feature",
          target_branch: "main", diff_refs: { head_sha: headSha, base_sha: baseSha } });
      },
    });
    expect(calls).toHaveLength(1);
    expect(result.fromCache).toBe(true);
    expect(result.snapshot.files[0].path).toBe("feature.ts");
    expect(result.refreshStats?.unchangedCount).toBe(1);
  } finally { store.close(); }
});
