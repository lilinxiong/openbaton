import { afterEach, describe, expect, test } from "bun:test";
import { prepareMr, streamLoadMr } from "../ui/src/api/mr";
import { startMrPreparation } from "../ui/src/components/mr/workspace/mrPreparation";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals";
import type { MrSnapshot } from "../ui/src/types";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs";


const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const snapshot: MrSnapshot = {
  url: "https://example.com/org/project/-/merge_requests/1",
  canonicalUrl: "https://example.com/org/project/-/merge_requests/1",
  platform: "gitlab",
  host: "example.com",
  projectPath: "org/project",
  iid: 1,
  title: "Test MR",
  webUrl: "",
  base: { sha: "base" },
  head: { sha: "head" },
  files: [],
  fetchedAt: 0,
  source: "remote-api",
};

describe("Remote-first MR preparation", () => {
  test("forwards remoteFirst and sends canonical URL with head SHA", async () => {
    const requests: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), body: JSON.parse(String(options?.body)) });
      return Response.json({ state: "ready" });
    }) as typeof fetch;
    await streamLoadMr("token", snapshot.url, { remoteFirst: true, refresh: false });
    await prepareMr("token", { canonicalUrl: snapshot.canonicalUrl, headSha: "head" });
    expect(requests).toEqual([
      { url: "/api/mr/load", body: { url: snapshot.url, refresh: false, remoteFirst: true } },
      { url: "/api/mr/prepare", body: { canonicalUrl: snapshot.canonicalUrl, headSha: "head" } },
    ]);
  });

  test("applies repository status and ignores a stale response", async () => {
    let resolve!: (response: Response) => void;
    globalThis.fetch = (() => new Promise<Response>((done) => { resolve = done; })) as typeof fetch;
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    store.snapshot.value = snapshot;
    startMrPreparation(store, "", snapshot, store.refs.loadRequestSeq);
    expect(store.preparation.value?.state).toBe("preparing");
    resolve(Response.json({ state: "ready", localRepoStatus: { state: "aligned" } }));
    await Bun.sleep(0);
    expect(store.repoFound.value).toBe(true);
    expect(store.snapshot.value?.localRepoStatus?.state).toBe("aligned");

    startMrPreparation(store, "", snapshot, store.refs.loadRequestSeq);
    store.refs.loadRequestSeq++;
    resolve(Response.json({ state: "ready", localRepoStatus: { state: "not_found" } }));
    await Bun.sleep(0);
    expect(store.repoFound.value).toBe(true);
  });
});
