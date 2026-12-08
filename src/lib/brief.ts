export type WorkerBriefMode = "read-only" | "write";
export type WorkerBriefCheckpoint = "none" | "before-write";

export interface WorkerBriefHandoff {
  existingChanges?: string;
  checks?: string;
  unresolvedIssues?: string;
}

export interface WorkerBriefGuardrails {
  checkpoint?: WorkerBriefCheckpoint;
  maxRetries?: number;
  maxFiles?: number;
  maxDiffLines?: number;
  stopOnScopeDrift?: boolean;
  stopConditions?: string[];
}

export interface WorkerBrief {
  goal: string;
  decisions: string[];
  scope: string[];
  acceptance: string[];
  context: string[];
  constraints: string[];
  mode: WorkerBriefMode;
  handoff?: WorkerBriefHandoff;
  guardrails?: WorkerBriefGuardrails;
}

export interface BriefInspection {
  prompt_chars: number;
  budget_chars: number;
  over_budget: boolean;
  largest_fields: Array<{ field: string; chars: number }>;
}

const MAX_TEXT_LENGTH = 20_000;
const MAX_LIST_ITEMS = 128;

function invalid(path: string, message: string): never {
  throw new Error(`WORKER_BRIEF_INVALID: ${path} ${message}`);
}

function record(value: unknown, path = "brief"): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    invalid(path, "must be a plain object");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string, required = false): string | undefined {
  if (value === undefined) {
    if (required) invalid(path, "is required");
    return undefined;
  }
  if (typeof value !== "string") invalid(path, "must be a string");
  if (!value.trim()) invalid(path, "must not be empty");
  if (value.length > MAX_TEXT_LENGTH) invalid(path, `must be at most ${MAX_TEXT_LENGTH} characters`);
  return value;
}

function textList(value: unknown, path: string, required = false): string[] {
  if (value === undefined) {
    if (required) invalid(path, "is required");
    return [];
  }
  if (!Array.isArray(value)) invalid(path, "must be an array of strings");
  if (required && value.length === 0) invalid(path, "must not be empty");
  if (value.length > MAX_LIST_ITEMS) invalid(path, `must contain at most ${MAX_LIST_ITEMS} items`);
  return value.map((item, index) => text(item, `${path}[${index}]`, true)!);
}

function scopeList(value: unknown): string[] {
  const scope = textList(value, "scope");
  for (const [index, item] of scope.entries()) {
    if (item.startsWith("/") || item.startsWith("\\") || /^[A-Za-z]:/.test(item) || item.includes("\0")) {
      invalid(`scope[${index}]`, "must be a relative module or directory path");
    }
    if (item.split(/[\\/]+/).includes("..")) invalid(`scope[${index}]`, "must not contain '..'");
  }
  return scope;
}

function boundedInt(value: unknown, path: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(path, `must be a safe integer between ${min} and ${max}`);
  }
  return value;
}

function handoff(value: unknown): WorkerBriefHandoff | undefined {
  if (value === undefined) return undefined;
  const input = record(value, "handoff");
  for (const key of Object.keys(input)) if (!["existingChanges", "checks", "unresolvedIssues"].includes(key)) invalid(`handoff.${key}`, "is not a supported field");
  const result: WorkerBriefHandoff = {};
  const existingChanges = text(input.existingChanges, "handoff.existingChanges");
  const checks = text(input.checks, "handoff.checks");
  const unresolvedIssues = text(input.unresolvedIssues, "handoff.unresolvedIssues");
  if (existingChanges !== undefined) result.existingChanges = existingChanges;
  if (checks !== undefined) result.checks = checks;
  if (unresolvedIssues !== undefined) result.unresolvedIssues = unresolvedIssues;
  return Object.keys(result).length ? result : undefined;
}

function guardrails(value: unknown): WorkerBriefGuardrails | undefined {
  if (value === undefined) return undefined;
  const input = record(value, "guardrails");
  const allowed = new Set(["checkpoint", "maxRetries", "maxFiles", "maxDiffLines", "stopOnScopeDrift", "stopConditions"]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) invalid(`guardrails.${key}`, "is not a supported field");
  const result: WorkerBriefGuardrails = {};
  if (input.checkpoint !== undefined) {
    if (input.checkpoint !== "none" && input.checkpoint !== "before-write") {
      invalid("guardrails.checkpoint", "must be 'none' or 'before-write'");
    }
    result.checkpoint = input.checkpoint;
  }
  const maxRetries = boundedInt(input.maxRetries, "guardrails.maxRetries", 1, 20);
  const maxFiles = boundedInt(input.maxFiles, "guardrails.maxFiles", 1, 500);
  const maxDiffLines = boundedInt(input.maxDiffLines, "guardrails.maxDiffLines", 1, 100_000);
  if (maxRetries !== undefined) result.maxRetries = maxRetries;
  if (maxFiles !== undefined) result.maxFiles = maxFiles;
  if (maxDiffLines !== undefined) result.maxDiffLines = maxDiffLines;
  if (input.stopOnScopeDrift !== undefined) {
    if (typeof input.stopOnScopeDrift !== "boolean") invalid("guardrails.stopOnScopeDrift", "must be a boolean");
    result.stopOnScopeDrift = input.stopOnScopeDrift;
  }
  if (input.stopConditions !== undefined) {
    result.stopConditions = textList(input.stopConditions, "guardrails.stopConditions");
  }
  return Object.keys(result).length ? result : undefined;
}

export function parseBrief(value: unknown): WorkerBrief {
  const input = record(value);
  const fields = new Set(["goal", "decisions", "scope", "acceptance", "context", "constraints", "mode", "handoff", "guardrails"]);
  for (const key of Object.keys(input)) if (!fields.has(key)) invalid(key, "is not a supported field");
  const mode = input.mode === undefined ? "read-only" : input.mode;
  if (mode !== "read-only" && mode !== "write") invalid("mode", "must be 'read-only' or 'write'");
  const scope = scopeList(input.scope);
  if (mode === "write" && !scope.length) invalid("scope", "is required when mode is 'write'");
  const parsedHandoff = handoff(input.handoff);
  const parsedGuardrails = guardrails(input.guardrails);
  return {
    goal: text(input.goal, "goal", true)!,
    decisions: textList(input.decisions, "decisions"),
    scope,
    acceptance: textList(input.acceptance, "acceptance", true),
    context: textList(input.context, "context"),
    constraints: textList(input.constraints, "constraints"),
    mode,
    ...(parsedHandoff ? { handoff: parsedHandoff } : {}),
    ...(parsedGuardrails ? { guardrails: parsedGuardrails } : {}),
  };
}

function section(title: string, items: string[]): string[] {
  return items.length ? [`${title}:`, ...items.map((item) => `- ${item}`), ""] : [];
}

function codePoints(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function fieldContributions(brief: WorkerBrief): Array<{ field: string; chars: number }> {
  const fields = [
    ["goal", brief.goal],
    ["decisions", brief.decisions.join("\n")],
    ["scope", brief.scope.join("\n")],
    ["acceptance", brief.acceptance.join("\n")],
    ["context", brief.context.join("\n")],
    ["constraints", brief.constraints.join("\n")],
    ["mode", brief.mode],
    ...(brief.handoff
      ? [
          ["handoff.existingChanges", brief.handoff.existingChanges || ""],
          ["handoff.checks", brief.handoff.checks || ""],
          ["handoff.unresolvedIssues", brief.handoff.unresolvedIssues || ""],
        ]
      : []),
    ...(brief.guardrails
      ? [
          ["guardrails.checkpoint", brief.guardrails.checkpoint ?? ""],
          ["guardrails.maxRetries", brief.guardrails.maxRetries !== undefined ? String(brief.guardrails.maxRetries) : ""],
          ["guardrails.maxFiles", brief.guardrails.maxFiles !== undefined ? String(brief.guardrails.maxFiles) : ""],
          ["guardrails.maxDiffLines", brief.guardrails.maxDiffLines !== undefined ? String(brief.guardrails.maxDiffLines) : ""],
          ["guardrails.stopOnScopeDrift", brief.guardrails.stopOnScopeDrift !== undefined ? String(brief.guardrails.stopOnScopeDrift) : ""],
          ["guardrails.stopConditions", (brief.guardrails.stopConditions ?? []).join("\n")],
        ]
      : []),
  ] as Array<[string, string]>;
  return fields
    .map(([field, value]) => ({ field, chars: codePoints(value) }))
    .sort((left, right) => right.chars - left.chars || left.field.localeCompare(right.field));
}

/**
 * Reports prompt size and the source fields that contribute to it. This is
 * advisory only: a brief above budget remains valid and is never truncated.
 */
export function inspectBrief(brief: WorkerBrief, budgetChars = 12_000): BriefInspection {
  if (!Number.isSafeInteger(budgetChars) || budgetChars < 1) {
    throw new Error("BRIEF_BUDGET_INVALID: must be a positive safe integer");
  }
  const promptChars = codePoints(formatBrief(brief));
  return {
    prompt_chars: promptChars,
    budget_chars: budgetChars,
    over_budget: promptChars > budgetChars,
    largest_fields: fieldContributions(brief),
  };
}

/** CLI fast path: render once and rank field contributions only on overflow. */
export function prepareBrief(brief: WorkerBrief, budgetChars = 12_000): { prompt: string; diagnostics?: BriefInspection } {
  if (!Number.isSafeInteger(budgetChars) || budgetChars < 1) {
    throw new Error("BRIEF_BUDGET_INVALID: must be a positive safe integer");
  }
  const prompt = formatBrief(brief);
  const chars = codePoints(prompt);
  return {
    prompt,
    ...(chars > budgetChars ? { diagnostics: {
      prompt_chars: chars, budget_chars: budgetChars, over_budget: true,
      largest_fields: fieldContributions(brief),
    } } : {}),
  };
}

function guardrailsSection(brief: WorkerBrief): string[] {
  const g = brief.guardrails;
  if (!g) return [];
  const rules: string[] = [];
  if (g.checkpoint === "before-write") {
    rules.push("Checkpoint (before-write): report a 3-5 line plan with status 'checkpoint' and wait for root approval before modifying any file.");
  } else if (g.checkpoint === "none") {
    rules.push("Checkpoint: none.");
  }
  const stopOnScopeDrift = g.stopOnScopeDrift ?? (brief.mode === "write");
  if (stopOnScopeDrift) {
    rules.push("Stop on scope drift: stop and report status 'needs_decision' if required work goes outside Scope or settled decisions.");
  }
  if (g.maxRetries !== undefined) {
    rules.push(`Max retries: ${g.maxRetries} (stop and report status 'stalled' or 'blocked' if exceeded).`);
  }
  if (g.maxFiles !== undefined) {
    rules.push(`Max files: ${g.maxFiles} (stop and report status 'needs_decision' if exceeded).`);
  }
  if (g.maxDiffLines !== undefined) {
    rules.push(`Max diff lines: ${g.maxDiffLines} (stop and report status 'needs_decision' if exceeded).`);
  }
  for (const condition of g.stopConditions ?? []) {
    rules.push(`Stop condition: ${condition}`);
  }
  return section("Guardrails", rules);
}

export function formatBrief(brief: WorkerBrief): string {
  const lines = [
    "[Baton worker brief]",
    "Use this brief, not parent history. Follow settled decisions; escalate out-of-scope decisions. No commit or push.",
    "Result: status completed|checkpoint|needs_decision|stalled|blocked|failed; conclusion; changed locations; check evidence; blockers; detailed logs: file refs.",
    "",
    `Goal: ${brief.goal}`,
    `Mode: ${brief.mode}`,
    "",
    ...section("Established decisions", brief.decisions),
    ...section("Scope", brief.scope),
    ...section("Acceptance criteria", brief.acceptance),
    ...section("Context", brief.context),
    ...section("Constraints", brief.constraints),
    ...guardrailsSection(brief),
  ];
  if (brief.handoff) {
    lines.push("Handoff:");
    if (brief.handoff.existingChanges) lines.push(`Existing changes: ${brief.handoff.existingChanges}`);
    if (brief.handoff.checks) lines.push(`Checks: ${brief.handoff.checks}`);
    if (brief.handoff.unresolvedIssues) lines.push(`Unresolved issues: ${brief.handoff.unresolvedIssues}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}
