import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { quick20Ids, selectQuick20 } from "../scripts/review-quick20.js";

test("quick20 selects exactly the manifest in order and preserves case objects", () => {
  const expected = quick20Ids.map((id, index) => ({ id, index }));
  const selected = selectQuick20([...expected, { id: "other", index: -1 }].reverse());
  expect(selected).toHaveLength(20);
  expect(new Set(quick20Ids).size).toBe(20);
  selected.forEach((item, index) => expect(item).toBe(expected[index]));
});

test("quick20 rejects missing or ambiguous cases", () => {
  const cases = quick20Ids.map(id => ({ id }));
  expect(() => selectQuick20(cases.slice(1))).toThrow(quick20Ids[0]);
  expect(() => selectQuick20([...cases, cases[1]])).toThrow(quick20Ids[1]);
});

test("quick20 covers three sources with diff-visible positives and known false positives", async () => {
  const golden = new URL("../benchmarks/code-review-benchmark/golden.jsonl", import.meta.url);
  const rows = (await readFile(golden, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const selected = selectQuick20(rows);
  const sources = selected.map(row => row.source.dataset);
  expect(sources.filter(source => source === "jetbrains_kotlin_qa")).toHaveLength(5);
  expect(sources.filter(source => source === "aacr_bench")).toHaveLength(9);
  expect(sources.filter(source => source === "review_bench")).toHaveLength(6);
  expect(new Set(selected.map(row => row.language)).size).toBe(11);
  const labels = selected.map(row => row.golden_comments
    .filter(comment => comment.context_required === "diff" && comment.original_metadata.path_in_patch === true)
    .map(comment => comment.label));
  for (const group of labels) expect(group).toContain("tp");
  expect(labels.filter(group => group.includes("fp"))).toHaveLength(6);
  expect(labels.flat().filter(label => label === "tp")).toHaveLength(39);
  expect(labels.flat().filter(label => label === "fp")).toHaveLength(17);
});
