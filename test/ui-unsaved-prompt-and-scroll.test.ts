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

  it("isolates catalog item drag to .catalog-item-top and prevents pill mousedown blur", () => {
    const workspaceSrc = fs.readFileSync(path.join(UI_ROOT, "components/WorkspaceView.tsx"), "utf8");

    const cardStart = workspaceSrc.indexOf("key={model.id}");
    const topStart = workspaceSrc.indexOf('class="catalog-item-top"');
    assert.ok(cardStart > -1 && topStart > cardStart, "catalog-item and catalog-item-top markup must exist in WorkspaceView.tsx");

    const outerCardOpenTag = workspaceSrc.slice(cardStart, topStart);
    assert.equal(outerCardOpenTag.includes("draggable"), false, ".catalog-item must not be draggable");
    assert.equal(outerCardOpenTag.includes("onDragStart"), false, ".catalog-item must not own onDragStart");
    assert.equal(outerCardOpenTag.includes("onDragEnd"), false, ".catalog-item must not own onDragEnd");

    const topEnd = workspaceSrc.indexOf('<span class="drag-handle"', topStart);
    assert.ok(topEnd > topStart, "drag-handle must follow catalog-item-top");
    const topSection = workspaceSrc.slice(topStart, topEnd);
    assert.ok(topSection.includes("draggable"), ".catalog-item-top must own draggable");
    assert.ok(topSection.includes("onDragStart"), ".catalog-item-top must own onDragStart");
    assert.ok(topSection.includes("onDragEnd={clearDragMarkers}"), ".catalog-item-top must own onDragEnd");
    assert.ok(topSection.includes('.closest(".catalog-item")'), "onDragStart must resolve card via closest('.catalog-item')");
    assert.ok(topSection.includes("setDragImage"), "onDragStart must preserve card drag preview via setDragImage");

    const pillsStart = workspaceSrc.indexOf('class="catalog-item-pills"');
    const pillBtnStart = workspaceSrc.indexOf("<button", pillsStart);
    const pillBtnEnd = workspaceSrc.indexOf("</button>", pillBtnStart);
    assert.ok(pillBtnStart > -1 && pillBtnEnd > pillBtnStart, ".pool-quick-pill button must exist in WorkspaceView.tsx");
    const pillButton = workspaceSrc.slice(pillBtnStart, pillBtnEnd);
    assert.ok(pillButton.includes('class={`pool-quick-pill'), "button inside .catalog-item-pills must have pool-quick-pill class");
    assert.ok(pillButton.includes("onMouseDown"), ".pool-quick-pill must handle onMouseDown");
    assert.ok(pillButton.includes("e.preventDefault()"), ".pool-quick-pill onMouseDown must preventDefault to avoid input blur");
    assert.ok(pillButton.includes("e.stopPropagation()"), ".pool-quick-pill onMouseDown must stopPropagation");
    assert.ok(pillButton.includes("togglePoolItem(cliId, pool.key, model.id)"), ".pool-quick-pill onClick must toggle pool item");

    const searchStart = workspaceSrc.indexOf('id="catalog-search"');
    const searchEnd = workspaceSrc.indexOf('<div class="catalog-list"', searchStart);
    assert.ok(searchStart > -1 && searchEnd > searchStart, "#catalog-search input must exist in WorkspaceView.tsx");
    const searchInput = workspaceSrc.slice(searchStart, searchEnd);
    assert.ok(
      searchInput.includes('(prev[cliId] || "") === nextVal ? prev'),
      "#catalog-search onInput must skip no-op state updates",
    );
  });

  it("scopes grab cursor to .catalog-item-top and disables text selection on .pool-quick-pill", () => {
    const workspaceCss = fs.readFileSync(path.join(UI_ROOT, "styles/workspace.css"), "utf8");

    const itemMatch = workspaceCss.match(/\.catalog-item\s*\{([^}]*)\}/);
    assert.ok(itemMatch, ".catalog-item rule must exist in workspace.css");
    assert.equal(/cursor\s*:\s*grab/i.test(itemMatch[1]), false, ".catalog-item must not declare cursor: grab");
    assert.equal(/\.catalog-item:active\s*\{/.test(workspaceCss), false, ".catalog-item:active must not remain");

    const itemTopMatch = workspaceCss.match(/\.catalog-item-top\s*\{([^}]*)\}/);
    assert.ok(itemTopMatch, ".catalog-item-top rule must exist in workspace.css");
    assert.ok(/cursor\s*:\s*grab\s*;/i.test(itemTopMatch[1]), ".catalog-item-top must declare cursor: grab");

    const itemTopActiveMatch = workspaceCss.match(/\.catalog-item-top:active\s*\{([^}]*)\}/);
    assert.ok(itemTopActiveMatch, ".catalog-item-top:active rule must exist in workspace.css");
    assert.ok(/cursor\s*:\s*grabbing\s*;/i.test(itemTopActiveMatch[1]), ".catalog-item-top:active must declare cursor: grabbing");

    const pillMatch = workspaceCss.match(/\.pool-quick-pill\s*\{([^}]*)\}/);
    assert.ok(pillMatch, ".pool-quick-pill rule must exist in workspace.css");
    assert.ok(/user-select\s*:\s*none\s*;/i.test(pillMatch[1]), ".pool-quick-pill must declare user-select: none");
  });
});
