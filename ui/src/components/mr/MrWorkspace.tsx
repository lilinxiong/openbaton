/** @jsxImportSource preact */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  expandMrLfsFile,
  extractMrAuthRequiredPayload,
  fetchMrConfig,
  isNativeAuthBridgeAvailable,
  loadMr,
  markMrFileRead,
  openNativeHostLogin,
  saveMrAuthCookies,
  saveMrAuthToken,
  streamMrReview,
} from "../../api";
import type {
  EngineReviewResult,
  MrAuthRequiredErrorPayload,
  MrConfigResponse,
  MrFileDiff,
  MrLoadResponse,
  MrRefreshStats,
  MrSnapshot,
  ReviewRisk,
  ReviewStreamEvent,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import { DiffViewer, type DiffViewMode, type FileReviewRuntimeState } from "./DiffViewer";
import {
  getFileSummaryRisk,
  isPureMoveFile,
  parseUnifiedDiffHunks,
  RISK_WEIGHT,
} from "./diffUtils";
import {
  FileTreeSidebar,
  filterAndSortMrFiles,
  type FileTreeViewMode,
} from "./FileTreeSidebar";
import { MrSettingsPanel } from "./MrSettingsPanel";

export type MrSubView = "review" | "settings";

export interface MrWorkspaceProps {
  token: string;
  initialMrUrl?: string;
  mainSidebarCollapsed: boolean;
  t: TranslateFn;
  onToggleMainSidebar: () => void;
  onConfigInitialized?: () => void;
}

interface PendingAuthRetry {
  auth: MrAuthRequiredErrorPayload;
  retry: () => Promise<void>;
}

interface QueueItem {
  path: string;
  force?: boolean;
  forceSynthesis?: boolean;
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

export function MrWorkspace({
  token,
  initialMrUrl,
  mainSidebarCollapsed,
  t,
  onToggleMainSidebar,
  onConfigInitialized,
}: MrWorkspaceProps) {
  const [subView, setSubView] = useState<MrSubView>("review");
  const [configData, setConfigData] = useState<MrConfigResponse | null>(null);
  const configDataRef = useRef<MrConfigResponse | null>(null);
  configDataRef.current = configData;

  const [urlInput, setUrlInput] = useState<string>(() => initialMrUrl?.trim() || "");
  const [loadingMr, setLoadingMr] = useState<boolean>(false);
  const [refreshingMr, setRefreshingMr] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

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

  // Sidebar / Viewer preferences
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const selectedPathRef = useRef<string | null>(null);
  selectedPathRef.current = selectedPath;

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [unreadOnly, setUnreadOnly] = useState<boolean>(false);
  const [hidePureMove, setHidePureMove] = useState<boolean>(false);
  const [sortByChurn, setSortByChurn] = useState<boolean>(false);
  const [viewMode, setViewMode] = useState<FileTreeViewMode>("tree");
  const [diffMode, setDiffMode] = useState<DiffViewMode>("split");
  const [wrapLines, setWrapLines] = useState<boolean>(false);

  // Auto-review queue state
  const [paused, setPaused] = useState<boolean>(false);
  const pausedRef = useRef<boolean>(false);
  pausedRef.current = paused;
  const [autoPaused, setAutoPaused] = useState<boolean>(false);
  const [queueTick, setQueueTick] = useState<number>(0);

  const queueRef = useRef<QueueItem[]>([]);
  const activeReviewPathRef = useRef<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);
  const consecutiveFailuresRef = useRef<number>(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Auth modal / native retry state
  const [authDialog, setAuthDialog] = useState<PendingAuthRetry | null>(null);
  const [patInput, setPatInput] = useState<string>("");
  const [patSubmitting, setPatSubmitting] = useState<boolean>(false);
  const [patError, setPatError] = useState<string | null>(null);

  const hasAutoLoadedInitialUrlRef = useRef<boolean>(false);

  const refreshConfig = useCallback(async (): Promise<MrConfigResponse | null> => {
    try {
      const res = await fetchMrConfig(token);
      setConfigData(res);
      configDataRef.current = res;
      return res;
    } catch {
      return null;
    }
  }, [token]);

  const stopReviewQueue = useCallback(() => {
    queueRef.current = [];
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    activeReviewPathRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      stopReviewQueue();
    };
  }, [stopReviewQueue]);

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

  const processNextInQueue = useCallback(() => {
    if (pausedRef.current) return;
    if (activeReviewPathRef.current !== null) return;
    const nextItem = queueRef.current.shift();
    if (!nextItem) return;

    const currentSnap = snapshotRef.current;
    const currentCfg = configDataRef.current;
    if (!currentSnap || !currentCfg) return;
    const file = currentSnap.files.find((f) => f.path === nextItem.path);
    if (!file) {
      setQueueTick((n) => n + 1);
      processNextInQueue();
      return;
    }

    const hunks = parseUnifiedDiffHunks(file.patch);
    if (hunks.length === 0) {
      setQueueTick((n) => n + 1);
      processNextInQueue();
      return;
    }

    const enabledEngines = currentCfg.engines.filter((e) => e.enabled);
    if (enabledEngines.length === 0) {
      queueRef.current = [];
      return;
    }

    activeReviewPathRef.current = file.path;
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setReviewsByPath((prev) => {
      const existing = prev[file.path];
      const engineStates = enabledEngines.map((eng) => {
        const prevEng = existing?.engineStates.find((e) => e.engineId === eng.id);
        if (nextItem.forceSynthesis && prevEng?.result && !prevEng.result.error) {
          return prevEng;
        }
        return {
          engineId: eng.id,
          engineName: eng.name,
          model: eng.model,
          status: "pending" as const,
          result: nextItem.force ? undefined : prevEng?.result,
        };
      });
      return {
        ...prev,
        [file.path]: {
          reviewing: true,
          engineStates,
          synthesis:
            nextItem.force || nextItem.forceSynthesis
              ? null
              : (existing?.synthesis ?? null),
          synthesizing: null,
          synthesisError: null,
          streamError: null,
        },
      };
    });
    setQueueTick((n) => n + 1);

    let streamFailed = false;
    let finalEngines: EngineReviewResult[] = [];
    let receivedStreamError = false;

    const applyStreamEvent = (ev: ReviewStreamEvent) => {
      if (ev.type === "engine_cached") {
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          const engineStates = curr.engineStates.map((e) =>
            e.engineId === ev.engineId
              ? {
                  ...e,
                  engineName: ev.result.engineName || e.engineName,
                  model: ev.result.model || e.model,
                  status: ev.result.error ? ("error" as const) : ("cached" as const),
                  result: ev.result,
                  error: ev.result.error,
                }
              : e,
          );
          return { ...prev, [file.path]: { ...curr, engineStates } };
        });
      } else if (ev.type === "engine_batch") {
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          const engineStates = curr.engineStates.map((e) => {
            if (e.engineId !== ev.engineId) return e;
            const prevItems = e.result?.items ?? [];
            const mergedMap = new Map(prevItems.map((it) => [it.hunk, it]));
            for (const it of ev.items) mergedMap.set(it.hunk, it);
            const partialResult: EngineReviewResult = {
              engineId: ev.engineId,
              engineName: ev.engineName,
              engineKind:
                e.result?.engineKind ??
                configDataRef.current?.engines.find((cfg) => cfg.id === ev.engineId)?.kind ??
                "builtin-cli",
              model: ev.model,
              items: Array.from(mergedMap.values()),
              context: ev.context,
              updatedAt: Date.now(),
            };
            return {
              ...e,
              engineName: ev.engineName || e.engineName,
              model: ev.model || e.model,
              status: "running" as const,
              batchDone: ev.done,
              batchTotal: ev.total,
              result: partialResult,
              error: undefined,
            };
          });
          return { ...prev, [file.path]: { ...curr, engineStates } };
        });
      } else if (ev.type === "engine_done") {
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          const engineStates = curr.engineStates.map((e) =>
            e.engineId === ev.engineId
              ? {
                  ...e,
                  engineName: ev.result.engineName || e.engineName,
                  model: ev.result.model || e.model,
                  status: "done" as const,
                  result: ev.result,
                  error: undefined,
                }
              : e,
          );
          return { ...prev, [file.path]: { ...curr, engineStates } };
        });
      } else if (ev.type === "engine_error") {
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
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
          return { ...prev, [file.path]: { ...curr, engineStates } };
        });
      } else if (ev.type === "synthesis_cached" || ev.type === "synthesis_done") {
        const synResult: SynthesizedReviewResult = ev.result;
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          return {
            ...prev,
            [file.path]: {
              ...curr,
              synthesis: synResult,
              synthesizing: null,
              synthesisError: null,
            },
          };
        });
      } else if (ev.type === "synthesis_start") {
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          return {
            ...prev,
            [file.path]: {
              ...curr,
              synthesizing: {
                engineId: ev.synthesizerEngineId,
                engineName: ev.synthesizerName,
              },
              synthesisError: null,
            },
          };
        });
      } else if (ev.type === "synthesis_error") {
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          return {
            ...prev,
            [file.path]: {
              ...curr,
              synthesizing: null,
              synthesisError: ev.error,
            },
          };
        });
      } else if (ev.type === "done") {
        finalEngines = ev.engines;
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          const byId = new Map(ev.engines.map((r) => [r.engineId, r]));
          const isLoadBalance = configDataRef.current?.config.mode === "load_balance";
          const engineStates = curr.engineStates
            .filter((e) => !isLoadBalance || byId.has(e.engineId) || e.status !== "pending")
            .map((e) => {
              const res = byId.get(e.engineId);
              if (!res) return e;
              return {
                ...e,
                engineName: res.engineName || e.engineName,
                model: res.model || e.model,
                status: res.error ? ("error" as const) : ("done" as const),
                result: res,
                error: res.error,
              };
            });
          return {
            ...prev,
            [file.path]: {
              ...curr,
              reviewing: false,
              synthesizing: null,
              synthesis: ev.synthesis ?? (curr.synthesisError ? null : curr.synthesis),
              engineStates,
            },
          };
        });
      } else if (ev.type === "error") {
        receivedStreamError = true;
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          return {
            ...prev,
            [file.path]: {
              ...curr,
              reviewing: false,
              synthesizing: null,
              streamError: ev.error,
            },
          };
        });
      }
    };

    void streamMrReview(
      token,
      {
        canonicalUrl: currentSnap.canonicalUrl,
        baseSha: currentSnap.base.sha,
        headSha: currentSnap.head.sha,
        path: file.path,
        isLfs: Boolean(file.isLfsPointer || file.lfs === "expanded"),
        force: nextItem.force,
        forceSynthesis: nextItem.forceSynthesis,
        file,
      },
      {
        signal: controller.signal,
        onEvent: applyStreamEvent,
      },
    )
      .catch((err) => {
        if (controller.signal.aborted) return;
        streamFailed = true;
        const msg = err instanceof Error ? err.message : String(err);
        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr) return prev;
          return {
            ...prev,
            [file.path]: {
              ...curr,
              reviewing: false,
              synthesizing: null,
              streamError: msg,
            },
          };
        });
      })
      .finally(() => {
        const wasAborted = controller.signal.aborted;
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
        if (activeReviewPathRef.current === file.path) {
          activeReviewPathRef.current = null;
        }

        setReviewsByPath((prev) => {
          const curr = prev[file.path];
          if (!curr || !curr.reviewing) return prev;
          return { ...prev, [file.path]: { ...curr, reviewing: false, synthesizing: null } };
        });

        if (!wasAborted) {
          const allEnginesFailed =
            finalEngines.length > 0 && finalEngines.every((e) => Boolean(e.error));
          if (streamFailed || receivedStreamError || allEnginesFailed) {
            consecutiveFailuresRef.current += 1;
            if (consecutiveFailuresRef.current >= 3) {
              queueRef.current = [];
              setPaused(true);
              pausedRef.current = true;
              setAutoPaused(true);
            }
          } else if (finalEngines.some((e) => !e.error)) {
            consecutiveFailuresRef.current = 0;
            setAutoPaused(false);
          }
          setQueueTick((n) => n + 1);
          processNextInQueue();
        } else {
          setQueueTick((n) => n + 1);
        }
      });
  }, [token]);

  const enqueueReviewFiles = useCallback(
    (items: QueueItem[], prioritizeFront = false) => {
      if (items.length === 0) return;
      const existingPaths = new Set(queueRef.current.map((q) => q.path));
      for (const item of items) {
        if (item.path === activeReviewPathRef.current && !item.force && !item.forceSynthesis) {
          continue;
        }
        if (existingPaths.has(item.path)) {
          if (prioritizeFront) {
            queueRef.current = [
              item,
              ...queueRef.current.filter((q) => q.path !== item.path),
            ];
          }
          continue;
        }
        if (prioritizeFront) queueRef.current.unshift(item);
        else queueRef.current.push(item);
        existingPaths.add(item.path);
      }
      setQueueTick((n) => n + 1);
      if (!pausedRef.current) {
        processNextInQueue();
      }
    },
    [processNextInQueue],
  );

  const enqueueRemainingUncachedFiles = useCallback(
    (snap: MrSnapshot, hydrated: Record<string, FileReviewRuntimeState>, cfg: MrConfigResponse) => {
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0) return;
      const candidates: QueueItem[] = [];
      const ordered = filterAndSortMrFiles({
        files: snap.files,
        readPaths: readPathsRef.current,
        searchQuery: "",
        unreadOnly: false,
        hidePureMove: false,
        sortByChurn: false,
        viewMode,
      }).orderedPaths;

      const selectedFirst = selectedPathRef.current;
      const sortedPaths = selectedFirst && ordered.includes(selectedFirst)
        ? [selectedFirst, ...ordered.filter((p) => p !== selectedFirst)]
        : ordered;

      const isLoadBalance = cfg.config.mode === "load_balance";
      for (const filePath of sortedPaths) {
        const file = snap.files.find((f) => f.path === filePath);
        if (!file || isPureMoveFile(file)) continue;
        if (parseUnifiedDiffHunks(file.patch).length === 0) continue;
        const existing = hydrated[filePath];
        const hasEngineSuccess = (id: string) =>
          existing?.engineStates.some(
            (es) => es.engineId === id && es.result && !es.result.error,
          ) ?? false;
        const allCovered = isLoadBalance
          ? Boolean(existing && enabledIds.some((id) => hasEngineSuccess(id)))
          : Boolean(
              existing &&
                enabledIds.every((id) => hasEngineSuccess(id)) &&
                (!cfg.config.synthesizer_enabled || Boolean(existing.synthesis)),
            );
        if (!allCovered) {
          candidates.push({ path: filePath });
        }
      }
      enqueueReviewFiles(candidates, false);
    },
    [enqueueReviewFiles, viewMode],
  );

  const executeLoadMr = useCallback(
    async (rawUrl: string, refresh: boolean, allowNativePrompt = true) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;

      stopReviewQueue();
      consecutiveFailuresRef.current = 0;
      setAutoPaused(false);
      setPaused(false);
      pausedRef.current = false;

      if (refresh) setRefreshingMr(true);
      else setLoadingMr(true);
      setLoadError(null);
      setInfoNotice(null);

      try {
        const res = await loadMr(token, { url: trimmed, refresh });
        const latestConfig = (await refreshConfig()) ?? configDataRef.current;

        lastLoadedStateRef.current = res.state;
        setSnapshot(res.snapshot);
        snapshotRef.current = res.snapshot;
        setFingerprints(res.fingerprints);
        fingerprintsRef.current = res.fingerprints;
        setRepoFound(res.repoFound);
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

        if (latestConfig?.config.enabled && latestConfig.config.auto_review) {
          enqueueRemainingUncachedFiles(res.snapshot, hydrated, latestConfig);
        }
      } catch (err) {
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
        setLoadingMr(false);
        setRefreshingMr(false);
      }
    },
    [
      token,
      stopReviewQueue,
      refreshConfig,
      enqueueRemainingUncachedFiles,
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
    const activeUnread = snapshot.files.filter((f) => !readPaths.has(f.path));
    if (activeUnread.length > 0) {
      return filterAndSortMrFiles({
        files: activeUnread,
        readPaths,
        searchQuery,
        unreadOnly: false,
        hidePureMove,
        sortByChurn,
        viewMode,
      });
    }
    return filterAndSortMrFiles({
      files: snapshot.files,
      readPaths,
      searchQuery,
      unreadOnly,
      hidePureMove,
      sortByChurn,
      viewMode,
    });
  }, [snapshot, readPaths, searchQuery, unreadOnly, hidePureMove, sortByChurn, viewMode]);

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
      setPaused(false);
      pausedRef.current = false;
      setAutoPaused(false);
      consecutiveFailuresRef.current = 0;
      enqueueReviewFiles(
        [
          {
            path: filePath,
            force: opts?.force,
            forceSynthesis: opts?.forceSynthesis,
          },
        ],
        true,
      );
    },
    [enqueueReviewFiles],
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

  // Keyboard shortcuts: / search, J next file, K prev file, R toggle read
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (subView !== "review" || authDialog !== null) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableEventTarget(e.target)) {
        if (e.key === "Escape") {
          (e.target as HTMLElement).blur();
        }
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === "j" && orderedPaths.length > 0) {
        e.preventDefault();
        const idx = selectedPathRef.current ? orderedPaths.indexOf(selectedPathRef.current) : -1;
        const nextIdx = idx < 0 ? 0 : Math.min(orderedPaths.length - 1, idx + 1);
        setSelectedPath(orderedPaths[nextIdx]);
        return;
      }
      if (lower === "k" && orderedPaths.length > 0) {
        e.preventDefault();
        const idx = selectedPathRef.current ? orderedPaths.indexOf(selectedPathRef.current) : 0;
        const prevIdx = idx <= 0 ? 0 : idx - 1;
        setSelectedPath(orderedPaths[prevIdx]);
        return;
      }
      if (lower === "r" && selectedPathRef.current) {
        e.preventDefault();
        void handleToggleRead(selectedPathRef.current);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [subView, authDialog, orderedPaths, handleToggleRead]);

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
    if (paused) {
      setPaused(false);
      pausedRef.current = false;
      setAutoPaused(false);
      consecutiveFailuresRef.current = 0;
      if (queueRef.current.length > 0) {
        processNextInQueue();
      } else if (snapshot && configData) {
        enqueueRemainingUncachedFiles(snapshot, reviewsByPathRef.current, configData);
      }
    } else {
      setPaused(true);
      pausedRef.current = true;
      if (activeAbortRef.current) {
        const currentActive = activeReviewPathRef.current;
        activeAbortRef.current.abort();
        activeAbortRef.current = null;
        if (currentActive) {
          queueRef.current.unshift({ path: currentActive });
        }
        activeReviewPathRef.current = null;
      }
      setQueueTick((n) => n + 1);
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

  const enabledEngines = useMemo(
    () => configData?.engines.filter((e) => e.enabled) ?? [],
    [configData],
  );

  const reviewableCount = useMemo(() => {
    if (!snapshot) return 0;
    return snapshot.files.filter(
      (f) => !isPureMoveFile(f) && parseUnifiedDiffHunks(f.patch).length > 0,
    ).length;
  }, [snapshot]);

  const reviewedCount = useMemo(() => {
    if (!snapshot) return 0;
    let count = 0;
    for (const file of snapshot.files) {
      if (isPureMoveFile(file) || parseUnifiedDiffHunks(file.patch).length === 0) continue;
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
  }, [snapshot, reviewsByPath, queueTick]);

  const activeRunningEngines = useMemo(() => {
    if (!activeReviewPathRef.current) return [];
    const st = reviewsByPath[activeReviewPathRef.current];
    if (!st) return [];
    return st.engineStates
      .filter((e) => e.status === "running" || e.status === "pending")
      .map((e) => e.engineName);
  }, [reviewsByPath, queueTick]);

  const isQueueActive =
    activeReviewPathRef.current !== null || queueRef.current.length > 0;

  return (
    <div class="mr-workspace">
      {/* Top Bar */}
      <header class="mr-topbar">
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
              disabled={loadingMr || refreshingMr || !urlInput.trim()}
            >
              {loadingMr ? t("mrLoadingBtn") : t("mrLoadBtn")}
            </button>
            {snapshot && (
              <button
                type="button"
                class="btn"
                disabled={loadingMr || refreshingMr}
                onClick={() => void executeLoadMr(snapshot.canonicalUrl, true)}
              >
                {refreshingMr ? t("mrRefreshingBtn") : t("mrRefreshBtn")}
              </button>
            )}
          </form>
        </div>

        <div class="mr-topbar-right">
          <div class="theme-segmented" role="group">
            <button
              type="button"
              class={`theme-seg-btn ${subView === "review" ? "active" : ""}`}
              onClick={() => setSubView("review")}
            >
              {t("mrSubViewReview")}
            </button>
            <button
              type="button"
              class={`theme-seg-btn ${subView === "settings" ? "active" : ""}`}
              onClick={() => setSubView("settings")}
            >
              {t("mrSubViewSettings")}
            </button>
          </div>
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
          }}
          onConfigSaved={onConfigInitialized}
        />
      ) : (
        <div class="mr-review-shell">
          {/* Snapshot metadata + AI Review progress bar */}
          {snapshot && (
            <div class="mr-meta-and-status">
              <div class="mr-snapshot-meta">
                <span class="badge custom">
                  {snapshot.platform === "github" ? "GitHub PR" : "GitLab MR"} #{snapshot.iid}
                </span>
                <strong class="mr-snapshot-title">{snapshot.title}</strong>
                <span class="mr-snapshot-shas mono">
                  {snapshot.base.sha.slice(0, 7)}..{snapshot.head.sha.slice(0, 7)}
                </span>
                <span class="badge">
                  {snapshot.source === "local-git"
                    ? t("mrSourceLocal")
                    : snapshot.source === "hybrid"
                      ? t("mrSourceHybrid")
                      : t("mrSourceRemote")}
                </span>
                <span
                  class={`badge ${repoFound ? "enabled" : ""}`}
                  title={repoFound ? t("mrRepoFound") : t("mrRepoNotFound")}
                >
                  {repoFound ? t("mrRepoFound") : t("mrRepoNotFound")}
                </span>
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

              <div class="mr-status-bar">
                <div class="mr-status-bar-left">
                  <span class="badge">
                    {t("mrStatusBarFiles", {
                      done: reviewedCount,
                      total: reviewableCount,
                    })}
                  </span>
                  <span class="badge">
                    {t("mrStatusBarRead", {
                      read: readPaths.size,
                      total: snapshot.files.length,
                    })}
                  </span>
                  {autoPaused ? (
                    <span class="badge warn">{t("mrStatusBarAutoPaused")}</span>
                  ) : paused ? (
                    <span class="badge warn">{t("mrStatusBarPaused")}</span>
                  ) : activeRunningEngines.length > 0 ? (
                    <span class="badge custom">
                      <span class="mr-mini-spinner" aria-hidden="true" />{" "}
                      {t("mrStatusBarActiveEngines", {
                        engines: activeRunningEngines.join(", "),
                      })}
                    </span>
                  ) : !configData?.config.enabled ? (
                    <span class="field-hint">{t("mrStatusBarDisabled")}</span>
                  ) : (
                    <span class="field-hint">{t("mrStatusBarIdle")}</span>
                  )}
                </div>

                <div class="mr-status-bar-actions">
                  {configData?.config.enabled && enabledEngines.length > 0 && (
                    <>
                      {(isQueueActive || paused) && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={handleTogglePause}
                        >
                          {paused ? t("mrResumeBtn") : t("mrPauseBtn")}
                        </button>
                      )}
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={isQueueActive && !paused}
                        onClick={() => {
                          setPaused(false);
                          pausedRef.current = false;
                          setAutoPaused(false);
                          consecutiveFailuresRef.current = 0;
                          if (configData) {
                            enqueueRemainingUncachedFiles(
                              snapshot,
                              reviewsByPathRef.current,
                              configData,
                            );
                          }
                        }}
                      >
                        {t("mrReviewAllBtn")}
                      </button>
                    </>
                  )}
                  <button type="button" class="btn btn-sm" onClick={handleNextRiskJump}>
                    {t("mrNextRiskBtn")}
                  </button>
                </div>
              </div>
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

          {refreshSummary && (
            <div class="notice info mr-top-banner">
              <span>{t("mrRefreshBanner", refreshSummary as unknown as Record<string, number>)}</span>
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
              <div class="card mr-empty-card">
                <h2 class="card-title">{t("mrLoadPromptTitle")}</h2>
                <p class="card-subtitle" style={{ marginTop: "6px" }}>
                  {t("mrLoadPromptDesc")}
                </p>
              </div>
            </div>
          ) : (
            <div class="mr-split-pane">
              <FileTreeSidebar
                files={snapshot.files}
                selectedPath={selectedPath}
                readPaths={readPaths}
                riskByPath={riskByPath}
                reviewingPaths={reviewingPaths}
                searchQuery={searchQuery}
                unreadOnly={unreadOnly}
                hidePureMove={hidePureMove}
                sortByChurn={sortByChurn}
                viewMode={viewMode}
                searchInputRef={searchInputRef}
                t={t}
                onSelectFile={(p) => setSelectedPath(p)}
                onToggleRead={(p) => void handleToggleRead(p)}
                onSearchChange={setSearchQuery}
                onUnreadOnlyChange={setUnreadOnly}
                onHidePureMoveChange={setHidePureMove}
                onSortByChurnChange={setSortByChurn}
                onViewModeChange={setViewMode}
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
                  aiEnabled={Boolean(configData?.config.enabled && enabledEngines.length > 0)}
                  synthesizerEnabled={Boolean(configData?.config.synthesizer_enabled)}
                  diffMode={diffMode}
                  wrapLines={wrapLines}
                  t={t}
                  onDiffModeChange={setDiffMode}
                  onWrapLinesChange={setWrapLines}
                  onToggleRead={(p) => void handleToggleRead(p)}
                  onReviewFile={handleReviewFile}
                  onRetryLfsExpand={(p) => void expandLfs(p)}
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
