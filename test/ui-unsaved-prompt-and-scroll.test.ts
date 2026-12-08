import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { resolveTabSwitchAction } from "../ui/src/components/UnsavedChangesModal.tsx";
import { createTranslator, I18N } from "../ui/src/i18n.ts";

const UI_ROOT = path.resolve(import.meta.dir, "../ui/src");

describe("UI unsaved changes prompt and catalog scroll chaining", () => {
  it("resolveTabSwitchAction guards dirty tab transitions uniformly", () => {
    assert.equal(
      resolveTabSwitchAction({ activeTab: "agy", nextTab: "agy", dirty: true, saving: false }),
      "noop",
    );
    assert.equal(
      resolveTabSwitchAction({ activeTab: "agy", nextTab: "codex", dirty: true, saving: true }),
      "noop",
    );
    assert.equal(
      resolveTabSwitchAction({ activeTab: "agy", nextTab: "codex", dirty: false, saving: false }),
      "switch",
    );
    assert.equal(
      resolveTabSwitchAction({ activeTab: "agy", nextTab: "__settings__", dirty: false, saving: false }),
      "switch",
    );

    for (const [from, to] of [
      ["agy", "codex"],
      ["agy", "__settings__"],
      ["agy", "__insights__"],
      ["agy", "__about__"],
      ["__settings__", "agy"],
      ["__settings__", "__insights__"],
    ]) {
      assert.equal(
        resolveTabSwitchAction({ activeTab: from, nextTab: to, dirty: true, saving: false }),
        "prompt",
        `expected prompt when switching ${from} -> ${to} while dirty`,
      );
    }
  });

  it("provides zh-CN and en translations for unsaved changes modal", () => {
    const requiredKeys = [
      "unsavedModalTitle",
      "unsavedModalDesc",
      "unsavedModalSaveAndSwitch",
      "unsavedModalDiscard",
      "unsavedModalCancel",
    ];

    for (const lang of ["zh-CN", "en"] as const) {
      const t = createTranslator(lang);
      for (const key of requiredKeys) {
        assert.equal(typeof I18N[lang][key], "string", `missing ${lang}.${key}`);
        assert.ok(I18N[lang][key].trim().length > 0, `empty ${lang}.${key}`);
        assert.notEqual(t(key), key);
      }
    }
  });

  it("removes overscroll-behavior: contain from .catalog-list so scroll chains to .workspace-scroll", () => {
    const workspaceCss = fs.readFileSync(path.join(UI_ROOT, "styles/workspace.css"), "utf8");
    const catalogMatch = workspaceCss.match(/\.catalog-list\s*\{([^}]*)\}/);
    assert.ok(catalogMatch, ".catalog-list rule must exist in workspace.css");
    const catalogBlock = catalogMatch[1];
    assert.ok(catalogBlock.includes("overflow-y: auto;"));
    assert.equal(/overscroll-behavior\s*:\s*contain/i.test(catalogBlock), false);
  });

  it("defines modal backdrop z-index >= 1000 and dialog styles in base.css", () => {
    const baseCss = fs.readFileSync(path.join(UI_ROOT, "styles/base.css"), "utf8");
    const backdropMatch = baseCss.match(/\.modal-backdrop\s*\{([^}]*)\}/);
    assert.ok(backdropMatch, ".modal-backdrop rule must exist in base.css");
    const zIndexMatch = backdropMatch[1].match(/z-index\s*:\s*(\d+)/);
    assert.ok(zIndexMatch, ".modal-backdrop must declare numeric z-index");
    assert.ok(Number(zIndexMatch[1]) >= 1000, `expected z-index >= 1000, got ${zIndexMatch[1]}`);
    assert.ok(baseCss.includes(".modal-dialog"));
    assert.ok(baseCss.includes(".modal-actions"));
  });

  it("wires UnsavedChangesModal with 3 actions, Escape/backdrop cancel, and validation error guard", () => {
    const modalSrc = fs.readFileSync(path.join(UI_ROOT, "components/UnsavedChangesModal.tsx"), "utf8");
    assert.ok(modalSrc.includes('role="dialog"'));
    assert.ok(modalSrc.includes('aria-modal="true"'));
    assert.ok(modalSrc.includes('e.key === "Escape"'));
    assert.ok(modalSrc.includes("e.target === e.currentTarget"));
    assert.ok(modalSrc.includes('id="btn-modal-discard"'));
    assert.ok(modalSrc.includes('id="btn-modal-cancel"'));
    assert.ok(modalSrc.includes('id="btn-modal-save-switch"'));
    assert.ok(modalSrc.includes("disabled={saving || hasValidationErrors}"));
    assert.ok(modalSrc.includes('id="unsaved-modal-errors"'));

    const appSrc = fs.readFileSync(path.join(UI_ROOT, "App.tsx"), "utf8");
    assert.ok(appSrc.includes("handleSaveConfig = useCallback(async (): Promise<boolean>"));
    assert.ok(appSrc.includes("const ok = await handleSaveConfig();"));
    assert.ok(appSrc.includes("setPendingTab(null);"));
    assert.ok(appSrc.includes("if (ok) {"));
    assert.ok(appSrc.includes("const reverted = structuredClone(savedRef.current);"));
    assert.ok(appSrc.includes("<UnsavedChangesModal"));
  });
});
