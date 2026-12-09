import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import {
  INSIGHTS_FETCH_TIMEOUT_MS,
  RETURN_REFRESH_MIN_GAP_MS,
  shouldRefreshOnReturn,
} from "../ui/src/api.ts";
import { createTranslator, I18N } from "../ui/src/i18n.ts";

describe("Insights return-to-window refresh", () => {
  it("uses 3000ms dedup gap and 15000ms fetch timeout defaults", () => {
    assert.equal(RETURN_REFRESH_MIN_GAP_MS, 3000);
    assert.equal(INSIGHTS_FETCH_TIMEOUT_MS, 15_000);
  });

  it("shouldRefreshOnReturn returns false when auto-refresh is disabled (refreshSec <= 0)", () => {
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 0,
        now: 10_000,
        lastLoadedAt: 1_000,
        loading: false,
        hidden: false,
      }),
      false,
    );
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: -15,
        now: 10_000,
        lastLoadedAt: 0,
        loading: false,
        hidden: false,
      }),
      false,
    );
  });

  it("shouldRefreshOnReturn returns false when document is hidden", () => {
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 30,
        now: 10_000,
        lastLoadedAt: 1_000,
        loading: false,
        hidden: true,
      }),
      false,
    );
  });

  it("shouldRefreshOnReturn returns false when a request is already loading", () => {
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 30,
        now: 10_000,
        lastLoadedAt: 1_000,
        loading: true,
        hidden: false,
      }),
      false,
    );
  });

  it("shouldRefreshOnReturn deduplicates triggers within minGapMs (3000ms)", () => {
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 30,
        now: 5_999,
        lastLoadedAt: 3_000,
        loading: false,
        hidden: false,
      }),
      false,
    );
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 30,
        now: 6_000,
        lastLoadedAt: 3_000,
        loading: false,
        hidden: false,
      }),
      true,
    );
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 30,
        now: 4_500,
        lastLoadedAt: 3_000,
        loading: false,
        hidden: false,
        minGapMs: 1_000,
      }),
      true,
    );
  });

  it("shouldRefreshOnReturn allows refresh when visible, idle, enabled, and never loaded or past gap", () => {
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 15,
        now: 1_000,
        lastLoadedAt: 0,
        loading: false,
        hidden: false,
      }),
      true,
    );
    assert.equal(
      shouldRefreshOnReturn({
        refreshSec: 300,
        now: 12_000,
        lastLoadedAt: 5_000,
        loading: false,
        hidden: false,
      }),
      true,
    );
  });

  it("listens to visibilitychange, focus, and openbaton:window-shown with no-store timeout fetch", () => {
    const source = fs.readFileSync(
      path.resolve(import.meta.dir, "../ui/src/components/InsightsView.tsx"),
      "utf8",
    );
    assert.ok(source.includes("new AbortController()"));
    assert.ok(source.includes('cache: "no-store"'));
    assert.ok(source.includes("window.clearTimeout(timeoutId)"));
    assert.ok(source.includes('console.warn("[insights] background refresh failed"'));
    assert.ok(source.includes('"visibilitychange"'));
    assert.ok(source.includes('"focus"'));
    assert.ok(source.includes('"openbaton:window-shown"'));
  });

  it("provides zh-CN and en translations for webInspector setting", () => {
    for (const lang of ["zh-CN", "en"] as const) {
      const t = createTranslator(lang);
      for (const key of ["webInspectorLabel", "webInspectorHint"]) {
        assert.equal(typeof I18N[lang][key], "string", `missing ${lang}.${key}`);
        assert.ok(I18N[lang][key].trim().length > 0, `empty ${lang}.${key}`);
        assert.notEqual(t(key), key);
      }
    }
  });
});
