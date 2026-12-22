import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../ui/src/styles/mr-diff.css", import.meta.url), "utf8");

test("hunk headers stick to the actual top edge of the diff scrollport in every diff mode", () => {
  expect(css).toMatch(/\.mr-diff-body\s*\{[^}]*padding:\s*0 14px 28px;/);
  expect(css).toMatch(/\.mr-diff-viewer\.is-unified\.is-nowrap \.mr-diff-body\s*\{[^}]*padding:\s*0 0 28px;/);
  expect(css).toMatch(/\.mr-hunk-header\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/);
  expect(css).toMatch(/\.mr-diff-body > :first-child\s*\{[^}]*margin-top:\s*12px;/);
});

test("long file paths shrink their directory before the filename and preserve the copy button", () => {
  expect(css).toMatch(/\.mr-diff-file-dir\s*\{[^}]*flex:\s*0 1 auto;/);
  expect(css).toMatch(/\.mr-diff-file-basename\s*\{[^}]*flex:\s*0 0 auto;/);
  expect(css).toMatch(/\.mr-copy-file-path-btn\s*\{[^}]*flex-shrink:\s*0;/);
});
