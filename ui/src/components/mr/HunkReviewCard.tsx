/** @jsxImportSource preact */
import { useEffect, useMemo, useState } from "preact/hooks";
import type {
  ReviewHunkItem,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import { getRiskBadgeClass, riskLabel } from "./diffUtils";

export interface HunkEngineFindingState {
  engineId: string;
  engineName: string;
  model?: string;
  status: "pending" | "running" | "cached" | "done" | "error";
  batchDone?: number;
  batchTotal?: number;
  item?: ReviewHunkItem;
  error?: string;
}

export interface HunkReviewCardProps {
  hunkIndex: number;
  synthesis: SynthesizedReviewResult | null;
  synthesizing: { engineId: string; engineName: string } | null;
  synthesisError: string | null;
  engineStates: readonly HunkEngineFindingState[];
  t: TranslateFn;
}

export function HunkReviewCard({
  hunkIndex,
  synthesis,
  synthesizing,
  synthesisError,
  engineStates,
  t,
}: HunkReviewCardProps) {
  const [selectedEngineFilter, setSelectedEngineFilter] = useState<string>("all");
  const [showNoneFindings, setShowNoneFindings] = useState<boolean>(false);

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

  return (
    <div class="mr-hunk-review-card" data-hunk={hunkIndex}>
      {(synthesisItem || synthesizing || synthesisError) && (
        <div
          class={`mr-synthesis-box ${
            synthesisItem ? `risk-${synthesisItem.risk}` : synthesizing ? "is-loading" : "is-error"
          }`}
        >
          <div class="mr-synthesis-header">
            <div class="mr-synthesis-title-row">
              <span class="mr-synthesis-badge">
                {t("mrSynthesisTitle", {
                  name: synthesis?.synthesizerName || synthesizing?.engineName || "Codex",
                })}
              </span>
              {synthesis?.model && (
                <span class="mr-engine-model mono">{synthesis.model}</span>
              )}
            </div>
            {synthesisItem && (
              <span class={getRiskBadgeClass(synthesisItem.risk)}>
                {riskLabel(synthesisItem.risk, t)}
              </span>
            )}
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
                      class={`mr-chip ${effectiveEngineFilter === e.engineId ? "active" : ""}`}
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
              {filteredEngines.map((entry) => (
                <div
                  key={entry.engineId}
                  class={`mr-model-finding-item ${
                    entry.item ? `risk-${entry.item.risk}` : `status-${entry.status}`
                  }`}
                >
                  <div class="mr-model-finding-header">
                    <div class="mr-model-finding-identity">
                      <strong class="mr-engine-name">{entry.engineName}</strong>
                      {entry.model && (
                        <span class="mr-engine-model mono">· {entry.model}</span>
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
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
