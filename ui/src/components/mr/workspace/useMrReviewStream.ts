import { batch } from "@preact/signals";
import { useCallback } from "preact/hooks";
import { streamMrReview } from "../../../api";
import type {
  FileTriageEntry,
  MrConfigResponse,
  MrFileDiff,
  MrReviewEngineKind,
  MrSnapshot,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { isTrivialMoveFile, parseUnifiedDiffHunks } from "../diffUtils";
import { isFileReviewCovered } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";
import {
  applyMrReviewStreamEvent,
  type ReviewStreamReducerContext,
} from "./reviewStreamReducer";
import type { MrSessionEngineProgress } from "./types";

export function useMrReviewStream(store: MrWorkspaceStore, token: string) {
  const stopActiveReviewStream = useCallback(() => {
    store.refs.activeReviewSeq += 1;
    if (store.refs.activeReviewAbort) {
      store.refs.activeReviewAbort.abort();
      store.refs.activeReviewAbort = null;
    }
    const prev = store.reviewsByPath.peek();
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
    if (changed) {
      store.reviewsByPath.value = next;
    }
  }, [store]);

  const runReviewStream = useCallback(
    (opts: {
      scope: "mr" | "file";
      targetPaths: string[];
      singleFile?: MrFileDiff;
      priorityPath?: string;
      force?: boolean;
      forceSynthesis?: boolean;
    }) => {
      const snap = store.snapshot.peek();
      const cfg = store.configData.peek();
      if (!snap || !cfg) return;
      const enabledEngines = cfg.engines.filter((e) => e.enabled);
      if (enabledEngines.length === 0) return;

      stopActiveReviewStream();
      const seq = ++store.refs.activeReviewSeq;
      const controller = new AbortController();
      store.refs.activeReviewAbort = controller;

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

      const isLoadBalance = cfg.config.mode === "load_balance";
      const targetSet = new Set(opts.targetPaths);
      const skippedByTriage = new Set<string>();
      const triages = store.triageByPath.peek();
      if (opts.scope === "mr") {
        for (const f of snap.files) {
          if (
            isTrivialMoveFile(f) ||
            parseUnifiedDiffHunks(f.patch).length === 0 ||
            triages.get(f.path)?.skipDeepCr
          ) {
            skippedByTriage.add(f.path);
          }
        }
      }

      batch(() => {
        store.summaryDismissed.value = false;
        if (opts.scope === "mr") {
          store.funnelProgress.value = null;
        }
        store.mrReviewSession.value = {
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
        };

        const prev = store.reviewsByPath.peek();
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
        store.reviewsByPath.value = next;
      });

      const ctx: ReviewStreamReducerContext = {
        seq,
        controller,
        cfg,
        isLoadBalance,
        targetSet,
        fallbackPath,
        engineNameById: new Map(enabledEngines.map((e) => [e.id, e.name])),
        engineKindById: new Map(enabledEngines.map((e) => [e.id, e.kind])),
        seenFindingKeysByEngine: new Map(),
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
              isLfs: Boolean(
                opts.singleFile.isLfsPointer || opts.singleFile.lfs === "expanded",
              ),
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
              priorityPath: opts.priorityPath ?? store.selectedPath.peek() ?? undefined,
              skipTrivialMoves: true,
              force: opts.force,
              ...(opts.targetPaths.length > 0 ? { paths: opts.targetPaths } : {}),
            };

      void streamMrReview(token, requestBody, {
        signal: controller.signal,
        onEvent: (ev) => applyMrReviewStreamEvent(store, ctx, ev),
      })
        .catch((err) => {
          if (controller.signal.aborted || store.refs.activeReviewSeq !== seq) return;
          const msg = err instanceof Error ? err.message : String(err);
          batch(() => {
            const sess = store.mrReviewSession.peek();
            if (sess) {
              store.mrReviewSession.value = {
                ...sess,
                running: false,
                synthesizing: null,
                streamError: msg,
              };
            }
            if (fallbackPath) {
              const prev = store.reviewsByPath.peek();
              const curr = prev[fallbackPath];
              if (curr) {
                store.reviewsByPath.value = {
                  ...prev,
                  [fallbackPath]: {
                    ...curr,
                    reviewing: false,
                    synthesizing: null,
                    streamError: msg,
                  },
                };
              }
            }
          });
        })
        .finally(() => {
          if (store.refs.activeReviewAbort === controller) {
            store.refs.activeReviewAbort = null;
          }
          if (store.refs.activeReviewSeq !== seq) return;
          batch(() => {
            const sess = store.mrReviewSession.peek();
            if (sess && sess.running) {
              store.mrReviewSession.value = { ...sess, running: false, synthesizing: null };
            }
            const prev = store.reviewsByPath.peek();
            let changed = false;
            const next = { ...prev };
            for (const p of targetSet) {
              const curr = next[p];
              if (curr && (curr.reviewing || curr.synthesizing)) {
                changed = true;
                next[p] = { ...curr, reviewing: false, synthesizing: null };
              }
            }
            if (changed) store.reviewsByPath.value = next;
          });
        });
    },
    [store, token, stopActiveReviewStream],
  );

  const startHolisticMrReview = useCallback(
    (opts: { force?: boolean; priorityPath?: string } = {}) => {
      const snap = store.snapshot.peek();
      const cfg = store.configData.peek();
      if (!snap || !cfg) return;
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0) return;

      const reviewablePaths = snap.files.map((f) => f.path);
      if (reviewablePaths.length === 0) return;

      runReviewStream({
        scope: "mr",
        targetPaths: reviewablePaths,
        priorityPath: opts.priorityPath ?? store.selectedPath.peek() ?? undefined,
        force: opts.force,
      });
    },
    [store, runReviewStream],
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

  const handleReviewFile = useCallback(
    (filePath: string, opts?: { force?: boolean; forceSynthesis?: boolean }) => {
      const snap = store.snapshot.peek();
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
    [store, runReviewStream],
  );

  const handleTogglePause = useCallback(() => {
    if (store.mrReviewSession.peek()?.running) {
      stopActiveReviewStream();
      const prev = store.mrReviewSession.peek();
      if (prev) {
        store.mrReviewSession.value = { ...prev, running: false, paused: true, synthesizing: null };
      }
    } else {
      startHolisticMrReview({
        force: false,
        priorityPath: store.selectedPath.peek() ?? undefined,
      });
    }
  }, [store, stopActiveReviewStream, startHolisticMrReview]);

  return {
    stopActiveReviewStream,
    runReviewStream,
    startHolisticMrReview,
    hasUncachedReviewableFiles,
    handleReviewFile,
    handleTogglePause,
  };
}
