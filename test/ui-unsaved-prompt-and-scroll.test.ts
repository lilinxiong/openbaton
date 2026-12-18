import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { getFocusableElements, resolveTabSwitchAction, trapModalTabKey } from "../ui/src/components/UnsavedChangesModal.tsx";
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

  it("defines modal backdrop z-index >= 1000 and dialog styles in base.css (via shell.css)", () => {
    const baseCss = fs.readFileSync(path.join(UI_ROOT, "styles/base.css"), "utf8");
    assert.ok(baseCss.includes("./shell.css"), "base.css must import shell.css");
    const shellCss = fs.readFileSync(path.join(UI_ROOT, "styles/shell.css"), "utf8");
    const backdropMatch = shellCss.match(/\.modal-backdrop\s*\{([^}]*)\}/);
    assert.ok(backdropMatch, ".modal-backdrop rule must exist in shell.css");
    const zIndexMatch = backdropMatch[1].match(/z-index\s*:\s*(\d+)/);
    assert.ok(zIndexMatch, ".modal-backdrop must declare numeric z-index");
    assert.ok(Number(zIndexMatch[1]) >= 1000, `expected z-index >= 1000, got ${zIndexMatch[1]}`);
    assert.ok(shellCss.includes(".modal-dialog"));
    assert.ok(shellCss.includes(".modal-actions"));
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

  it("traps Tab and Shift+Tab inside UnsavedChangesModal, skips disabled buttons, and pulls outside focus back in", () => {
    const createMockButton = (id: string, disabled = false) => {
      let focused = 0;
      return {
        id,
        disabled,
        tabIndex: 0,
        get focusCount() {
          return focused;
        },
        hasAttribute(name: string) {
          return name === "disabled" ? this.disabled : false;
        },
        getAttribute(_name: string) {
          return null;
        },
        focus() {
          focused += 1;
          activeElement = this as unknown as Element;
        },
      };
    };

    const discardBtn = createMockButton("btn-modal-discard");
    const cancelBtn = createMockButton("btn-modal-cancel");
    const saveBtn = createMockButton("btn-modal-save-switch");
    const buttons = [discardBtn, cancelBtn, saveBtn];
    let activeElement: Element | null = cancelBtn as unknown as Element;
    let dialogFocused = 0;

    const dialog = {
      contains(el: Element | null) {
        return el === (this as unknown as Element) || buttons.includes(el as unknown as (typeof buttons)[number]);
      },
      querySelectorAll() {
        return buttons.filter((b) => !b.disabled);
      },
      focus() {
        dialogFocused += 1;
        activeElement = this as unknown as Element;
      },
    } as unknown as HTMLElement;

    const makeKeyEvent = (overrides: Partial<KeyboardEvent> = {}) => {
      let defaultPrevented = false;
      let stopped = false;
      return {
        key: "Tab",
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        get defaultPrevented() {
          return defaultPrevented;
        },
        get propagationStopped() {
          return stopped;
        },
        ...overrides,
      };
    };

    // Forward Tab cycles cancel -> save -> discard -> cancel
    assert.equal(getFocusableElements(dialog).length, 3);
    let ev = makeKeyEvent();
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(ev.defaultPrevented, true);
    assert.equal(ev.propagationStopped, true);
    assert.equal(activeElement, saveBtn as unknown as Element);

    ev = makeKeyEvent();
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, discardBtn as unknown as Element);

    // Shift+Tab wraps discard -> save -> cancel
    ev = makeKeyEvent({ shiftKey: true });
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, saveBtn as unknown as Element);

    ev = makeKeyEvent({ shiftKey: true });
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, cancelBtn as unknown as Element);

    // Disabled Save & Switch (e.g. validationErrors exist) is skipped
    saveBtn.disabled = true;
    assert.deepEqual(
      getFocusableElements(dialog).map((el) => (el as unknown as { id: string }).id),
      ["btn-modal-discard", "btn-modal-cancel"],
    );

    ev = makeKeyEvent();
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, discardBtn as unknown as Element);

    ev = makeKeyEvent({ shiftKey: true });
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, cancelBtn as unknown as Element);

    // Outside activeElement is pulled into the modal on Tab / Shift+Tab
    const outsideEl = createMockButton("outside-nav") as unknown as Element;
    activeElement = outsideEl;
    ev = makeKeyEvent();
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, discardBtn as unknown as Element);

    activeElement = outsideEl;
    ev = makeKeyEvent({ shiftKey: true });
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(activeElement, cancelBtn as unknown as Element);

    // All buttons disabled while saving -> prevents default and keeps focus on dialog
    discardBtn.disabled = true;
    cancelBtn.disabled = true;
    activeElement = outsideEl;
    ev = makeKeyEvent();
    assert.equal(trapModalTabKey(ev, dialog, activeElement), true);
    assert.equal(ev.defaultPrevented, true);
    assert.equal(dialogFocused, 1);

    // Non-Tab or modified Tab keys are ignored
    for (const ignored of [
      makeKeyEvent({ key: "Enter" }),
      makeKeyEvent({ ctrlKey: true }),
      makeKeyEvent({ altKey: true }),
      makeKeyEvent({ metaKey: true }),
    ]) {
      assert.equal(trapModalTabKey(ignored, dialog, activeElement), false);
      assert.equal(ignored.defaultPrevented, false);
    }
  });

  it("wires modal dialogRef, focus restoration, background inert/aria-hidden, and pendingTab switch guard", () => {
    const modalSrc = fs.readFileSync(path.join(UI_ROOT, "components/UnsavedChangesModal.tsx"), "utf8");
    assert.ok(modalSrc.includes("ref={dialogRef}"), "dialogRef must be attached to .modal-dialog");
    assert.ok(modalSrc.includes("previousActiveElement"), "must save previousActiveElement on open");
    assert.ok(modalSrc.includes("previousActiveElement.isConnected"), "must guard focus restore with isConnected");
    assert.ok(modalSrc.includes("previousActiveElement.focus()"), "must restore focus on close");
    assert.ok(modalSrc.includes("trapModalTabKey(e, dialog, document.activeElement)"), "keydown capture listener must trap Tab");
    assert.ok(modalSrc.includes('window.addEventListener("keydown", handleKeyDown, true)'));
    assert.ok(modalSrc.includes('window.removeEventListener("keydown", handleKeyDown, true)'));

    const appSrc = fs.readFileSync(path.join(UI_ROOT, "App.tsx"), "utf8");
    assert.ok(
      appSrc.includes('<aside class="sidebar" inert={pendingTab !== null} aria-hidden={pendingTab !== null ? "true" : undefined}>'),
      ".sidebar must become inert and aria-hidden while modal is open",
    );
    assert.ok(
      appSrc.includes('<div class="workspace" inert={pendingTab !== null} aria-hidden={pendingTab !== null ? "true" : undefined}>'),
      ".workspace must become inert and aria-hidden while modal is open",
    );
    assert.ok(appSrc.includes("if (pendingTab !== null) return;"), "handleSelectTab must ignore tab switches while pendingTab !== null");
    assert.ok(appSrc.includes("returnFocusRef={modalReturnFocusRef}"), "App must preserve trigger focus across inert transition");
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
