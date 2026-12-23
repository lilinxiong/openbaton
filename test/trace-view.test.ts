import { expect, test } from "bun:test";
import { intervals, latestUsage, overview, title, trajectory } from "../ui/src/components/TraceModel.js";
import { watchTraces, type TraceEventSummary } from "../ui/src/api/traces.js";

const event = (seq: number, type: string, data: Record<string, unknown> = {}): TraceEventSummary =>
  ({ type, id: "fixture", time: seq * 100, seq, cursor: seq * 200, data });
const t = (key: string, vars?: Record<string, string | number>) => key + (vars?.count ?? "");

test("trace workflow identifies silent reasoning and explicit failures", () => {
  const events = [
    event(1, "plan.invoke", { attempt: 1 }),
    event(2, "plan.activity", { phase: "reasoning", outputChars: 0 }),
    event(3, "plan.activity", { phase: "reasoning", outputChars: 0 }),
    event(4, "plan.activity", { phase: "generating", outputChars: 42 }),
    event(5, "plan.invalid", { failed: true, preview: "missing dependency" }),
    event(6, "run.end", { status: "error" }),
  ];
  expect(title(events[1], t)).toBe("traceReasoning");
  expect(title(events[3], t)).toContain("traceChars42");
  const rows = trajectory(events, "reasoning", false, t);
  expect(rows[0].group).toContain("traceAttempt1");
  expect(intervals(events, rows, 700).map(b => [b.row.event.seq, b.until])).toEqual([[2, 400]]);
  expect(trajectory(events, "dependency", true, t).map(r => r.event.seq)).toEqual([5]);
  expect(trajectory(events, "", true, t).map(r => r.event.seq)).toEqual([5, 6]);
});

test("trace timeline matches concurrent calls by id and preserves selected bin", () => {
  const events = [
    event(20, "turn.start"),
    event(21, "tool.start", { id: "a" }),
    event(22, "tool.start", { id: "b" }),
    event(23, "tool.end", { id: "b", failed: true }),
    event(24, "tool.end", { id: "a" }),
    event(25, "turn.end"),
  ];
  const rows = trajectory(events, "", false, t);
  expect(rows[1].group).toBe("traceTurn20");
  expect(intervals(events, rows, 3000).map(b => [b.row.event.seq, b.until])).toEqual([[20, 2500], [21, 2400], [22, 2300]]);
  const bins = overview(rows, 0, 999999, events[1].cursor);
  expect(bins.find(b => b.row.lane === "Tools")).toMatchObject({ count: 3, row: { event: { seq: 21 } } });
  expect(bins.find(b => b.row.lane === "Errors")?.row.event.seq).toBe(23);
});

test("usage snapshots do not double count partial updates or assume hidden reasoning is text", () => {
  const events = [
    event(1, "usage", { input_tokens: 42, output_tokens: 1 }),
    event(2, "usage", { output_tokens: 9, reasoning_output_tokens: 7 }),
  ];
  expect(latestUsage(events)).toEqual({ input: 42, output: 9, reasoning: 7 });
  expect(latestUsage([...events, event(3, "turn.start"), event(4, "usage", { usage: { thoughtsTokenCount: 6 } })]))
    .toEqual({ reasoning: 6 });
});

test("trace subscription authenticates and resumes from the next byte without duplicate events", async () => {
  const original = globalThis.fetch;
  const requests: [string, string | null][] = [];
  const messages: string[] = [];
  let stop: (() => void) | undefined;
  try {
    globalThis.fetch = (async (url: RequestInfo | URL, options?: RequestInit) => {
      requests.push([String(url), new Headers(options?.headers).get("X-Baton-Token")]);
      const frames = requests.length === 1
        ? [{ type: "snapshot", events: [event(0, "run.start")], cursor: 200, truncated: false }]
        : [{ type: "ping" }, { type: "event", event: event(0, "run.start"), cursor: 200 },
           { type: "event", event: event(1, "run.end"), cursor: 400 }, { type: "end" }];
      return new Response(frames.map(line => JSON.stringify(line)).join("\n") + "\n");
    }) as typeof fetch;
    await new Promise<void>(resolve => {
      stop = watchTraces("fixture-token", { id: "fixture", update(frame) {
        messages.push(frame.type);
        if (frame.type === "event") resolve();
      } }, () => {});
    });
    expect(messages).toEqual(["snapshot", "event"]);
    expect(requests).toEqual([["/api/traces/fixture/live", "fixture-token"], ["/api/traces/fixture/live?cursor=200", "fixture-token"]]);
  } finally {
    stop?.();
    globalThis.fetch = original;
  }
});

test("repair and invalid task labels identify the affected task without renumbering", () => {
  expect(title(event(1, "plan.repair", { taskIndex: 3, kind: "missing-dependencies" }), t)).toBe("traceTask3 · traceEmptyDeps");
  expect(title(event(2, "plan.repair", { taskIndex: 36, kind: "duplicate-primary" }), t)).toBe("traceTask36 · traceDuplicate");
  expect(title(event(3, "plan.invalid", { taskIndex: 6, field: "dependsOn" }), t)).toBe("traceTask6 · traceInvalid · dependsOn");
});
