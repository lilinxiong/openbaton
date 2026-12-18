/** @jsxImportSource preact */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  deleteMrComment,
  expandMrLfsFile,
  exportMrCommentsMarkdown,
  extractMrAuthRequiredPayload,
  fetchMrConfig,
  isNativeAuthBridgeAvailable,
  markMrFileRead,
  openNativeHostLogin,
  saveMrAuthCookies,
  saveMrAuthToken,
  saveMrComment,
  saveMrConfig,
  streamLoadMr,
  streamMrReview,
  syncMrLocalRepo,
} from "../../api";
import type {
  EngineReviewResult,
  FileTriageEntry,
  MrAuthRequiredErrorPayload,
  MrConfigResponse,
  MrFileDiff,
  MrFunnelL1Status,
  MrLoadResponse,
  MrLoadStage,
  MrLocalRepoStatus,
  MrRefreshStats,
  MrReviewComment,
  MrSnapshot,
  ReviewHunkItem,
  ReviewRisk,
  ReviewStreamEvent,
  SaveMrCommentRequest,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import { DiffViewer, type DiffViewMode, type FileReviewRuntimeState } from "./DiffViewer";
import {
  classifyMoveFile,
  getFileSummaryRisk,
  getReviewFindingKey,
  isTrivialMoveFile,
  parseUnifiedDiffHunks,
  RISK_WEIGHT,
  upsertReviewItems,
} from "./diffUtils";
import {
  classifyFileFunnelStage,
  FileTreeSidebar,
  filterAndSortMrFiles,
  type FileTreeViewMode,
  type FunnelStageFilter,
} from "./FileTreeSidebar";
import { MrSettingsPanel } from "./MrSettingsPanel";
import { matchesShortcut, resolveShortcuts } from "./shortcuts";
import {
  clampDiffFontSize,
  DEFAULT_DIFF_FONT_SIZE,
  localPrefsToServerConfig,
  readMrViewPrefs,
  serverConfigToLocalPrefs,
  writeMrViewPrefs,
  type MrViewPrefsLocal,
} from "./viewPrefs";

export type MrSubView = "review" | "settings";

export interface MrWorkspaceProps {
  token: string;
  initialMrUrl?: string;
  mainSidebarCollapsed: boolean;
  t: TranslateFn;
  onToggleMainSidebar: () => void;
  onHydrateMainSidebarCollapsed?: (collapsed: boolean) => void;
  onConfigInitialized?: () => void;
  onOpenPlugins?: () => void;
  onOpenProviders?: () => void;
  openSettingsSignal?: number;
}

export interface MrFunnelProgress {
  stage: "l0" | "l1_start" | "l1_progress" | "l1_done" | "l2_start";
  totalFiles: number;
  l0Filtered: number;
  l1Filtered: number;
  deepCrFiles: number;
  message?: string;
  providerId?: string;
  model?: string;
  l1Status?: MrFunnelL1Status;
  l1ProviderName?: string;
  l1Model?: string;
  l1InputCount?: number;
  l1CachedCount?: number;
  l1AnalyzedCount?: number;
  l1Reason?: string;
}

interface PendingAuthRetry {
  auth: MrAuthRequiredErrorPayload;
  retry: () => Promise<void>;
}

export interface MrSessionEngineProgress {
  engineId: string;
  engineName: string;
  model?: string;
  status: "pending" | "running" | "done" | "error";
  findingsCount: number;
  currentPath?: string;
  doneFiles?: number;
  totalFiles?: number;
  message?: string;
  error?: string;
}

export interface MrReviewSessionState {
  scope: "mr" | "file";
  running: boolean;
  paused: boolean;
  engines: Record<string, MrSessionEngineProgress>;
  synthesizing: { engineId: string; engineName: string; currentPath?: string } | null;
  synthesisError: string | null;
  summary?: string;
  reviewedFiles: number;
  totalFiles: number;
  streamError: string | null;
}

function hydrateReviewsFromLoadResponse(
  res: MrLoadResponse,
  configData: MrConfigResponse | null,
): Record<string, FileReviewRuntimeState> {
  const out: Record<string, FileReviewRuntimeState> = {};
  const fpByPath = res.fingerprints;
  const isLfsFileByPath = new Map<string, boolean>();
  for (const file of res.snapshot.files) {
    isLfsFileByPath.set(file.path, Boolean(file.isLfsPointer || file.lfs === "expanded"));
  }
  const engineNameMap = new Map<string, string>();
  for (const eng of configData?.engines ?? []) {
    engineNameMap.set(eng.id, eng.name);
  }

  for (const row of res.state.engineReviews) {
    if (fpByPath[row.path] !== row.fingerprint) continue;
    const expectLfs = isLfsFileByPath.get(row.path) ?? false;
    if (row.isLfs !== expectLfs) continue;
    const existing = out[row.path] ?? {
      reviewing: false,
      engineStates: [],
      synthesis: null,
      synthesizing: null,
      synthesisError: null,
      streamError: null,
    };
    const idx = existing.engineStates.findIndex((e) => e.engineId === row.engineId);
    const entry = {
      engineId: row.engineId,
      engineName: row.result.engineName || engineNameMap.get(row.engineId) || row.engineId,
      model: row.result.model || row.model,
      status: row.result.error ? ("error" as const) : ("cached" as const),
      result: row.result,
      error: row.result.error,
    };
    if (idx >= 0) existing.engineStates[idx] = entry;
    else existing.engineStates.push(entry);
    out[row.path] = existing;
  }

  for (const syn of res.state.syntheses) {
    if (fpByPath[syn.path] !== syn.fingerprint) continue;
    const expectLfs = isLfsFileByPath.get(syn.path) ?? false;
    if (syn.isLfs !== expectLfs) continue;
    const existing = out[syn.path] ?? {
      reviewing: false,
      engineStates: [],
      synthesis: null,
      synthesizing: null,
      synthesisError: null,
      streamError: null,
    };
    existing.synthesis = syn.result;
    out[syn.path] = existing;
  }

  return out;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return target.isContentEditable;
}

function normalizeMrComparisonUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const gitlabMatch = /^\/(.+?)\/-\/merge_requests\/([1-9]\d*)(?:\/.*)?$/.exec(pathname);
    if (gitlabMatch) {
      return `${origin}/${gitlabMatch[1].replace(/^\/+|\/+$/g, "")}/-/merge_requests/${gitlabMatch[2]}`;
    }
    const githubMatch = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(pathname);
    if (githubMatch) {
      return `${origin}/${githubMatch[1]}/${githubMatch[2]}/pull/${githubMatch[3]}`;
    }
    return `${origin}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function isSameMrUrl(
  currentCanonicalUrl: string | null | undefined,
  inputUrl: string,
): boolean {
  if (!currentCanonicalUrl) return false;
  const a = normalizeMrComparisonUrl(currentCanonicalUrl);
  const b = normalizeMrComparisonUrl(inputUrl);
  return Boolean(a && b && a === b);
}

interface MrLoadProgressState {
  stage: MrLoadStage;
  message: string;
  loadedCount?: number;
  totalCount?: number;
}

function formatLoadStageLabel(progress: MrLoadProgressState | null, t: TranslateFn): string {
  if (!progress) return t("mrLoadingStageMetadata");
  if (
    progress.loadedCount !== undefined &&
    progress.loadedCount > 0 &&
    (progress.stage === "fetching_remote_diffs" || progress.stage === "computing_diff")
  ) {
    if (progress.totalCount !== undefined && progress.totalCount > 0) {
      return t("mrLoadFilesProgress", {
        loaded: progress.loadedCount,
        total: progress.totalCount,
      });
    }
    return t("mrLoadFilesProgressPartial", { loaded: progress.loadedCount });
  }
  switch (progress.stage) {
    case "auth":
      return t("mrLoadingStageAuth");
    case "metadata":
      return t("mrLoadingStageMetadata");
    case "local_repo":
      return t("mrLoadingStageLocalRepo");
    case "fetching_refs":
      return t("mrLoadingStageFetchingRefs");
    case "computing_diff":
      return t("mrLoadingStageComputingDiff");
    case "fetching_remote_diffs":
      return t("mrLoadingStageFetchingRemoteDiffs");
    case "hydrating":
      return t("mrLoadingStageHydrating");
    case "verifying_comments":
      return t("mrLoadingStageVerifyingComments");
    default:
      return progress.message || t("mrLoadingStageMetadata");
  }
}

function copyTextFallback(text: string): boolean {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function isFileReviewCovered(
  state: FileReviewRuntimeState | undefined,
  enabledIds: readonly string[],
  isLoadBalance: boolean,
  synthesizerEnabled: boolean,
): boolean {
  if (!state) return false;
  const hasEngineSuccess = (id: string) =>
    state.engineStates.some(
      (es) => es.engineId === id && es.result && !es.result.error,
    );
  if (isLoadBalance) {
    return enabledIds.some((id) => hasEngineSuccess(id));
  }
  return (
    enabledIds.every((id) => hasEngineSuccess(id)) &&
    (!synthesizerEnabled || Boolean(state.synthesis))
  );
}

function countNonNoneItems(items: readonly ReviewHunkItem[] | undefined): number {
  if (!items) return 0;
  let n = 0;
  for (const it of items) {
    if (it.risk !== "none") n += 1;
  }
  return n;
}

function basenameOfPath(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

export function MrWorkspace({
  token,
  initialMrUrl,
  mainSidebarCollapsed,
  t,
  onToggleMainSidebar,
  onHydrateMainSidebarCollapsed,
  onConfigInitialized,
  onOpenPlugins,
  onOpenProviders,
  openSettingsSignal,
}: MrWorkspaceProps) {
  const initialViewPrefs = useMemo(() => readMrViewPrefs(), []);
  const [subView, setSubView] = useState<MrSubView>("review");
  const [configData, setConfigData] = useState<MrConfigResponse | null>(null);
  const configDataRef = useRef<MrConfigResponse | null>(null);
  configDataRef.current = configData;

  const [urlInput, setUrlInput] = useState<string>(() => initialMrUrl?.trim() || "");
  const [loadingMr, setLoadingMr] = useState<boolean>(false);
  const [refreshingMr, setRefreshingMr] = useState<boolean>(false);
  const [loadingProgress, setLoadingProgress] = useState<MrLoadProgressState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadRequestSeqRef = useRef<number>(0);
  const activeLoadTargetUrlRef = useRef<string | null>(null);

  const [snapshot, setSnapshot] = useState<MrSnapshot | null>(null);
  const snapshotRef = useRef<MrSnapshot | null>(null);
  snapshotRef.current = snapshot;

  const [fingerprints, setFingerprints] = useState<Record<string, string>>({});
  const fingerprintsRef = useRef<Record<string, string>>({});
  fingerprintsRef.current = fingerprints;

  const [repoFound, setRepoFound] = useState<boolean>(false);
  const [refreshSummary, setRefreshSummary] = useState<MrRefreshStats | null>(null);
  const [readPaths, setReadPaths] = useState<Set<string>>(() => new Set());
  const readPathsRef = useRef<Set<string>>(readPaths);
  readPathsRef.current = readPaths;

  const [pointerFilesByPath, setPointerFilesByPath] = useState<Record<string, MrFileDiff>>({});
  const [lfsStates, setLfsStates] = useState<
    Record<string, { expanding: boolean; error: string | null }>
  >({});
  const lfsStatesRef = useRef(lfsStates);
  lfsStatesRef.current = lfsStates;

  const [reviewsByPath, setReviewsByPath] = useState<Record<string, FileReviewRuntimeState>>({});
  const reviewsByPathRef = useRef(reviewsByPath);
  reviewsByPathRef.current = reviewsByPath;

  const lastLoadedStateRef = useRef<MrLoadResponse["state"] | null>(null);

  // Sidebar / Viewer preferences (dual localStorage + server MrConfig.view_prefs)
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const selectedPathRef = useRef<string | null>(null);
  selectedPathRef.current = selectedPath;

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [unreadOnly, setUnreadOnly] = useState<boolean>(initialViewPrefs.unreadOnly);
  const [hidePureMove, setHidePureMove] = useState<boolean>(initialViewPrefs.hidePureMove);
  const [hideFunnelFiltered, setHideFunnelFiltered] = useState<boolean>(
    initialViewPrefs.hideFunnelFiltered,
  );
  const [sortByChurn, setSortByChurn] = useState<boolean>(initialViewPrefs.sortByChurn);
  const [viewMode, setViewMode] = useState<FileTreeViewMode>(initialViewPrefs.viewMode);
  const [diffMode, setDiffMode] = useState<DiffViewMode>(initialViewPrefs.diffMode);
  const [wrapLines, setWrapLines] = useState<boolean>(initialViewPrefs.wrapLines);
  const [diffFontSize, setDiffFontSize] = useState<number>(initialViewPrefs.diffFontSize);
  const [sidebarWidth, setSidebarWidth] = useState<number>(initialViewPrefs.sidebarWidth);
  const [showNoneFindings, setShowNoneFindings] = useState<boolean>(
    initialViewPrefs.showNoneFindings,
  );

  const viewPrefsRef = useRef<MrViewPrefsLocal>({
    ...initialViewPrefs,
    mainSidebarCollapsed,
  });
  const dirtyViewPrefsRef = useRef<Set<keyof MrViewPrefsLocal>>(new Set());
  const hasHydratedServerPrefsRef = useRef<boolean>(false);
  const viewPrefsSyncTimerRef = useRef<number | null>(null);
  const viewPrefsSaveSeqRef = useRef<number>(0);
  const [fileCommentSignal, setFileCommentSignal] = useState<number>(0);

  // Comments & synced Markdown doc state + Topbar Popovers
  const [markdownPath, setMarkdownPath] = useState<string>("");
  const [comments, setComments] = useState<MrReviewComment[]>([]);
  const [activePopover, setActivePopover] = useState<"mr" | "status" | "doc" | null>(null);
  const [focusedCommentId, setFocusedCommentId] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<"path" | "prompt" | null>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const topbarRef = useRef<HTMLElement | null>(null);

  // 3-Layer Funnel Triage state
  const [triageByPath, setTriageByPath] = useState<Map<string, FileTriageEntry>>(() => new Map());
  const triageByPathRef = useRef<Map<string, FileTriageEntry>>(triageByPath);
  triageByPathRef.current = triageByPath;
  const [funnelProgress, setFunnelProgress] = useState<MrFunnelProgress | null>(null);
  const [funnelStageFilter, setFunnelStageFilter] = useState<FunnelStageFilter>("all");
  const [activeFunnelStageTab, setActiveFunnelStageTab] = useState<FunnelStageFilter | null>("deep");

  // Local repo alignment & pull --rebase state
  const [localSyncBusy, setLocalSyncBusy] = useState<boolean>(false);
  const [localSyncError, setLocalSyncError] = useState<string | null>(null);
  const [dismissedSyncKey, setDismissedSyncKey] = useState<string | null>(null);

  // Holistic Whole-MR Streaming CR Session state
  const [mrReviewSession, setMrReviewSession] = useState<MrReviewSessionState | null>(null);
  const [summaryDismissed, setSummaryDismissed] = useState<boolean>(false);
  const activeReviewAbortRef = useRef<AbortController | null>(null);
  const activeReviewSeqRef = useRef<number>(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (openSettingsSignal && openSettingsSignal > 0) {
      setSubView("settings");
      setActivePopover(null);
    }
  }, [openSettingsSignal]);

  useEffect(() => {
    if (!activePopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      const topbarEl = topbarRef.current;
      if (topbarEl && e.target instanceof Node && !topbarEl.contains(e.target)) {
        setActivePopover(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setActivePopover(null);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [activePopover]);

  // Auth modal / native retry state
  const [authDialog, setAuthDialog] = useState<PendingAuthRetry | null>(null);
  const [patInput, setPatInput] = useState<string>("");
  const [patSubmitting, setPatSubmitting] = useState<boolean>(false);
  const [patError, setPatError] = useState<string | null>(null);

  const hasAutoLoadedInitialUrlRef = useRef<boolean>(false);
  const onHydrateMainSidebarCollapsedRef = useRef(onHydrateMainSidebarCollapsed);
  onHydrateMainSidebarCollapsedRef.current = onHydrateMainSidebarCollapsed;

  const scheduleServerViewPrefsSync = useCallback(() => {
    if (viewPrefsSyncTimerRef.current !== null) {
      window.clearTimeout(viewPrefsSyncTimerRef.current);
    }
    viewPrefsSyncTimerRef.current = window.setTimeout(() => {
      viewPrefsSyncTimerRef.current = null;
      const payload = localPrefsToServerConfig(viewPrefsRef.current);
      const seq = ++viewPrefsSaveSeqRef.current;
      void saveMrConfig(token, { mr: payload })
        .then((updated) => {
          if (viewPrefsSaveSeqRef.current !== seq) return;
          setConfigData((prev) =>
            prev
              ? {
                  ...updated,
                  config: {
                    ...updated.config,
                    // Keep any newer in-memory local prefs if user kept toggling
                    diff_font_size: viewPrefsRef.current.diffFontSize,
                    view_prefs: localPrefsToServerConfig(viewPrefsRef.current).view_prefs,
                  },
                }
              : updated,
          );
        })
        .catch(() => {
          // keep localStorage state; user can adjust again or save in settings
        });
    }, 300);
  }, [token]);

  const applyLocalPrefsToState = useCallback((patch: Partial<MrViewPrefsLocal>) => {
    if (patch.diffMode !== undefined) setDiffMode(patch.diffMode);
    if (patch.wrapLines !== undefined) setWrapLines(patch.wrapLines);
    if (patch.diffFontSize !== undefined) setDiffFontSize(patch.diffFontSize);
    if (patch.viewMode !== undefined) setViewMode(patch.viewMode);
    if (patch.unreadOnly !== undefined) setUnreadOnly(patch.unreadOnly);
    if (patch.hidePureMove !== undefined) setHidePureMove(patch.hidePureMove);
    if (patch.hideFunnelFiltered !== undefined) setHideFunnelFiltered(patch.hideFunnelFiltered);
    if (patch.sortByChurn !== undefined) setSortByChurn(patch.sortByChurn);
    if (patch.sidebarWidth !== undefined) setSidebarWidth(patch.sidebarWidth);
    if (patch.showNoneFindings !== undefined) setShowNoneFindings(patch.showNoneFindings);
  }, []);

  const updateViewPref = useCallback(
    (patch: Partial<MrViewPrefsLocal>) => {
      const next = writeMrViewPrefs({ ...viewPrefsRef.current, ...patch });
      viewPrefsRef.current = {
        ...next,
        mainSidebarCollapsed: patch.mainSidebarCollapsed ?? viewPrefsRef.current.mainSidebarCollapsed,
      };
      for (const key of Object.keys(patch) as Array<keyof MrViewPrefsLocal>) {
        dirtyViewPrefsRef.current.add(key);
      }
      applyLocalPrefsToState(patch);

      const serverPatch = localPrefsToServerConfig(viewPrefsRef.current);
      setConfigData((prev) =>
        prev
          ? {
              ...prev,
              config: {
                ...prev.config,
                diff_font_size: serverPatch.diff_font_size,
                view_prefs: serverPatch.view_prefs,
              },
            }
          : prev,
      );
      scheduleServerViewPrefsSync();
    },
    [applyLocalPrefsToState, scheduleServerViewPrefsSync],
  );

  // Sync mainSidebarCollapsed changes from App.tsx into viewPrefsRef & server MrConfig
  useEffect(() => {
    if (viewPrefsRef.current.mainSidebarCollapsed === mainSidebarCollapsed) return;
    dirtyViewPrefsRef.current.add("mainSidebarCollapsed");
    viewPrefsRef.current = {
      ...viewPrefsRef.current,
      mainSidebarCollapsed,
    };
    writeMrViewPrefs({ mainSidebarCollapsed });
    const serverPatch = localPrefsToServerConfig(viewPrefsRef.current);
    setConfigData((prev) =>
      prev
        ? {
            ...prev,
            config: {
              ...prev.config,
              view_prefs: serverPatch.view_prefs,
            },
          }
        : prev,
    );
    scheduleServerViewPrefsSync();
  }, [mainSidebarCollapsed, scheduleServerViewPrefsSync]);

  const refreshConfig = useCallback(async (): Promise<MrConfigResponse | null> => {
    try {
      const res = await fetchMrConfig(token);
      setConfigData(res);
      configDataRef.current = res;

      if (!hasHydratedServerPrefsRef.current) {
        hasHydratedServerPrefsRef.current = true;
        const serverPatch = serverConfigToLocalPrefs(res.config);
        const filteredPatch: Partial<MrViewPrefsLocal> = {};
        for (const [k, v] of Object.entries(serverPatch) as Array<
          [keyof MrViewPrefsLocal, MrViewPrefsLocal[keyof MrViewPrefsLocal]]
        >) {
          if (v !== undefined && !dirtyViewPrefsRef.current.has(k)) {
            (filteredPatch as Record<string, unknown>)[k] = v;
          }
        }
        if (Object.keys(filteredPatch).length > 0) {
          const merged = writeMrViewPrefs(filteredPatch);
          viewPrefsRef.current = {
            ...merged,
            mainSidebarCollapsed:
              filteredPatch.mainSidebarCollapsed !== undefined
                ? filteredPatch.mainSidebarCollapsed
                : viewPrefsRef.current.mainSidebarCollapsed,
          };
          applyLocalPrefsToState(filteredPatch);
          if (filteredPatch.mainSidebarCollapsed !== undefined) {
            onHydrateMainSidebarCollapsedRef.current?.(filteredPatch.mainSidebarCollapsed);
          }
        }
      }
      return res;
    } catch {
      return null;
    }
  }, [token, applyLocalPrefsToState]);

  const stopActiveReviewStream = useCallback(() => {
    activeReviewSeqRef.current += 1;
    if (activeReviewAbortRef.current) {
      activeReviewAbortRef.current.abort();
      activeReviewAbortRef.current = null;
    }
    setReviewsByPath((prev) => {
      let changed = false;
      const next: Record<string, FileReviewRuntimeState> = {};
      for (const [p, st] of Object.entries(prev)) {
        if (st.reviewing || st.synthesizing) {
          changed = true;
          next[p] = { ...st, reviewing: false, synthesizing: null };
        } else {
          next[p] = st;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
        loadAbortRef.current = null;
      }
      stopActiveReviewStream();
      if (viewPrefsSyncTimerRef.current !== null) {
        window.clearTimeout(viewPrefsSyncTimerRef.current);
      }
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, [stopActiveReviewStream]);

  const handleAuthRequired = useCallback(
    async (
      authPayload: MrAuthRequiredErrorPayload,
      retryFn: () => Promise<void>,
      allowNativePrompt = true,
    ) => {
      if (allowNativePrompt && isNativeAuthBridgeAvailable()) {
        try {
          const result = await openNativeHostLogin({
            url: authPayload.loginUrl,
            host: authPayload.host,
            platform: authPayload.platform,
          });
          if (!result.cancelled && !result.error) {
            const cookies = result.cookies ?? [];
            if (cookies.length > 0) {
              await saveMrAuthCookies(token, {
                host: result.host || authPayload.host,
                platform: authPayload.platform,
                cookies,
              });
              await refreshConfig();
              await retryFn();
              return;
            }
            setLoadError(
              t("mrAuthFailedNotice", {
                host: authPayload.host,
                err: "No cookies captured",
              }),
            );
          } else {
            setLoadError(
              result.error
                ? t("mrAuthFailedNotice", { host: authPayload.host, err: result.error })
                : t("mrAuthCancelledNotice", { host: authPayload.host }),
            );
          }
          setPatInput("");
          setPatError(null);
          setAuthDialog({ auth: authPayload, retry: retryFn });
          return;
        } catch (err) {
          setLoadError(
            t("mrAuthFailedNotice", {
              host: authPayload.host,
              err: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
      setPatInput("");
      setPatError(null);
      setAuthDialog({ auth: authPayload, retry: retryFn });
    },
    [token, refreshConfig, t],
  );

  const runReviewStream = useCallback(
    (opts: {
      scope: "mr" | "file";
      targetPaths: string[];
      singleFile?: MrFileDiff;
      priorityPath?: string;
      force?: boolean;
      forceSynthesis?: boolean;
    }) => {
      const snap = snapshotRef.current;
      const cfg = configDataRef.current;
      if (!snap || !cfg) return;
      const enabledEngines = cfg.engines.filter((e) => e.enabled);
      if (enabledEngines.length === 0) return;

      stopActiveReviewStream();
      const seq = ++activeReviewSeqRef.current;
      const controller = new AbortController();
      activeReviewAbortRef.current = controller;
      setSummaryDismissed(false);
      if (opts.scope === "mr") {
        setFunnelProgress(null);
      }

      const fallbackPath = opts.scope === "file" ? opts.singleFile?.path : undefined;
      const initialEngineMap: Record<string, MrSessionEngineProgress> = {};
      for (const eng of enabledEngines) {
        initialEngineMap[eng.id] = {
          engineId: eng.id,
          engineName: eng.name,
          model: eng.model,
          status: "pending",
          findingsCount: 0,
          totalFiles: opts.targetPaths.length,
        };
      }

      setMrReviewSession({
        scope: opts.scope,
        running: true,
        paused: false,
        engines: initialEngineMap,
        synthesizing: null,
        synthesisError: null,
        summary: undefined,
        reviewedFiles: 0,
        totalFiles: opts.targetPaths.length,
        streamError: null,
      });

      const isLoadBalance = cfg.config.mode === "load_balance";
      const targetSet = new Set(opts.targetPaths);
      const skippedByTriage = new Set<string>();
      if (opts.scope === "mr") {
        for (const f of snap.files) {
          if (
            isTrivialMoveFile(f) ||
            parseUnifiedDiffHunks(f.patch).length === 0 ||
            triageByPathRef.current.get(f.path)?.skipDeepCr
          ) {
            skippedByTriage.add(f.path);
          }
        }
      }

      setReviewsByPath((prev) => {
        const next = { ...prev };
        for (const p of targetSet) {
          if (skippedByTriage.has(p)) continue;
          const existing = prev[p];
          const covered =
            !opts.force &&
            !opts.forceSynthesis &&
            isFileReviewCovered(
              existing,
              enabledEngines.map((e) => e.id),
              isLoadBalance,
              cfg.config.synthesizer_enabled,
            );
          if (covered && existing) continue;
          const engineStates = enabledEngines.map((eng) => {
            const prevEng = existing?.engineStates.find((e) => e.engineId === eng.id);
            if (opts.forceSynthesis && prevEng?.result && !prevEng.result.error) {
              return prevEng;
            }
            if (!opts.force && prevEng?.result && !prevEng.result.error) {
              return prevEng;
            }
            return {
              engineId: eng.id,
              engineName: eng.name,
              model: eng.model,
              status: "pending" as const,
              result: opts.force ? undefined : prevEng?.result,
            };
          });
          next[p] = {
            reviewing: true,
            engineStates,
            synthesis:
              opts.force || opts.forceSynthesis ? null : (existing?.synthesis ?? null),
            synthesizing: null,
            synthesisError: null,
            streamError: null,
          };
        }
        return next;
      });

      const engineNameById = new Map(enabledEngines.map((e) => [e.id, e.name]));
      const engineKindById = new Map(enabledEngines.map((e) => [e.id, e.kind]));
      const seenFindingKeysByEngine = new Map<string, Set<string>>();

      const mergeEngineItemsForPath = (
        filePath: string,
        engineId: string,
        engineName: string | undefined,
        model: string | undefined,
        incomingItems: readonly ReviewHunkItem[],
        status: "running" | "done" | "cached",
        batchDone?: number,
        batchTotal?: number,
      ) => {
        const seen = seenFindingKeysByEngine.get(engineId) ?? new Set<string>();
        let addedNonNone = 0;
        for (const it of incomingItems) {
          const composite = `${filePath}::${getReviewFindingKey(it)}`;
          if (!seen.has(composite)) {
            seen.add(composite);
            if (it.risk !== "none") addedNonNone += 1;
          }
        }
        seenFindingKeysByEngine.set(engineId, seen);

        setReviewsByPath((prev) => {
          const curr: FileReviewRuntimeState = prev[filePath] ?? {
            reviewing: true,
            engineStates: [],
            synthesis: null,
            synthesizing: null,
            synthesisError: null,
            streamError: null,
          };
          const resolvedName = engineName || engineNameById.get(engineId) || engineId;
          const idx = curr.engineStates.findIndex((e) => e.engineId === engineId);
          const prevEntry = idx >= 0 ? curr.engineStates[idx] : undefined;
          const mergedItems = upsertReviewItems(prevEntry?.result?.items ?? [], incomingItems);
          const nextResult: EngineReviewResult = {
            engineId,
            engineName: resolvedName,
            engineKind: prevEntry?.result?.engineKind ?? engineKindById.get(engineId) ?? "builtin-cli",
            model: model ?? prevEntry?.model ?? "",
            items: mergedItems,
            updatedAt: Date.now(),
          };
          const updatedEntry = {
            engineId,
            engineName: resolvedName,
            model: model || prevEntry?.model,
            status,
            batchDone: batchDone ?? prevEntry?.batchDone,
            batchTotal: batchTotal ?? prevEntry?.batchTotal,
            result: nextResult,
            error: undefined,
          };
          const nextEngineStates =
            idx >= 0
              ? curr.engineStates.map((e, i) => (i === idx ? updatedEntry : e))
              : [...curr.engineStates, updatedEntry];
          return {
            ...prev,
            [filePath]: {
              ...curr,
              engineStates: nextEngineStates,
            },
          };
        });

        if (addedNonNone > 0) {
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const prevEng = prev.engines[engineId] ?? {
              engineId,
              engineName: engineName || engineNameById.get(engineId) || engineId,
              model,
              status: "running" as const,
              findingsCount: 0,
            };
            return {
              ...prev,
              engines: {
                ...prev.engines,
                [engineId]: {
                  ...prevEng,
                  status: prevEng.status === "pending" ? "running" : prevEng.status,
                  findingsCount: prevEng.findingsCount + addedNonNone,
                },
              },
            };
          });
        }
      };

      const applyFinalEngineResultForPath = (
        filePath: string,
        engineId: string,
        result: EngineReviewResult,
        status: "cached" | "done" | "error",
      ) => {
        const seen = seenFindingKeysByEngine.get(engineId) ?? new Set<string>();
        let addedNonNone = 0;
        for (const it of result.items) {
          const composite = `${filePath}::${getReviewFindingKey(it)}`;
          if (!seen.has(composite)) {
            seen.add(composite);
            if (it.risk !== "none") addedNonNone += 1;
          }
        }
        seenFindingKeysByEngine.set(engineId, seen);

        setReviewsByPath((prev) => {
          const curr: FileReviewRuntimeState = prev[filePath] ?? {
            reviewing: false,
            engineStates: [],
            synthesis: null,
            synthesizing: null,
            synthesisError: null,
            streamError: null,
          };
          const resolvedName = result.engineName || engineNameById.get(engineId) || engineId;
          const idx = curr.engineStates.findIndex((e) => e.engineId === engineId);
          const updatedEntry = {
            engineId,
            engineName: resolvedName,
            model: result.model || curr.engineStates[idx]?.model,
            status: result.error ? ("error" as const) : status,
            result,
            error: result.error,
          };
          const nextEngineStates =
            idx >= 0
              ? curr.engineStates.map((e, i) => (i === idx ? updatedEntry : e))
              : [...curr.engineStates, updatedEntry];

          const allEnginesFinished = nextEngineStates.every(
            (e) => e.status !== "pending" && e.status !== "running",
          );
          const anyEngineSucceeded = nextEngineStates.some(
            (e) => e.result && !e.result.error,
          );
          const keepReviewing =
            curr.reviewing &&
            (!allEnginesFinished ||
              (anyEngineSucceeded &&
                cfg.config.synthesizer_enabled &&
                !curr.synthesis &&
                !curr.synthesisError));

          return {
            ...prev,
            [filePath]: {
              ...curr,
              reviewing: keepReviewing,
              engineStates: nextEngineStates,
            },
          };
        });

        if (addedNonNone > 0) {
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const prevEng = prev.engines[engineId];
            if (!prevEng) return prev;
            return {
              ...prev,
              engines: {
                ...prev.engines,
                [engineId]: {
                  ...prevEng,
                  findingsCount: prevEng.findingsCount + addedNonNone,
                },
              },
            };
          });
        }
      };

      const applyStreamEvent = (ev: ReviewStreamEvent) => {
        if (activeReviewSeqRef.current !== seq || controller.signal.aborted) return;

        if (ev.type === "funnel_stage") {
          setFunnelProgress((prev) => {
            const preservePrev = Boolean(prev && ev.stage !== "l0");
            const inferredL1Status: MrFunnelL1Status | undefined =
              ev.l1Status ??
              (preservePrev ? prev?.l1Status : undefined) ??
              (ev.stage === "l1_start" || ev.stage === "l1_progress"
                ? "running"
                : ev.stage === "l1_done"
                  ? "completed"
                  : undefined);
            return {
              stage: ev.stage,
              totalFiles: ev.totalFiles,
              l0Filtered: ev.l0Filtered,
              l1Filtered: ev.l1Filtered,
              deepCrFiles: ev.deepCrFiles,
              message: ev.message ?? (preservePrev ? prev?.message : undefined),
              providerId: ev.providerId ?? (preservePrev ? prev?.providerId : undefined),
              model: ev.model ?? (preservePrev ? prev?.model : undefined),
              l1Status: inferredL1Status,
              l1ProviderName:
                ev.l1ProviderName ?? (preservePrev ? prev?.l1ProviderName : undefined),
              l1Model:
                ev.l1Model ?? ev.model ?? (preservePrev ? prev?.l1Model : undefined),
              l1InputCount:
                ev.l1InputCount ?? (preservePrev ? prev?.l1InputCount : undefined),
              l1CachedCount:
                ev.l1CachedCount ?? (preservePrev ? prev?.l1CachedCount : undefined),
              l1AnalyzedCount:
                ev.l1AnalyzedCount ?? (preservePrev ? prev?.l1AnalyzedCount : undefined),
              l1Reason: ev.l1Reason ?? (preservePrev ? prev?.l1Reason : undefined),
            };
          });
          const incomingTriages = [
            ...(Array.isArray(ev.triages) ? ev.triages : []),
            ...(Array.isArray(ev.entries) ? ev.entries : []),
          ];
          if (incomingTriages.length > 0) {
            const newlySkipped: string[] = [];
            setTriageByPath((prev) => {
              const next = new Map(prev);
              for (const entry of incomingTriages) {
                next.set(entry.path, entry);
                if (entry.skipDeepCr) newlySkipped.push(entry.path);
              }
              triageByPathRef.current = next;
              return next;
            });
            if (newlySkipped.length > 0) {
              setReviewsByPath((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const p of newlySkipped) {
                  const curr = next[p];
                  if (curr && (curr.reviewing || curr.synthesizing)) {
                    changed = true;
                    next[p] = { ...curr, reviewing: false, synthesizing: null };
                  }
                }
                return changed ? next : prev;
              });
            }
          }
          if (ev.stage === "l1_done" || ev.stage === "l2_start") {
            setMrReviewSession((prev) =>
              prev ? { ...prev, totalFiles: ev.deepCrFiles } : prev,
            );
          }
          return;
        }

        if (ev.type === "engine_start") {
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const existing = prev.engines[ev.engineId];
            return {
              ...prev,
              totalFiles: ev.totalFiles ?? ev.fileCount ?? prev.totalFiles,
              engines: {
                ...prev.engines,
                [ev.engineId]: {
                  engineId: ev.engineId,
                  engineName: ev.engineName || existing?.engineName || ev.engineId,
                  model: ev.model || existing?.model,
                  status: "running",
                  findingsCount: existing?.findingsCount ?? 0,
                  totalFiles: ev.totalFiles ?? ev.fileCount ?? existing?.totalFiles,
                  doneFiles: existing?.doneFiles ?? 0,
                },
              },
            };
          });
          return;
        }

        if (ev.type === "engine_progress") {
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const existing = prev.engines[ev.engineId] ?? {
              engineId: ev.engineId,
              engineName: ev.engineName || engineNameById.get(ev.engineId) || ev.engineId,
              model: ev.model,
              status: "running" as const,
              findingsCount: 0,
            };
            return {
              ...prev,
              engines: {
                ...prev.engines,
                [ev.engineId]: {
                  ...existing,
                  engineName: ev.engineName || existing.engineName,
                  model: ev.model || existing.model,
                  status: "running",
                  currentPath: ev.path ?? ev.currentPath ?? existing.currentPath,
                  doneFiles: ev.done ?? existing.doneFiles,
                  totalFiles: ev.total ?? existing.totalFiles,
                  findingsCount: ev.findingsCount ?? existing.findingsCount,
                  message: ev.message ?? existing.message,
                },
              },
            };
          });
          return;
        }

        if (ev.type === "engine_finding") {
          const targetPath = ev.path || ev.item.path || fallbackPath;
          if (!targetPath) return;
          mergeEngineItemsForPath(
            targetPath,
            ev.engineId,
            ev.engineName,
            ev.model,
            [ev.item],
            "running",
          );
          return;
        }

        if (ev.type === "engine_batch") {
          const grouped = new Map<string, ReviewHunkItem[]>();
          for (const item of ev.items) {
            const p = item.path || ev.path || fallbackPath;
            if (!p) continue;
            const list = grouped.get(p) ?? [];
            list.push(item);
            grouped.set(p, list);
          }
          for (const [p, items] of grouped) {
            mergeEngineItemsForPath(
              p,
              ev.engineId,
              ev.engineName,
              ev.model,
              items,
              "running",
              ev.done,
              ev.total,
            );
          }
          return;
        }

        if (ev.type === "engine_cached") {
          const targetPath = ev.path || fallbackPath;
          if (!targetPath) return;
          applyFinalEngineResultForPath(
            targetPath,
            ev.engineId,
            ev.result,
            ev.result.error ? "error" : "cached",
          );
          return;
        }

        if (ev.type === "engine_file_done") {
          const targetPath = ev.path || fallbackPath;
          if (!targetPath) return;
          applyFinalEngineResultForPath(
            targetPath,
            ev.engineId,
            ev.result,
            ev.result.error ? "error" : "done",
          );
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const existing = prev.engines[ev.engineId];
            if (!existing) return prev;
            return {
              ...prev,
              engines: {
                ...prev.engines,
                [ev.engineId]: {
                  ...existing,
                  currentPath: targetPath,
                },
              },
            };
          });
          return;
        }

        if (ev.type === "engine_done") {
          const targetPath = ev.path || fallbackPath;
          if (targetPath && ev.result) {
            applyFinalEngineResultForPath(
              targetPath,
              ev.engineId,
              ev.result,
              ev.result.error ? "error" : "done",
            );
          }
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const existing = prev.engines[ev.engineId];
            if (!existing) return prev;
            return {
              ...prev,
              engines: {
                ...prev.engines,
                [ev.engineId]: {
                  ...existing,
                  status: "done",
                  findingsCount: ev.findingsCount ?? existing.findingsCount,
                },
              },
            };
          });
          return;
        }

        if (ev.type === "engine_error") {
          const targetPath = ev.path || fallbackPath;
          if (targetPath) {
            setReviewsByPath((prev) => {
              const curr = prev[targetPath];
              if (!curr) return prev;
              const engineStates = curr.engineStates.map((e) =>
                e.engineId === ev.engineId
                  ? {
                      ...e,
                      engineName: ev.engineName || e.engineName,
                      status: "error" as const,
                      error: ev.error,
                    }
                  : e,
              );
              return { ...prev, [targetPath]: { ...curr, engineStates } };
            });
          }
          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const existing = prev.engines[ev.engineId] ?? {
              engineId: ev.engineId,
              engineName: ev.engineName || ev.engineId,
              status: "error" as const,
              findingsCount: 0,
            };
            return {
              ...prev,
              engines: {
                ...prev.engines,
                [ev.engineId]: {
                  ...existing,
                  engineName: ev.engineName || existing.engineName,
                  status: "error",
                  error: ev.error,
                },
              },
            };
          });
          return;
        }

        if (ev.type === "synthesis_start") {
          setMrReviewSession((prev) =>
            prev
              ? {
                  ...prev,
                  synthesizing: {
                    engineId: ev.synthesizerEngineId,
                    engineName: ev.synthesizerName,
                    currentPath: ev.path,
                  },
                  synthesisError: null,
                }
              : prev,
          );
          const targetPath = ev.path || fallbackPath;
          if (targetPath) {
            setReviewsByPath((prev) => {
              const curr = prev[targetPath];
              if (!curr) return prev;
              return {
                ...prev,
                [targetPath]: {
                  ...curr,
                  synthesizing: {
                    engineId: ev.synthesizerEngineId,
                    engineName: ev.synthesizerName,
                  },
                  synthesisError: null,
                },
              };
            });
          }
          return;
        }

        if (ev.type === "synthesis_file_done" || ev.type === "synthesis_cached") {
          const targetPath = ev.path || fallbackPath;
          if (!targetPath) return;
          const synResult: SynthesizedReviewResult = ev.result;
          setReviewsByPath((prev) => {
            const curr: FileReviewRuntimeState = prev[targetPath] ?? {
              reviewing: false,
              engineStates: [],
              synthesis: null,
              synthesizing: null,
              synthesisError: null,
              streamError: null,
            };
            return {
              ...prev,
              [targetPath]: {
                ...curr,
                reviewing: false,
                synthesis: synResult,
                synthesizing: null,
                synthesisError: null,
              },
            };
          });
          return;
        }

        if (ev.type === "synthesis_done") {
          setMrReviewSession((prev) =>
            prev
              ? {
                  ...prev,
                  synthesizing: null,
                  synthesisError: null,
                  summary: ev.summary ?? prev.summary,
                }
              : prev,
          );
          const targetPath = ev.path || fallbackPath;
          if (targetPath && ev.result) {
            const synResult = ev.result;
            setReviewsByPath((prev) => {
              const curr = prev[targetPath];
              if (!curr) return prev;
              return {
                ...prev,
                [targetPath]: {
                  ...curr,
                  reviewing: false,
                  synthesis: synResult,
                  synthesizing: null,
                  synthesisError: null,
                },
              };
            });
          }
          return;
        }

        if (ev.type === "synthesis_error") {
          setMrReviewSession((prev) =>
            prev
              ? {
                  ...prev,
                  synthesizing: null,
                  synthesisError: ev.error,
                }
              : prev,
          );
          const targetPath = ev.path || fallbackPath;
          if (targetPath) {
            setReviewsByPath((prev) => {
              const curr = prev[targetPath];
              if (!curr) return prev;
              return {
                ...prev,
                [targetPath]: {
                  ...curr,
                  synthesizing: null,
                  synthesisError: ev.error,
                },
              };
            });
          }
          return;
        }

        if (ev.type === "done") {
          setReviewsByPath((prev) => {
            const next = { ...prev };
            if (ev.byPath) {
              for (const [p, entry] of Object.entries(ev.byPath)) {
                const curr: FileReviewRuntimeState = next[p] ?? {
                  reviewing: false,
                  engineStates: [],
                  synthesis: null,
                  synthesizing: null,
                  synthesisError: null,
                  streamError: null,
                };
                const byId = new Map((entry.engines ?? []).map((r) => [r.engineId, r]));
                const engineStates = curr.engineStates
                  .filter((e) => !isLoadBalance || byId.has(e.engineId) || e.status !== "pending")
                  .map((e) => {
                    const r = byId.get(e.engineId);
                    if (!r) return e;
                    return {
                      ...e,
                      engineName: r.engineName || e.engineName,
                      model: r.model || e.model,
                      status: r.error ? ("error" as const) : ("done" as const),
                      result: r,
                      error: r.error,
                    };
                  });
                for (const r of entry.engines ?? []) {
                  if (!engineStates.some((e) => e.engineId === r.engineId)) {
                    engineStates.push({
                      engineId: r.engineId,
                      engineName: r.engineName,
                      model: r.model,
                      status: r.error ? "error" : "done",
                      result: r,
                      error: r.error,
                    });
                  }
                }
                next[p] = {
                  ...curr,
                  reviewing: false,
                  synthesizing: null,
                  synthesis: entry.synthesis ?? curr.synthesis,
                  engineStates,
                };
              }
            } else if (fallbackPath && ev.engines) {
              const curr: FileReviewRuntimeState = next[fallbackPath] ?? {
                reviewing: false,
                engineStates: [],
                synthesis: null,
                synthesizing: null,
                synthesisError: null,
                streamError: null,
              };
              const byId = new Map(ev.engines.map((r) => [r.engineId, r]));
              const engineStates = curr.engineStates
                .filter((e) => !isLoadBalance || byId.has(e.engineId) || e.status !== "pending")
                .map((e) => {
                  const r = byId.get(e.engineId);
                  if (!r) return e;
                  return {
                    ...e,
                    engineName: r.engineName || e.engineName,
                    model: r.model || e.model,
                    status: r.error ? ("error" as const) : ("done" as const),
                    result: r,
                    error: r.error,
                  };
                });
              next[fallbackPath] = {
                ...curr,
                reviewing: false,
                synthesizing: null,
                synthesis: ev.synthesis ?? (curr.synthesisError ? null : curr.synthesis),
                engineStates,
              };
            }

            // Clear any remaining reviewing/synthesizing flags on targeted files
            for (const p of targetSet) {
              const st = next[p];
              if (st && (st.reviewing || st.synthesizing)) {
                next[p] = { ...st, reviewing: false, synthesizing: null };
              }
            }
            return next;
          });

          setMrReviewSession((prev) => {
            if (!prev) return prev;
            const engines: Record<string, MrSessionEngineProgress> = {};
            for (const [id, eng] of Object.entries(prev.engines)) {
              engines[id] =
                eng.status === "pending" || eng.status === "running"
                  ? { ...eng, status: "done" }
                  : eng;
            }
            return {
              ...prev,
              running: false,
              synthesizing: null,
              engines,
              summary: ev.summary ?? prev.summary,
              reviewedFiles: ev.reviewedFiles ?? prev.totalFiles,
              totalFiles: ev.totalFiles ?? prev.totalFiles,
            };
          });
          return;
        }

        if (ev.type === "error") {
          setMrReviewSession((prev) =>
            prev
              ? {
                  ...prev,
                  running: false,
                  synthesizing: null,
                  streamError: ev.error,
                }
              : prev,
          );
          setReviewsByPath((prev) => {
            const next = { ...prev };
            for (const p of targetSet) {
              const curr = next[p];
              if (curr) {
                next[p] = {
                  ...curr,
                  reviewing: false,
                  synthesizing: null,
                  streamError: ev.error,
                };
              }
            }
            return next;
          });
        }
      };

      const requestBody =
        opts.scope === "file" && opts.singleFile
          ? {
              url: snap.canonicalUrl,
              canonicalUrl: snap.canonicalUrl,
              baseSha: snap.base.sha,
              headSha: snap.head.sha,
              scope: "file" as const,
              path: opts.singleFile.path,
              isLfs: Boolean(opts.singleFile.isLfsPointer || opts.singleFile.lfs === "expanded"),
              force: opts.force,
              forceSynthesis: opts.forceSynthesis,
              file: opts.singleFile,
            }
          : {
              url: snap.canonicalUrl,
              canonicalUrl: snap.canonicalUrl,
              baseSha: snap.base.sha,
              headSha: snap.head.sha,
              scope: "mr" as const,
              priorityPath: opts.priorityPath ?? selectedPathRef.current ?? undefined,
              skipTrivialMoves: true,
              force: opts.force,
              ...(opts.targetPaths.length > 0 ? { paths: opts.targetPaths } : {}),
            };

      void streamMrReview(token, requestBody, {
        signal: controller.signal,
        onEvent: applyStreamEvent,
      })
        .catch((err) => {
          if (controller.signal.aborted || activeReviewSeqRef.current !== seq) return;
          const msg = err instanceof Error ? err.message : String(err);
          setMrReviewSession((prev) =>
            prev ? { ...prev, running: false, synthesizing: null, streamError: msg } : prev,
          );
          if (fallbackPath) {
            setReviewsByPath((prev) => {
              const curr = prev[fallbackPath];
              if (!curr) return prev;
              return {
                ...prev,
                [fallbackPath]: {
                  ...curr,
                  reviewing: false,
                  synthesizing: null,
                  streamError: msg,
                },
              };
            });
          }
        })
        .finally(() => {
          if (activeReviewAbortRef.current === controller) {
            activeReviewAbortRef.current = null;
          }
          if (activeReviewSeqRef.current !== seq) return;
          setMrReviewSession((prev) =>
            prev && prev.running ? { ...prev, running: false, synthesizing: null } : prev,
          );
          setReviewsByPath((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const p of targetSet) {
              const curr = next[p];
              if (curr && (curr.reviewing || curr.synthesizing)) {
                changed = true;
                next[p] = { ...curr, reviewing: false, synthesizing: null };
              }
            }
            return changed ? next : prev;
          });
        });
    },
    [token, stopActiveReviewStream],
  );

  const startHolisticMrReview = useCallback(
    (opts: { force?: boolean; priorityPath?: string } = {}) => {
      const snap = snapshotRef.current;
      const cfg = configDataRef.current;
      if (!snap || !cfg) return;
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0) return;

      const reviewablePaths = snap.files.map((f) => f.path);
      if (reviewablePaths.length === 0) return;

      runReviewStream({
        scope: "mr",
        targetPaths: reviewablePaths,
        priorityPath: opts.priorityPath ?? selectedPathRef.current ?? undefined,
        force: opts.force,
      });
    },
    [runReviewStream],
  );

  const hasUncachedReviewableFiles = useCallback(
    (
      snap: MrSnapshot,
      hydrated: Record<string, FileReviewRuntimeState>,
      cfg: MrConfigResponse,
      triages?: ReadonlyMap<string, FileTriageEntry>,
    ): boolean => {
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0) return false;
      const isLoadBalance = cfg.config.mode === "load_balance";
      for (const file of snap.files) {
        if (isTrivialMoveFile(file)) continue;
        if (parseUnifiedDiffHunks(file.patch).length === 0) continue;
        if (triages?.get(file.path)?.skipDeepCr) continue;
        if (
          !isFileReviewCovered(
            hydrated[file.path],
            enabledIds,
            isLoadBalance,
            cfg.config.synthesizer_enabled,
          )
        ) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const executeLoadMr = useCallback(
    async (rawUrl: string, refresh: boolean, allowNativePrompt = true) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;

      const isSameMr = isSameMrUrl(snapshotRef.current?.canonicalUrl, trimmed);
      const isDifferentMr = !refresh && !isSameMr;

      const seq = ++loadRequestSeqRef.current;
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
        loadAbortRef.current = null;
      }
      const controller = new AbortController();
      loadAbortRef.current = controller;
      activeLoadTargetUrlRef.current = trimmed;

      stopActiveReviewStream();
      setMrReviewSession(null);
      setSummaryDismissed(false);
      setAuthDialog(null);
      setLoadError(null);
      setInfoNotice(null);

      if (isDifferentMr) {
        lastLoadedStateRef.current = null;
        setSnapshot(null);
        snapshotRef.current = null;
        setFingerprints({});
        fingerprintsRef.current = {};
        setRepoFound(false);
        setRefreshSummary(null);
        const emptyRead = new Set<string>();
        setReadPaths(emptyRead);
        readPathsRef.current = emptyRead;
        setPointerFilesByPath({});
        setLfsStates({});
        setReviewsByPath({});
        reviewsByPathRef.current = {};
        setSelectedPath(null);
        selectedPathRef.current = null;
        setMarkdownPath("");
        setComments([]);
        setActivePopover(null);
        setFocusedCommentId(null);
        const emptyTriages = new Map<string, FileTriageEntry>();
        setTriageByPath(emptyTriages);
        triageByPathRef.current = emptyTriages;
        setFunnelProgress(null);
        setFunnelStageFilter("all");
        setLocalSyncBusy(false);
        setLocalSyncError(null);
        setDismissedSyncKey(null);
        setSearchQuery("");
        setRefreshingMr(false);
        setLoadingMr(true);
      } else {
        setLoadingMr(!refresh);
        setRefreshingMr(refresh);
      }

      setLoadingProgress({ stage: "auth", message: "" });

      let metaCanonicalUrl = "";
      const metaReadFingerprints = new Map<string, string>();

      try {
        const res = await streamLoadMr(token, trimmed, {
          refresh,
          signal: controller.signal,
          onEvent: (ev) => {
            if (loadRequestSeqRef.current !== seq || controller.signal.aborted) return;

            if (ev.type === "progress") {
              setLoadingProgress({
                stage: ev.stage,
                message: ev.message,
                loadedCount: ev.loadedCount,
                totalCount: ev.totalCount,
              });
              return;
            }

            if (ev.type === "meta") {
              metaCanonicalUrl = ev.meta.canonicalUrl;
              metaReadFingerprints.clear();
              for (const entry of ev.state.readFiles) {
                metaReadFingerprints.set(entry.path, entry.fingerprint);
              }
              if (isDifferentMr) {
                const initialSnap: MrSnapshot = {
                  url: ev.meta.url,
                  canonicalUrl: ev.meta.canonicalUrl,
                  platform: ev.meta.platform,
                  host: ev.meta.host,
                  projectPath: ev.meta.projectPath,
                  iid: ev.meta.iid,
                  title: ev.meta.title,
                  webUrl: ev.meta.webUrl,
                  base: ev.meta.base,
                  head: ev.meta.head,
                  files: [],
                  fetchedAt: Date.now(),
                  source: ev.meta.source,
                  ...(ev.meta.localRepoStatus ? { localRepoStatus: ev.meta.localRepoStatus } : {}),
                };
                setSnapshot(initialSnap);
                snapshotRef.current = initialSnap;
                setRepoFound(ev.meta.repoFound);
                setMarkdownPath(ev.markdownPath ?? "");
                setComments(ev.state.comments ?? []);
                setUrlInput(ev.meta.url || ev.meta.canonicalUrl);
                setSubView("review");
              }
              return;
            }

            if (ev.type === "files_chunk") {
              setLoadingProgress((prev) => ({
                stage: prev?.stage ?? "fetching_remote_diffs",
                message: prev?.message ?? "",
                loadedCount: ev.loadedCount,
                totalCount: ev.totalCount,
              }));

              if (!isDifferentMr) {
                return;
              }

              setSnapshot((prev) => {
                if (!prev || (metaCanonicalUrl && prev.canonicalUrl !== metaCanonicalUrl)) {
                  return prev;
                }
                const existing = new Set(prev.files.map((f) => f.path));
                const appended = ev.files.filter((f) => !existing.has(f.path));
                if (appended.length === 0) return prev;
                const nextSnap = { ...prev, files: [...prev.files, ...appended] };
                snapshotRef.current = nextSnap;
                return nextSnap;
              });

              setFingerprints((prev) => {
                const next = { ...prev, ...ev.fingerprints };
                fingerprintsRef.current = next;
                return next;
              });

              const chunkReadPaths: string[] = [];
              for (const f of ev.files) {
                const expectedFp = metaReadFingerprints.get(f.path);
                if (expectedFp && ev.fingerprints[f.path] === expectedFp) {
                  chunkReadPaths.push(f.path);
                }
              }
              if (chunkReadPaths.length > 0) {
                setReadPaths((prev) => {
                  const next = new Set(prev);
                  for (const p of chunkReadPaths) next.add(p);
                  readPathsRef.current = next;
                  return next;
                });
              }

              if (!selectedPathRef.current && ev.files.length > 0) {
                const chunkReadSet = new Set(chunkReadPaths);
                const firstChoice =
                  ev.files.find((f) => !chunkReadSet.has(f.path))?.path ?? ev.files[0].path;
                setSelectedPath(firstChoice);
                selectedPathRef.current = firstChoice;
              }
            }
          },
        });

        if (loadRequestSeqRef.current !== seq || controller.signal.aborted) return;
        const latestConfig = (await refreshConfig()) ?? configDataRef.current;
        if (loadRequestSeqRef.current !== seq || controller.signal.aborted) return;

        lastLoadedStateRef.current = res.state;
        setSnapshot(res.snapshot);
        snapshotRef.current = res.snapshot;
        setFingerprints(res.fingerprints);
        fingerprintsRef.current = res.fingerprints;
        setMarkdownPath(res.markdownPath ?? "");
        const nextComments = res.state.comments ?? [];
        setComments(nextComments);
        setActivePopover(null);
        setFocusedCommentId((prevFocused) =>
          prevFocused && nextComments.some((c) => c.id === prevFocused) ? prevFocused : null,
        );

        const nextTriages = new Map<string, FileTriageEntry>();
        for (const entry of res.state.fileTriages ?? []) {
          if (!entry.fingerprint || res.fingerprints[entry.path] === entry.fingerprint) {
            nextTriages.set(entry.path, entry);
          }
        }
        setTriageByPath(nextTriages);
        triageByPathRef.current = nextTriages;
        setFunnelProgress(null);

        setRepoFound(res.repoFound);
        if (res.snapshot.localRepoStatus?.state !== "behind_or_diverged") {
          setLocalSyncError(null);
        }
        setRefreshSummary(refresh ? res.refreshSummary : null);
        setPointerFilesByPath({});
        setLfsStates({});

        const nextRead = new Set<string>();
        for (const entry of res.state.readFiles) {
          if (res.fingerprints[entry.path] === entry.fingerprint) {
            nextRead.add(entry.path);
          }
        }
        setReadPaths(nextRead);
        readPathsRef.current = nextRead;

        const hydrated = hydrateReviewsFromLoadResponse(res, latestConfig);
        setReviewsByPath(hydrated);
        reviewsByPathRef.current = hydrated;

        setUrlInput(res.snapshot.url || res.snapshot.canonicalUrl);
        setSubView("review");

        const currentSelected = selectedPathRef.current;
        const nextSelected =
          currentSelected && res.snapshot.files.some((f) => f.path === currentSelected)
            ? currentSelected
            : (res.snapshot.files.find((f) => !nextRead.has(f.path))?.path ??
              res.snapshot.files[0]?.path ??
              null);
        setSelectedPath(nextSelected);
        selectedPathRef.current = nextSelected;

        if (
          latestConfig?.config.enabled &&
          latestConfig.config.auto_review &&
          hasUncachedReviewableFiles(res.snapshot, hydrated, latestConfig, nextTriages)
        ) {
          startHolisticMrReview({
            force: false,
            priorityPath: nextSelected ?? undefined,
          });
        }
      } catch (err) {
        if (
          loadRequestSeqRef.current !== seq ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        const authPayload = extractMrAuthRequiredPayload(err);
        if (authPayload) {
          await handleAuthRequired(
            authPayload,
            () => executeLoadMr(trimmed, refresh, false),
            allowNativePrompt,
          );
          return;
        }
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (loadRequestSeqRef.current === seq) {
          if (loadAbortRef.current === controller) {
            loadAbortRef.current = null;
          }
          activeLoadTargetUrlRef.current = null;
          setLoadingMr(false);
          setRefreshingMr(false);
          setLoadingProgress(null);
        }
      }
    },
    [
      token,
      stopActiveReviewStream,
      refreshConfig,
      hasUncachedReviewableFiles,
      startHolisticMrReview,
      handleAuthRequired,
    ],
  );

  // Initial config load + optional initialMrUrl auto-load
  useEffect(() => {
    let active = true;
    void refreshConfig().then(() => {
      if (!active) return;
      if (initialMrUrl?.trim() && !hasAutoLoadedInitialUrlRef.current) {
        hasAutoLoadedInitialUrlRef.current = true;
        void executeLoadMr(initialMrUrl.trim(), false);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshConfig, initialMrUrl, executeLoadMr]);

  const expandLfs = useCallback(
    async (filePath: string, allowNativePrompt = true) => {
      const snap = snapshotRef.current;
      if (!snap) return;
      const target = snap.files.find((f) => f.path === filePath);
      if (!target) return;

      setPointerFilesByPath((prev) => (prev[filePath] ? prev : { ...prev, [filePath]: target }));
      setLfsStates((prev) => ({ ...prev, [filePath]: { expanding: true, error: null } }));

      try {
        const res = await expandMrLfsFile(token, {
          canonicalUrl: snap.canonicalUrl,
          baseSha: snap.base.sha,
          headSha: snap.head.sha,
          path: filePath,
        });
        setSnapshot((prev) => {
          if (!prev || prev.canonicalUrl !== snap.canonicalUrl) return prev;
          return {
            ...prev,
            files: prev.files.map((f) => (f.path === filePath ? res.file : f)),
          };
        });
        setFingerprints((prev) => ({ ...prev, [filePath]: res.fingerprint }));
        setLfsStates((prev) => ({ ...prev, [filePath]: { expanding: false, error: null } }));

        // Check if cached reviews exist for the expanded LFS fingerprint
        const loadedState = lastLoadedStateRef.current;
        if (loadedState) {
          const engineNameMap = new Map<string, string>();
          for (const eng of configDataRef.current?.engines ?? []) {
            engineNameMap.set(eng.id, eng.name);
          }
          const matchedEngines = loadedState.engineReviews.filter(
            (r) => r.path === filePath && r.fingerprint === res.fingerprint && r.isLfs,
          );
          const matchedSyn = loadedState.syntheses.find(
            (s) => s.path === filePath && s.fingerprint === res.fingerprint && s.isLfs,
          );
          if (matchedEngines.length > 0 || matchedSyn) {
            setReviewsByPath((prev) => {
              const curr = prev[filePath];
              if (
                curr &&
                (curr.reviewing ||
                  curr.engineStates.some((e) => e.status === "done" || e.status === "running"))
              ) {
                return prev;
              }
              return {
                ...prev,
                [filePath]: {
                  reviewing: false,
                  engineStates: matchedEngines.map((r) => ({
                    engineId: r.engineId,
                    engineName: r.result.engineName || engineNameMap.get(r.engineId) || r.engineId,
                    model: r.result.model || r.model,
                    status: r.result.error ? "error" : "cached",
                    result: r.result,
                    error: r.result.error,
                  })),
                  synthesis: matchedSyn?.result ?? null,
                  synthesizing: null,
                  synthesisError: null,
                  streamError: null,
                },
              };
            });
          }
        }
      } catch (err) {
        const authPayload = extractMrAuthRequiredPayload(err);
        if (authPayload) {
          setLfsStates((prev) => ({
            ...prev,
            [filePath]: { expanding: false, error: authPayload.message },
          }));
          await handleAuthRequired(
            authPayload,
            () => expandLfs(filePath, false),
            allowNativePrompt,
          );
          return;
        }
        setLfsStates((prev) => ({
          ...prev,
          [filePath]: {
            expanding: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [token, handleAuthRequired],
  );

  // Auto-expand LFS on file select
  useEffect(() => {
    if (!snapshot || !selectedPath) return;
    const file = snapshot.files.find((f) => f.path === selectedPath);
    if (!file) return;
    if (file.isLfsPointer && file.lfs !== "expanded") {
      const state = lfsStatesRef.current[file.path];
      if (!state?.expanding && !state?.error) {
        void expandLfs(file.path);
      }
    }
  }, [snapshot, selectedPath, expandLfs]);

  const { orderedPaths } = useMemo(() => {
    if (!snapshot) {
      return { filtered: [], orderedPaths: [], changedFiles: [], movedFiles: [] };
    }
    return filterAndSortMrFiles({
      files: snapshot.files,
      readPaths,
      searchQuery,
      unreadOnly,
      hidePureMove,
      hideFunnelFiltered,
      funnelStageFilter,
      triageByPath,
      sortByChurn,
      viewMode,
    });
  }, [
    snapshot,
    readPaths,
    searchQuery,
    unreadOnly,
    hidePureMove,
    hideFunnelFiltered,
    funnelStageFilter,
    triageByPath,
    sortByChurn,
    viewMode,
  ]);

  const handleToggleRead = useCallback(
    async (filePath: string) => {
      const snap = snapshotRef.current;
      if (!snap) return;
      const fp = fingerprintsRef.current[filePath] ?? "";
      const currentlyRead = readPathsRef.current.has(filePath);
      const nextRead = !currentlyRead;

      // Optimistic update
      const nextReadSet = new Set(readPathsRef.current);
      if (nextRead) nextReadSet.add(filePath);
      else nextReadSet.delete(filePath);
      setReadPaths(nextReadSet);
      readPathsRef.current = nextReadSet;

      // Auto-advance to next unread file (wrapping around) whenever the active file is marked read.
      if (nextRead && selectedPathRef.current === filePath) {
        const idx = orderedPaths.indexOf(filePath);
        let nextUnread: string | null = null;
        if (idx >= 0) {
          for (let i = idx + 1; i < orderedPaths.length; i += 1) {
            if (!nextReadSet.has(orderedPaths[i])) {
              nextUnread = orderedPaths[i];
              break;
            }
          }
          if (!nextUnread) {
            for (let i = 0; i < idx; i += 1) {
              if (!nextReadSet.has(orderedPaths[i])) {
                nextUnread = orderedPaths[i];
                break;
              }
            }
          }
        } else {
          nextUnread = orderedPaths.find((p) => !nextReadSet.has(p)) ?? null;
        }
        if (!nextUnread) {
          nextUnread = snap.files.find((f) => !nextReadSet.has(f.path))?.path ?? null;
        }
        if (nextUnread) {
          setSelectedPath(nextUnread);
          selectedPathRef.current = nextUnread;
          setInfoNotice(null);
        }
      }

      try {
        const res = await markMrFileRead(token, {
          canonicalUrl: snap.canonicalUrl,
          path: filePath,
          fingerprint: fp,
          read: nextRead,
        });
        const synced = new Set<string>();
        for (const entry of res.readFiles) {
          if (fingerprintsRef.current[entry.path] === entry.fingerprint) {
            synced.add(entry.path);
          }
        }
        setReadPaths(synced);
      } catch (err) {
        // Revert optimistic update on failure
        setReadPaths((prev) => {
          const next = new Set(prev);
          if (currentlyRead) next.add(filePath);
          else next.delete(filePath);
          return next;
        });
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [token, orderedPaths],
  );

  const handleReviewFile = useCallback(
    (filePath: string, opts?: { force?: boolean; forceSynthesis?: boolean }) => {
      const snap = snapshotRef.current;
      if (!snap) return;
      const targetFile = snap.files.find((f) => f.path === filePath);
      if (!targetFile) return;
      runReviewStream({
        scope: "file",
        targetPaths: [filePath],
        singleFile: targetFile,
        force: opts?.force,
        forceSynthesis: opts?.forceSynthesis,
      });
    },
    [runReviewStream],
  );

  const riskByPath = useMemo(() => {
    const map = new Map<string, ReviewRisk>();
    for (const [filePath, state] of Object.entries(reviewsByPath)) {
      const results = state.engineStates
        .map((e) => e.result)
        .filter((r): r is EngineReviewResult => Boolean(r));
      const risk = getFileSummaryRisk(results, state.synthesis);
      if (risk) map.set(filePath, risk);
    }
    return map;
  }, [reviewsByPath]);

  const reviewingPaths = useMemo(() => {
    const set = new Set<string>();
    for (const [filePath, state] of Object.entries(reviewsByPath)) {
      if (state.reviewing) set.add(filePath);
    }
    return set;
  }, [reviewsByPath]);

  const totalFindingsCount = useMemo(() => {
    let total = 0;
    for (const state of Object.values(reviewsByPath)) {
      if (state.synthesis && state.synthesis.items.length > 0) {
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
  }, [reviewsByPath]);

  const handleNextRiskJump = () => {
    if (!orderedPaths.length) return;
    const isRisky = (p: string): boolean => {
      const r = riskByPath.get(p);
      return r !== undefined && RISK_WEIGHT[r] >= RISK_WEIGHT.unknown;
    };
    const startIdx = selectedPath ? orderedPaths.indexOf(selectedPath) : -1;
    for (let offset = 1; offset <= orderedPaths.length; offset += 1) {
      const candidate = orderedPaths[(startIdx + offset) % orderedPaths.length];
      if (isRisky(candidate)) {
        setSelectedPath(candidate);
        setInfoNotice(null);
        return;
      }
    }
    setInfoNotice(t("mrNoNextRisk"));
  };

  const handleTogglePause = () => {
    if (mrReviewSession?.running) {
      stopActiveReviewStream();
      setMrReviewSession((prev) =>
        prev ? { ...prev, running: false, paused: true, synthesizing: null } : prev,
      );
    } else {
      startHolisticMrReview({
        force: false,
        priorityPath: selectedPathRef.current ?? undefined,
      });
    }
  };

  const handlePatSubmit = async (e: Event) => {
    e.preventDefault();
    if (!authDialog || !patInput.trim()) return;
    setPatSubmitting(true);
    setPatError(null);
    const pending = authDialog;
    try {
      await saveMrAuthToken(token, {
        host: pending.auth.host,
        token: patInput.trim(),
      });
      await refreshConfig();
      setAuthDialog(null);
      setPatInput("");
      await pending.retry();
    } catch (err) {
      setPatError(err instanceof Error ? err.message : String(err));
    } finally {
      setPatSubmitting(false);
    }
  };

  const selectedFile = useMemo(
    () => snapshot?.files.find((f) => f.path === selectedPath) ?? null,
    [snapshot, selectedPath],
  );

  const commentCountsByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) {
      map.set(c.path, (map.get(c.path) ?? 0) + 1);
    }
    return map;
  }, [comments]);

  const selectedFileComments = useMemo(
    () => (selectedPath ? comments.filter((c) => c.path === selectedPath) : []),
    [comments, selectedPath],
  );

  const enginePresetsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const eng of configData?.engines ?? []) {
      const hint = eng.preset ?? eng.cliPreset ?? eng.cli ?? eng.id;
      map.set(eng.id, hint);
    }
    return map;
  }, [configData]);

  const activeShortcuts = useMemo(
    () => resolveShortcuts(configData?.config.shortcuts),
    [configData?.config.shortcuts],
  );

  const handleDiffFontSizeChange = useCallback(
    (nextSize: number) => {
      updateViewPref({ diffFontSize: clampDiffFontSize(nextSize) });
    },
    [updateViewPref],
  );

  // Configurable MR Review keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (subView !== "review" || authDialog !== null) return;
      if (e.defaultPrevented) return;

      const inEditable = isEditableEventTarget(e.target);
      if (inEditable) {
        if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          (e.target as HTMLElement).blur();
          return;
        }
        if (!e.metaKey && !e.ctrlKey && !e.altKey) {
          return;
        }
      }

      if (matchesShortcut(e, activeShortcuts.font_increase)) {
        e.preventDefault();
        handleDiffFontSizeChange(viewPrefsRef.current.diffFontSize + 1);
        return;
      }
      if (matchesShortcut(e, activeShortcuts.font_decrease)) {
        e.preventDefault();
        handleDiffFontSizeChange(viewPrefsRef.current.diffFontSize - 1);
        return;
      }
      if (matchesShortcut(e, activeShortcuts.font_reset)) {
        e.preventDefault();
        handleDiffFontSizeChange(DEFAULT_DIFF_FONT_SIZE);
        return;
      }

      if (matchesShortcut(e, activeShortcuts.search)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (matchesShortcut(e, activeShortcuts.next_file)) {
        if (orderedPaths.length > 0) {
          e.preventDefault();
          const idx = selectedPathRef.current ? orderedPaths.indexOf(selectedPathRef.current) : -1;
          const nextIdx = idx < 0 ? 0 : Math.min(orderedPaths.length - 1, idx + 1);
          setSelectedPath(orderedPaths[nextIdx]);
          setFocusedCommentId(null);
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.prev_file)) {
        if (orderedPaths.length > 0) {
          e.preventDefault();
          const idx = selectedPathRef.current ? orderedPaths.indexOf(selectedPathRef.current) : 0;
          const prevIdx = idx <= 0 ? 0 : idx - 1;
          setSelectedPath(orderedPaths[prevIdx]);
          setFocusedCommentId(null);
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.toggle_read)) {
        if (selectedPathRef.current) {
          e.preventDefault();
          void handleToggleRead(selectedPathRef.current);
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.file_comment)) {
        if (selectedPathRef.current) {
          e.preventDefault();
          setFileCommentSignal((n) => n + 1);
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.toggle_wrap)) {
        if (selectedPathRef.current) {
          e.preventDefault();
          updateViewPref({ wrapLines: !viewPrefsRef.current.wrapLines });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    subView,
    authDialog,
    activeShortcuts,
    orderedPaths,
    handleToggleRead,
    handleDiffFontSizeChange,
    updateViewPref,
  ]);

  const handleSaveComment = useCallback(
    async (input: Omit<SaveMrCommentRequest, "canonicalUrl">) => {
      const snap = snapshotRef.current;
      if (!snap) return;
      const res = await saveMrComment(token, {
        ...input,
        canonicalUrl: snap.canonicalUrl,
      });
      setComments(res.comments);
      if (res.markdownPath) {
        setMarkdownPath(res.markdownPath);
      }
      setFocusedCommentId(res.comment.id);
    },
    [token],
  );

  const handleDeleteComment = useCallback(
    async (commentId: string) => {
      const snap = snapshotRef.current;
      if (!snap) return;
      const res = await deleteMrComment(token, commentId, snap.canonicalUrl);
      setComments(res.comments);
      if (res.markdownPath) {
        setMarkdownPath(res.markdownPath);
      }
      setFocusedCommentId((prev) => (prev === commentId ? null : prev));
    },
    [token],
  );

  const setTransientCopyFeedback = useCallback((kind: "path" | "prompt") => {
    setCopyFeedback(kind);
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(null);
      copyFeedbackTimerRef.current = null;
    }, 2200);
  }, []);

  const handleCopyMarkdownPath = useCallback(() => {
    const snap = snapshotRef.current;
    if (!snap || !markdownPath) return;
    copyTextFallback(markdownPath);
    setTransientCopyFeedback("path");
    void exportMrCommentsMarkdown(token, snap.canonicalUrl)
      .then((res) => {
        if (res.markdownPath) setMarkdownPath(res.markdownPath);
      })
      .catch(() => {});
  }, [token, markdownPath, setTransientCopyFeedback]);

  const handleCopyAgentPrompt = useCallback(() => {
    const snap = snapshotRef.current;
    if (!snap || !markdownPath) return;
    const prompt = t("mrAgentFixPromptText", {
      path: markdownPath,
      count: comments.length,
    });
    copyTextFallback(prompt);
    setTransientCopyFeedback("prompt");
    void exportMrCommentsMarkdown(token, snap.canonicalUrl)
      .then((res) => {
        if (res.markdownPath) setMarkdownPath(res.markdownPath);
      })
      .catch(() => {});
  }, [token, markdownPath, comments.length, t, setTransientCopyFeedback]);

  const enabledEngines = useMemo(
    () => configData?.engines.filter((e) => e.enabled) ?? [],
    [configData],
  );

  const funnelInspection = useMemo(() => {
    const files = snapshot?.files ?? [];
    const l0Files: Array<{
      file: MrFileDiff;
      triage?: FileTriageEntry;
      bucket: string;
      reason: string;
    }> = [];
    const l1Files: Array<{
      file: MrFileDiff;
      triage?: FileTriageEntry;
      reason: string;
    }> = [];
    const l2Files: MrFileDiff[] = [];
    const l0BucketCounts = new Map<string, number>();

    for (const file of files) {
      const triage = triageByPath.get(file.path);
      const stage = classifyFileFunnelStage(file, triageByPath);
      if (stage === "l0") {
        const moveKind = classifyMoveFile(file);
        const bucket =
          moveKind === "pure_move"
            ? "pure_move"
            : moveKind === "mechanical_move" || triage?.category === "rename_or_move"
              ? "path_migration"
              : triage?.category === "doc_only"
                ? "doc_only"
                : triage?.category === "generated_or_noise"
                  ? "generated"
                  : parseUnifiedDiffHunks(file.patch).length === 0
                    ? "no_hunk"
                    : "rule";
        l0BucketCounts.set(bucket, (l0BucketCounts.get(bucket) ?? 0) + 1);
        l0Files.push({
          file,
          triage,
          bucket,
          reason: triage?.reason || triage?.summary || t(`mrFunnelL0Bucket_${bucket}`),
        });
      } else if (stage === "l1") {
        l1Files.push({
          file,
          triage,
          reason: triage?.reason || triage?.summary || "",
        });
      } else {
        l2Files.push(file);
      }
    }

    const l0Breakdown = Array.from(l0BucketCounts.entries()).map(([key, count]) => ({
      key,
      count,
    }));

    const prefilterFiles = [
      ...l0Files.map((item) => ({
        file: item.file,
        source: "rule" as const,
        categoryLabel: t(`mrFunnelL0Bucket_${item.bucket}`),
        reason: item.reason,
      })),
      ...l1Files.map((item) => ({
        file: item.file,
        source: "ai" as const,
        categoryLabel: item.triage?.category
          ? t(`mrFunnelCat_${item.triage.category}`)
          : undefined,
        reason: item.reason,
      })),
    ];

    return { l0Files, l1Files, l2Files, l0Breakdown, prefilterFiles };
  }, [snapshot, triageByPath, t]);

  const funnelStats = useMemo(() => {
    const total = snapshot?.files.length ?? funnelProgress?.totalFiles ?? 0;
    if (triageByPath.size > 0) {
      if (snapshot) {
        return {
          total,
          l0Filtered: funnelInspection.l0Files.length,
          l1Filtered: funnelInspection.l1Files.length,
          deepCrFiles: funnelInspection.l2Files.length,
        };
      }
      let l0 = 0;
      let l1 = 0;
      for (const entry of triageByPath.values()) {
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
    if (funnelProgress) {
      return {
        total: funnelProgress.totalFiles || total,
        l0Filtered: funnelProgress.l0Filtered,
        l1Filtered: funnelProgress.l1Filtered,
        deepCrFiles: funnelProgress.deepCrFiles,
      };
    }
    return {
      total,
      l0Filtered: funnelInspection.l0Files.length,
      l1Filtered: 0,
      deepCrFiles: funnelInspection.l2Files.length,
    };
  }, [snapshot, triageByPath, funnelProgress, funnelInspection]);

  const resolvedL1Diagnostics = useMemo(() => {
    const funnelCfg = configData?.config.funnel;
    const hasL1Triages = Array.from(triageByPath.values()).some((e) => e.layer === "l1");
    const firstL1Entry = hasL1Triages
      ? Array.from(triageByPath.values()).find((e) => e.layer === "l1")
      : undefined;
    const isMrPreFilterStartup = Boolean(
      mrReviewSession?.running &&
        mrReviewSession.scope === "mr" &&
        (!funnelProgress || funnelProgress.stage === "l0"),
    );
    const status: MrFunnelL1Status | "idle" = funnelProgress?.l1Status
      ? funnelProgress.l1Status
      : !funnelCfg?.l1_enabled
        ? "disabled"
        : funnelProgress?.stage === "l1_start" ||
            funnelProgress?.stage === "l1_progress" ||
            isMrPreFilterStartup
          ? "running"
          : hasL1Triages ||
              funnelInspection.l1Files.length > 0 ||
              funnelProgress?.stage === "l1_done" ||
              funnelProgress?.stage === "l2_start"
            ? "completed"
            : "idle";

    const providerId =
      funnelProgress?.providerId ||
      funnelCfg?.l1_provider_id ||
      firstL1Entry?.providerId ||
      "";
    const providerName =
      funnelProgress?.l1ProviderName ||
      configData?.engines.find(
        (e) => e.id === providerId || e.id === `provider:${providerId}`,
      )?.name ||
      providerId;
    const model =
      funnelProgress?.l1Model ||
      funnelProgress?.model ||
      funnelCfg?.l1_model ||
      firstL1Entry?.model ||
      "";
    const reason =
      funnelProgress?.l1Reason ||
      (status === "disabled"
        ? t("mrFunnelL1DisabledDefaultReason")
        : status === "skipped"
          ? t("mrFunnelL1SkippedDefaultReason")
          : status === "error"
            ? t("mrFunnelL1ErrorDefaultReason")
            : "");

    return {
      status,
      providerName,
      model,
      inputCount: funnelProgress?.l1InputCount,
      cachedCount: funnelProgress?.l1CachedCount,
      analyzedCount: funnelProgress?.l1AnalyzedCount,
      reason,
    };
  }, [
    funnelProgress,
    funnelInspection.l1Files.length,
    triageByPath,
    mrReviewSession,
    configData,
    t,
  ]);

  const applySidebarStageFilter = useCallback(
    (stage: FunnelStageFilter) => {
      setFunnelStageFilter(stage);
      if (stage === "prefilter" && (hideFunnelFiltered || hidePureMove)) {
        updateViewPref({ hideFunnelFiltered: false, hidePureMove: false });
      } else if (stage === "all" && hideFunnelFiltered) {
        updateViewPref({ hideFunnelFiltered: false });
      }
      setActivePopover(null);
      setSubView("review");
    },
    [hideFunnelFiltered, hidePureMove, updateViewPref],
  );

  const handleLocalPullRebase = useCallback(async () => {
    const snap = snapshotRef.current;
    if (!snap || localSyncBusy) return;
    setLocalSyncBusy(true);
    setLocalSyncError(null);
    try {
      const res = await syncMrLocalRepo(token, {
        canonicalUrl: snap.canonicalUrl,
        action: "pull_rebase",
      });
      if (res.localRepoStatus) {
        const nextStatus: MrLocalRepoStatus = res.localRepoStatus;
        setSnapshot((prev) => {
          if (!prev || prev.canonicalUrl !== snap.canonicalUrl) return prev;
          const updated = { ...prev, localRepoStatus: nextStatus };
          snapshotRef.current = updated;
          return updated;
        });
      }
      if (res.ok) {
        setInfoNotice(t("mrLocalSyncSuccess"));
        void executeLoadMr(snap.canonicalUrl, true);
        return;
      }
      const errText = res.dirty
        ? t("mrLocalSyncErrDirty")
        : res.conflicted
          ? t("mrLocalSyncErrConflict", { detail: res.error || res.output || "" })
          : res.error || res.output || t("mrLocalSyncErrGeneric");
      setLocalSyncError(errText);
    } catch (err) {
      setLocalSyncError(err instanceof Error ? err.message : t("mrLocalSyncErrGeneric"));
    } finally {
      setLocalSyncBusy(false);
    }
  }, [token, localSyncBusy, executeLoadMr, t]);

  const localSyncKey = snapshot
    ? `${snapshot.canonicalUrl}@${snapshot.localRepoStatus?.remoteHeadSha || snapshot.head.sha}`
    : null;
  const showLocalSyncBar = Boolean(
    snapshot?.localRepoStatus?.state === "behind_or_diverged" &&
      localSyncKey &&
      dismissedSyncKey !== localSyncKey,
  );

  const reviewableCount = funnelStats.deepCrFiles;

  const reviewedCount = useMemo(() => {
    if (!snapshot) return 0;
    let count = 0;
    for (const file of snapshot.files) {
      if (
        isTrivialMoveFile(file) ||
        parseUnifiedDiffHunks(file.patch).length === 0 ||
        triageByPath.get(file.path)?.skipDeepCr
      ) {
        continue;
      }
      const state = reviewsByPath[file.path];
      if (
        state &&
        !state.reviewing &&
        state.engineStates.some((e) => e.result && !e.result.error)
      ) {
        count += 1;
      }
    }
    return count;
  }, [snapshot, reviewsByPath, triageByPath]);

  const activeSessionEngines = useMemo(() => {
    if (!mrReviewSession?.running) return [];
    return Object.values(mrReviewSession.engines).filter(
      (e) => e.status === "running" || e.status === "pending",
    );
  }, [mrReviewSession]);

  const sessionFindingsCount = useMemo(() => {
    if (!mrReviewSession) return totalFindingsCount;
    const sessionSum = Object.values(mrReviewSession.engines).reduce(
      (sum, e) => sum + e.findingsCount,
      0,
    );
    return Math.max(totalFindingsCount, sessionSum);
  }, [mrReviewSession, totalFindingsCount]);

  const activeFocusFile = useMemo(() => {
    for (const eng of activeSessionEngines) {
      if (eng.currentPath) return basenameOfPath(eng.currentPath);
    }
    return "";
  }, [activeSessionEngines]);

  const activeMrSession = mrReviewSession?.scope === "mr" ? mrReviewSession : null;
  const isFunnelL1Running =
    Boolean(activeMrSession?.running) &&
    (!funnelProgress ||
      funnelProgress.stage === "l0" ||
      funnelProgress.stage === "l1_start" ||
      funnelProgress.stage === "l1_progress");

  const statusPillVariant =
    isFunnelL1Running || activeMrSession?.synthesizing || activeMrSession?.running
      ? "is-running"
      : activeMrSession?.streamError
        ? "is-error"
        : activeMrSession?.paused
          ? "is-warn"
          : configData?.config.enabled && (reviewedCount > 0 || activeMrSession)
            ? "is-done"
            : "";

  const statusPillLabel = isFunnelL1Running
    ? t("mrTopbarStatusFunnelL1")
    : activeMrSession?.synthesizing
      ? t("mrTopbarStatusSynth")
      : activeMrSession?.running
        ? t("mrTopbarStatusDeepCr", {
            done: reviewedCount,
            total: reviewableCount,
            findings: sessionFindingsCount,
          })
        : activeMrSession?.paused
          ? `⏸ ${t("mrTopbarStatusPaused", { findings: sessionFindingsCount })}`
          : activeMrSession?.streamError
            ? `⚠ ${t("mrTopbarStatusError")}`
            : !configData?.config.enabled
              ? t("mrTopbarStatusDisabled")
              : (activeMrSession && !activeMrSession.running) ||
                  reviewedCount > 0
                ? `✓ ${t("mrTopbarStatusDone", {
                    done: reviewedCount,
                    total: snapshot?.files.length ?? reviewableCount,
                    findings: totalFindingsCount,
                  })}`
                : t("mrTopbarStatusIdle", {
                    done: reviewableCount,
                    total: snapshot?.files.length ?? reviewableCount,
                  });

  const engineEntries = useMemo<MrSessionEngineProgress[]>(() => {
    if (mrReviewSession && Object.keys(mrReviewSession.engines).length > 0) {
      return Object.values(mrReviewSession.engines);
    }
    return enabledEngines.map((e) => ({
      engineId: e.id,
      engineName: e.name,
      model: e.model,
      status: "pending" as const,
      findingsCount: 0,
    }));
  }, [mrReviewSession, enabledEngines]);

  return (
    <div class="mr-workspace">
      {/* Top Bar: Single sleek ~44px row when MR loaded, or inline URL loader when empty */}
      <header
        class={`mr-topbar ${snapshot ? "mr-topbar-compact" : ""}`}
        ref={topbarRef}
      >
        <div class="mr-topbar-left">
          <button
            type="button"
            class="btn btn-sm mr-sidebar-toggle-btn"
            onClick={onToggleMainSidebar}
            title={
              mainSidebarCollapsed
                ? t("mrExpandMainSidebar")
                : t("mrCollapseMainSidebar")
            }
          >
            {mainSidebarCollapsed ? "☰" : "◧"}
          </button>

          {!snapshot ? (
            <form
              class="mr-url-form"
              onSubmit={(e) => {
                e.preventDefault();
                void executeLoadMr(urlInput, false);
              }}
            >
              <input
                type="url"
                class="input mr-url-input mono"
                value={urlInput}
                placeholder={t("mrUrlPlaceholder")}
                onInput={(e) => setUrlInput((e.currentTarget as HTMLInputElement).value)}
              />
              <select
                class="select mr-history-select"
                value=""
                aria-label={t("mrHistoryPlaceholder")}
                onChange={(e) => {
                  const chosen = (e.currentTarget as HTMLSelectElement).value;
                  if (chosen) {
                    setUrlInput(chosen);
                    void executeLoadMr(chosen, false);
                  }
                }}
              >
                <option value="">
                  {configData?.history?.length
                    ? t("mrHistoryPlaceholder")
                    : t("mrHistoryEmpty")}
                </option>
                {(configData?.history ?? []).map((item) => (
                  <option key={item.canonicalUrl} value={item.canonicalUrl}>
                    [{item.platform === "github" ? "PR" : "MR"} !{item.iid}] {item.projectPath} —{" "}
                    {item.title}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                class="btn btn-primary"
                disabled={
                  !urlInput.trim() ||
                  ((loadingMr || refreshingMr) &&
                    isSameMrUrl(
                      activeLoadTargetUrlRef.current ?? undefined,
                      urlInput,
                    ))
                }
              >
                {loadingMr ? t("mrLoadingBtn") : t("mrLoadBtn")}
              </button>
            </form>
          ) : (
            <div class="mr-compact-left-group">
              <div class="mr-popover-anchor">
                <button
                  type="button"
                  id="btn-mr-switcher-pill"
                  class={`mr-topbar-pill mr-pill-mr ${activePopover === "mr" ? "active" : ""}`}
                  aria-expanded={activePopover === "mr"}
                  title={`${snapshot.title} (${snapshot.canonicalUrl})`}
                  onClick={() =>
                    setActivePopover((prev) => (prev === "mr" ? null : "mr"))
                  }
                >
                  <span class="mr-pill-tag mono">
                    {snapshot.platform === "github" ? "PR" : "MR"} #{snapshot.iid}
                  </span>
                  <span class="mr-pill-title">{snapshot.title}</span>
                  <span class="mr-pill-caret">{activePopover === "mr" ? "▴" : "▾"}</span>
                </button>

                {activePopover === "mr" && (
                  <div
                    class="mr-popover mr-popover-mr"
                    role="dialog"
                    aria-label={t("mrTopbarSwitchTitle")}
                  >
                    <div class="mr-popover-header">
                      <span class="mr-popover-title">{t("mrTopbarSwitchTitle")}</span>
                      {snapshot.webUrl && (
                        <a
                          class="btn btn-sm"
                          href={snapshot.webUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {t("mrOpenExternal")}
                        </a>
                      )}
                    </div>

                    <div class="mr-popover-meta-card">
                      <div class="mr-popover-meta-title">{snapshot.title}</div>
                      <div class="mr-popover-meta-badges">
                        <span class="badge custom">
                          {snapshot.platform === "github" ? "GitHub PR" : "GitLab MR"} #{snapshot.iid}
                        </span>
                        <span class="badge mono">
                          {snapshot.base.sha.slice(0, 7)}..{snapshot.head.sha.slice(0, 7)}
                        </span>
                        <span class="badge">
                          {snapshot.source === "local-git"
                            ? t("mrSourceLocal")
                            : snapshot.source === "hybrid"
                              ? t("mrSourceHybrid")
                              : t("mrSourceRemote")}
                        </span>
                        <span class={`badge ${repoFound ? "enabled" : ""}`}>
                          {repoFound ? t("mrRepoFound") : t("mrRepoNotFound")}
                        </span>
                      </div>
                      {/* Compact 1-line Local Repo Alignment Status */}
                      <div class="mr-popover-local-status">
                        {(() => {
                          const ls = snapshot.localRepoStatus;
                          const effectiveState =
                            ls?.state ?? (repoFound ? "aligned" : "not_found");
                          if (effectiveState === "aligned") {
                            return (
                              <span class="mr-local-status-text is-aligned">
                                ✓{" "}
                                {t("mrLocalStatusAligned", {
                                  branch:
                                    ls?.currentBranch ||
                                    ls?.sourceBranch ||
                                    snapshot.head.ref ||
                                    "HEAD",
                                })}
                              </span>
                            );
                          }
                          if (effectiveState === "behind_or_diverged") {
                            return (
                              <>
                                <span class="mr-local-status-text is-warn">
                                  ⚠ {t("mrLocalStatusBehind")}
                                </span>
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={localSyncBusy || Boolean(ls?.dirty)}
                                  title={
                                    ls?.dirty ? t("mrLocalSyncDirtyTooltip") : undefined
                                  }
                                  onClick={() => void handleLocalPullRebase()}
                                >
                                  {localSyncBusy
                                    ? t("mrLocalSyncingBtn")
                                    : t("mrLocalPullRebaseShortBtn")}
                                </button>
                              </>
                            );
                          }
                          if (effectiveState === "other_branch") {
                            return (
                              <span class="mr-local-status-text is-info">
                                🔀{" "}
                                {t("mrLocalStatusOtherBranch", {
                                  branch: ls?.currentBranch || "HEAD",
                                })}
                              </span>
                            );
                          }
                          return (
                            <>
                              <span class="mr-local-status-text is-muted">
                                ☁ {t("mrLocalStatusNotFound")}
                              </span>
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => {
                                  setActivePopover(null);
                                  setSubView("settings");
                                }}
                              >
                                {t("mrGoToSettingsBtn")}
                              </button>
                            </>
                          );
                        })()}
                      </div>
                    </div>

                    <form
                      class="mr-popover-url-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        setActivePopover(null);
                        void executeLoadMr(urlInput, false);
                      }}
                    >
                      <input
                        type="url"
                        class="input mono"
                        value={urlInput}
                        placeholder={t("mrUrlPlaceholder")}
                        onInput={(e) =>
                          setUrlInput((e.currentTarget as HTMLInputElement).value)
                        }
                      />
                      <div class="mr-popover-url-actions">
                        <select
                          class="select"
                          value=""
                          aria-label={t("mrHistoryPlaceholder")}
                          onChange={(e) => {
                            const chosen = (e.currentTarget as HTMLSelectElement).value;
                            if (chosen) {
                              setUrlInput(chosen);
                              setActivePopover(null);
                              void executeLoadMr(chosen, false);
                            }
                          }}
                        >
                          <option value="">
                            {configData?.history?.length
                              ? t("mrHistoryPlaceholder")
                              : t("mrHistoryEmpty")}
                          </option>
                          {(configData?.history ?? []).map((item) => (
                            <option key={item.canonicalUrl} value={item.canonicalUrl}>
                              [{item.platform === "github" ? "PR" : "MR"} !{item.iid}]{" "}
                              {item.projectPath} — {item.title}
                            </option>
                          ))}
                        </select>
                        <button
                          type="submit"
                          class="btn btn-sm btn-primary"
                          disabled={!urlInput.trim() || loadingMr || refreshingMr}
                        >
                          {loadingMr ? t("mrLoadingBtn") : t("mrLoadBtn")}
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </div>

              <button
                type="button"
                id="btn-mr-refresh-compact"
                class="btn btn-sm btn-icon mr-compact-icon-btn"
                title={t("mrRefreshBtn")}
                aria-label={t("mrRefreshBtn")}
                disabled={loadingMr || refreshingMr}
                onClick={() => void executeLoadMr(snapshot.canonicalUrl, true)}
              >
                {refreshingMr ? <span class="mr-mini-spinner" aria-hidden="true" /> : "↻"}
              </button>
            </div>
          )}
        </div>

        <div class="mr-topbar-right">
          {snapshot && (
            <>
              {/* Funnel & Review Status Pill + Inspector Popover */}
              <div class="mr-popover-anchor">
                <button
                  type="button"
                  id="btn-mr-status-pill"
                  class={`mr-topbar-pill mr-pill-status ${statusPillVariant} ${
                    activePopover === "status" ? "active" : ""
                  }`}
                  aria-expanded={activePopover === "status"}
                  onClick={() =>
                    setActivePopover((prev) => (prev === "status" ? null : "status"))
                  }
                >
                  {(isFunnelL1Running ||
                    activeMrSession?.synthesizing ||
                    activeMrSession?.running) && (
                    <span class="mr-mini-spinner" aria-hidden="true" />
                  )}
                  <span>{statusPillLabel}</span>
                  <span class="mr-pill-caret">{activePopover === "status" ? "▴" : "▾"}</span>
                </button>

                {activePopover === "status" && (
                  <div
                    class="mr-popover mr-popover-status mr-popover-right"
                    role="dialog"
                    aria-label={t("mrPopoverFunnelTitle")}
                  >
                    <div class="mr-popover-header">
                      <span class="mr-popover-title">{t("mrPopoverFunnelTitle")}</span>
                      <span class="badge">
                        {t("mrStatusBarRead", {
                          read: readPaths.size,
                          total: snapshot.files.length,
                        })}
                      </span>
                    </div>

                    {/* Interactive 3-Stage Funnel Breakdown Pills */}
                    <div class="mr-funnel-breakdown" role="tablist" aria-label={t("mrPopoverFunnelTitle")}>
                      <button
                        type="button"
                        id="btn-funnel-stage-all"
                        role="tab"
                        aria-selected={activeFunnelStageTab === "all"}
                        class={`mr-funnel-stage-pill ${activeFunnelStageTab === "all" ? "active" : ""}`}
                        onClick={() =>
                          setActiveFunnelStageTab((prev) => (prev === "all" ? null : "all"))
                        }
                      >
                        <span class="mono">{t("mrFunnelStatTotal", { count: funnelStats.total })}</span>
                      </button>
                      <span class="mr-funnel-arrow">→</span>
                      <button
                        type="button"
                        id="btn-funnel-stage-prefilter"
                        role="tab"
                        aria-selected={activeFunnelStageTab === "prefilter"}
                        class={`mr-funnel-stage-pill ${
                          activeFunnelStageTab === "prefilter" ? "active" : ""
                        } ${
                          resolvedL1Diagnostics.status === "error"
                            ? "is-error"
                            : resolvedL1Diagnostics.status === "skipped"
                              ? "is-warn"
                              : ""
                        }`}
                        onClick={() =>
                          setActiveFunnelStageTab((prev) => (prev === "prefilter" ? null : "prefilter"))
                        }
                      >
                        {isFunnelL1Running ? (
                          <span class="mr-mini-spinner" aria-hidden="true" />
                        ) : (resolvedL1Diagnostics.status === "error" ||
                            resolvedL1Diagnostics.status === "skipped") ? (
                          <span
                            class={`mr-funnel-status-dot ${
                              resolvedL1Diagnostics.status === "error" ? "is-error" : "is-warn"
                            }`}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span class="mono">
                          {t("mrFunnelStatPrefilter", {
                            count: funnelStats.l0Filtered + funnelStats.l1Filtered,
                          })}
                        </span>
                      </button>
                      <span class="mr-funnel-arrow">→</span>
                      <button
                        type="button"
                        id="btn-funnel-stage-deep"
                        role="tab"
                        aria-selected={activeFunnelStageTab === "deep"}
                        class={`mr-funnel-stage-pill is-l2 ${activeFunnelStageTab === "deep" ? "active" : ""}`}
                        onClick={() =>
                          setActiveFunnelStageTab((prev) => (prev === "deep" ? null : "deep"))
                        }
                      >
                        <span class="mono">
                          {t("mrFunnelStatDeep", {
                            done: reviewedCount,
                            total: funnelStats.deepCrFiles,
                          })}
                        </span>
                      </button>
                    </div>

                    {/* Stage Inspector Panel */}
                    {activeFunnelStageTab === "all" && (
                      <div class="mr-funnel-inspector" id="mr-funnel-inspector-all">
                        <div class="mr-funnel-inspector-desc">
                          {t("mrFunnelAllInspectorDesc", { total: funnelStats.total })}
                        </div>
                        <div class="mr-funnel-inspector-chips">
                          <span class="badge mono">
                            {t("mrFunnelStatPrefilter", {
                              count: funnelStats.l0Filtered + funnelStats.l1Filtered,
                            })}
                          </span>
                          <span class="badge custom mono">
                            {t("mrFunnelStatDeep", {
                              done: reviewedCount,
                              total: funnelStats.deepCrFiles,
                            })}
                          </span>
                        </div>
                        <div class="mr-funnel-inspector-footer">
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => applySidebarStageFilter("all")}
                          >
                            {t("mrFunnelFilterSidebarAll")}
                          </button>
                        </div>
                      </div>
                    )}

                    {activeFunnelStageTab === "prefilter" && (
                      <div class="mr-funnel-inspector" id="mr-funnel-inspector-prefilter">
                        {/* (a) Base Rule Pre-Filter (L0) summary */}
                        <div class="mr-funnel-prefilter-section">
                          <div class="mr-funnel-prefilter-head">
                            <span class="mr-funnel-prefilter-title">
                              {t("mrFunnelPrefilterRuleTitle")}
                            </span>
                            <span class="badge mono">-{funnelStats.l0Filtered}</span>
                          </div>
                          <div class="mr-funnel-inspector-desc">
                            {t("mrFunnelPrefilterRuleDesc")}
                          </div>
                          {funnelInspection.l0Breakdown.length > 0 && (
                            <div class="mr-funnel-inspector-chips">
                              {funnelInspection.l0Breakdown.map((b) => (
                                <span key={b.key} class="badge mono">
                                  {t(`mrFunnelL0Bucket_${b.key}`)} · {b.count}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* (b) AI Leftover Enhancement (L1) sub-section */}
                        <div class="mr-funnel-prefilter-section">
                          <div class="mr-funnel-prefilter-head">
                            <span class="mr-funnel-prefilter-title">
                              {t("mrFunnelPrefilterAiTitle")}
                            </span>
                            <span class="badge mono">-{funnelStats.l1Filtered}</span>
                            <span
                              class={`badge ${
                                resolvedL1Diagnostics.status === "completed"
                                  ? "enabled"
                                  : resolvedL1Diagnostics.status === "running"
                                    ? "custom"
                                    : resolvedL1Diagnostics.status === "error"
                                      ? "danger"
                                      : resolvedL1Diagnostics.status === "skipped"
                                        ? "warn"
                                        : ""
                              }`}
                            >
                              {t(`mrFunnelL1Status_${resolvedL1Diagnostics.status}`)}
                            </span>
                          </div>
                          {(resolvedL1Diagnostics.providerName ||
                            resolvedL1Diagnostics.model ||
                            resolvedL1Diagnostics.inputCount !== undefined) && (
                            <div class="mr-funnel-l1-meta-row">
                              {(resolvedL1Diagnostics.providerName || resolvedL1Diagnostics.model) && (
                                <span class="badge mono">
                                  {[resolvedL1Diagnostics.providerName, resolvedL1Diagnostics.model]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </span>
                              )}
                              {resolvedL1Diagnostics.inputCount !== undefined && (
                                <span class="badge mono">
                                  {t("mrFunnelL1Counts", {
                                    input: resolvedL1Diagnostics.inputCount,
                                    cached: resolvedL1Diagnostics.cachedCount ?? 0,
                                    analyzed: resolvedL1Diagnostics.analyzedCount ?? 0,
                                  })}
                                </span>
                              )}
                            </div>
                          )}

                          {(resolvedL1Diagnostics.status === "disabled" ||
                            resolvedL1Diagnostics.status === "skipped" ||
                            resolvedL1Diagnostics.status === "error") && (
                            <div
                              class={`notice ${
                                resolvedL1Diagnostics.status === "error" ? "error" : "warning"
                              } mr-funnel-l1-reason-box`}
                            >
                              <span
                                class="mr-funnel-l1-reason-text"
                                title={resolvedL1Diagnostics.reason}
                              >
                                {resolvedL1Diagnostics.reason}
                              </span>
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => {
                                  setActivePopover(null);
                                  setSubView("settings");
                                }}
                              >
                                {t("mrFunnelGoToSettingsBtn")}
                              </button>
                            </div>
                          )}
                        </div>

                        {/* (c) Combined Filtered Files List (L0 + L1) */}
                        {funnelInspection.prefilterFiles.length === 0 ? (
                          <div class="mr-funnel-inspector-empty">{t("mrFunnelPrefilterEmpty")}</div>
                        ) : (
                          <div class="mr-funnel-file-list">
                            {funnelInspection.prefilterFiles.map((item) => (
                              <button
                                key={item.file.path}
                                type="button"
                                class="mr-funnel-file-row"
                                onClick={() => {
                                  setSelectedPath(item.file.path);
                                  setFocusedCommentId(null);
                                  setActivePopover(null);
                                  setSubView("review");
                                }}
                              >
                                <div class="mr-funnel-file-row-top">
                                  <span class="mr-funnel-file-path mono">{item.file.path}</span>
                                  <span class="mr-funnel-file-badges">
                                    <span
                                      class={`badge mr-funnel-source-badge ${
                                        item.source === "ai" ? "is-ai" : "is-rule"
                                      }`}
                                    >
                                      {item.source === "ai"
                                        ? t("mrFunnelSourceAi")
                                        : t("mrFunnelSourceRule")}
                                    </span>
                                    {item.categoryLabel && (
                                      <span class="badge">{item.categoryLabel}</span>
                                    )}
                                  </span>
                                </div>
                                {item.reason && (
                                  <span class="mr-funnel-file-reason">{item.reason}</span>
                                )}
                              </button>
                            ))}
                          </div>
                        )}

                        <div class="mr-funnel-inspector-footer">
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => applySidebarStageFilter("prefilter")}
                          >
                            {t("mrFunnelFilterSidebarPrefilter")}
                          </button>
                        </div>
                      </div>
                    )}

                    {activeFunnelStageTab === "deep" && (
                      <div class="mr-funnel-inspector" id="mr-funnel-inspector-deep">
                        <div class="mr-funnel-inspector-desc">
                          {t("mrFunnelL2InspectorDesc", {
                            done: reviewedCount,
                            total: funnelStats.deepCrFiles,
                            engines:
                              enabledEngines.length > 0
                                ? enabledEngines.map((e) => e.name).join(" / ")
                                : t("mrPopoverNoActiveEngines"),
                          })}
                        </div>
                        <div class="mr-funnel-inspector-footer">
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => applySidebarStageFilter("deep")}
                          >
                            {t("mrFunnelFilterSidebarDeep")}
                          </button>
                        </div>
                      </div>
                    )}

                    {funnelProgress?.message && isFunnelL1Running && (
                      <div class="field-hint" style={{ marginBottom: "8px" }}>
                        {funnelProgress.message}
                        {activeFocusFile ? ` (${activeFocusFile})` : ""}
                      </div>
                    )}

                    {/* Per-engine live status */}
                    <div class="mr-popover-section-label">{t("mrPopoverEnginesTitle")}</div>
                    {engineEntries.length === 0 ? (
                      <div class="field-hint" style={{ marginBottom: "8px" }}>
                        {t("mrPopoverNoActiveEngines")}
                      </div>
                    ) : (
                      <div class="mr-popover-engine-list">
                        {engineEntries.map((eng) => (
                          <div key={eng.engineId} class="mr-popover-engine-row">
                            <div class="mr-popover-engine-main">
                              <strong>{eng.engineName}</strong>
                              {eng.model && <span class="badge mono">{eng.model}</span>}
                              <span
                                class={`badge ${
                                  eng.status === "running"
                                    ? "custom"
                                    : eng.status === "done"
                                      ? "enabled"
                                      : eng.status === "error"
                                        ? "danger"
                                        : ""
                                }`}
                              >
                                {eng.status}
                              </span>
                            </div>
                            <div class="mr-popover-engine-meta">
                              {eng.findingsCount > 0 && (
                                <span class="badge custom">{eng.findingsCount}</span>
                              )}
                              {eng.currentPath && eng.status === "running" && (
                                <span class="field-hint mono">
                                  {basenameOfPath(eng.currentPath)}
                                </span>
                              )}
                              {eng.error && (
                                <span class="field-error mr-engine-error-msg" title={eng.error}>
                                  {eng.error}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {mrReviewSession?.synthesizing && (
                      <div class="notice info" style={{ marginTop: "6px", padding: "6px 8px" }}>
                        <span class="mr-mini-spinner" aria-hidden="true" />{" "}
                        {t("mrStatusBarSynthesizing", {
                          name: mrReviewSession.synthesizing.engineName,
                        })}
                      </div>
                    )}
                    {(mrReviewSession?.synthesisError || mrReviewSession?.streamError) && (
                      <div
                        class="notice error mr-engine-error-msg"
                        style={{ marginTop: "6px", padding: "6px 8px" }}
                      >
                        {mrReviewSession.synthesisError || mrReviewSession.streamError}
                      </div>
                    )}

                    {/* Quick Controls */}
                    <div class="mr-popover-actions">
                      {configData?.config.enabled && enabledEngines.length > 0 && (
                        <>
                          {(mrReviewSession?.running || mrReviewSession?.paused) && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={handleTogglePause}
                            >
                              {mrReviewSession.paused ? t("mrResumeBtn") : t("mrPauseBtn")}
                            </button>
                          )}
                          {snapshot.files.length > 0 && (
                            <button
                              type="button"
                              class="btn btn-sm btn-primary"
                              disabled={Boolean(mrReviewSession?.running)}
                              onClick={() => {
                                setActivePopover(null);
                                startHolisticMrReview({
                                  force: reviewableCount > 0 && reviewedCount >= reviewableCount,
                                  priorityPath: selectedPathRef.current ?? undefined,
                                });
                              }}
                            >
                              {reviewableCount > 0 && reviewedCount >= reviewableCount
                                ? t("mrRereviewAllBtn")
                                : t("mrReviewAllBtn")}
                            </button>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setActivePopover(null);
                          handleNextRiskJump();
                        }}
                      >
                        {t("mrNextRiskBtn")}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Review Doc Pill + Popover */}
              {markdownPath && (
                <div class="mr-popover-anchor">
                  <button
                    type="button"
                    id="btn-mr-doc-pill"
                    class={`mr-topbar-pill mr-pill-doc ${activePopover === "doc" ? "active" : ""}`}
                    aria-expanded={activePopover === "doc"}
                    onClick={() =>
                      setActivePopover((prev) => (prev === "doc" ? null : "doc"))
                    }
                  >
                    <span aria-hidden="true">📝</span>
                    <span>{t("mrTopbarDocPill", { count: comments.length })}</span>
                    <span class="mr-pill-caret">{activePopover === "doc" ? "▴" : "▾"}</span>
                  </button>

                  {activePopover === "doc" && (
                    <div
                      class="mr-popover mr-popover-doc mr-popover-right"
                      role="dialog"
                      aria-label={t("mrDocBarLabel")}
                    >
                      <div class="mr-popover-header">
                        <span class="mr-popover-title">📝 {t("mrDocBarLabel")}</span>
                      </div>
                      <code class="mr-doc-path-pill mono" title={markdownPath}>
                        {markdownPath}
                      </code>
                      <div class="mr-popover-doc-actions">
                        <button
                          type="button"
                          class={`btn btn-sm ${copyFeedback === "path" ? "mr-btn-read-active" : ""}`}
                          onClick={handleCopyMarkdownPath}
                        >
                          {copyFeedback === "path" ? t("mrDocCopiedPath") : t("mrDocCopyPath")}
                        </button>
                        <button
                          type="button"
                          class={`btn btn-sm ${
                            copyFeedback === "prompt" ? "mr-btn-read-active" : "btn-primary"
                          }`}
                          onClick={handleCopyAgentPrompt}
                        >
                          {copyFeedback === "prompt"
                            ? t("mrDocCopiedPrompt")
                            : t("mrDocCopyPrompt")}
                        </button>
                      </div>

                      {comments.length === 0 ? (
                        <div class="mr-doc-popover-empty">{t("mrDocEmptyComments")}</div>
                      ) : (
                        <div class="mr-doc-popover-list">
                          {comments.map((c) => {
                            const loc =
                              c.side === "file"
                                ? t("mrFileLevelCommentTag")
                                : c.side === "old" && c.oldLine !== undefined
                                  ? t("mrLineCommentTagOld", { line: c.oldLine })
                                  : c.newLine !== undefined
                                    ? t("mrLineCommentTagNew", { line: c.newLine })
                                    : c.hunkIndex !== undefined
                                      ? t("mrHunkCommentTag", { index: c.hunkIndex })
                                      : t("mrFileLevelCommentTag");
                            return (
                              <button
                                key={c.id}
                                type="button"
                                class="mr-doc-popover-item"
                                onClick={() => {
                                  setSelectedPath(c.path);
                                  setFocusedCommentId(c.id);
                                  setActivePopover(null);
                                  setSubView("review");
                                }}
                              >
                                <div class="mr-doc-popover-item-top">
                                  <span class="mr-doc-popover-path mono">{c.path}</span>
                                  <span class="mr-comment-loc-badge mono">{loc}</span>
                                </div>
                                <div class="mr-doc-popover-item-body">{c.body}</div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {/* Compact Settings Toggle */}
          <button
            type="button"
            id="btn-mr-settings-toggle"
            class={`btn btn-sm mr-settings-toggle-btn ${subView === "settings" ? "btn-primary" : ""}`}
            onClick={() => {
              setActivePopover(null);
              setSubView((prev) => (prev === "settings" ? "review" : "settings"));
            }}
          >
            <span aria-hidden="true">⚙</span>{" "}
            <span>{subView === "settings" ? t("mrSubViewReview") : t("mrSubViewSettings")}</span>
          </button>
        </div>
      </header>

      {subView === "settings" ? (
        <MrSettingsPanel
          token={token}
          configData={configData}
          t={t}
          onConfigUpdated={(next) => {
            setConfigData(next);
            configDataRef.current = next;
            const nextSize = clampDiffFontSize(next.config.diff_font_size);
            setDiffFontSize(nextSize);
            viewPrefsRef.current = { ...viewPrefsRef.current, diffFontSize: nextSize };
            writeMrViewPrefs({ diffFontSize: nextSize });
          }}
          onConfigSaved={onConfigInitialized}
          onOpenPlugins={onOpenPlugins}
          onOpenProviders={onOpenProviders}
        />
      ) : (
        <div class="mr-review-shell">

          {snapshot && (loadingMr || refreshingMr) && loadingProgress && (
            <div class="mr-load-progress-bar" role="status" aria-live="polite">
              <span class="mr-mini-spinner" aria-hidden="true" />
              <span class="mr-load-progress-text">
                {refreshingMr
                  ? t("mrRefreshingProgress", {
                      stage: formatLoadStageLabel(loadingProgress, t),
                    })
                  : formatLoadStageLabel(loadingProgress, t)}
              </span>
              <div class="mr-load-progress-track" aria-hidden="true">
                <div
                  class={`mr-load-progress-fill ${
                    loadingProgress.totalCount && loadingProgress.totalCount > 0
                      ? ""
                      : "indeterminate"
                  }`}
                  style={
                    loadingProgress.totalCount && loadingProgress.totalCount > 0
                      ? {
                          width: `${Math.min(
                            100,
                            Math.round(
                              ((loadingProgress.loadedCount ?? 0) /
                                loadingProgress.totalCount) *
                                100,
                            ),
                          )}%`,
                        }
                      : undefined
                  }
                />
              </div>
            </div>
          )}

          {showLocalSyncBar && snapshot?.localRepoStatus && (
            <div class="mr-local-sync-bar" id="mr-local-sync-bar" role="status">
              <div class="mr-local-sync-text">
                <span aria-hidden="true">⚠</span>
                <span>
                  {t("mrLocalSyncPrompt", {
                    branch:
                      snapshot.localRepoStatus.currentBranch ||
                      snapshot.localRepoStatus.sourceBranch ||
                      snapshot.head.ref ||
                      "HEAD",
                    localSha: (snapshot.localRepoStatus.localHeadSha || "").slice(0, 7) || "—",
                    remoteSha:
                      (snapshot.localRepoStatus.remoteHeadSha || snapshot.head.sha || "").slice(
                        0,
                        7,
                      ) || "—",
                  })}
                </span>
              </div>
              <div class="mr-local-sync-actions">
                <button
                  type="button"
                  id="btn-mr-local-pull-rebase"
                  class="btn btn-sm btn-primary"
                  disabled={localSyncBusy || Boolean(snapshot.localRepoStatus.dirty)}
                  title={
                    snapshot.localRepoStatus.dirty
                      ? t("mrLocalSyncDirtyTooltip")
                      : undefined
                  }
                  onClick={() => void handleLocalPullRebase()}
                >
                  {localSyncBusy && <span class="mr-mini-spinner" aria-hidden="true" />}
                  <span>
                    {localSyncBusy ? t("mrLocalSyncingBtn") : t("mrLocalPullRebaseBtn")}
                  </span>
                </button>
                <button
                  type="button"
                  id="btn-mr-local-sync-dismiss"
                  class="btn btn-sm"
                  disabled={localSyncBusy}
                  onClick={() => {
                    if (localSyncKey) setDismissedSyncKey(localSyncKey);
                    setLocalSyncError(null);
                  }}
                >
                  {t("mrLocalSyncDismissBtn")}
                </button>
              </div>
            </div>
          )}

          {localSyncError && (
            <div class="notice error mr-top-banner" id="mr-local-sync-error">
              <span>{localSyncError}</span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setLocalSyncError(null)}
              >
                {t("dismiss")}
              </button>
            </div>
          )}

          {configData?.config.enabled && enabledEngines.length === 0 && (
            <div class="notice warning mr-top-banner">
              <span>{t("mrNoEngineEnabledWarn")}</span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setSubView("settings")}
              >
                {t("mrSubViewSettings")}
              </button>
            </div>
          )}

          {mrReviewSession?.summary && !mrReviewSession.running && !summaryDismissed && (
            <div class="notice info mr-top-banner mr-holistic-summary-banner">
              <span>
                <strong>{t("mrHolisticSummaryLabel")}</strong> {mrReviewSession.summary}
              </span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setSummaryDismissed(true)}
              >
                {t("dismiss")}
              </button>
            </div>
          )}

          {refreshSummary && (
            <div class="notice info mr-top-banner">
              <span>
                {t("mrRefreshBanner", refreshSummary as unknown as Record<string, number>)}
                {(refreshSummary.prunedCommentsCount ?? 0) > 0 && (
                  <>
                    {" "}
                    <strong>
                      {t("mrRefreshPrunedSuffix", {
                        count: refreshSummary.prunedCommentsCount!,
                      })}
                    </strong>
                  </>
                )}
              </span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setRefreshSummary(null)}
              >
                {t("dismiss")}
              </button>
            </div>
          )}

          {infoNotice && (
            <div class="notice info mr-top-banner">
              <span>{infoNotice}</span>
              <button type="button" class="btn btn-sm" onClick={() => setInfoNotice(null)}>
                {t("dismiss")}
              </button>
            </div>
          )}

          {loadError && (
            <div class="notice error mr-top-banner">
              <span>{loadError}</span>
              <button type="button" class="btn btn-sm" onClick={() => setLoadError(null)}>
                {t("dismiss")}
              </button>
            </div>
          )}

          {!snapshot ? (
            <div class="mr-empty-workspace">
              {loadingMr ? (
                <div class="card mr-empty-card mr-loading-card" role="status" aria-live="polite">
                  <span class="mr-loading-spinner" aria-hidden="true" />
                  <h2 class="card-title">{t("mrLoadingCardTitle")}</h2>
                  <p class="mr-loading-stage">{formatLoadStageLabel(loadingProgress, t)}</p>
                </div>
              ) : (
                <div class="card mr-empty-card">
                  <h2 class="card-title">{t("mrLoadPromptTitle")}</h2>
                  <p class="card-subtitle" style={{ marginTop: "6px" }}>
                    {t("mrLoadPromptDesc")}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div class="mr-split-pane">
              <FileTreeSidebar
                files={snapshot.files}
                selectedPath={selectedPath}
                readPaths={readPaths}
                riskByPath={riskByPath}
                triageByPath={triageByPath}
                commentCountsByPath={commentCountsByPath}
                reviewingPaths={reviewingPaths}
                searchQuery={searchQuery}
                unreadOnly={unreadOnly}
                hidePureMove={hidePureMove}
                hideFunnelFiltered={hideFunnelFiltered}
                funnelStageFilter={funnelStageFilter}
                sortByChurn={sortByChurn}
                viewMode={viewMode}
                sidebarWidth={sidebarWidth}
                searchInputRef={searchInputRef}
                t={t}
                onSelectFile={(p) => {
                  setSelectedPath(p);
                  setFocusedCommentId(null);
                }}
                onToggleRead={(p) => void handleToggleRead(p)}
                onSearchChange={setSearchQuery}
                onUnreadOnlyChange={(val) => updateViewPref({ unreadOnly: val })}
                onHidePureMoveChange={(val) => updateViewPref({ hidePureMove: val })}
                onHideFunnelFilteredChange={(val) => updateViewPref({ hideFunnelFiltered: val })}
                onFunnelStageFilterChange={setFunnelStageFilter}
                onSortByChurnChange={(val) => updateViewPref({ sortByChurn: val })}
                onViewModeChange={(mode) => updateViewPref({ viewMode: mode })}
                onSidebarWidthChange={(width) => updateViewPref({ sidebarWidth: width })}
              />

              <div class="mr-diff-pane">
                <DiffViewer
                  file={selectedFile}
                  pointerFile={
                    selectedFile ? (pointerFilesByPath[selectedFile.path] ?? null) : null
                  }
                  isRead={selectedFile ? readPaths.has(selectedFile.path) : false}
                  lfsState={
                    selectedFile
                      ? (lfsStates[selectedFile.path] ?? { expanding: false, error: null })
                      : { expanding: false, error: null }
                  }
                  reviewState={selectedFile ? (reviewsByPath[selectedFile.path] ?? null) : null}
                  enginePresetsById={enginePresetsById}
                  fileComments={selectedFileComments}
                  focusedCommentId={focusedCommentId}
                  aiEnabled={Boolean(configData?.config.enabled && enabledEngines.length > 0)}
                  synthesizerEnabled={Boolean(configData?.config.synthesizer_enabled)}
                  diffMode={diffMode}
                  wrapLines={wrapLines}
                  diffFontSize={diffFontSize}
                  showNoneFindings={showNoneFindings}
                  shortcuts={activeShortcuts}
                  fileCommentSignal={fileCommentSignal}
                  t={t}
                  onDiffModeChange={(mode) => updateViewPref({ diffMode: mode })}
                  onWrapLinesChange={(wrap) => updateViewPref({ wrapLines: wrap })}
                  onDiffFontSizeChange={handleDiffFontSizeChange}
                  onShowNoneFindingsChange={(show) => updateViewPref({ showNoneFindings: show })}
                  onToggleRead={(p) => void handleToggleRead(p)}
                  onReviewFile={handleReviewFile}
                  onRetryLfsExpand={(p) => void expandLfs(p)}
                  onSaveComment={handleSaveComment}
                  onDeleteComment={handleDeleteComment}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Auth Fallback / PAT Modal */}
      {authDialog && (
        <div
          class="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !patSubmitting) {
              setAuthDialog(null);
            }
          }}
        >
          <div class="modal-dialog" role="dialog" aria-modal="true">
            <div class="modal-header">
              <span class="dot warn" aria-hidden="true" />
              <h3 class="modal-title">{t("mrAuthModalTitle")}</h3>
            </div>
            <p class="modal-body">
              {t("mrAuthModalDesc", {
                host: authDialog.auth.host,
                platform: authDialog.auth.platform,
              })}
            </p>
            <div class="field-hint">
              {authDialog.auth.platform === "github"
                ? t("mrAuthTokenHintGitHub")
                : t("mrAuthTokenHintGitLab")}
            </div>

            {patError && <div class="notice error">{patError}</div>}

            <form onSubmit={(e) => void handlePatSubmit(e)}>
              <div class="field">
                <label class="field-label">{t("mrAuthTokenInputLabel")}</label>
                <input
                  type="password"
                  autocomplete="off"
                  class="input mono"
                  value={patInput}
                  placeholder={t("mrAuthTokenInputPlaceholder")}
                  onInput={(e) => setPatInput((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="modal-actions" style={{ marginTop: "14px" }}>
                {isNativeAuthBridgeAvailable() ? (
                  <button
                    type="button"
                    class="btn"
                    disabled={patSubmitting}
                    onClick={() => {
                      const pending = authDialog;
                      setAuthDialog(null);
                      void handleAuthRequired(pending.auth, pending.retry, true);
                    }}
                  >
                    {t("mrAuthRetryNativeBtn")}
                  </button>
                ) : (
                  <span />
                )}
                <div class="modal-actions-right">
                  <button
                    type="button"
                    class="btn"
                    disabled={patSubmitting}
                    onClick={() => setAuthDialog(null)}
                  >
                    {t("mrCancelBtn")}
                  </button>
                  <button
                    type="submit"
                    class="btn btn-primary"
                    disabled={patSubmitting || !patInput.trim()}
                  >
                    {t("mrAuthSubmitTokenBtn")}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
