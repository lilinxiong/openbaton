/** @jsxImportSource preact */
import { useEffect, useMemo, useState } from "preact/hooks";
import type {
  MrCommentSide,
  MrReviewComment,
  ReviewHunkItem,
  ReviewRisk,
  SynthesisVerdict,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import {
  formatFindingAdoptedBody,
  formatFindingAnchorTag,
  getReviewFindingKey,
  getRiskBadgeClass,
  resolveSynthesisVerdict,
  riskLabel,
} from "./diffUtils";
import {
  getSynthesisCardVerdictClass,
  SynthesisOriginalRiskPill,
  SynthesisSourcesChip,
  SynthesisVerdictBadge,
} from "./SynthesisMetaBadges";

export interface HunkEngineFindingState {
  engineId: string;
  engineName: string;
  preset?: string;
  model?: string;
  status: "pending" | "running" | "cached" | "done" | "error";
  batchDone?: number;
  batchTotal?: number;
  items: ReviewHunkItem[];
  error?: string;
}

export interface AdoptFindingInput {
  hunkIndex: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  body: string;
  sourceEngine: string;
  sourceEngineId?: string;
  sourceModel?: string;
  risk: ReviewRisk;
}

export interface InlineAiFindingEntry {
  key: string;
  kind: "synthesis" | "engine";
  engineId: string;
  engineName: string;
  preset?: string;
  model?: string;
  item: ReviewHunkItem;
}

export interface HunkReviewCardProps {
  hunkIndex: number;
  synthesis: SynthesizedReviewResult | null;
  synthesisItems?: readonly ReviewHunkItem[];
  synthesizing: { engineId: string; engineName: string } | null;
  synthesisError: string | null;
  engineStates: readonly HunkEngineFindingState[];
  hunkComments?: readonly MrReviewComment[];
  showNoneFindings?: boolean;
  onShowNoneFindingsChange?: (show: boolean) => void;
  t: TranslateFn;
  onAdoptFinding?: (input: AdoptFindingInput) => Promise<void> | void;
}

export function getEngineAccentClass(
  engineId: string,
  engineName?: string,
  preset?: string,
): string {
  const id = engineId.toLowerCase();
  const name = (engineName ?? "").toLowerCase();
  const p = (preset ?? "").toLowerCase();

  if (p === "codex" || id.includes("codex") || name.includes("codex")) {
    return "mr-engine-accent-codex";
  }
  if (p === "agy" || id.includes("agy") || name.includes("antigravity") || name.includes("agy")) {
    return "mr-engine-accent-agy";
  }
  if (p === "gemini" || p === "gemini-api" || id.includes("gemini") || name.includes("gemini")) {
    return "mr-engine-accent-gemini";
  }
  if (p === "deepseek" || id.includes("deepseek") || name.includes("deepseek")) {
    return "mr-engine-accent-deepseek";
  }
  if (p === "kimi" || id.includes("kimi") || name.includes("kimi") || name.includes("moonshot")) {
    return "mr-engine-accent-kimi";
  }
  if (p === "anthropic" || id.includes("anthropic") || id.includes("claude") || name.includes("claude")) {
    return "mr-engine-accent-anthropic";
  }
  if (p === "openai" || id.includes("openai") || name.includes("openai") || name.includes("gpt")) {
    return "mr-engine-accent-openai";
  }
  return "mr-engine-accent-custom";
}

export function isFindingItemAdopted(
  comments: readonly MrReviewComment[],
  sourceEngine: string,
  body: string,
  item: ReviewHunkItem,
  hunkIndexFallback?: number,
): boolean {
  const normalized = body.trim();
  const targetHunk = item.hunk ?? hunkIndexFallback;
  return comments.some((c) => {
    if (c.sourceEngine !== sourceEngine || c.body.trim() !== normalized) {
      return false;
    }
    if (item.side === "file" || targetHunk === 0) {
      return c.side === "file" || c.hunkIndex === 0 || c.hunkIndex === undefined;
    }
    if (c.hunkIndex !== undefined && targetHunk !== undefined && c.hunkIndex !== targetHunk) {
      return false;
    }
    if (item.newLine !== undefined && c.newLine !== undefined && c.newLine !== item.newLine) {
      return false;
    }
    if (item.oldLine !== undefined && c.oldLine !== undefined && c.oldLine !== item.oldLine) {
      return false;
    }
    return true;
  });
}

export function buildAdoptFindingInput(
  item: ReviewHunkItem,
  hunkIndex: number,
  sourceEngine: string,
  sourceModel: string | undefined,
  t: TranslateFn,
  sourceEngineId?: string,
): AdoptFindingInput {
  const side: MrCommentSide =
    item.side === "file" || hunkIndex === 0
      ? "file"
      : item.side === "old" || (item.oldLine !== undefined && item.newLine === undefined)
        ? "old"
        : "new";
  const effectiveRisk: ReviewRisk =
    item.verdict === "rejected" ? (item.originalRisk ?? item.risk) : item.risk;
  return {
    hunkIndex,
    side,
    ...(item.oldLine !== undefined ? { oldLine: item.oldLine } : {}),
    ...(item.newLine !== undefined ? { newLine: item.newLine } : {}),
    body: formatFindingAdoptedBody(item, t),
    sourceEngine,
    ...(sourceEngineId ? { sourceEngineId } : {}),
    ...(sourceModel ? { sourceModel } : {}),
    risk: effectiveRisk,
  };
}

export interface InlineAiFindingListProps {
  entries: readonly InlineAiFindingEntry[];
  comments: readonly MrReviewComment[];
  t: TranslateFn;
  onAdoptFinding?: (input: AdoptFindingInput) => Promise<void> | void;
  title?: string;
}

export function InlineAiFindingList({
  entries,
  comments,
  t,
  onAdoptFinding,
  title,
}: InlineAiFindingListProps) {
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);

  if (entries.length === 0) return null;

  const triggerAdopt = async (key: string, input: AdoptFindingInput) => {
    if (!onAdoptFinding || adoptingKey === key) return;
    setAdoptingKey(key);
    try {
      await onAdoptFinding(input);
    } finally {
      setAdoptingKey((prev) => (prev === key ? null : prev));
    }
  };

  return (
    <div class="mr-inline-finding-list">
      {title && <div class="mr-inline-finding-section-title">{title}</div>}
      {entries.map((entry) => {
        const isSynth = entry.kind === "synthesis";
        const sourceEngine = isSynth ? `${entry.engineName} (Synthesis)` : entry.engineName;
        const sourceEngineId = isSynth ? "__synthesis__" : entry.engineId;
        const adoptInput = buildAdoptFindingInput(
          entry.item,
          entry.item.hunk ?? 0,
          sourceEngine,
          entry.model,
          t,
          sourceEngineId,
        );
        const adopted = isFindingItemAdopted(
          comments,
          sourceEngine,
          adoptInput.body,
          entry.item,
          entry.item.hunk,
        );
        const anchorTag = formatFindingAnchorTag(entry.item, t);
        const accentClass = isSynth
          ? "is-synthesis"
          : getEngineAccentClass(entry.engineId, entry.engineName, entry.preset);
        const synthVerdict = isSynth ? resolveSynthesisVerdict(entry.item) : null;
        const verdictCardClass = isSynth ? getSynthesisCardVerdictClass(synthVerdict) : "";

        return (
          <div
            key={entry.key}
            class={`mr-inline-finding-card ${accentClass} risk-${entry.item.risk}${verdictCardClass}`}
          >
            <div class="mr-inline-finding-header">
              <div class="mr-inline-finding-meta">
                {isSynth ? (
                  <span class="mr-synthesis-solid-badge">{t("mrSynthesisSolidBadge")}</span>
                ) : (
                  <span class="mr-engine-pill">{entry.engineName}</span>
                )}
                {isSynth && (
                  <span class="mr-synthesis-engine-pill">
                    {t("mrSynthesisEnginePill", { name: entry.engineName })}
                  </span>
                )}
                {isSynth && <SynthesisVerdictBadge verdict={synthVerdict} t={t} />}
                {entry.model && (
                  <span class={isSynth ? "mr-synth-model-chip mono" : "mr-model-chip mono"}>
                    {entry.model}
                  </span>
                )}
                {isSynth && (
                  <SynthesisSourcesChip sourceEngines={entry.item.sourceEngines} t={t} />
                )}
                {anchorTag && <span class="mr-comment-loc-badge mono">{anchorTag}</span>}
              </div>
              <div class="mr-inline-finding-actions">
                {isSynth && <SynthesisOriginalRiskPill item={entry.item} t={t} />}
                <span class={getRiskBadgeClass(entry.item.risk)}>
                  {riskLabel(entry.item.risk, t)}
                </span>
                {onAdoptFinding && (
                  <button
                    type="button"
                    class={`btn btn-sm mr-adopt-btn ${adopted ? "is-adopted" : ""}`}
                    disabled={adoptingKey === entry.key}
                    onClick={() => void triggerAdopt(entry.key, adoptInput)}
                  >
                    {adopted ? t("mrAdoptedCommentBtn") : t("mrAdoptCommentBtn")}
                  </button>
                )}
              </div>
            </div>

            <div class="mr-finding-body">
              {entry.item.title && (
                <div class="mr-inline-finding-title">{entry.item.title}</div>
              )}
              {entry.item.reason && (
                <div class="mr-finding-row">
                  <span class="mr-finding-label">{t("mrReasonLabel")}</span>
                  <span class="mr-finding-text">{entry.item.reason}</span>
                </div>
              )}
              {entry.item.suggestion && entry.item.suggestion.toLowerCase() !== "none" && (
                <div class="mr-finding-row">
                  <span class="mr-finding-label">{t("mrSuggestionLabel")}</span>
                  <span class="mr-finding-text">{entry.item.suggestion}</span>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function HunkReviewCard({
  hunkIndex,
  synthesis,
  synthesisItems: synthesisItemsProp,
  synthesizing,
  synthesisError,
  engineStates,
  hunkComments = [],
  showNoneFindings: controlledShowNone,
  onShowNoneFindingsChange,
  t,
  onAdoptFinding,
}: HunkReviewCardProps) {
  const [selectedEngineFilter, setSelectedEngineFilter] = useState<string>("all");
  const [selectedVerdictFilter, setSelectedVerdictFilter] = useState<"all" | SynthesisVerdict>(
    "all",
  );
  const [localShowNoneFindings, setLocalShowNoneFindings] = useState<boolean>(false);
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);

  const showNoneFindings =
    controlledShowNone !== undefined ? controlledShowNone : localShowNoneFindings;

  const toggleShowNoneFindings = () => {
    const next = !showNoneFindings;
    if (onShowNoneFindingsChange) {
      onShowNoneFindingsChange(next);
    } else {
      setLocalShowNoneFindings(next);
    }
  };

  useEffect(() => {
    if (
      selectedEngineFilter !== "all" &&
      !engineStates.some((e) => e.engineId === selectedEngineFilter)
    ) {
      setSelectedEngineFilter("all");
    }
  }, [selectedEngineFilter, engineStates]);

  const effectiveEngineFilter =
    selectedEngineFilter !== "all" &&
    engineStates.some((e) => e.engineId === selectedEngineFilter)
      ? selectedEngineFilter
      : "all";

  const synthesisItems = useMemo(
    () =>
      synthesisItemsProp
        ? [...synthesisItemsProp]
        : (synthesis?.items.filter((item) => item.hunk === hunkIndex) ?? []),
    [synthesisItemsProp, synthesis, hunkIndex],
  );

  const synthVerdictCounts = useMemo(() => {
    let adopted = 0;
    let rejected = 0;
    let needsVerification = 0;
    for (const item of synthesisItems) {
      const v = resolveSynthesisVerdict(item);
      if (v === "adopted") adopted += 1;
      else if (v === "rejected") rejected += 1;
      else if (v === "needs_verification") needsVerification += 1;
    }
    return { adopted, rejected, needsVerification };
  }, [synthesisItems]);

  const distinctVerdictCount =
    (synthVerdictCounts.adopted > 0 ? 1 : 0) +
    (synthVerdictCounts.rejected > 0 ? 1 : 0) +
    (synthVerdictCounts.needsVerification > 0 ? 1 : 0);
  const hasMixedVerdicts = synthesisItems.length > 1 && distinctVerdictCount > 1;
  const effectiveVerdictFilter = hasMixedVerdicts ? selectedVerdictFilter : "all";
  const visibleSynthesisItems =
    effectiveVerdictFilter === "all"
      ? synthesisItems
      : synthesisItems.filter(
          (item) => resolveSynthesisVerdict(item) === effectiveVerdictFilter,
        );

  useEffect(() => {
    if (!hasMixedVerdicts && selectedVerdictFilter !== "all") {
      setSelectedVerdictFilter("all");
    }
  }, [hasMixedVerdicts, selectedVerdictFilter]);

  const hasAnyContent =
    synthesisItems.length > 0 ||
    Boolean(synthesizing) ||
    Boolean(synthesisError) ||
    engineStates.some(
      (e) =>
        e.items.length > 0 ||
        e.status === "running" ||
        e.status === "error" ||
        e.status === "pending",
    );

  if (!hasAnyContent) {
    return null;
  }

  const noneCount = engineStates.reduce(
    (sum, e) => sum + e.items.filter((it) => it.risk === "none").length,
    0,
  );
  const hasFindingsAboveNone = engineStates.some((e) =>
    e.items.some((it) => it.risk !== "none"),
  );
  // Collapse only "none" findings by default (keep "low" defects visible)
  const shouldCollapseNone =
    !showNoneFindings &&
    noneCount > 0 &&
    (hasFindingsAboveNone || synthesisItems.length > 0 || noneCount >= 2);

  const filteredEngines = engineStates
    .filter((entry) => {
      if (effectiveEngineFilter !== "all" && entry.engineId !== effectiveEngineFilter) {
        return false;
      }
      return true;
    })
    .map((entry) => {
      const visibleItems =
        effectiveEngineFilter === "all" && shouldCollapseNone
          ? entry.items.filter((it) => it.risk !== "none")
          : entry.items;
      return { ...entry, visibleItems };
    })
    .filter(
      (entry) =>
        entry.visibleItems.length > 0 ||
        entry.status === "running" ||
        entry.status === "pending" ||
        entry.status === "error" ||
        Boolean(entry.error),
    );

  const triggerAdopt = async (key: string, input: AdoptFindingInput) => {
    if (!onAdoptFinding || adoptingKey === key) return;
    setAdoptingKey(key);
    try {
      await onAdoptFinding(input);
    } finally {
      setAdoptingKey((prev) => (prev === key ? null : prev));
    }
  };

  const synthEngineLabel =
    synthesis?.synthesizerName || synthesizing?.engineName || "Codex";
  const synthSourceName = `${synthEngineLabel} (Synthesis)`;

  return (
    <div class="mr-hunk-review-wrap">
      <div class="mr-hunk-review-card" data-hunk={hunkIndex}>
        {(synthesisItems.length > 0 || synthesizing || synthesisError) && (
          <div class="mr-synthesis-group">
            {synthesizing && synthesisItems.length === 0 && (
              <div class="mr-synthesis-box is-loading">
                <div class="mr-synthesis-header">
                  <div class="mr-synthesis-title-row">
                    <span class="mr-synthesis-solid-badge">{t("mrSynthesisSolidBadge")}</span>
                    <span class="mr-synthesis-engine-pill">
                      {t("mrSynthesisEnginePill", { name: synthEngineLabel })}
                    </span>
                  </div>
                </div>
                <div class="mr-synthesis-loading">
                  <span class="mr-mini-spinner" aria-hidden="true" />
                  <span>{t("mrSynthesizing", { name: synthesizing.engineName })}</span>
                </div>
              </div>
            )}

            {synthesisError && synthesisItems.length === 0 && (
              <div class="mr-synthesis-box is-error">
                <div class="mr-synthesis-header">
                  <div class="mr-synthesis-title-row">
                    <span class="mr-synthesis-solid-badge">{t("mrSynthesisSolidBadge")}</span>
                    <span class="mr-synthesis-engine-pill">
                      {t("mrSynthesisEnginePill", { name: synthEngineLabel })}
                    </span>
                  </div>
                </div>
                <div class="mr-synthesis-error">{t("mrSynthesisError", { err: synthesisError })}</div>
              </div>
            )}

            {hasMixedVerdicts && (
              <div class="mr-synth-verdict-filter-bar" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveVerdictFilter === "all"}
                  class={`mr-chip ${effectiveVerdictFilter === "all" ? "active" : ""}`}
                  onClick={() => setSelectedVerdictFilter("all")}
                >
                  {t("mrVerdictFilterAll", { count: synthesisItems.length })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveVerdictFilter === "adopted"}
                  class={`mr-chip ${effectiveVerdictFilter === "adopted" ? "active" : ""}`}
                  onClick={() => setSelectedVerdictFilter("adopted")}
                >
                  {t("mrVerdictFilterAdopted", { count: synthVerdictCounts.adopted })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveVerdictFilter === "rejected"}
                  class={`mr-chip ${effectiveVerdictFilter === "rejected" ? "active" : ""}`}
                  onClick={() => setSelectedVerdictFilter("rejected")}
                >
                  {t("mrVerdictFilterRejected", { count: synthVerdictCounts.rejected })}
                </button>
                {synthVerdictCounts.needsVerification > 0 && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveVerdictFilter === "needs_verification"}
                    class={`mr-chip ${
                      effectiveVerdictFilter === "needs_verification" ? "active" : ""
                    }`}
                    onClick={() => setSelectedVerdictFilter("needs_verification")}
                  >
                    {t("mrVerdictFilterNeedsVerification", {
                      count: synthVerdictCounts.needsVerification,
                    })}
                  </button>
                )}
              </div>
            )}

            {visibleSynthesisItems.map((synItem, idx) => {
              const synKey = `synthesis:${getReviewFindingKey(synItem)}:${idx}`;
              const adoptInput = buildAdoptFindingInput(
                synItem,
                hunkIndex,
                synthSourceName,
                synthesis?.model,
                t,
                "__synthesis__",
              );
              const synAdopted = isFindingItemAdopted(
                hunkComments,
                synthSourceName,
                adoptInput.body,
                synItem,
                hunkIndex,
              );
              const anchorTag = formatFindingAnchorTag(synItem, t);
              const synVerdict = resolveSynthesisVerdict(synItem);

              return (
                <div
                  key={synKey}
                  class={`mr-synthesis-box risk-${synItem.risk}${getSynthesisCardVerdictClass(
                    synVerdict,
                  )}`}
                >
                  <div class="mr-synthesis-header">
                    <div class="mr-synthesis-title-row">
                      <span class="mr-synthesis-solid-badge">{t("mrSynthesisSolidBadge")}</span>
                      <span class="mr-synthesis-engine-pill">
                        {t("mrSynthesisEnginePill", { name: synthEngineLabel })}
                      </span>
                      <SynthesisVerdictBadge verdict={synVerdict} t={t} />
                      {synthesis?.model && (
                        <span class="mr-synth-model-chip mono">{synthesis.model}</span>
                      )}
                      <SynthesisSourcesChip sourceEngines={synItem.sourceEngines} t={t} />
                      {anchorTag && <span class="mr-comment-loc-badge mono">{anchorTag}</span>}
                    </div>
                    <div class="mr-synthesis-header-actions">
                      <SynthesisOriginalRiskPill item={synItem} t={t} />
                      <span class={getRiskBadgeClass(synItem.risk)}>
                        {riskLabel(synItem.risk, t)}
                      </span>
                      {onAdoptFinding && (
                        <button
                          type="button"
                          class={`btn btn-sm mr-adopt-btn ${synAdopted ? "is-adopted" : ""}`}
                          disabled={adoptingKey === synKey}
                          onClick={() => void triggerAdopt(synKey, adoptInput)}
                        >
                          {synAdopted ? t("mrAdoptedCommentBtn") : t("mrAdoptCommentBtn")}
                        </button>
                      )}
                    </div>
                  </div>
                  <div class="mr-finding-body">
                    {synItem.title && (
                      <div class="mr-inline-finding-title">{synItem.title}</div>
                    )}
                    <div class="mr-finding-row">
                      <span class="mr-finding-label">{t("mrReasonLabel")}</span>
                      <span class="mr-finding-text">{synItem.reason}</span>
                    </div>
                    {synItem.suggestion && synItem.suggestion.toLowerCase() !== "none" && (
                      <div class="mr-finding-row">
                        <span class="mr-finding-label">{t("mrSuggestionLabel")}</span>
                        <span class="mr-finding-text">{synItem.suggestion}</span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {engineStates.length > 0 && (
          <div class="mr-per-model-section">
            <div class="mr-per-model-toolbar">
              <span class="mr-per-model-heading">
                {t("mrPerModelTitle", { count: engineStates.length })}
              </span>

              <div class="mr-per-model-controls">
                {engineStates.length > 1 && (
                  <div class="mr-engine-filter-pills">
                    <button
                      type="button"
                      class={`mr-chip ${effectiveEngineFilter === "all" ? "active" : ""}`}
                      onClick={() => setSelectedEngineFilter("all")}
                    >
                      {t("mrFilterAllEngines")}
                    </button>
                    {engineStates.map((e) => (
                      <button
                        key={e.engineId}
                        type="button"
                        class={`mr-chip ${getEngineAccentClass(e.engineId, e.engineName, e.preset)} ${
                          effectiveEngineFilter === e.engineId ? "active" : ""
                        }`}
                        onClick={() => setSelectedEngineFilter(e.engineId)}
                      >
                        {e.engineName}
                      </button>
                    ))}
                  </div>
                )}

                {effectiveEngineFilter === "all" && noneCount > 0 && (
                  <button
                    type="button"
                    class="mr-chip"
                    onClick={toggleShowNoneFindings}
                  >
                    {shouldCollapseNone
                      ? t("mrShowLowNone", { count: noneCount })
                      : t("mrHideLowNone", { count: noneCount })}
                  </button>
                )}
              </div>
            </div>

            {filteredEngines.length > 0 && (
              <div class="mr-per-model-list">
                {filteredEngines.map((entry) => {
                  const accentClass = getEngineAccentClass(
                    entry.engineId,
                    entry.engineName,
                    entry.preset,
                  );

                  if (entry.visibleItems.length === 0) {
                    return (
                      <div
                        key={entry.engineId}
                        class={`mr-model-finding-item ${accentClass} status-${entry.status}`}
                      >
                        <div class="mr-model-finding-header">
                          <div class="mr-model-finding-identity">
                            <span class="mr-engine-pill">{entry.engineName}</span>
                            {entry.model && (
                              <span class="mr-model-chip mono">{entry.model}</span>
                            )}
                          </div>
                          <div class="mr-model-finding-status">
                            {entry.status === "running" ? (
                              <span class="badge custom">
                                <span class="mr-mini-spinner" aria-hidden="true" />{" "}
                                {t("mrEngineStatusRunning", {
                                  done: entry.batchDone ?? 0,
                                  total: entry.batchTotal ?? 1,
                                })}
                              </span>
                            ) : entry.status === "pending" ? (
                              <span class="badge">{t("mrEngineStatusPending")}</span>
                            ) : entry.status === "error" ? (
                              <span class="mr-risk-pill mr-risk-high">{t("mrEngineStatusError")}</span>
                            ) : null}
                          </div>
                        </div>
                        {entry.error && (
                          <div class="mr-model-finding-error">{entry.error}</div>
                        )}
                      </div>
                    );
                  }

                  return entry.visibleItems.map((item, idx) => {
                    const adoptKey = `engine:${entry.engineId}:${getReviewFindingKey(item)}:${idx}`;
                    const adoptInput = buildAdoptFindingInput(
                      item,
                      hunkIndex,
                      entry.engineName,
                      entry.model,
                      t,
                      entry.engineId,
                    );
                    const entryAdopted = isFindingItemAdopted(
                      hunkComments,
                      entry.engineName,
                      adoptInput.body,
                      item,
                      hunkIndex,
                    );
                    const anchorTag = formatFindingAnchorTag(item, t);

                    return (
                      <div
                        key={adoptKey}
                        class={`mr-model-finding-item ${accentClass} risk-${item.risk}`}
                      >
                        <div class="mr-model-finding-header">
                          <div class="mr-model-finding-identity">
                            <span class="mr-engine-pill">{entry.engineName}</span>
                            {entry.model && (
                              <span class="mr-model-chip mono">{entry.model}</span>
                            )}
                            {anchorTag && (
                              <span class="mr-comment-loc-badge mono">{anchorTag}</span>
                            )}
                          </div>
                          <div class="mr-model-finding-status">
                            <span class={getRiskBadgeClass(item.risk)}>
                              {riskLabel(item.risk, t)}
                            </span>
                          </div>
                        </div>

                        <div class="mr-finding-body">
                          {item.title && (
                            <div class="mr-inline-finding-title">{item.title}</div>
                          )}
                          <div class="mr-finding-row">
                            <span class="mr-finding-label">{t("mrReasonLabel")}</span>
                            <span class="mr-finding-text">{item.reason}</span>
                          </div>
                          {item.suggestion && item.suggestion.toLowerCase() !== "none" && (
                            <div class="mr-finding-row">
                              <span class="mr-finding-label">{t("mrSuggestionLabel")}</span>
                              <span class="mr-finding-text">{item.suggestion}</span>
                            </div>
                          )}
                        </div>
                        {onAdoptFinding && (
                          <div class="mr-model-finding-footer">
                            <button
                              type="button"
                              class={`btn btn-sm mr-adopt-btn ${entryAdopted ? "is-adopted" : ""}`}
                              disabled={adoptingKey === adoptKey}
                              onClick={() => void triggerAdopt(adoptKey, adoptInput)}
                            >
                              {entryAdopted
                                ? t("mrAdoptedCommentBtn")
                                : t("mrAdoptCommentBtn")}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  });
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
