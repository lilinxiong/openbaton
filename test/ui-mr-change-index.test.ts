import { expect, test } from "bun:test";
import { indexChanges, searchChanges } from "../ui/src/components/mr/changeIndex";

test("searches only changed lines and retains the correct side and line number", () => {
  const index = indexChanges([{ path: "a.ts", patch: "@@ -4,2 +9,2 @@\n Same foo\n-Foo\n+foo bar\n" }]);
  expect(searchChanges(index, "FOO").hits).toEqual([
    { path: "a.ts", side: "old", lineNumber: 5, text: "Foo" },
    { path: "a.ts", side: "new", lineNumber: 10, text: "foo bar" },
  ]);
  expect(searchChanges(index, "").total).toBe(0);
});
