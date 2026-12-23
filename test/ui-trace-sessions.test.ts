import { expect, test } from "bun:test";
import type { TraceSummary } from "../ui/src/api/traces.js";
import { filterTraceSessions, groupTraceSessions, locateTraceSession, traceSessionTitle } from "../ui/src/components/TraceSessionsModel.js";
import { createTranslator } from "../ui/src/i18n.js";

const t = createTranslator("en");
const base: TraceSummary = { id: "trace-000", runtime: "claude", model: "model-a", status: "success", startedAt: new Date(2026, 11, 22, 23, 59).getTime() };
const traces: TraceSummary[] = [
  { ...base, id: "a", provider: "Provider One", model: "model-a", title: "Repo #13", stage: "planner", sessionId: "sdk-1", totalFiles: 5 },
  { ...base, id: "b", provider: "Provider Two", title: "Repo #14", stage: "review" },
  { ...base, id: "c", provider: "Provider One", model: "model-b", title: "Repo #15", stage: "review" },
  { ...base, id: "d", startedAt: new Date(2026, 11, 23, 0, 1).getTime(), model: "" },
];

test("session tree groups by local calendar date, provider and model and keeps newer dates first", () => {
  const days = groupTraceSessions(traces, "en", t);
  expect(days.map(day => day.count)).toEqual([1, 3]);
  expect(days[0].groups[0].label).toBe("Unknown provider");
  expect(days[0].groups[0].groups[0].label).toBe("Unknown model");
  const one = days[1].groups.find(group => group.label === "Provider One")!;
  expect(one.groups.map(group => group.label)).toEqual(["model-a", "model-b"]);
  expect(one.ids).toEqual(["a", "c"]);
  expect(one.groups[0].traces.map(trace => trace.id)).toEqual(["a"]);
});

test("session search supports readable titles, localized stages, SDK IDs, trace IDs and existing metadata", () => {
  for (const query of ["repo #13", "Review plan", "SDK-1", "a"]) {
    const filtered = filterTraceSessions(traces, query, "en", t);
    expect(locateTraceSession(filtered, query, "b")?.id).toBe("a");
  }
  expect(filterTraceSessions(traces, "claude", "en", t)).toEqual(traces);
  expect(filterTraceSessions(traces, "深度审阅", "zh-CN", createTranslator("zh-CN")).map(trace => trace.id)).toEqual(["b", "c"]);
  expect(traceSessionTitle(traces[0], t)).toBe("Review plan · Repo #13 · 5 files");
  expect(traceSessionTitle(traces[3], t)).toBe("Agent session");
});


test("legacy traces group readable engines explicitly and normalize unknown models", () => {
  const legacy = [
    { ...base, id: "legacy-1", engineId: "codex", model: "unknown" },
    { ...base, id: "legacy-2", engineId: "provider:Local Claude", model: "Unknown" },
    { ...base, id: "legacy-3", engineId: "f5a6b123-01de-4279-a500-4aae0728e910", model: "" },
    { ...base, id: "legacy-4", engineId: "aa01c82abe152d6e11fe" },
    { ...base, id: "legacy-5", provider: "codex", engineId: "codex" },
  ];
  const providers = groupTraceSessions(legacy, "en", t)[0].groups;
  expect(providers.map(group => group.label)).toEqual(["Engine · codex", "Engine · Local Claude", "Unknown provider", "codex"]);
  expect(providers[0].groups[0].label).toBe("Unknown model");
  expect(providers[1].groups[0].label).toBe("Unknown model");
  expect(providers[2].ids).toEqual(["legacy-3", "legacy-4"]);
  const chinese = createTranslator("zh-CN");
  expect(groupTraceSessions(legacy, "zh-CN", chinese)[0].groups[0].label).toBe("引擎 · codex");
  expect(filterTraceSessions(legacy, "引擎 · codex", "zh-CN", chinese).map(trace => trace.id)).toEqual(["legacy-1"]);
});
