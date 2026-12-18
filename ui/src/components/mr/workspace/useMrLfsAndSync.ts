import { batch } from "@preact/signals";
import { useCallback, useEffect } from "preact/hooks";
import {
  expandMrLfsFile,
  extractMrAuthRequiredPayload,
  saveMrAuthToken,
  syncMrLocalRepo,
} from "../../../api";
import type {
  MrAuthRequiredErrorPayload,
  MrConfigResponse,
  MrLocalRepoStatus,
  TranslateFn,
} from "../../../types";
import type { MrWorkspaceStore } from "./mrSignals";

export function useMrLfsAndSync(params: {
  store: MrWorkspaceStore;
  token: string;
  t: TranslateFn;
  refreshConfig: () => Promise<MrConfigResponse | null>;
  executeLoadMr: (rawUrl: string, refresh: boolean, allowNativePrompt?: boolean) => Promise<void>;
  handleAuthRequired: (
    authPayload: MrAuthRequiredErrorPayload,
    retryFn: () => Promise<void>,
    allowNativePrompt?: boolean,
  ) => Promise<void>;
}) {
  const { store, token, t, refreshConfig, executeLoadMr, handleAuthRequired } = params;

  const expandLfs = useCallback(
    async (filePath: string, allowNativePrompt = true) => {
      const snap = store.snapshot.peek();
      if (!snap) return;
      const target = snap.files.find((f) => f.path === filePath);
      if (!target) return;

      batch(() => {
        const prevPointers = store.pointerFilesByPath.peek();
        if (!prevPointers[filePath]) {
          store.pointerFilesByPath.value = { ...prevPointers, [filePath]: target };
        }
        store.lfsStates.value = {
          ...store.lfsStates.peek(),
          [filePath]: { expanding: true, error: null },
        };
      });

      try {
        const res = await expandMrLfsFile(token, {
          canonicalUrl: snap.canonicalUrl,
          baseSha: snap.base.sha,
          headSha: snap.head.sha,
          path: filePath,
        });

        batch(() => {
          const prevSnap = store.snapshot.peek();
          if (prevSnap && prevSnap.canonicalUrl === snap.canonicalUrl) {
            store.snapshot.value = {
              ...prevSnap,
              files: prevSnap.files.map((f) => (f.path === filePath ? res.file : f)),
            };
          }
          store.fingerprints.value = { ...store.fingerprints.peek(), [filePath]: res.fingerprint };
          store.lfsStates.value = {
            ...store.lfsStates.peek(),
            [filePath]: { expanding: false, error: null },
          };

          const loadedState = store.refs.lastLoadedState;
          if (loadedState) {
            const engineNameMap = new Map<string, string>();
            for (const eng of store.configData.peek()?.engines ?? []) {
              engineNameMap.set(eng.id, eng.name);
            }
            const matchedEngines = loadedState.engineReviews.filter(
              (r) => r.path === filePath && r.fingerprint === res.fingerprint && r.isLfs,
            );
            const matchedSyn = loadedState.syntheses.find(
              (s) => s.path === filePath && s.fingerprint === res.fingerprint && s.isLfs,
            );
            if (matchedEngines.length > 0 || matchedSyn) {
              const prevReviews = store.reviewsByPath.peek();
              const curr = prevReviews[filePath];
              if (
                !curr ||
                (!curr.reviewing &&
                  !curr.engineStates.some((e) => e.status === "done" || e.status === "running"))
              ) {
                store.reviewsByPath.value = {
                  ...prevReviews,
                  [filePath]: {
                    reviewing: false,
                    engineStates: matchedEngines.map((r) => ({
                      engineId: r.engineId,
                      engineName:
                        r.result.engineName || engineNameMap.get(r.engineId) || r.engineId,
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
              }
            }
          }
        });
      } catch (err) {
        const authPayload = extractMrAuthRequiredPayload(err);
        if (authPayload) {
          store.lfsStates.value = {
            ...store.lfsStates.peek(),
            [filePath]: { expanding: false, error: authPayload.message },
          };
          await handleAuthRequired(
            authPayload,
            () => expandLfs(filePath, false),
            allowNativePrompt,
          );
          return;
        }
        store.lfsStates.value = {
          ...store.lfsStates.peek(),
          [filePath]: {
            expanding: false,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
    [store, token, handleAuthRequired],
  );

  const selectedFile = store.selectedFile.value;
  useEffect(() => {
    if (!selectedFile) return;
    if (selectedFile.isLfsPointer && selectedFile.lfs !== "expanded") {
      const state = store.lfsStates.peek()[selectedFile.path];
      if (!state?.expanding && !state?.error) {
        void expandLfs(selectedFile.path);
      }
    }
  }, [store, selectedFile, expandLfs]);

  const handleLocalPullRebase = useCallback(async () => {
    const snap = store.snapshot.peek();
    if (!snap || store.localSyncBusy.peek()) return;
    batch(() => {
      store.localSyncBusy.value = true;
      store.localSyncError.value = null;
    });
    try {
      const res = await syncMrLocalRepo(token, {
        canonicalUrl: snap.canonicalUrl,
        action: "pull_rebase",
      });
      if (res.localRepoStatus) {
        const nextStatus: MrLocalRepoStatus = res.localRepoStatus;
        const prevSnap = store.snapshot.peek();
        if (prevSnap && prevSnap.canonicalUrl === snap.canonicalUrl) {
          store.snapshot.value = { ...prevSnap, localRepoStatus: nextStatus };
        }
      }
      if (res.ok) {
        store.infoNotice.value = t("mrLocalSyncSuccess");
        void executeLoadMr(snap.canonicalUrl, true);
        return;
      }
      const errText = res.dirty
        ? t("mrLocalSyncErrDirty")
        : res.conflicted
          ? t("mrLocalSyncErrConflict", { detail: res.error || res.output || "" })
          : res.error || res.output || t("mrLocalSyncErrGeneric");
      store.localSyncError.value = errText;
    } catch (err) {
      store.localSyncError.value =
        err instanceof Error ? err.message : t("mrLocalSyncErrGeneric");
    } finally {
      store.localSyncBusy.value = false;
    }
  }, [store, token, executeLoadMr, t]);

  const handlePatSubmit = useCallback(
    async (e: Event) => {
      e.preventDefault();
      const pending = store.authDialog.peek();
      const tok = store.patInput.peek().trim();
      if (!pending || !tok) return;
      batch(() => {
        store.patSubmitting.value = true;
        store.patError.value = null;
      });
      try {
        await saveMrAuthToken(token, { host: pending.auth.host, token: tok });
        await refreshConfig();
        batch(() => {
          store.authDialog.value = null;
          store.patInput.value = "";
        });
        await pending.retry();
      } catch (err) {
        store.patError.value = err instanceof Error ? err.message : String(err);
      } finally {
        store.patSubmitting.value = false;
      }
    },
    [store, token, refreshConfig],
  );

  return {
    expandLfs,
    handleLocalPullRebase,
    handlePatSubmit,
  };
}
