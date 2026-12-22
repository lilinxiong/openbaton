import { describe, expect, it } from "bun:test";
import { nearestVisibleContextButton } from "../ui/src/components/mr/diff/context-shortcuts";
import { DEFAULT_MR_SHORTCUTS, resolveShortcuts, matchesShortcut } from "../ui/src/components/mr/shortcuts";
import { DEFAULT_MR_SHORTCUTS as SERVER_SHORTCUTS } from "../src/lib/config/types";

describe("MR context expansion shortcuts", () => {
  it("defaults to distinct bindings and preserves custom or disabled bindings", () => {
    expect(DEFAULT_MR_SHORTCUTS).toEqual(SERVER_SHORTCUTS);
    expect(new Set(Object.values(DEFAULT_MR_SHORTCUTS)).size).toBe(Object.keys(DEFAULT_MR_SHORTCUTS).length);
    expect(resolveShortcuts({ expand_context_before: "i", expand_context_after: "" })).toMatchObject({
      expand_context_before: "i",
      expand_context_after: "",
    });
    expect(matchesShortcut({ key: "u", code: "KeyU", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false } as KeyboardEvent, DEFAULT_MR_SHORTCUTS.expand_context_before)).toBe(true);
  });

  it("selects only the closest visible button in the given direction", () => {
    const viewport = { top: 100, bottom: 500 };
    const above = { top: 60, bottom: 100 };
    const partiallyVisible = { top: 80, bottom: 120 };
    const centered = { top: 280, bottom: 316 };
    const below = { top: 500, bottom: 540 };
    expect(nearestVisibleContextButton([above, partiallyVisible, centered, below], viewport)).toBe(centered);
    expect(nearestVisibleContextButton([above, partiallyVisible, below], viewport)).toBe(partiallyVisible);
    expect(nearestVisibleContextButton([above, below], viewport)).toBeUndefined();
  });
});
