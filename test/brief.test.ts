import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatBrief, inspectBrief, parseBrief, prepareBrief, type WorkerBriefCheckpoint, type WorkerBriefGuardrails } from "../src/lib/brief.js";

describe("worker briefs", () => {
  it("parses and formats complete bounded worker context", () => {
    const brief = parseBrief({
      goal: "Add the parser",
      decisions: ["Keep the API pure"],
      scope: ["src/lib", "test"],
      acceptance: ["The focused test passes"],
      context: ["The repository uses TypeScript"],
      constraints: ["Do not edit the CLI"],
      mode: "write",
      handoff: { existingChanges: "No changes", checks: "npm test", unresolvedIssues: "None" },
    });
    assert.equal(brief.mode, "write");
    const prompt = formatBrief(brief);
    assert.match(prompt, /Use this brief, not parent history/);
    assert.match(prompt, /Follow settled decisions/);
    assert.match(prompt, /escalate out-of-scope decisions/);
    assert.match(prompt, /No commit or push/);
    assert.match(prompt, /status completed\|checkpoint\|needs_decision\|stalled\|blocked\|failed/);
    assert.match(prompt, /changed locations/);
    assert.match(prompt, /check evidence/);
    assert.match(prompt, /detailed logs: file refs/);
    assert.match(prompt, /Existing changes: No changes/);
    assert.doesNotMatch(prompt, /^Guardrails:/m);
  });

  it("inspects code-point prompt size and ranks field contributions without enforcing a budget", () => {
    const brief = parseBrief({
      goal: "Plan 😀",
      decisions: ["Keep it short", "Use code points"],
      scope: ["src"],
      acceptance: ["Report the result"],
    });
    const promptChars = [...formatBrief(brief)].length;
    const inspection = inspectBrief(brief, promptChars);
    assert.equal(inspection.prompt_chars, Array.from(formatBrief(brief)).length);
    assert.equal(inspection.budget_chars, promptChars);
    assert.equal(inspection.over_budget, false);
    assert.equal(inspection.largest_fields[0].field, "decisions");
    assert.equal(inspection.largest_fields.find((item) => item.field === "goal")?.chars, 6);
    assert.deepEqual(
      inspection.largest_fields.map((item) => item.chars),
      [...inspection.largest_fields.map((item) => item.chars)].sort((left, right) => right - left),
    );
    assert.equal(inspectBrief(brief, promptChars - 1).over_budget, true);
    assert.deepEqual(prepareBrief(brief, promptChars), { prompt: formatBrief(brief) });
    assert.deepEqual(prepareBrief(brief, promptChars - 1), {
      prompt: formatBrief(brief), diagnostics: inspectBrief(brief, promptChars - 1),
    });
    for (const budget of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      assert.throws(() => inspectBrief(brief, budget), /BRIEF_BUDGET_INVALID/);
    }
  });

  it("defaults omitted optional fields to a read-only brief", () => {
    assert.deepEqual(parseBrief({ goal: "Review", acceptance: ["Report findings"] }), {
      goal: "Review",
      decisions: [],
      scope: [],
      acceptance: ["Report findings"],
      context: [],
      constraints: [],
      mode: "read-only",
    });
  });

  it("rejects missing required fields and invalid scoped writes", () => {
    assert.throws(() => parseBrief({ goal: "Review", acceptance: ["Done"], constaints: ["do not write"] }), /not a supported field/);
    assert.throws(() => parseBrief({ goal: "Review", acceptance: ["Done"], handoff: { check: "passed" } }), /not a supported field/);
    for (const scope of ["\\\\server\\share", "C:relative", "src\0file"]) {
      assert.throws(() => parseBrief({ goal: "Review", acceptance: ["Done"], scope: [scope] }), /relative module or directory path/);
    }
    assert.throws(() => parseBrief({ acceptance: ["Done"] }), /goal is required/);
    assert.throws(() => parseBrief({ goal: "Write", acceptance: [] }), /acceptance must not be empty/);
    assert.throws(() => parseBrief({ goal: "Write", acceptance: ["Done"], mode: "write" }), /scope is required/);
    assert.throws(() => parseBrief({ goal: "Review", acceptance: ["Done"], scope: ["../private"] }), /must not contain '\.\.'/);
    assert.throws(() => parseBrief({ goal: "Review", acceptance: ["Done"], scope: ["/private"] }), /relative module or directory path/);
    assert.throws(() => parseBrief({ goal: "Review", acceptance: ["Done"], decisions: "one" }), /decisions must be an array/);
  });

  it("parses and validates guardrails fields and omits empty guardrails", () => {
    const checkpoint: WorkerBriefCheckpoint = "before-write";
    const guardrails: WorkerBriefGuardrails = {
      checkpoint,
      maxRetries: 20,
      maxFiles: 500,
      maxDiffLines: 100_000,
      stopOnScopeDrift: false,
      stopConditions: ["Schema migration needed", "Network access required"],
    };
    const parsed = parseBrief({
      goal: "Update parser",
      scope: ["src/lib"],
      acceptance: ["Tests pass"],
      mode: "write",
      guardrails,
    });
    assert.deepEqual(parsed.guardrails, guardrails);

    const minBounds = parseBrief({
      goal: "Check bounds",
      acceptance: ["Done"],
      guardrails: { checkpoint: "none", maxRetries: 1, maxFiles: 1, maxDiffLines: 1, stopOnScopeDrift: true },
    });
    assert.deepEqual(minBounds.guardrails, {
      checkpoint: "none",
      maxRetries: 1,
      maxFiles: 1,
      maxDiffLines: 1,
      stopOnScopeDrift: true,
    });

    const emptyGuardrails = parseBrief({
      goal: "Empty guardrails",
      acceptance: ["Done"],
      guardrails: {},
    });
    assert.equal("guardrails" in emptyGuardrails, false);
    assert.equal(emptyGuardrails.guardrails, undefined);

    for (const invalidGuardrails of [null, [], "strict", 42, new Date(), new Map()]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: invalidGuardrails }),
        /WORKER_BRIEF_INVALID: guardrails must be a plain object/,
      );
    }

    assert.throws(
      () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { unknownFlag: true } }),
      /WORKER_BRIEF_INVALID: guardrails\.unknownFlag is not a supported field/,
    );
    for (const badCheckpoint of ["after-write", "", 123]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { checkpoint: badCheckpoint } }),
        /WORKER_BRIEF_INVALID: guardrails\.checkpoint/,
      );
    }
    for (const badRetries of [0, -1, 21, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3"]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { maxRetries: badRetries } }),
        /WORKER_BRIEF_INVALID: guardrails\.maxRetries/,
      );
    }
    for (const badFiles of [0, -2, 501, 2.5, "5"]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { maxFiles: badFiles } }),
        /WORKER_BRIEF_INVALID: guardrails\.maxFiles/,
      );
    }
    for (const badDiffLines of [0, -10, 100_001, 10.5, "100"]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { maxDiffLines: badDiffLines } }),
        /WORKER_BRIEF_INVALID: guardrails\.maxDiffLines/,
      );
    }
    for (const badScopeDrift of ["true", 1, null]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { stopOnScopeDrift: badScopeDrift } }),
        /WORKER_BRIEF_INVALID: guardrails\.stopOnScopeDrift/,
      );
    }
    for (const badConditions of [
      "stop",
      [""],
      ["   "],
      [42],
      Array.from({ length: 129 }, (_, idx) => `cond-${idx}`),
      ["x".repeat(20_001)],
    ]) {
      assert.throws(
        () => parseBrief({ goal: "Review", acceptance: ["Done"], guardrails: { stopConditions: badConditions } }),
        /WORKER_BRIEF_INVALID: guardrails\.stopConditions/,
      );
    }
  });

  it("formats Guardrails section accurately across write and read-only modes", () => {
    const writeWithDefaults = parseBrief({
      goal: "Implement feature",
      scope: ["src/lib"],
      acceptance: ["Tests pass"],
      mode: "write",
      guardrails: {
        checkpoint: "before-write",
        maxRetries: 2,
        maxFiles: 3,
        maxDiffLines: 150,
        stopConditions: ["Breaking API change required", "Missing credentials"],
      },
    });
    const writePrompt = formatBrief(writeWithDefaults);
    assert.match(writePrompt, /^Guardrails:/m);
    assert.match(writePrompt, /- Checkpoint \(before-write\): report a 3-5 line plan with status 'checkpoint' and wait for root approval before modifying any file\./);
    assert.match(writePrompt, /- Stop on scope drift:/);
    assert.match(writePrompt, /- Max retries: 2\b/);
    assert.match(writePrompt, /- Max files: 3\b/);
    assert.match(writePrompt, /- Max diff lines: 150\b/);
    assert.match(writePrompt, /- Stop condition: Breaking API change required/);
    assert.match(writePrompt, /- Stop condition: Missing credentials/);

    const writeNoDrift = parseBrief({
      goal: "Implement feature",
      scope: ["src/lib"],
      acceptance: ["Tests pass"],
      mode: "write",
      guardrails: {
        checkpoint: "none",
        stopOnScopeDrift: false,
      },
    });
    const writeNoDriftPrompt = formatBrief(writeNoDrift);
    assert.match(writeNoDriftPrompt, /- Checkpoint: none\./);
    assert.doesNotMatch(writeNoDriftPrompt, /Stop on scope drift/);

    const readOnlyDefault = parseBrief({
      goal: "Inspect module",
      acceptance: ["Report findings"],
      guardrails: { maxRetries: 1 },
    });
    assert.doesNotMatch(formatBrief(readOnlyDefault), /Stop on scope drift/);

    const readOnlyExplicitDrift = parseBrief({
      goal: "Inspect module",
      acceptance: ["Report findings"],
      guardrails: { stopOnScopeDrift: true },
    });
    assert.match(formatBrief(readOnlyExplicitDrift), /- Stop on scope drift:/);
  });

  it("accounts for guardrails in inspectBrief and prepareBrief diagnostics", () => {
    const brief = parseBrief({
      goal: "Check",
      scope: ["src"],
      acceptance: ["Done"],
      mode: "write",
      guardrails: {
        checkpoint: "before-write",
        maxRetries: 2,
        maxFiles: 4,
        maxDiffLines: 200,
        stopOnScopeDrift: true,
        stopConditions: ["Stop immediately 😀 on failure"],
      },
    });
    const prompt = formatBrief(brief);
    const promptChars = [...prompt].length;
    const inspection = inspectBrief(brief, promptChars);
    assert.equal(inspection.prompt_chars, promptChars);
    assert.equal(inspection.over_budget, false);
    assert.equal(inspection.largest_fields[0].field, "guardrails.stopConditions");
    assert.equal(
      inspection.largest_fields.find((item) => item.field === "guardrails.stopConditions")?.chars,
      [..."Stop immediately 😀 on failure"].length,
    );
    assert.equal(inspection.largest_fields.find((item) => item.field === "guardrails.checkpoint")?.chars, "before-write".length);
    assert.equal(inspection.largest_fields.find((item) => item.field === "guardrails.maxRetries")?.chars, 1);
    assert.equal(inspection.largest_fields.find((item) => item.field === "guardrails.maxFiles")?.chars, 1);
    assert.equal(inspection.largest_fields.find((item) => item.field === "guardrails.maxDiffLines")?.chars, 3);
    assert.equal(inspection.largest_fields.find((item) => item.field === "guardrails.stopOnScopeDrift")?.chars, 4);

    assert.deepEqual(prepareBrief(brief, promptChars - 1), {
      prompt,
      diagnostics: inspectBrief(brief, promptChars - 1),
    });
  });
});
