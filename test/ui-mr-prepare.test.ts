import { afterEach, describe, expect, test } from "bun:test";
import { prepareMr, streamLoadMr } from "../ui/src/api/mr";
import { afterPreparationAction, shouldDeferAutoReview, startMrPreparation } from "../ui/src/components/mr/workspace/mrPreparation";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals";
import type { MrConfigResponse, MrSnapshot } from "../ui/src/types";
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
    await streamLoadMr("token", snapshot.url, { refresh: true, expectedHeadSha: "head", expectedBaseSha: "base" });
    expect(requests).toEqual([
      { url: "/api/mr/load", body: { url: snapshot.url, refresh: false, remoteFirst: true } },
      { url: "/api/mr/prepare", body: { canonicalUrl: snapshot.canonicalUrl, headSha: "head" } },
      { url: "/api/mr/load", body: { url: snapshot.url, refresh: true, expectedHeadSha: "head", expectedBaseSha: "base" } },
    ]);
  });

  test("only defers engine batches requiring repository preparation", () => {
    const config = (enabled: boolean, kind: string, id: string) => ({
      engines: [{ enabled, kind, id }],
    }) as MrConfigResponse;
    expect(shouldDeferAutoReview(true, config(true, "plugin", "coderabbit"))).toBe(true);
    expect(shouldDeferAutoReview(false, config(true, "plugin", "coderabbit"))).toBe(false);
    expect(shouldDeferAutoReview(true, config(false, "plugin", "coderabbit"))).toBe(false);
    expect(shouldDeferAutoReview(true, config(true, "api-key", "other"))).toBe(false);
  });

  test("hydrates a ready preview before review, falls back when unavailable, and skips an already-started review", () => {
    expect(afterPreparationAction({ state: "ready" }, true, false, true)).toBe("hydrate");
    expect(afterPreparationAction({ state: "disabled" }, true, true, true)).toBe("review");
    expect(afterPreparationAction({ state: "error" }, true, false, true)).toBe("review");
    expect(afterPreparationAction({ state: "error" }, true, true, true)).toBe("none");
    expect(afterPreparationAction({ state: "ready" }, true, false, false)).toBe("none");
    expect(afterPreparationAction({ state: "ready" }, false, false, true)).toBe("none");
    expect(afterPreparationAction({ state: "ready" }, false, true, true)).toBe("review");
  });

  test("reports terminal preparation state without launching stale callbacks", async () => {
    let resolve!: (response: Response) => void;
    globalThis.fetch = (() => new Promise<Response>((done) => { resolve = done; })) as typeof fetch;
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    store.snapshot.value = snapshot;
    let launches = 0;
    const start = () => startMrPreparation(store, "", snapshot, store.refs.loadRequestSeq, (result) => {
      if (result.state !== "error") launches++;
    });
    start();
    expect(launches).toBe(0);
    resolve(Response.json({ state: "error", error: "clone failed" }));
    await Bun.sleep(0);
    expect(launches).toBe(0);
    start();
    resolve(Response.json({ state: "ready", localRepoStatus: { state: "aligned" } }));
    await Bun.sleep(0);
    expect(launches).toBe(1);
    start();
    resolve(Response.json({ state: "disabled" }));
    await Bun.sleep(0);
    expect(launches).toBe(2);
    start();
    store.refs.loadRequestSeq++;
    resolve(Response.json({ state: "disabled" }));
    await Bun.sleep(0);
    expect(launches).toBe(2);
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

import { isPrepareMarkdownFilename, isPrepareSetupHeading, renderPrepareMarkdown, splitPrepareNote } from "../ui/src/components/mr/workspace/prepareNotesMarkdown";

describe("Repository preparation notes Markdown", () => {
  test("renders the README heading and pins repository-relative links", () => {
    const note = splitPrepareNote("README.md\n## Environments/Setup\nSee [.claude/skills/project-env-setup/SKILL.md](.claude/skills/project-env-setup/SKILL.md)")!;
    expect(note.filename).toBe("README.md");
    const html = renderPrepareMarkdown(note.markdown, snapshot, note.filename);
    expect(html).toContain("<h2>Environments/Setup</h2>");
    expect(html).toContain('href="https://example.com/org/project/-/blob/head/.claude/skills/project-env-setup/SKILL.md"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(renderPrepareMarkdown(note.markdown, { ...snapshot, platform: "github" }, note.filename)).toContain("/project/blob/head/");
    expect(splitPrepareNote("⚠ git lfs pull origin failed")).toBeNull();
  });

  test("escapes HTML, prevents unsafe links and does not load images", () => {
    const html = renderPrepareMarkdown('<script>alert(1)</script>\n\n[bad](javascript:alert%281%29) [data](data:text/html;base64,abc) [protocol](//evil.test) ![logo](https://evil.test/logo.png)\n\n[external](https://example.org/a)', snapshot, "README.md");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="data:');
    expect(html).not.toContain('href="//evil.test');
    expect(html).toContain('href="https://example.org/a"');
  });
});

describe("Full preparation README", () => {
  test("retains preceding content and recognizes setup headings", () => {
    const note = splitPrepareNote("README.md\n# Introduction\nProject introduction\n## Environments/Setup\nFollow the setup guide.\n## Usage\nUsage instructions")!;
    const html = renderPrepareMarkdown(note.markdown, snapshot, note.filename);
    expect(html).toContain("<h1>Introduction</h1>");
    expect(html).toContain("<h2>Environments/Setup</h2>");
    expect(html).toContain("<h2>Usage</h2>");
    expect(isPrepareSetupHeading("Introduction")).toBe(false);
    expect(isPrepareSetupHeading("Environments/Setup")).toBe(true);
    expect(isPrepareSetupHeading("快速开始")).toBe(true);
    expect(isPrepareMarkdownFilename("README.md")).toBe(true);
    expect(isPrepareMarkdownFilename("README.txt")).toBe(false);
    expect(isPrepareMarkdownFilename("README.rst")).toBe(false);
  });
});
