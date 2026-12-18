import crypto from "node:crypto";
import { isRecord } from "../../../types.js";
import {
  defaultMrConfig,
  defaultMrFunnelConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type Config,
} from "../../config.js";
import { resolveProviderModelForMode } from "../../providers/registry.js";
import { snapFindingToDiff, type ExtractedHunkContexts } from "../context.js";
import { resolveAvailableEngines, type ResolvedReviewEngine } from "../engines.js";
import { getProviderApiKey, type MrSecretsData, type MrSecretsTarget } from "../secrets.js";
import type {
  EngineReviewContextMeta,
  EngineReviewResult,
  MrFileDiff,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrReviewDriftKind,
  MrReviewDriftSummary,
  ReviewHunkItem,
  ReviewRisk,
  SynthesizedReviewResult,
} from "../types.js";
import { resolveMrCustomPrompt } from "./prompts.js";
import { RISK_ORDER } from "./types.js";

export function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "MR review aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
}

export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function serializePromptRow(item: {
  hunk: number;
  part: number;
  totalParts: number;
  header: string;
  text: string;
  context?: string;
}): Record<string, unknown> {
  return {
    hunk: item.hunk,
    part: item.part,
    totalParts: item.totalParts,
    header: item.header,
    diff: item.text,
    ...(item.context ? { context: item.context } : {}),
  };
}

export function buildReviewResponseSchema(
  itemCount?: number,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            hunk: { type: "integer" },
            side: { type: "string", enum: ["old", "new", "file"] },
            oldLine: { type: "integer" },
            newLine: { type: "integer" },
            endOldLine: { type: "integer" },
            endNewLine: { type: "integer" },
            codeSnippet: { type: "string" },
            title: { type: "string" },
            risk: { type: "string", enum: [...RISK_ORDER] },
            reason: { type: "string" },
            suggestion: { type: "string" },
          },
          required: ["hunk", "risk", "reason", "suggestion"],
          additionalProperties: false,
        },
        ...(itemCount !== undefined
          ? { minItems: itemCount, maxItems: itemCount }
          : {}),
      },
    },
    required: ["items"],
    additionalProperties: false,
  };
}

function hasAnyAnchorFields(rawItem: Record<string, unknown>): boolean {
  return (
    rawItem.side !== undefined ||
    rawItem.oldLine !== undefined ||
    rawItem.newLine !== undefined ||
    rawItem.endOldLine !== undefined ||
    rawItem.endNewLine !== undefined ||
    rawItem.codeSnippet !== undefined ||
    rawItem.title !== undefined
  );
}

export function validateReviewItems(
  parsed: unknown,
  expectedHunks: ReadonlySet<number>,
  file?: Pick<MrFileDiff, "path" | "patch">,
): Map<number, ReviewHunkItem> {
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
    throw new Error("Review response must be an object with an items array");
  }

  const byHunk = new Map<number, ReviewHunkItem>();
  for (const rawItem of parsed.items) {
    if (!isRecord(rawItem)) {
      throw new Error("Review response item must be an object");
    }
    const hunk = rawItem.hunk;
    const risk = rawItem.risk;
    const reason = typeof rawItem.reason === "string" ? rawItem.reason.trim() : "";
    const suggestion =
      typeof rawItem.suggestion === "string" ? rawItem.suggestion.trim() : "";

    if (
      typeof hunk !== "number" ||
      !Number.isSafeInteger(hunk) ||
      !expectedHunks.has(hunk)
    ) {
      throw new Error(`Unexpected or invalid hunk number: ${String(hunk)}`);
    }
    if (byHunk.has(hunk)) {
      throw new Error(`Duplicate review item for hunk #${hunk}`);
    }
    if (typeof risk !== "string" || !(RISK_ORDER as readonly string[]).includes(risk)) {
      throw new Error(`Invalid review risk "${String(risk)}" for hunk #${hunk}`);
    }
    if (!reason || !suggestion) {
      throw new Error(`Empty reason or suggestion for hunk #${hunk}`);
    }

    if (file && hasAnyAnchorFields(rawItem)) {
      const snapped = snapFindingToDiff(file, {
        hunk,
        side:
          rawItem.side === "old" || rawItem.side === "new" || rawItem.side === "file"
            ? rawItem.side
            : undefined,
        oldLine: typeof rawItem.oldLine === "number" ? rawItem.oldLine : undefined,
        newLine: typeof rawItem.newLine === "number" ? rawItem.newLine : undefined,
        endOldLine: typeof rawItem.endOldLine === "number" ? rawItem.endOldLine : undefined,
        endNewLine: typeof rawItem.endNewLine === "number" ? rawItem.endNewLine : undefined,
        codeSnippet: typeof rawItem.codeSnippet === "string" ? rawItem.codeSnippet : undefined,
        title: typeof rawItem.title === "string" ? rawItem.title : undefined,
        risk: risk as ReviewRisk,
        reason,
        suggestion,
      });
      byHunk.set(hunk, {
        ...snapped,
        hunk,
        path: undefined,
      });
    } else {
      byHunk.set(hunk, {
        hunk,
        risk: risk as ReviewRisk,
        reason,
        suggestion,
      });
    }
  }

  if (byHunk.size !== expectedHunks.size) {
    const missing = [...expectedHunks].filter((n) => !byHunk.has(n));
    throw new Error(
      `Review response missing hunks: ${missing.join(", ")}`,
    );
  }
  return byHunk;
}

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown = null;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
    } else {
      this.buffer.push(item);
    }
  }

  finish(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.reject(error);
    }
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.buffer.length > 0) {
      return { value: this.buffer.shift()!, done: false };
    }
    if (this.failure !== null) {
      const err = this.failure;
      this.failure = null;
      throw err;
    }
    if (this.closed) {
      return { value: undefined as unknown as T, done: true };
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }
}

export function summarizeDiffForSynthesis(diffText: string, maxChars = 1200): string {
  if (diffText.length <= maxChars) return diffText;
  return `${diffText.slice(0, maxChars - 16)}\n…[truncated]`;
}

export function isEngineUsableForSynthesis(engine: ResolvedReviewEngine): boolean {
  if (engine.kind === "plugin") {
    return false;
  }
  if (engine.providerId && !engine.enabled) {
    return false;
  }
  if (engine.kind === "builtin-cli") {
    return engine.candidateModels.length > 0;
  }
  if (engine.kind === "local-cli") {
    return engine.cliPreset === "gemini-api" || Boolean(engine.command?.trim());
  }
  return Boolean(engine.hasApiKey && engine.baseUrl && engine.model);
}

/** Return true when `synthesizerEngineId` resolves to a global provider with `enabled === false`. */
export function isSynthesizerProviderDisabled(
  config: Config,
  synthesizerEngineId: string,
  byId?: ReadonlyMap<string, ResolvedReviewEngine>,
): boolean {
  const trimmed = synthesizerEngineId.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("provider:")) {
    const providerId = trimmed.slice("provider:".length).trim();
    return config.providers?.[providerId]?.enabled === false;
  }
  const resolved = byId?.get(trimmed);
  if (resolved) {
    return Boolean(resolved.providerId && !resolved.enabled);
  }
  return config.providers?.[trimmed]?.enabled === false;
}

export function isCodeRabbitPluginEngine(engine: ResolvedReviewEngine): boolean {
  return engine.kind === "plugin" && engine.id === "coderabbit";
}

export function collectMrChangedPaths(files: readonly MrFileDiff[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    const p = file.path?.trim();
    if (p) paths.add(p);
    const oldP = file.oldPath?.trim();
    if (oldP) paths.add(oldP);
  }
  return [...paths];
}

export function toContextMeta(ctx: ExtractedHunkContexts): EngineReviewContextMeta {
  return {
    mode: ctx.mode,
    complete: ctx.complete,
    ...(ctx.truncated ? { truncated: true } : {}),
  };
}

export function normalizePosixPath(p: string): string {
  return p.replaceAll("\\", "/");
}

export function dirOfPath(p: string): string {
  const normalized = normalizePosixPath(p);
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : ".";
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeMrCustomPromptHash(customPrompt?: string): string {
  return sha256Hex(resolveMrCustomPrompt(customPrompt));
}

function normalizeSecretsArg(
  envOrSecrets?: NodeJS.ProcessEnv | MrSecretsData | MrSecretsTarget,
): MrSecretsData | MrSecretsTarget | undefined {
  if (!envOrSecrets) return undefined;
  if (typeof envOrSecrets === "string") {
    return envOrSecrets;
  }
  if (
    "engineApiKeys" in envOrSecrets &&
    "hostCookies" in envOrSecrets &&
    "hostTokens" in envOrSecrets
  ) {
    return envOrSecrets as MrSecretsData;
  }
  if (
    "secretsPath" in envOrSecrets ||
    "homeDir" in envOrSecrets ||
    ("env" in envOrSecrets && typeof envOrSecrets.env === "object")
  ) {
    return envOrSecrets as MrSecretsTarget;
  }
  return { env: envOrSecrets as NodeJS.ProcessEnv };
}

function resolveProviderKeyFromArg(
  providerId: string,
  secrets?: MrSecretsData | MrSecretsTarget,
): string | undefined {
  const keyName = `provider:${providerId}`;
  if (
    secrets &&
    typeof secrets === "object" &&
    "engineApiKeys" in secrets &&
    isRecord(secrets.engineApiKeys)
  ) {
    const val = secrets.engineApiKeys[keyName];
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  }
  return getProviderApiKey(providerId, secrets as MrSecretsTarget | undefined);
}

/** Build a deterministic snapshot of all MR review settings that affect pipeline outputs. */
export function buildCurrentMrReviewConfigSnapshot(
  config: Config,
  envOrSecrets?: NodeJS.ProcessEnv | MrSecretsData | MrSecretsTarget,
): MrReviewConfigSnapshot {
  const mrConfig = config.mr ?? defaultMrConfig();
  const funnelConfig = mrConfig.funnel ?? defaultMrFunnelConfig();
  const secretsArg = normalizeSecretsArg(envOrSecrets);
  const allResolved = resolveAvailableEngines(config, secretsArg);
  const byId = new Map(allResolved.map((e) => [e.id, e]));

  const l0Enabled = Boolean(funnelConfig.l0_enabled);
  const l0Categories = [...funnelConfig.filter_categories].sort((a, b) =>
    a.localeCompare(b),
  );

  const l1Enabled = Boolean(funnelConfig.l1_enabled);
  let l1ProviderId: string | null = null;
  let l1Model: string | null = null;
  let l1CustomPromptHash = "";

  if (l1Enabled) {
    const trimmedL1Prompt = funnelConfig.custom_prompt?.trim() ?? "";
    l1CustomPromptHash = trimmedL1Prompt ? sha256Hex(trimmedL1Prompt) : "";
    const rawL1Id = funnelConfig.l1_provider_id?.trim() ?? "";
    const overrideL1Model = funnelConfig.l1_model?.trim() ?? "";

    if (rawL1Id) {
      const normalizedId = rawL1Id.startsWith("provider:")
        ? rawL1Id.slice("provider:".length)
        : rawL1Id;
      const globalProvider = config.providers?.[normalizedId];
      if (globalProvider) {
        if (globalProvider.enabled !== false) {
          l1ProviderId = globalProvider.id;
          l1Model =
            resolveProviderModelForMode(
              globalProvider,
              "triage",
              overrideL1Model || undefined,
            ) ?? null;
        }
      } else {
        const found = allResolved.find((e) => e.id === rawL1Id && e.kind !== "plugin");
        if (found && found.enabled) {
          l1ProviderId = found.id;
          l1Model =
            (overrideL1Model || found.candidateModels[0] || found.model || "").trim() ||
            null;
        }
      }
    } else {
      const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(config);
      const unifiedHosts = getUnifiedCloudAllowedHosts(config);
      for (const provider of Object.values(config.providers ?? {})) {
        if (!provider || provider.enabled === false || provider.mr_enabled !== true) {
          continue;
        }
        const effectiveDisclaimer = Boolean(
          provider.disclaimer_accepted_at?.trim() || globalDisclaimer,
        );
        const hasAllowedHosts =
          provider.allowed_hosts.length > 0 || unifiedHosts.length > 0;
        if (!effectiveDisclaimer || !hasAllowedHosts) continue;
        const triageModel = resolveProviderModelForMode(provider, "triage");
        if (!triageModel || !provider.base_url?.trim()) continue;
        const apiKey = resolveProviderKeyFromArg(provider.id, secretsArg);
        if (!apiKey) continue;
        l1ProviderId = provider.id;
        l1Model = (overrideL1Model || triageModel).trim() || null;
        break;
      }

      if (!l1ProviderId) {
        const localCli = allResolved.find(
          (e) => e.available && e.kind === "local-cli",
        );
        if (localCli) {
          l1ProviderId = localCli.id;
          l1Model =
            (
              overrideL1Model ||
              localCli.candidateModels[0] ||
              localCli.model ||
              ""
            ).trim() || null;
        } else {
          const builtinCli = allResolved.find(
            (e) => e.available && e.kind === "builtin-cli",
          );
          if (builtinCli) {
            l1ProviderId = builtinCli.id;
            l1Model =
              (
                overrideL1Model ||
                builtinCli.candidateModels[0] ||
                builtinCli.model ||
                ""
              ).trim() || null;
          }
        }
      }
    }
  }

  const mode = mrConfig.mode === "load_balance" ? "load_balance" : "cross_review";
  const engines = allResolved
    .filter((e) => e.enabled)
    .map((e) => ({
      id: e.id,
      model: (e.candidateModels[0] ?? e.model ?? "").trim() || null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const customPromptHash = computeMrCustomPromptHash(mrConfig.custom_prompt);

  const rawSynthId = mrConfig.synthesizer_engine_id?.trim() ?? "";
  const synthDisabled =
    !mrConfig.synthesizer_enabled ||
    !rawSynthId ||
    isSynthesizerProviderDisabled(config, rawSynthId, byId);
  const synthEngine = rawSynthId ? byId.get(rawSynthId) : undefined;
  const synthesizerEnabled = !synthDisabled;
  const synthesizerEngineId = synthesizerEnabled ? rawSynthId : null;
  const synthesizerModel = synthesizerEnabled
    ? (synthEngine?.candidateModels[0] ?? synthEngine?.model ?? "").trim() || null
    : null;

  return {
    l0Enabled,
    l0Categories,
    l1Enabled,
    l1ProviderId,
    l1Model,
    l1CustomPromptHash,
    mode,
    engines,
    customPromptHash,
    synthesizerEnabled,
    synthesizerEngineId,
    synthesizerModel,
  };
}

function sameSortedStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Compute config drift between the last reviewed snapshot and the current MR configuration. */
export function computeMrReviewDrift(
  previous: MrReviewConfigSnapshot | null | undefined,
  current: MrReviewConfigSnapshot,
): MrReviewDriftSummary {
  if (!previous) {
    return {
      hasDrift: false,
      changes: [],
      addedEngineIds: [],
      removedEngineIds: [],
      changedModelEngineIds: [],
      willRerunL0: false,
      willRerunL1: false,
      willRerunL2: false,
      willRerunSynthesis: false,
    };
  }

  const changes: MrReviewDriftKind[] = [];
  const prevL0Cats = [...previous.l0Categories].sort((a, b) => a.localeCompare(b));
  const currL0Cats = [...current.l0Categories].sort((a, b) => a.localeCompare(b));
  if (
    previous.l0Enabled !== current.l0Enabled ||
    (current.l0Enabled && !sameSortedStrings(prevL0Cats, currL0Cats))
  ) {
    changes.push("l0_changed");
  }

  if (previous.l1Enabled !== current.l1Enabled) {
    changes.push("l1_toggled");
  }

  if (
    previous.l1Enabled &&
    current.l1Enabled &&
    (previous.l1ProviderId !== current.l1ProviderId ||
      previous.l1Model !== current.l1Model ||
      previous.l1CustomPromptHash !== current.l1CustomPromptHash)
  ) {
    changes.push("l1_config_changed");
  }

  const prevEngines = new Map(previous.engines.map((e) => [e.id, e.model ?? null]));
  const currEngines = new Map(current.engines.map((e) => [e.id, e.model ?? null]));

  const addedEngineIds = [...currEngines.keys()]
    .filter((id) => !prevEngines.has(id))
    .sort((a, b) => a.localeCompare(b));
  const removedEngineIds = [...prevEngines.keys()]
    .filter((id) => !currEngines.has(id))
    .sort((a, b) => a.localeCompare(b));
  const changedModelEngineIds = [...currEngines.keys()]
    .filter((id) => prevEngines.has(id) && prevEngines.get(id) !== currEngines.get(id))
    .sort((a, b) => a.localeCompare(b));

  if (addedEngineIds.length > 0) changes.push("engines_added");
  if (removedEngineIds.length > 0) changes.push("engines_removed");
  if (changedModelEngineIds.length > 0) changes.push("engine_model_changed");

  if (previous.mode !== current.mode) {
    changes.push("mode_changed");
  }

  if (previous.customPromptHash !== current.customPromptHash) {
    changes.push("custom_prompt_changed");
  }

  if (
    previous.synthesizerEnabled !== current.synthesizerEnabled ||
    (current.synthesizerEnabled &&
      (previous.synthesizerEngineId !== current.synthesizerEngineId ||
        previous.synthesizerModel !== current.synthesizerModel))
  ) {
    changes.push("synthesis_changed");
  }

  const changeSet = new Set(changes);
  const willRerunL0 = changeSet.has("l0_changed");
  const willRerunL1 =
    changeSet.has("l1_config_changed") ||
    (changeSet.has("l1_toggled") && current.l1Enabled) ||
    (changeSet.has("l0_changed") && current.l1Enabled);
  const willRerunL2 =
    changeSet.has("l0_changed") ||
    changeSet.has("l1_toggled") ||
    changeSet.has("l1_config_changed") ||
    changeSet.has("engines_added") ||
    changeSet.has("engine_model_changed") ||
    changeSet.has("mode_changed") ||
    changeSet.has("custom_prompt_changed");
  const willRerunSynthesis =
    current.mode === "cross_review" &&
    current.synthesizerEnabled &&
    changes.length > 0;

  return {
    hasDrift: changes.length > 0,
    changes,
    addedEngineIds,
    removedEngineIds,
    changedModelEngineIds,
    willRerunL0,
    willRerunL1,
    willRerunL2,
    willRerunSynthesis,
  };
}

function normalizeMatchText(text: string | undefined): string {
  return (text ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function itemAnchorLine(item: ReviewHunkItem): {
  side: "old" | "new" | "file";
  line?: number;
} {
  if (item.side === "file" || item.hunk === 0) {
    return { side: "file" };
  }
  if (
    item.side === "old" ||
    (item.oldLine !== undefined && item.newLine === undefined)
  ) {
    return { side: "old", line: item.oldLine };
  }
  return { side: "new", line: item.newLine };
}

function commentAnchorLine(comment: MrReviewComment): {
  side: "old" | "new" | "file";
  line?: number;
} {
  if (comment.side === "file") {
    return { side: "file" };
  }
  if (
    comment.side === "old" ||
    (comment.oldLine !== undefined && comment.newLine === undefined)
  ) {
    return { side: "old", line: comment.oldLine };
  }
  if (comment.newLine !== undefined) {
    return { side: "new", line: comment.newLine };
  }
  return { side: "file" };
}

function findingMatchesComment(
  item: ReviewHunkItem,
  comment: MrReviewComment,
): boolean {
  if (item.risk === "none") return false;
  const bodyNorm = normalizeMatchText(comment.body);
  const titleNorm = normalizeMatchText(item.title);
  const reasonNorm = normalizeMatchText(item.reason);
  if (titleNorm && bodyNorm.includes(titleNorm)) {
    return true;
  }
  if (reasonNorm && bodyNorm.includes(reasonNorm)) {
    return true;
  }
  const itemAnchor = itemAnchorLine(item);
  const commentAnchor = commentAnchorLine(comment);
  if (
    itemAnchor.side !== "file" &&
    commentAnchor.side === itemAnchor.side &&
    itemAnchor.line !== undefined &&
    commentAnchor.line !== undefined &&
    itemAnchor.line === commentAnchor.line
  ) {
    return true;
  }
  return false;
}

function matchCommentEngines(
  comment: MrReviewComment,
  targetEngines: readonly ResolvedReviewEngine[],
): ResolvedReviewEngine[] {
  if (comment.sourceEngineId) {
    const byId = targetEngines.filter(
      (e) =>
        e.id === comment.sourceEngineId ||
        (e.providerId ? `provider:${e.providerId}` === comment.sourceEngineId : false),
    );
    if (byId.length > 0) return byId;
    return [];
  }
  if (comment.sourceEngine) {
    const raw = comment.sourceEngine.trim();
    return targetEngines.filter((e) => e.name === raw || e.id === raw);
  }
  return [];
}

/**
 * Reconcile persisted MR comments after an incremental update review:
 * - Prune any comment on paths filtered out by L0/L1.
 * - Prune AI-adopted comments whose source engine/synthesis is gone or no longer reports the issue.
 * - Preserve manual user comments on non-filtered files.
 */
export function reconcileIncrementalComments(params: {
  comments: readonly MrReviewComment[];
  skippedPathSet: ReadonlySet<string>;
  targetEngines: readonly ResolvedReviewEngine[];
  resultsByPath: ReadonlyMap<string, ReadonlyMap<string, EngineReviewResult>>;
  synthesesByPath: ReadonlyMap<string, SynthesizedReviewResult>;
  synthesisEnabled: boolean;
}): { remainingComments: MrReviewComment[]; prunedCommentIds: string[] } {
  const {
    comments,
    skippedPathSet,
    targetEngines,
    resultsByPath,
    synthesesByPath,
    synthesisEnabled,
  } = params;

  const remainingComments: MrReviewComment[] = [];
  const prunedCommentIds: string[] = [];

  for (const comment of comments) {
    if (skippedPathSet.has(comment.path)) {
      prunedCommentIds.push(comment.id);
      continue;
    }

    if (!comment.sourceEngineId && !comment.sourceEngine) {
      remainingComments.push(comment);
      continue;
    }

    const isSynthesisComment =
      comment.sourceEngineId === "__synthesis__" ||
      Boolean(comment.sourceEngine?.endsWith(" (Synthesis)"));

    if (isSynthesisComment) {
      if (!synthesisEnabled) {
        prunedCommentIds.push(comment.id);
        continue;
      }
      const synth = synthesesByPath.get(comment.path);
      if (!synth || !synth.items.some((it) => findingMatchesComment(it, comment))) {
        prunedCommentIds.push(comment.id);
        continue;
      }
      remainingComments.push(comment);
      continue;
    }

    const matchedEngines = matchCommentEngines(comment, targetEngines);
    if (matchedEngines.length === 0) {
      prunedCommentIds.push(comment.id);
      continue;
    }

    const perPathResults = resultsByPath.get(comment.path);
    const hasMatchingFinding = matchedEngines.some((eng) => {
      const review = perPathResults?.get(eng.id);
      if (!review || review.error) return false;
      return review.items.some((it) => findingMatchesComment(it, comment));
    });
    if (!hasMatchingFinding) {
      prunedCommentIds.push(comment.id);
      continue;
    }
    remainingComments.push(comment);
  }

  return { remainingComments, prunedCommentIds };
}
