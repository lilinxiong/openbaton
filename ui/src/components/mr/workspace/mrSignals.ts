import type { MrReviewActivity } from "../../../api";
import type { TokenSpeedEvent } from "../../../types/mr-stream";
import type { ReviewPlanState } from "./ReviewPlanPanel";
import { computed, signal, type ReadonlySignal, type Signal } from "@preact/signals";
import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type {
  EngineReviewResult,
  FileTriageEntry,
  MrConfigResponse,
  MrFileDiff,
  MrLoadResponse,
  MrPrepareResponse,
  MrRefreshStats,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrReviewDriftSummary,
  MrReviewProgress,
  MrShortcutsConfig,
  MrSnapshot,
  ResolvedEngineSummary,
  ReviewRisk,
} from "../../../types";
import type { DiffViewMode, FileReviewRuntimeState } from "../DiffViewer";
import {
  getFileSummaryRisk,
  getReviewFindingKey,
  isTrivialMoveFile,
  parseUnifiedDiffHunks,
} from "../diffUtils";
import {
  classifyFileFunnelStage,
  filterAndSortMrFiles,
  type FileTreeViewMode,
  type FunnelStageFilter,
} from "../FileTreeSidebar";
import type { ChangeTarget } from "../useChangedLineSearch";
import { resolveShortcuts } from "../shortcuts";
import type { MrViewPrefsLocal } from "../viewPrefs";
import { basenameOfPath, computeMrReviewDrift, countNonNoneItems } from "./helpers";
import type {
  MrFunnelProgress,
  MrLoadProgressState,
  MrReviewSessionState,
  MrSessionEngineProgress,
  MrSubView,
  PendingAuthRetry,
} from "./types";

export interface MrWorkspaceRuntimeRefs {
  loadAbort: AbortController | null;
  prepareAbort: AbortController | null;
  loadRequestSeq: number;
  activeLoadTargetUrl: string | null;
  lastLoadedState: MrLoadResponse["state"] | null;
  activeReviewAbort: AbortController | null;
  activeReviewId: string | null;
  activeReviewSeq: number;
  viewPrefs: MrViewPrefsLocal;
  dirtyViewPrefs: Set<keyof MrViewPrefsLocal>;
  hasHydratedServerPrefs: boolean;
  viewPrefsSyncTimer: number | null;
  viewPrefsSaveSeq: number;
  copyFeedbackTimer: number | null;
  hasAutoLoadedInitialUrl: boolean;
  hasInitializedMount: boolean;
}

export interface MrWorkspaceStore {
  subView: Signal<MrSubView>;
  configData: Signal<MrConfigResponse | null>;
  urlInput: Signal<string>;
  loadingMr: Signal<boolean>;
  refreshingMr: Signal<boolean>;
  loadingProgress: Signal<MrLoadProgressState | null>;
  loadError: Signal<string | null>;
  infoNotice: Signal<string | null>;
  snapshot: Signal<MrSnapshot | null>;
  fingerprints: Signal<Record<string, string>>;
  repoFound: Signal<boolean>;
  preparation: Signal<MrPrepareResponse | null>;
  refreshSummary: Signal<MrRefreshStats | null>;
  readPaths: Signal<Set<string>>;
  pointerFilesByPath: Signal<Record<string, MrFileDiff>>;
  lfsStates: Signal<Record<string, { expanding: boolean; error: string | null }>>;
  reviewsByPath: Signal<Record<string, FileReviewRuntimeState>>;

  selectedPath: Signal<string | null>;
  searchQuery: Signal<string>;
  unreadOnly: Signal<boolean>;
  hidePureMove: Signal<boolean>;
  hideFunnelFiltered: Signal<boolean>;
  sortByChurn: Signal<boolean>;
  viewMode: Signal<FileTreeViewMode>;
  diffMode: Signal<DiffViewMode>;
  wrapLines: Signal<boolean>;
  diffFontSize: Signal<number>;
  sidebarWidth: Signal<number>;
  showNoneFindings: Signal<boolean>;
  fileCommentSignal: Signal<number>;

  markdownPath: Signal<string>;
  comments: Signal<MrReviewComment[]>;
  activePopover: Signal<"mr" | "status" | "doc" | null>;
  focusedCommentId: Signal<string | null>;
  copyFeedback: Signal<"path" | "prompt" | null>;

  triageByPath: Signal<Map<string, FileTriageEntry>>;
  riskReviewEnabled: Signal<boolean>;
  reviewPlan: Signal<ReviewPlanState>;
  tokenSpeeds: Signal<TokenSpeedEvent[]>;
  funnelProgress: Signal<MrFunnelProgress | null>;
  funnelStageFilter: Signal<FunnelStageFilter>;

  localSyncBusy: Signal<boolean>;
  localSyncError: Signal<string | null>;
  dismissedSyncKey: Signal<string | null>;

  mrReviewSession: Signal<MrReviewSessionState | null>;
  interruptedTraceId: Signal<string | undefined>;
  externalReview: Signal<MrReviewActivity | null>;
  reviewProgress: Signal<MrReviewProgress | null>;
  lastReviewConfigSnapshot: Signal<MrReviewConfigSnapshot | null>;
  summaryDismissed: Signal<boolean>;

  authDialog: Signal<PendingAuthRetry | null>;
  patInput: Signal<string>;
  patSubmitting: Signal<boolean>;
  patError: Signal<string | null>;

  baseFileModel: ReadonlySignal<ReturnType<typeof filterAndSortMrFiles> | undefined>;
  orderedPaths: ReadonlySignal<string[]>;
  searchTarget: Signal<ChangeTarget | null>;
  sidebarOrderedPaths: Signal<string[] | null>;
  riskByPath: ReadonlySignal<Map<string, ReviewRisk>>;
  reviewingPaths: ReadonlySignal<Set<string>>;
  totalFindingsCount: ReadonlySignal<number>;
  selectedFile: ReadonlySignal<MrFileDiff | null>;
  commentCountsByPath: ReadonlySignal<Map<string, number>>;
  selectedFileComments: ReadonlySignal<MrReviewComment[]>;
  enginePresetsById: ReadonlySignal<Map<string, string>>;
  activeShortcuts: ReadonlySignal<MrShortcutsConfig>;
  enabledEngines: ReadonlySignal<ResolvedEngineSummary[]>;
  canRunPreFilterOnly: ReadonlySignal<boolean>;
  funnelStats: ReadonlySignal<{
    total: number;
    l0Filtered: number;
    l1Filtered: number;
    deepCrFiles: number;
  }>;
  localSyncKey: ReadonlySignal<string | null>;
  showLocalSyncBar: ReadonlySignal<boolean>;
  reviewedCount: ReadonlySignal<number>;
  activeSessionEngines: ReadonlySignal<MrSessionEngineProgress[]>;
  sessionFindingsCount: ReadonlySignal<number>;
  activeFocusFile: ReadonlySignal<string>;
  engineEntries: ReadonlySignal<MrSessionEngineProgress[]>;
  canResumeReview: ReadonlySignal<boolean>;
  reviewDrift: ReadonlySignal<MrReviewDriftSummary | null>;

  refs: MrWorkspaceRuntimeRefs;
}

export function isMrFunnelEnabled(cfg: MrConfigResponse | null | undefined): boolean {
  const funnel = cfg?.config.funnel;
  return Boolean(funnel?.l0_enabled !== false || funnel?.l1_enabled === true);
}

export function canRunWholeMrReview(cfg: MrConfigResponse | null | undefined): boolean {
  if (!cfg?.config.enabled) return false;
  return cfg.engines.some((e) => e.enabled) || isMrFunnelEnabled(cfg);
}

export function createMrWorkspaceStore(
  initialViewPrefs: MrViewPrefsLocal,
  mainSidebarCollapsed: boolean,
  initialMrUrl?: string,
): MrWorkspaceStore {
  const subView = signal<MrSubView>("review");
  const configData = signal<MrConfigResponse | null>(null);
  const urlInput = signal<string>(initialMrUrl?.trim() || "");
  const loadingMr = signal<boolean>(false);
  const refreshingMr = signal<boolean>(false);
  const loadingProgress = signal<MrLoadProgressState | null>(null);
  const loadError = signal<string | null>(null);
  const infoNotice = signal<string | null>(null);
  const snapshot = signal<MrSnapshot | null>(null);
  const fingerprints = signal<Record<string, string>>({});
  const repoFound = signal<boolean>(false);
  const preparation = signal<MrPrepareResponse | null>(null);
  const refreshSummary = signal<MrRefreshStats | null>(null);
  const readPaths = signal<Set<string>>(new Set());
  const pointerFilesByPath = signal<Record<string, MrFileDiff>>({});
  const lfsStates = signal<Record<string, { expanding: boolean; error: string | null }>>({});
  const reviewsByPath = signal<Record<string, FileReviewRuntimeState>>({});

  const selectedPath = signal<string | null>(null);
  const searchQuery = signal<string>("");
  const unreadOnly = signal<boolean>(initialViewPrefs.unreadOnly);
  const hidePureMove = signal<boolean>(initialViewPrefs.hidePureMove);
  const hideFunnelFiltered = signal<boolean>(initialViewPrefs.hideFunnelFiltered);
  const sortByChurn = signal<boolean>(initialViewPrefs.sortByChurn);
  const viewMode = signal<FileTreeViewMode>(initialViewPrefs.viewMode);
  const diffMode = signal<DiffViewMode>(initialViewPrefs.diffMode);
  const wrapLines = signal<boolean>(initialViewPrefs.wrapLines);
  const diffFontSize = signal<number>(initialViewPrefs.diffFontSize);
  const sidebarWidth = signal<number>(initialViewPrefs.sidebarWidth);
  const showNoneFindings = signal<boolean>(initialViewPrefs.showNoneFindings);
  const fileCommentSignal = signal<number>(0);

  const markdownPath = signal<string>("");
  const comments = signal<MrReviewComment[]>([]);
  const activePopover = signal<"mr" | "status" | "doc" | null>(null);
  const focusedCommentId = signal<string | null>(null);
  const copyFeedback = signal<"path" | "prompt" | null>(null);

  const triageByPath = signal<Map<string, FileTriageEntry>>(new Map());
  const funnelProgress = signal<MrFunnelProgress | null>(null);
  const funnelStageFilter = signal<FunnelStageFilter>("all");

  const localSyncBusy = signal<boolean>(false);
  const localSyncError = signal<string | null>(null);
  const dismissedSyncKey = signal<string | null>(null);

  const mrReviewSession = signal<MrReviewSessionState | null>(null);
  const externalReview = signal<MrReviewActivity | null>(null);
  const reviewProgress = signal<MrReviewProgress | null>(null);
  const lastReviewConfigSnapshot = signal<MrReviewConfigSnapshot | null>(null);
  const summaryDismissed = signal<boolean>(false);

  const authDialog = signal<PendingAuthRetry | null>(null);
  const patInput = signal<string>("");
  const patSubmitting = signal<boolean>(false);
  const patError = signal<string | null>(null);

  const searchTarget = signal<ChangeTarget | null>(null);
  const sidebarOrderedPaths = signal<string[] | null>(null);
  const baseFileModel = computed(() => {
    const snap = snapshot.value;
    if (!snap) return undefined;
    return filterAndSortMrFiles({
      files: snap.files,
      readPaths: readPaths.value,
      searchQuery: "",
      unreadOnly: unreadOnly.value,
      hidePureMove: hidePureMove.value,
      hideFunnelFiltered: hideFunnelFiltered.value,
      funnelStageFilter: funnelStageFilter.value,
      triageByPath: triageByPath.value,
      sortByChurn: sortByChurn.value,
      viewMode: viewMode.value,
    });
  });
  const orderedPaths = computed(() => sidebarOrderedPaths.value ?? baseFileModel.value?.orderedPaths ?? []);

  const riskByPath = computed(() => {
    const map = new Map<string, ReviewRisk>();
    for (const [filePath, state] of Object.entries(reviewsByPath.value)) {
      const results = state.engineStates
        .map((e) => e.result)
        .filter((r): r is EngineReviewResult => Boolean(r));
      const risk = getFileSummaryRisk(results, state.synthesis);
      if (risk) map.set(filePath, risk);
    }
    return map;
  });

  const reviewingPaths = computed(() => {
    const set = new Set<string>();
    for (const [filePath, state] of Object.entries(reviewsByPath.value)) {
      if (state.reviewing) set.add(filePath);
    }
    return set;
  });

  const totalFindingsCount = computed(() => {
    let total = 0;
    for (const state of Object.values(reviewsByPath.value)) {
      if (state.synthesis) {
        total += countNonNoneItems(state.synthesis.items);
      } else {
        const seen = new Set<string>();
        for (const eng of state.engineStates) {
          for (const it of eng.result?.items ?? []) {
            if (it.risk === "none") continue;
            seen.add(`${eng.engineId}:${getReviewFindingKey(it)}`);
          }
        }
        total += seen.size;
      }
    }
    return total;
  });

  const selectedFile = computed(
    () => snapshot.value?.files.find((f) => f.path === selectedPath.value) ?? null,
  );

  const commentCountsByPath = computed(() => {
    const map = new Map<string, number>();
    for (const c of comments.value) {
      map.set(c.path, (map.get(c.path) ?? 0) + 1);
    }
    return map;
  });

  const selectedFileComments = computed(() => {
    const sel = selectedPath.value;
    return sel ? comments.value.filter((c) => c.path === sel) : [];
  });

  const enginePresetsById = computed(() => {
    const map = new Map<string, string>();
    for (const eng of configData.value?.engines ?? []) {
      const hint = eng.preset ?? eng.cliPreset ?? eng.cli ?? eng.id;
      map.set(eng.id, hint);
    }
    return map;
  });

  const activeShortcuts = computed(() => resolveShortcuts(configData.value?.config.shortcuts));

  const enabledEngines = computed(
    () => configData.value?.engines.filter((e) => e.enabled) ?? [],
  );

  const canRunPreFilterOnly = computed(() => {
    const cfg = configData.value;
    return Boolean(
      cfg?.config.enabled && enabledEngines.value.length === 0 && isMrFunnelEnabled(cfg),
    );
  });

  const funnelStats = computed(() => {
    const snap = snapshot.value;
    const triages = triageByPath.value;
    const fp = funnelProgress.value;
    const total = snap?.files.length ?? fp?.totalFiles ?? 0;
    if (triages.size > 0) {
      let l0 = 0;
      let l1 = 0;
      if (snap) {
        let deep = 0;
        for (const f of snap.files) {
          const st = classifyFileFunnelStage(f, triages);
          if (st === "l0") l0 += 1;
          else if (st === "l1") l1 += 1;
          else deep += 1;
        }
        return { total, l0Filtered: l0, l1Filtered: l1, deepCrFiles: deep };
      }
      for (const entry of triages.values()) {
        if (!entry.skipDeepCr) continue;
        if (entry.layer === "l0") l0 += 1;
        else l1 += 1;
      }
      return {
        total,
        l0Filtered: l0,
        l1Filtered: l1,
        deepCrFiles: Math.max(0, total - l0 - l1),
      };
    }
    if (fp) {
      return {
        total: fp.totalFiles || total,
        l0Filtered: fp.l0Filtered,
        l1Filtered: fp.l1Filtered,
        deepCrFiles: fp.deepCrFiles,
      };
    }
    let l0 = 0;
    let deep = 0;
    for (const f of snap?.files ?? []) {
      const st = classifyFileFunnelStage(f, triages);
      if (st === "l0") l0 += 1;
      else if (st === "l2") deep += 1;
    }
    return { total, l0Filtered: l0, l1Filtered: 0, deepCrFiles: deep };
  });

  const localSyncKey = computed(() => {
    const snap = snapshot.value;
    return snap ? `${snap.canonicalUrl}@${snap.localRepoStatus?.remoteHeadSha || snap.head.sha}` : null;
  });

  const showLocalSyncBar = computed(() => {
    const snap = snapshot.value;
    const key = localSyncKey.value;
    return Boolean(
      snap?.localRepoStatus?.state === "behind_or_diverged" &&
        key &&
        dismissedSyncKey.value !== key,
    );
  });

  const reviewedCount = computed(() => {
    const snap = snapshot.value;
    if (!snap) return 0;
    const reviews = reviewsByPath.value;
    const triages = triageByPath.value;
    const sess = mrReviewSession.value;
    const checkpoint = reviewProgress.value;
    if (!sess?.running && checkpoint?.riskReview && checkpoint.headSha === snap.head.sha &&
        (checkpoint.reason === "needs_verification" || checkpoint.pendingPaths?.length)) {
      return checkpoint.reviewedPaths.length;
    }
    const isLoadBalance = configData.value?.config.mode === "load_balance";
    const waitForAllActiveEngines = Boolean(
      sess?.running && sess.scope === "mr" && !isLoadBalance,
    );
    let count = 0;
    for (const file of snap.files) {
      if (
        isTrivialMoveFile(file) ||
        parseUnifiedDiffHunks(file.patch).length === 0 ||
        triages.get(file.path)?.skipDeepCr
      ) {
        continue;
      }
      const state = reviews[file.path];
      if (!state) continue;
      const hasAnyResult =
        Boolean(state.synthesis) ||
        state.engineStates.some((e) => e.result && !e.result.error);
      if (!hasAnyResult) continue;
      if (
        waitForAllActiveEngines &&
        !state.synthesis &&
        state.engineStates.some((e) => e.status === "pending" || e.status === "running")
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  });

  const activeSessionEngines = computed(() => {
    const sess = mrReviewSession.value;
    if (!sess?.running) return [];
    return Object.values(sess.engines).filter(
      (e) => e.status === "running" || e.status === "pending",
    );
  });

  const sessionFindingsCount = computed(() => {
    const sess = mrReviewSession.value;
    const baseTotal = totalFindingsCount.value;
    if (!sess) return baseTotal;
    const sessionSum = Object.values(sess.engines).reduce((sum, e) => sum + e.findingsCount, 0);
    return Math.max(baseTotal, sessionSum);
  });

  const activeFocusFile = computed(() => {
    for (const eng of activeSessionEngines.value) {
      if (eng.currentPath) return basenameOfPath(eng.currentPath);
    }
    return "";
  });

  const engineEntries = computed<MrSessionEngineProgress[]>(() => {
    const sess = mrReviewSession.value;
    if (sess && Object.keys(sess.engines).length > 0) {
      return Object.values(sess.engines);
    }
    return enabledEngines.value.map((e) => ({
      engineId: e.id,
      engineName: e.name,
      model: e.model,
      status: "pending" as const,
      findingsCount: 0,
      riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
    }));
  });

  const canResumeReview = computed(() => {
    const snap = snapshot.value;
    const cfg = configData.value;
    const sess = mrReviewSession.value;
    const prog = reviewProgress.value;
    const aiReady = canRunWholeMrReview(cfg);
    if (!snap || !aiReady || sess?.running || externalReview.value || !prog) return false;
    return (
      prog.headSha === snap.head.sha &&
      prog.status !== "completed" &&
      ((prog.reviewedPaths.length > 0 && prog.remainingCount > 0) ||
        prog.status === "cancelled" || (prog.riskReview === true && prog.remainingCount > 0))
    );
  });

  const reviewDrift = computed<MrReviewDriftSummary | null>(() =>
    computeMrReviewDrift(
      lastReviewConfigSnapshot.value,
      configData.value?.currentReviewConfigSnapshot ?? null,
    ),
  );

  const refs: MrWorkspaceRuntimeRefs = {
    loadAbort: null,
    prepareAbort: null,
    loadRequestSeq: 0,
    activeLoadTargetUrl: null,
    lastLoadedState: null,
    activeReviewAbort: null,
    activeReviewId: null,
    activeReviewSeq: 0,
    viewPrefs: { ...initialViewPrefs, mainSidebarCollapsed },
    dirtyViewPrefs: new Set(),
    hasHydratedServerPrefs: false,
    viewPrefsSyncTimer: null,
    viewPrefsSaveSeq: 0,
    copyFeedbackTimer: null,
    hasAutoLoadedInitialUrl: false,
    hasInitializedMount: false,
  };

  return {
    subView,
    configData,
    urlInput,
    loadingMr,
    refreshingMr,
    loadingProgress,
    loadError,
    infoNotice,
    snapshot,
    fingerprints,
    repoFound,
    preparation,
    refreshSummary,
    readPaths,
    pointerFilesByPath,
    lfsStates,
    reviewsByPath,
    selectedPath,
    searchQuery,
    unreadOnly,
    hidePureMove,
    hideFunnelFiltered,
    sortByChurn,
    viewMode,
    diffMode,
    wrapLines,
    diffFontSize,
    sidebarWidth,
    showNoneFindings,
    fileCommentSignal,
    markdownPath,
    comments,
    activePopover,
    focusedCommentId,
    copyFeedback,
    triageByPath,
    riskReviewEnabled: signal(initialViewPrefs.riskReview !== false),
    reviewPlan: signal<ReviewPlanState>(null),
    tokenSpeeds: signal<TokenSpeedEvent[]>([]),
    funnelProgress,
    funnelStageFilter,
    localSyncBusy,
    localSyncError,
    dismissedSyncKey,
    mrReviewSession,
    interruptedTraceId: signal<string | undefined>(undefined),
    externalReview,
    reviewProgress,
    lastReviewConfigSnapshot,
    summaryDismissed,
    authDialog,
    patInput,
    patSubmitting,
    patError,
    orderedPaths,
    baseFileModel,
    searchTarget,
    sidebarOrderedPaths,
    riskByPath,
    reviewingPaths,
    totalFindingsCount,
    selectedFile,
    commentCountsByPath,
    selectedFileComments,
    enginePresetsById,
    activeShortcuts,
    enabledEngines,
    canRunPreFilterOnly,
    funnelStats,
    localSyncKey,
    showLocalSyncBar,
    reviewedCount,
    activeSessionEngines,
    sessionFindingsCount,
    activeFocusFile,
    engineEntries,
    canResumeReview,
    reviewDrift,
    refs,
  };
}

export const MrWorkspaceStoreContext = createContext<MrWorkspaceStore | null>(null);

export function useMrStore(): MrWorkspaceStore {
  const store = useContext(MrWorkspaceStoreContext);
  if (!store) {
    throw new Error("useMrStore must be used inside MrWorkspaceStoreContext.Provider");
  }
  return store;
}
