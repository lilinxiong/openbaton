import { expect, test } from "bun:test";
import { createRiskSnippets } from "../src/lib/mr/reviewer/risk-snippets.js";
import { createRiskEvidence } from "../src/lib/mr/reviewer/risk-evidence.js";
import type { ReviewableMrFile } from "../src/lib/mr/reviewer/types.js";

function file(path: string, patch: string): ReviewableMrFile {
  return { file: { path, oldPath: path, status: "M", plus: 1, minus: 1, patch },
    annotatedPatch: patch, patchBytes: patch.length, fingerprint: path, isLfs: false };
}

test("finds cross-file implementation and test evidence with real signed line numbers", () => {
  const ui = file("ui/Screen.kt", "@@ -1 +1 @@\n+ loader.reloadSession()");
  const impl = file("core/Loader.kt", "@@ -30,2 +31,2 @@\n fun reloadSession() {\n-   pendingJob.cancel()\n+   pendingJob.launch()");
  const spec = file("test/LoaderTest.kt", "@@ -42 +42 @@\n+ assertTrue(loader.reloadSession())");
  const other = file("other/App.kt", "@@ -1 +1 @@\n+ val result = get(value)");
  const snippets = createRiskSnippets([ui, impl, spec, other]);
  const all = snippets(ui.file.path, "reloadSession pendingJob", 1300).join("\n");
  expect(all).toContain("core/Loader.kt [H1]");
  expect(all).toContain("-30 +31 | fun reloadSession()");
  expect(all).toContain("-31 |    pendingJob.cancel()");
  expect(all).toContain("+32 |    pendingJob.launch()");
  expect(all).toContain("test/LoaderTest.kt [H1]");
  expect(all).not.toContain(other.file.path);
  expect(all).not.toContain(ui.file.path);
  expect(snippets(ui.file.path, "reloadSession", 130).join("\n").length).toBeLessThanOrEqual(130);
  expect(snippets("missing", "reloadSession", 1300)).toEqual([]);
  expect(JSON.stringify(createRiskEvidence([ui, impl, spec]).forPaths([ui.file.path]))).toContain("pendingJob");
});

test("explicit changed path and matching test stems retrieve code; frequent generic tokens do not", () => {
  const main = file("src/Dispatcher.ts", "@@ -1 +1 @@\n+ const state = get(value);");
  const unit = file("tests/Dispatcher.test.ts", "@@ -3 +3 @@\n+ expect(currentMode()).toEqual(2);");
  const dependency = file("lib/adapter.ts", "@@ -4 +4 @@\n+ handleMessage();");
  const unrelated = file("src/Other.ts", "@@ -2 +2 @@\n+ const state = get(value);");
  const snippets = createRiskSnippets([main, unit, dependency, unrelated]);
  const all = snippets(main.file.path, "value state lib/adapter.ts", 1300).join("\n");
  expect(all).toContain("tests/Dispatcher.test.ts");
  expect(all).toContain("lib/adapter.ts");
  expect(all).not.toContain("src/Other.ts");
});

test("matches enclosing hunk declarations without inventing declaration line numbers", () => {
  const caller = file("src/caller.ts", "@@ -1 +1 @@\n+ reloadSession();");
  const implementation = file("src/session.ts", "@@ -32 +32 @@ function reloadSession() {\n- resetQueue();\n+ clearQueue();");
  const evidence = createRiskSnippets([caller, implementation])(caller.file.path, "reloadSession", 1300).join("\n");
  expect(evidence).toContain("@@ -32 +32 @@ function reloadSession() {");
  expect(evidence).toContain("-32 |  resetQueue()");
  expect(evidence).toContain("+32 |  clearQueue()");
});
