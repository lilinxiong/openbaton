import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import {
  loadConfig,
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
} from "../src/lib/config.js";
import {
  formatAnnotatedPatchForPrompt,
  parsePatchLines,
  snapFindingToDiff,
} from "../src/lib/mr/context.js";
import {
  NdjsonFindingStreamParser,
  invokeReviewEngine,
  isRetryableModelOrCapacityError,
  type CliRunRequest,
} from "../src/lib/mr/engines.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { registerMrUpgradesCleanup } from "./helpers/batch-b-mr-upgrades.js";

const { isolatedEnv, openServers } = registerMrUpgradesCleanup();

describe("MR Upgrades (a): view_prefs TOML persistence & /api/mr/config preservation", () => {
  it("round-trips [mr.view_prefs] in config.toml and rejects invalid fields", () => {
    const { cwd, env } = isolatedEnv();
    const viewPrefs = {
      diff_mode: "unified" as const,
      wrap_lines: true,
      view_mode: "flat" as const,
      unread_only: true,
      hide_pure_move: false,
      sort_by_churn: true,
      sidebar_width: 340,
      main_sidebar_collapsed: true,
      show_none_findings: false,
    };

    saveConfig(
      cwd,
      {
        cli: {},
        mr: {
          enabled: true,
          view_prefs: viewPrefs,
        },
      },
      { env },
    );

    const loaded = loadConfig(cwd, { env });
    assert.deepEqual(loaded.mr?.view_prefs, viewPrefs);

    assert.throws(
      () => normalizeMrConfig({ view_prefs: { diff_mode: "invalid" } }),
      /mr\.view_prefs\.diff_mode/,
    );
    assert.throws(
      () => normalizeMrConfig({ view_prefs: { wrap_lines: "yes" } }),
      /mr\.view_prefs\.wrap_lines/,
    );
    assert.throws(
      () => normalizeMrConfig({ view_prefs: { sidebar_width: -10 } }),
      /mr\.view_prefs\.sidebar_width/,
    );
  });

  it("preserves existing view_prefs when omitted on PUT /api/mr/config and merges partial updates", async () => {
    const { cwd, env } = isolatedEnv();
    saveConfig(cwd, { schema_version: 4, cli: {} }, { env });
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    // Save initial view_prefs
    const put1 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          enabled: true,
          view_prefs: {
            diff_mode: "unified",
            wrap_lines: true,
            sidebar_width: 320,
            show_none_findings: false,
          },
        },
      }),
    });
    assert.equal(put1.status, 200);
    const body1 = (await put1.json()) as { config: { view_prefs?: Record<string, unknown> } };
    assert.equal(body1.config.view_prefs?.diff_mode, "unified");
    assert.equal(body1.config.view_prefs?.sidebar_width, 320);

    // Update diff_font_size without view_prefs -> must preserve existing view_prefs
    const put2 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: { diff_font_size: 16 },
      }),
    });
    assert.equal(put2.status, 200);
    const body2 = (await put2.json()) as {
      config: { diff_font_size?: number; view_prefs?: Record<string, unknown> };
    };
    assert.equal(body2.config.diff_font_size, 16);
    assert.equal(body2.config.view_prefs?.diff_mode, "unified");
    assert.equal(body2.config.view_prefs?.wrap_lines, true);
    assert.equal(body2.config.view_prefs?.sidebar_width, 320);

    // Partial view_prefs update merges into existing view_prefs
    const put3 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: { view_prefs: { sort_by_churn: true } },
      }),
    });
    assert.equal(put3.status, 200);
    const saved = loadConfig(cwd, { env });
    assert.equal(saved.mr?.view_prefs?.diff_mode, "unified");
    assert.equal(saved.mr?.view_prefs?.sort_by_churn, true);
    assert.equal(saved.mr?.view_prefs?.show_none_findings, false);
  });
});

describe("MR Upgrades (c): parsePatchLines, formatAnnotatedPatchForPrompt, snapFindingToDiff", () => {
  const sampleFile: MrFileDiff = {
    path: "src/calc.ts",
    oldPath: "src/calc.ts",
    status: "M",
    plus: 3,
    minus: 1,
    patch: [
      "diff --git a/src/calc.ts b/src/calc.ts",
      "index 111..222 100644",
      "--- a/src/calc.ts",
      "+++ b/src/calc.ts",
      "@@ -10,4 +10,6 @@ export function sum(a: number, b: number) {",
      "   const base = a + b;",
      "-  return base;",
      "+  if (!Number.isFinite(base)) {",
      "+    throw new Error('overflow');",
      "+  }",
      "+  return base;",
      " }",
    ].join("\n"),
  };

  it("parses structured lines and formats annotated prompt patch", () => {
    const lines = parsePatchLines(sampleFile.patch);
    assert.equal(lines.length, 7);
    assert.deepEqual(lines[0], {
      hunkIndex: 1,
      kind: "context",
      oldLine: 10,
      newLine: 10,
      content: "  const base = a + b;",
    });
    assert.deepEqual(lines[1], {
      hunkIndex: 1,
      kind: "del",
      oldLine: 11,
      newLine: null,
      content: "  return base;",
    });
    assert.deepEqual(lines[2], {
      hunkIndex: 1,
      kind: "add",
      oldLine: null,
      newLine: 11,
      content: "  if (!Number.isFinite(base)) {",
    });

    const annotated = formatAnnotatedPatchForPrompt(sampleFile);
    assert.match(annotated, /\[H1\] 10 10 \|   const base = a \+ b;/);
    assert.match(annotated, /\[H1\] -11 \|   return base;/);
    assert.match(annotated, /\[H1\] \+11 \|   if \(!Number\.isFinite\(base\)\) \{/);
    assert.match(annotated, /\[H1\] \+12 \|     throw new Error\('overflow'\);/);
  });

  it("snaps exact lines, ±5 line snippet shifts, end lines, and falls back to side='file'", () => {
    // Exact line match
    const exact = snapFindingToDiff(sampleFile, {
      hunk: 1,
      side: "new",
      newLine: 12,
      endNewLine: 13,
      codeSnippet: "throw new Error('overflow');",
      risk: "low",
      reason: "Use custom error class",
      suggestion: "Throw RangeError",
    });
    assert.equal(exact.hunk, 1);
    assert.equal(exact.side, "new");
    assert.equal(exact.newLine, 12);
    assert.equal(exact.endNewLine, 13);

    // Off-by-2 line number corrected via ±5 snippet tolerance
    const shifted = snapFindingToDiff(sampleFile, {
      hunk: 1,
      side: "new",
      newLine: 14,
      codeSnippet: "throw new Error('overflow');",
      risk: "medium",
      reason: "shifted line",
      suggestion: "fix",
    });
    assert.equal(shifted.side, "new");
    assert.equal(shifted.newLine, 12);
    assert.equal(shifted.hunk, 1);

    // Unmatchable line/snippet falls back to side='file' & hunk=0
    const fallback = snapFindingToDiff(sampleFile, {
      hunk: 1,
      side: "new",
      newLine: 99,
      codeSnippet: "doesNotExistAnywhere();",
      risk: "low",
      reason: "global note",
      suggestion: "check file",
    });
    assert.equal(fallback.side, "file");
    assert.equal(fallback.hunk, 0);
    assert.equal(fallback.newLine, undefined);
  });
});

describe("MR Upgrades (d) & (f): NdjsonFindingStreamParser & timeout retryable fallback", () => {
  it("parses incremental NDJSON lines across chunks and falls back to full JSON on flush", () => {
    const parser = new NdjsonFindingStreamParser();
    const ev1 = parser.push(
      '```ndjson\n{"type":"finding","path":"src/a.ts","hunk":1,"side":"new","newLine":5,"risk":"high","reason":"bug","suggestion":"fix"}\n{"type":"file_rev',
    );
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].type, "finding");
    if (ev1[0].type === "finding") {
      assert.equal(ev1[0].path, "src/a.ts");
      assert.equal(ev1[0].newLine, 5);
    }

    const ev2 = parser.push('iewed","path":"src/a.ts","risk":"high","summary":"done"}\n```');
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].type, "file_reviewed");
    assert.equal(parser.flush().length, 0);

    // Fallback when engine outputs a single JSON object instead of NDJSON lines
    const fallbackParser = new NdjsonFindingStreamParser();
    assert.equal(
      fallbackParser.push(
        JSON.stringify({
          files: [
            {
              path: "src/b.ts",
              risk: "low",
              summary: "ok",
              findings: [{ hunk: 1, side: "new", newLine: 3, risk: "low", reason: "nit", suggestion: "rename" }],
            },
          ],
          summary: "overall ok",
        }),
      ).length,
      0,
    );
    const flushed = fallbackParser.flush();
    assert.equal(flushed.length, 3);
    assert.equal(flushed[0].type, "finding");
    assert.equal(flushed[1].type, "file_reviewed");
    assert.equal(flushed[2].type, "summary");
  });

  it("treats 'timed out after' as retryable model error and falls back to next candidate", async () => {
    assert.equal(isRetryableModelOrCapacityError("codex timed out after 120000ms"), true);
    assert.equal(isRetryableModelOrCapacityError("API request timed out after 90000ms (idle)"), true);

    const { root } = isolatedEnv();
    const fakeCodex = path.join(root, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho codex 1.0.0\n", { mode: 0o755 });

    const seenModels: string[] = [];
    const result = await invokeReviewEngine({
      engine: { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
      config: normalizeConfig({
        cli: {
          codex: {
            enabled: true,
            review_models: ["slow-model"],
            fallback_models: ["fast-model"],
          },
        },
      }),
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      env: { PATH: process.env.PATH, BATON_CODEX_PATH: fakeCodex },
      cliRunnerOverride: async (req: CliRunRequest) => {
        seenModels.push(req.model);
        if (req.model === "slow-model") {
          throw new Error("codex timed out after 120000ms");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ items: [{ hunk: 1, risk: "none", reason: "ok", suggestion: "none" }] }),
          stderr: "",
        };
      },
    });
    assert.deepEqual(seenModels, ["slow-model", "fast-model"]);
    assert.equal(result.model, "fast-model");
  });
});
