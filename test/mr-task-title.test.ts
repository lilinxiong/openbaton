import { expect, test } from "bun:test";
import { createTaskTitleReader, normalizeTaskTitle } from "../src/lib/mr/engines/task-title.js";
import { buildL1TriageSchema, L1_TRIAGE_SYSTEM_PROMPT } from "../src/lib/mr/funnel/l1-prompt-schema.js";
import { extendSegmentSchema } from "../src/lib/mr/funnel/l1-segments.js";

test("batch and segmented L1 schemas share an optional leading taskTitle", () => {
  for (const schema of [buildL1TriageSchema(), extendSegmentSchema(buildL1TriageSchema(true))]) {
    expect(Object.keys(schema.properties as object)).toEqual(["taskTitle", "files"]);
    expect(schema.required).toEqual(["files"]);
  }
  expect(L1_TRIAGE_SYSTEM_PROMPT).toContain('{"taskTitle":');
});

test("a split escaped title is decoded once, and other content is ignored", () => {
  const read = createTaskTitleReader();
  expect(read(' ```json\n{"task')).toBeUndefined();
  expect(read('Title": "检查 \\"')).toBeUndefined();
  expect(read('RTC\\" 切换"')).toBe('检查 "RTC" 切换');
  expect(read(',"files":[]}')).toBeUndefined();
  for (const input of ['示例 {"taskTitle":"示例"}', '{"files":[{"taskTitle":"文件"}]}', L1_TRIAGE_SYSTEM_PROMPT]) {
    expect(createTaskTitleReader()(input)).toBeUndefined();
  }
});

test("titles are short single-line text", () => {
  expect(normalizeTaskTitle("  RTC  切换 ")).toBe("RTC 切换");
  for (const input of [false, null, {}, "", " ", "a\nb", "a\u202eb", "[REDACTED]", "<任务名>", "过".repeat(37)]) {
    expect(normalizeTaskTitle(input)).toBeUndefined();
  }
});
