/** @jsxImportSource preact */
import { useEffect, useMemo, useState } from "preact/hooks";
import type {
  MrReviewComment,
  ReviewHunkItem,
  ReviewRisk,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import { getRiskBadgeClass, riskLabel } from "./diffUtils";

export interface HunkEngineFindingState {
  engineId: string;
  engineName: string;
  preset?: string;
  model?: string;
  status: "pending" | "running" | "cached" | "done" | "error";
  batchDone?: number;
  batchTotal?: number;
  item?: ReviewHunkItem;
  error?: string;
}

export interface AdoptFindingInput {
  hunkIndex: number;
  body: string;
  sourceEngine: string;
  sourceModel?: string;
  risk: ReviewRisk;
}

export interface HunkReviewCardProps {
  hunkIndex: number;
  synthesis: SynthesizedReviewResult | null;
  synthesizing: { engineId: string; engineName: string } | null;
  synthesisError: string | null;
  engineStates: readonly HunkEngineFindingState[];
  hunkComments?: readonly MrReviewComment[];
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
  if (p === "openai" || id.includes("openai") || name.includes("openai") || id.includes("gpt")) {
    return "mr-engine-accent-openai";
  }
  return "mr-engine-accent-custom";
}

function formatAdoptedBody(item: ReviewHunkItem, t: TranslateFn): string {
  const reason = item.reason.trim();
  const suggestion = item.suggestion.trim();
  if (!suggestion || suggestion.toLowerCase() === "none") {
    return reason;
  }
  if (!reason) {
    return suggestion;
  }
  return `${reason}\n\n${t("mrSuggestionLabel")} ${suggestion}`;
}

export function HunkReviewCard({
  hunkIndex,
  synthesis,
  synthesizing,
  synthesisError,
  engineStates,
  hunkComments = [],
  t,
  onAdoptFinding,
}: HunkReviewCardProps) {
  const [selectedEngineFilter, setSelectedEngineFilter] = useState<string>("all");
  const [showNoneFindings, setShowNoneFindings] = useState<boolean>(false);
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);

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

  const synthesisItem = useMemo(
    () => synthesis?.items.find((item) => item.hunk === hunkIndex) ?? null,
    [synthesis, hunkIndex],
  );

  const hasAnyContent =
    Boolean(synthesisItem) ||
    Boolean(synthesizing) ||
    Boolean(synthesisError) ||
    engineStates.some(
      (e) =>
        Boolean(e.item) ||
        e.status === "running" ||
        e.status === "error" ||
        e.status === "pending",
    );

  if (!hasAnyContent) {
    return null;
  }

  const noneCount = engineStates.filter(
    (e) => e.item && e.item.risk === "none",
  ).length;
  const hasFindingsAboveNone = engineStates.some(
    (e) => e.item && e.item.risk !== "none",
  );
  // Collapse only "none" findings by default (keep "low" defects visible)
  const shouldCollapseNone =
    !showNoneFindings &&
    noneCount > 0 &&
    (hasFindingsAboveNone || Boolean(synthesisItem) || noneCount >= 2);

  const filteredEngines = engineStates.filter((entry) => {
    if (effectiveEngineFilter !== "all" && entry.engineId !== effectiveEngineFilter) {
      return false;
    }
    if (
      effectiveEngineFilter === "all" &&
      shouldCollapseNone &&
      entry.item &&
      entry.item.risk === "none"
    ) {
      return false;
    }
    return true;
  });

  const isFindingAdopted = (sourceEngine: string, body: string): boolean => {
    const normalized = body.trim();
    return hunkComments.some(
      (c) =>
        c.hunkIndex === hunkIndex &&
        c.sourceEngine === sourceEngine &&
        c.body.trim() === normalized,
    );
  };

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
  const synthBody = synthesisItem ? formatAdoptedBody(synthesisItem, t) : "";
  const synthSourceName = `${synthEngineLabel} (Synthesis)`;
  const synthAdopted = synthesisItem
    ? isFindingAdopted(synthSourceName, synthBody)
    : false;

  return (
    <div class="mr-hunk-review-wrap">
      <div class="mr-hunk-review-card" data-hunk={hunkIndex}>
        {(synthesisItem || synthesizing || synthesisError) && (
          <div
            class={`mr-synthesis-box ${
              synthesisItem ? `risk-${synthesisItem.risk}` : synthesizing ? "is-loading" : "is-error"
            }`}
          >
            <div class="mr-synthesis-header">
              <div class="mr-synthesis-title-row">
                <span class="mr-synthesis-solid-badge">
                  {t("mrSynthesisSolidBadge")}
                </span>
                <span class="mr-synthesis-engine-pill">
                  {t("mrSynthesisEnginePill", { name: synthEngineLabel })}
                </span>
                {synthesis?.model && (
                  <span class="mr-synth-model-chip mono">{synthesis.model}</span>
                )}
              </div>
              <div class="mr-synthesis-header-actions">
                {synthesisItem && (
                  <span class={getRiskBadgeClass(synthesisItem.risk)}>
                    {riskLabel(synthesisItem.risk, t)}
                  </span>
                )}
                {synthesisItem && onAdoptFinding && (
                  <button
                    type="button"
                    class={`btn btn-sm mr-adopt-btn ${synthAdopted ? "is-adopted" : ""}`}
                    disabled={adoptingKey === "synthesis"}
                    onClick={() =>
                      void triggerAdopt("synthesis", {
                        hunkIndex,
                        body: synthBody,
                        sourceEngine: synthSourceName,
                        sourceModel: synthesis?.model,
                        risk: synthesisItem.risk,
                      })
                    }
                  >
                    {synthAdopted ? t("mrAdoptedCommentBtn") : t("mrAdoptCommentBtn")}
                  </button>
                )}
              </div>
            </div>

            {synthesizing && !synthesisItem && (
              <div class="mr-synthesis-loading">
                <span class="mr-mini-spinner" aria-hidden="true" />
                <span>{t("mrSynthesizing", { name: synthesizing.engineName })}</span>
              </div>
            )}

            {synthesisError && !synthesisItem && (
              <div class="mr-synthesis-error">{t("mrSynthesisError", { err: synthesisError })}</div>
            )}

            {synthesisItem && (
              <div class="mr-finding-body">
                <div class="mr-finding-row">
                  <span class="mr-finding-label">{t("mrReasonLabel")}</span>
                  <span class="mr-finding-text">{synthesisItem.reason}</span>
                </div>
                <div class="mr-finding-row">
                  <span class="mr-finding-label">{t("mrSuggestionLabel")}</span>
                  <span class="mr-finding-text">{synthesisItem.suggestion}</span>
                </div>
              </div>
            )}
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
                    onClick={() => setShowNoneFindings((v) => !v)}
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
                  const entryBody = entry.item ? formatAdoptedBody(entry.item, t) : "";
                  const entryAdopted = entry.item
                    ? isFindingAdopted(entry.engineName, entryBody)
                    : false;
                  const adoptKey = `engine:${entry.engineId}`;
                  return (
                    <div
                      key={entry.engineId}
                      class={`mr-model-finding-item ${accentClass} ${
                        entry.item ? `risk-${entry.item.risk}` : `status-${entry.status}`
                      }`}
                    >
                      <div class="mr-model-finding-header">
                        <div class="mr-model-finding-identity">
                          <span class="mr-engine-pill">{entry.engineName}</span>
                          {entry.model && (
                            <span class="mr-model-chip mono">{entry.model}</span>
                          )}
                        </div>
                        <div class="mr-model-finding-status">
                          {entry.item ? (
                            <span class={getRiskBadgeClass(entry.item.risk)}>
                              {riskLabel(entry.item.risk, t)}
                            </span>
                          ) : entry.status === "running" ? (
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

                      {entry.error && !entry.item && (
                        <div class="mr-model-finding-error">{entry.error}</div>
                      )}

                      {entry.item && (
                        <>
                          <div class="mr-finding-body">
                            <div class="mr-finding-row">
                              <span class="mr-finding-label">{t("mrReasonLabel")}</span>
                              <span class="mr-finding-text">{entry.item.reason}</span>
                            </div>
                            <div class="mr-finding-row">
                              <span class="mr-finding-label">{t("mrSuggestionLabel")}</span>
                              <span class="mr-finding-text">{entry.item.suggestion}</span>
                            </div>
                          </div>
                          {onAdoptFinding && (
                            <div class="mr-model-finding-footer">
                              <button
                                type="button"
                                class={`btn btn-sm mr-adopt-btn ${entryAdopted ? "is-adopted" : ""}`}
                                disabled={adoptingKey === adoptKey}
                                onClick={() =>
                                  void triggerAdopt(adoptKey, {
                                    hunkIndex,
                                    body: entryBody,
                                    sourceEngine: entry.engineName,
                                    sourceModel: entry.model,
                                    risk: entry.item!.risk,
                                  })
                                }
                              >
                                {entryAdopted
                                  ? t("mrAdoptedCommentBtn")
                                  : t("mrAdoptCommentBtn")}
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
