import * as v from "valibot";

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const notPlainObjectSchema = v.custom<never>(() => false, "must be a plain object");

function plainStrictObject<const TEntries extends v.ObjectEntries>(entries: TEntries) {
  const schema = v.strictObject(entries);
  return v.lazy((input) => (isPlainObject(input) ? schema : notPlainObjectSchema));
}

function compactObject<T extends Record<string, unknown>>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return entries.length ? (Object.fromEntries(entries) as T) : undefined;
}

const textSchema = v.pipe(
  v.string("must be a string"),
  v.check((value) => value.trim().length > 0, "must not be empty"),
  v.maxLength(MAX_TEXT_LENGTH, `must be at most ${MAX_TEXT_LENGTH} characters`),
);

function listSchema(itemSchema: v.GenericSchema<unknown, string> = textSchema) {
  return v.pipe(
    v.array(itemSchema, "must be an array of strings"),
    v.maxLength(MAX_LIST_ITEMS, `must contain at most ${MAX_LIST_ITEMS} items`),
  );
}

const scopeItemSchema = v.pipe(
  textSchema,
  v.check(
    (item) => !item.startsWith("/") && !item.startsWith("\\") && !/^[A-Za-z]:/.test(item) && !item.includes("\0"),
    "must be a relative module or directory path",
  ),
  v.check((item) => !item.split(/[\\/]+/).includes(".."), "must not contain '..'"),
);

function boundedIntSchema(min: number, max: number) {
  const message = `must be a safe integer between ${min} and ${max}`;
  return v.pipe(v.number(message), v.safeInteger(message), v.minValue(min, message), v.maxValue(max, message));
}

const handoffSchema = v.pipe(
  plainStrictObject({
    existingChanges: v.optional(textSchema),
    checks: v.optional(textSchema),
    unresolvedIssues: v.optional(textSchema),
  }),
  v.transform((value): WorkerBriefHandoff | undefined => compactObject(value)),
);

const guardrailsSchema = v.pipe(
  plainStrictObject({
    checkpoint: v.optional(v.picklist(["none", "before-write"], "must be 'none' or 'before-write'")),
    maxRetries: v.optional(boundedIntSchema(1, 20)),
    maxFiles: v.optional(boundedIntSchema(1, 500)),
    maxDiffLines: v.optional(boundedIntSchema(1, 100_000)),
    stopOnScopeDrift: v.optional(v.boolean("must be a boolean")),
    stopConditions: v.optional(listSchema()),
  }),
  v.transform((value): WorkerBriefGuardrails | undefined => compactObject(value)),
);

const briefSchema = v.pipe(
  plainStrictObject({
    goal: textSchema,
    decisions: v.optional(listSchema(), []),
    scope: v.optional(listSchema(scopeItemSchema), []),
    acceptance: v.pipe(listSchema(), v.minLength(1, "must not be empty")),
    context: v.optional(listSchema(), []),
    constraints: v.optional(listSchema(), []),
    mode: v.optional(v.picklist(["read-only", "write"], "must be 'read-only' or 'write'"), "read-only"),
    handoff: v.optional(handoffSchema),
    guardrails: v.optional(guardrailsSchema),
  }),
  v.forward(
    v.check((input) => input.mode !== "write" || input.scope.length > 0, "is required when mode is 'write'"),
    ["scope"],
  ),
  v.transform(({ handoff: parsedHandoff, guardrails: parsedGuardrails, ...rest }): WorkerBrief => ({
    goal: rest.goal,
    decisions: rest.decisions ?? [],
    scope: rest.scope ?? [],
    acceptance: rest.acceptance,
    context: rest.context ?? [],
    constraints: rest.constraints ?? [],
    mode: rest.mode ?? "read-only",
    ...(parsedHandoff ? { handoff: parsedHandoff } : {}),
    ...(parsedGuardrails ? { guardrails: parsedGuardrails } : {}),
  })),
);

function issuePath(issue: v.BaseIssue<unknown>): string {
  if (!issue.path?.length) return "brief";
  let result = "";
  for (const item of issue.path) {
    if (typeof item.key === "number") result += `[${item.key}]`;
    else result += result ? `.${String(item.key)}` : String(item.key);
  }
  return result || "brief";
}

function formatBriefIssue(issue: v.BaseIssue<unknown>): string {
  const fieldPath = issuePath(issue);
  if (issue.type === "strict_object" && issue.expected === "never") {
    return `${fieldPath} is not a supported field`;
  }
  if ((issue.type === "strict_object" && issue.expected !== "never") || issue.input === undefined) {
    return `${fieldPath} is required`;
  }
  return `${fieldPath} ${issue.message}`;
}

export function parseBrief(value: unknown): WorkerBrief {
  const result = v.safeParse(briefSchema, value, { abortEarly: true });
  if (!result.success) {
    throw new Error(`WORKER_BRIEF_INVALID: ${formatBriefIssue(result.issues[0])}`);
  }
  return result.output;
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

function assertBudgetChars(budgetChars: number): void {
  if (!Number.isSafeInteger(budgetChars) || budgetChars < 1) {
    throw new Error("BRIEF_BUDGET_INVALID: must be a positive safe integer");
  }
}

/**
 * Reports prompt size and the source fields that contribute to it. This is
 * advisory only: a brief above budget remains valid and is never truncated.
 */
export function inspectBrief(brief: WorkerBrief, budgetChars = 12_000): BriefInspection {
  assertBudgetChars(budgetChars);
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
  assertBudgetChars(budgetChars);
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
