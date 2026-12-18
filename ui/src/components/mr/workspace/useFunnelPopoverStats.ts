import { batch } from "@preact/signals";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  MrSnapshot,
  ReviewHunkItem,
  SynthesisVerdict,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../../types";
import {
  getFileSummaryRisk,
  resolveSynthesisVerdict,
  RISK_WEIGHT,
} from "../diffUtils";
import type { FunnelStageFilter } from "../FileTreeSidebar";
import type { MrViewPrefsLocal } from "../viewPrefs";
import {
  computeFunnelInspection,
  formatMrReviewDriftSummary,
  resolveL1Diagnostics,
  shouldShowMrUpdateReview,
} from "./helpers";
import { canRunWholeMrReview, type MrWorkspaceStore } from "./mrSignals";
import type { MrSessionEngineProgress } from "./types";

export type SynthStatus =
  | "waiting"
  | "awaiting_confirmation"
  | "running"
  | "done"
  | "error";

export interface SynthVerdictEntry {
  path: string;
  item: ReviewHunkItem;
  verdict: SynthesisVerdict;
}

export interface SynthStats {
  synthesizedCount: number;
  deepRiskyCount: number;
  p0: number;
  p1: number;
  p2: number;
  clean: number;
  firstSynth: SynthesizedReviewResult | null;
  totalVerdicts: number;
  adoptedCount: number;
  rejectedCount: number;
  needsVerificationCount: number;
  verdictItems: SynthVerdictEntry[];
}

export interface FileRiskCounts {
  high: number;
  medium: number;
  low: number;
  none: number;
}

export function formatEngineStatusLabel(
  eng: MrSessionEngineProgress,
  t: TranslateFn,
): string {
  switch (eng.status) {
    case "running":
      return t("mrEngineStatusRunning", {
        done: eng.doneFiles ?? 0,
        total: eng.totalFiles ?? 0,
      });
    case "done":
      return t("mrEngineStatusDone");
    case "error":
      return t("mrEngineStatusError");
    case "cancelled":
      return t("mrEngineStatusCancelled");
    case "skipped":
      return t("mrEngineStatusSkipped");
    case "pending":
    default:
      return t("mrEngineStatusPending");
  }
}

export function useFunnelPopoverStats(params: {
  store: MrWorkspaceStore;
  snapshot: MrSnapshot;
  t: TranslateFn;
  onUpdateViewPref: (patch: Partial<MrViewPrefsLocal>) => void;
}) {
  const { store, snapshot, t, onUpdateViewPref } = params;
  const configData = store.configData.value;
  const readPaths = store.readPaths.value;
  const activeFunnelStageTab = store.activeFunnelStageTab.value;
  const funnelStats = store.funnelStats.value;
  const funnelProgress = store.funnelProgress.value;
  const triageByPath = store.triageByPath.value;
  const mrReviewSession = store.mrReviewSession.value;
  const reviewProgress = store.reviewProgress.value;
  const canResumeReview = store.canResumeReview.value;
  const reviewedCount = store.reviewedCount.value;
  const enabledEngines = store.enabledEngines.value;
  const activeFocusFile = store.activeFocusFile.value;
  const engineEntries = store.engineEntries.value;
  const reviewsByPath = store.reviewsByPath.value;
  const riskByPath = store.riskByPath.value;
  const hideFunnelFiltered = store.hideFunnelFiltered.value;
  const hidePureMove = store.hidePureMove.value;
  const reviewDrift = store.reviewDrift.value;
  const lastReviewConfigSnapshot = store.lastReviewConfigSnapshot.value;

  const synthStats = useMemo<SynthStats>(() => {
    let synthesizedCount = 0;
    let deepRiskyCount = 0;
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    let clean = 0;
    let firstSynth: SynthesizedReviewResult | null = null;
    let adoptedCount = 0;
    let rejectedCount = 0;
    let needsVerificationCount = 0;
    const verdictItems: SynthVerdictEntry[] = [];

    for (const [filePath, state] of Object.entries(reviewsByPath)) {
      const hasDeepRisk = state.engineStates.some(
        (e) => e.result && !e.result.error && e.result.items.some((it) => it.risk !== "none"),
      );
      if (hasDeepRisk) deepRiskyCount += 1;
      if (state.synthesis) {
        if (!firstSynth) firstSynth = state.synthesis;
        synthesizedCount += 1;
        const risk = getFileSummaryRisk([], state.synthesis);
        if (risk === "high") p0 += 1;
        else if (risk === "medium") p1 += 1;
        else if (risk === "low") p2 += 1;
        else if (risk === "none") clean += 1;

        for (const item of state.synthesis.items) {
          const verdict = resolveSynthesisVerdict(item);
          if (!verdict) continue;
          if (verdict === "adopted") adoptedCount += 1;
          else if (verdict === "rejected") rejectedCount += 1;
          else if (verdict === "needs_verification") needsVerificationCount += 1;
          verdictItems.push({ path: filePath, item, verdict });
        }
      }
    }

    const verdictOrder: Record<SynthesisVerdict, number> = {
      adopted: 0,
      needs_verification: 1,
      rejected: 2,
    };
    verdictItems.sort((a, b) => {
      const vDiff = verdictOrder[a.verdict] - verdictOrder[b.verdict];
      if (vDiff !== 0) return vDiff;
      const riskDiff = RISK_WEIGHT[b.item.risk] - RISK_WEIGHT[a.item.risk];
      if (riskDiff !== 0) return riskDiff;
      const origDiff =
        RISK_WEIGHT[b.item.originalRisk ?? b.item.risk] -
        RISK_WEIGHT[a.item.originalRisk ?? a.item.risk];
      if (origDiff !== 0) return origDiff;
      return a.path.localeCompare(b.path);
    });

    return {
      synthesizedCount,
      deepRiskyCount,
      p0,
      p1,
      p2,
      clean,
      firstSynth,
      totalVerdicts: verdictItems.length,
      adoptedCount,
      rejectedCount,
      needsVerificationCount,
      verdictItems,
    };
  }, [reviewsByPath]);

  const showSynthesisStage = Boolean(
    configData?.config.synthesizer_enabled ||
      synthStats.synthesizedCount > 0 ||
      mrReviewSession?.synthesizing ||
      mrReviewSession?.synthesisError ||
      mrReviewSession?.synthesisPendingConfirmation,
  );

  useEffect(() => {
    if (!showSynthesisStage && activeFunnelStageTab === "synthesis") {
      store.activeFunnelStageTab.value = "deep";
    }
  }, [showSynthesisStage, activeFunnelStageTab, store]);

  const configuredSynthEngine = useMemo(() => {
    const id = configData?.config.synthesizer_engine_id;
    if (!id) return undefined;
    return configData?.engines.find((e) => e.id === id);
  }, [configData]);

  const synthEngineName =
    mrReviewSession?.synthesizing?.engineName ||
    mrReviewSession?.synthesisPendingConfirmation?.synthesizerName ||
    configuredSynthEngine?.name ||
    synthStats.firstSynth?.synthesizerName ||
    configData?.config.synthesizer_engine_id ||
    "";
  const synthModel =
    synthStats.firstSynth?.model ||
    configuredSynthEngine?.model ||
    configuredSynthEngine?.batonReviewModels?.[0] ||
    "";

  const synthStatus: SynthStatus = mrReviewSession?.synthesizing
    ? "running"
    : mrReviewSession?.synthesisPendingConfirmation
      ? "awaiting_confirmation"
      : mrReviewSession?.synthesisError
        ? "error"
        : !mrReviewSession?.running && synthStats.synthesizedCount > 0
          ? "done"
          : "waiting";

  const synthesisPillLabel = (() => {
    if (synthStatus === "running") {
      const total = mrReviewSession?.synthesizing?.totalFiles;
      if (total !== undefined && total > 0) {
        return t("mrFunnelStatSynthesisProgress", {
          done: mrReviewSession?.synthesizing?.doneFiles ?? 0,
          total,
        });
      }
      return t("mrFunnelStatSynthesisRunning");
    }
    if (synthStatus === "awaiting_confirmation") {
      return t("mrFunnelStatSynthesisPendingConfirm");
    }
    if (synthStatus === "error") {
      return t("mrFunnelStatSynthesisError");
    }
    if (synthStatus === "done") {
      return t("mrFunnelStatSynthesisDone", { count: synthStats.synthesizedCount });
    }
    return t("mrFunnelStatSynthesisWaiting");
  })();

  const synthRunningTotal = mrReviewSession?.synthesizing?.totalFiles ?? 0;
  const synthRunningDone = mrReviewSession?.synthesizing?.doneFiles ?? 0;
  const synthPct =
    synthRunningTotal > 0
      ? Math.min(100, Math.round((synthRunningDone / synthRunningTotal) * 100))
      : 0;

  const fileRiskCounts = useMemo<FileRiskCounts>(() => {
    let high = 0;
    let medium = 0;
    let low = 0;
    let none = 0;
    for (const risk of riskByPath.values()) {
      if (risk === "high") high += 1;
      else if (risk === "medium") medium += 1;
      else if (risk === "low") low += 1;
      else if (risk === "none") none += 1;
    }
    return { high, medium, low, none };
  }, [riskByPath]);

  const funnelInspection = useMemo(
    () => computeFunnelInspection(snapshot, triageByPath, t),
    [snapshot, triageByPath, t],
  );

  const scopedReadCount = useMemo(
    () => funnelInspection.l2Files.filter((f) => readPaths.has(f.path)).length,
    [funnelInspection.l2Files, readPaths],
  );

  const userPickedSubtabRef = useRef(false);
  const [prefilterSubtab, setPrefilterSubtab] = useState<"l1" | "l0" | "all">(() =>
    funnelInspection.l1Files.length > 0 ? "l1" : "all",
  );

  useEffect(() => {
    if (!userPickedSubtabRef.current && funnelInspection.l1Files.length > 0) {
      setPrefilterSubtab("l1");
    }
  }, [funnelInspection.l1Files.length]);

  const selectPrefilterSubtab = useCallback((next: "l1" | "l0" | "all") => {
    userPickedSubtabRef.current = true;
    setPrefilterSubtab(next);
  }, []);

  const resolvedL1Diagnostics = useMemo(
    () =>
      resolveL1Diagnostics({
        funnelProgress,
        l1FilteredCount: funnelInspection.l1Files.length,
        triageByPath,
        mrReviewSession,
        configData,
        t,
      }),
    [
      funnelProgress,
      funnelInspection.l1Files.length,
      triageByPath,
      mrReviewSession,
      configData,
      t,
    ],
  );

  const applySidebarStageFilter = useCallback(
    (stage: FunnelStageFilter) => {
      batch(() => {
        store.funnelStageFilter.value = stage;
        store.activePopover.value = null;
        store.subView.value = "review";
      });
      if (
        (stage === "prefilter" || stage === "l1" || stage === "l0") &&
        (hideFunnelFiltered || hidePureMove)
      ) {
        onUpdateViewPref({ hideFunnelFiltered: false, hidePureMove: false });
      } else if (stage === "all" && hideFunnelFiltered) {
        onUpdateViewPref({ hideFunnelFiltered: false });
      }
    },
    [store, hideFunnelFiltered, hidePureMove, onUpdateViewPref],
  );

  const reviewableCount = funnelStats.deepCrFiles;
  const displayedPrefilterFiles =
    prefilterSubtab === "l1"
      ? funnelInspection.l1PreviewItems
      : prefilterSubtab === "l0"
        ? funnelInspection.l0PreviewItems
        : funnelInspection.prefilterFiles;

  const showCancelledResume = Boolean(
    !mrReviewSession?.running &&
      ((canResumeReview && reviewProgress) ||
        (mrReviewSession?.scope === "mr" &&
          mrReviewSession?.cancelled &&
          canRunWholeMrReview(configData))),
  );
  const hasReviewedFiles = (reviewProgress?.reviewedPaths.length ?? 0) > 0;
  const resumeRemaining =
    reviewProgress && reviewProgress.remainingCount > 0
      ? reviewProgress.remainingCount
      : reviewableCount;
  const showUpdateReview = shouldShowMrUpdateReview({
    snapshot,
    configData,
    reviewDrift,
    lastReviewConfigSnapshot,
    mrReviewSession,
    reviewedCount,
    canRunWholeMr: canRunWholeMrReview(configData),
  });
  const driftSummaryText =
    showUpdateReview && reviewDrift ? formatMrReviewDriftSummary(reviewDrift, t) : "";

  return {
    configData,
    readPaths,
    activeFunnelStageTab,
    funnelStats,
    funnelProgress,
    mrReviewSession,
    reviewProgress,
    canResumeReview,
    reviewedCount,
    enabledEngines,
    activeFocusFile,
    engineEntries,
    synthStats,
    showSynthesisStage,
    synthEngineName,
    synthModel,
    synthStatus,
    synthesisPillLabel,
    synthRunningTotal,
    synthRunningDone,
    synthPct,
    fileRiskCounts,
    funnelInspection,
    scopedReadCount,
    prefilterSubtab,
    selectPrefilterSubtab,
    resolvedL1Diagnostics,
    applySidebarStageFilter,
    reviewableCount,
    displayedPrefilterFiles,
    showCancelledResume,
    hasReviewedFiles,
    resumeRemaining,
    showUpdateReview,
    driftSummaryText,
  };
}
