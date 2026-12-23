import { batch } from "@preact/signals";
import { useCallback, useEffect } from "preact/hooks";
import {
  deleteMrComment,
  exportMrCommentsMarkdown,
  fetchMrConfig,
  markMrFileRead,
  saveMrComment,
  saveMrConfig,
} from "../../../api";
import type { MrConfigResponse, SaveMrCommentRequest, TranslateFn } from "../../../types";
import {
  clampDiffFontSize,
  localPrefsToServerConfig,
  serverConfigToLocalPrefs,
  writeMrViewPrefs,
  type MrViewPrefsLocal,
} from "../viewPrefs";
import { copyTextFallback } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";

export function useMrPersistence(params: {
  store: MrWorkspaceStore;
  token: string;
  mainSidebarCollapsed: boolean;
  t: TranslateFn;
  onHydrateMainSidebarCollapsed?: (collapsed: boolean) => void;
}) {
  const { store, token, mainSidebarCollapsed, t, onHydrateMainSidebarCollapsed } = params;

  const scheduleServerViewPrefsSync = useCallback(() => {
    if (store.refs.viewPrefsSyncTimer !== null) {
      window.clearTimeout(store.refs.viewPrefsSyncTimer);
    }
    store.refs.viewPrefsSyncTimer = window.setTimeout(() => {
      store.refs.viewPrefsSyncTimer = null;
      const payload = localPrefsToServerConfig(store.refs.viewPrefs);
      const seq = ++store.refs.viewPrefsSaveSeq;
      void saveMrConfig(token, { mr: payload })
        .then((updated) => {
          if (store.refs.viewPrefsSaveSeq !== seq) return;
          const prev = store.configData.peek();
          store.configData.value = prev
            ? {
                ...updated,
                config: {
                  ...updated.config,
                  diff_font_size: store.refs.viewPrefs.diffFontSize,
                  view_prefs: localPrefsToServerConfig(store.refs.viewPrefs).view_prefs,
                },
              }
            : updated;
        })
        .catch(() => {
          // keep localStorage state; user can adjust again or save in settings
        });
    }, 300);
  }, [store, token]);

  const applyLocalPrefsToState = useCallback(
    (patch: Partial<MrViewPrefsLocal>) => {
      batch(() => {
        if (patch.riskReview !== undefined) store.riskReviewEnabled.value = patch.riskReview;
        if (patch.diffMode !== undefined) store.diffMode.value = patch.diffMode;
        if (patch.wrapLines !== undefined) store.wrapLines.value = patch.wrapLines;
        if (patch.diffFontSize !== undefined) store.diffFontSize.value = patch.diffFontSize;
        if (patch.viewMode !== undefined) store.viewMode.value = patch.viewMode;
        if (patch.unreadOnly !== undefined) store.unreadOnly.value = patch.unreadOnly;
        if (patch.hidePureMove !== undefined) store.hidePureMove.value = patch.hidePureMove;
        if (patch.hideFunnelFiltered !== undefined) {
          store.hideFunnelFiltered.value = patch.hideFunnelFiltered;
        }
        if (patch.sortByChurn !== undefined) store.sortByChurn.value = patch.sortByChurn;
        if (patch.sidebarWidth !== undefined) store.sidebarWidth.value = patch.sidebarWidth;
        if (patch.showNoneFindings !== undefined) {
          store.showNoneFindings.value = patch.showNoneFindings;
        }
      });
    },
    [store],
  );

  const updateViewPref = useCallback(
    (patch: Partial<MrViewPrefsLocal>) => {
      const next = writeMrViewPrefs({ ...store.refs.viewPrefs, ...patch });
      store.refs.viewPrefs = {
        ...next,
        mainSidebarCollapsed:
          patch.mainSidebarCollapsed ?? store.refs.viewPrefs.mainSidebarCollapsed,
      };
      for (const key of Object.keys(patch) as Array<keyof MrViewPrefsLocal>) {
        store.refs.dirtyViewPrefs.add(key);
      }
      applyLocalPrefsToState(patch);
      if (patch.riskReview !== undefined && Object.keys(patch).length === 1) return;

      const serverPatch = localPrefsToServerConfig(store.refs.viewPrefs);
      const prev = store.configData.peek();
      if (prev) {
        store.configData.value = {
          ...prev,
          config: {
            ...prev.config,
            diff_font_size: serverPatch.diff_font_size,
            view_prefs: serverPatch.view_prefs,
          },
        };
      }
      scheduleServerViewPrefsSync();
    },
    [store, applyLocalPrefsToState, scheduleServerViewPrefsSync],
  );

  useEffect(() => {
    if (store.refs.viewPrefs.mainSidebarCollapsed === mainSidebarCollapsed) return;
    store.refs.dirtyViewPrefs.add("mainSidebarCollapsed");
    store.refs.viewPrefs = {
      ...store.refs.viewPrefs,
      mainSidebarCollapsed,
    };
    writeMrViewPrefs({ mainSidebarCollapsed });
    const serverPatch = localPrefsToServerConfig(store.refs.viewPrefs);
    const prev = store.configData.peek();
    if (prev) {
      store.configData.value = {
        ...prev,
        config: {
          ...prev.config,
          view_prefs: serverPatch.view_prefs,
        },
      };
    }
    scheduleServerViewPrefsSync();
  }, [store, mainSidebarCollapsed, scheduleServerViewPrefsSync]);

  const refreshConfig = useCallback(async (): Promise<MrConfigResponse | null> => {
    try {
      const res = await fetchMrConfig(token);
      store.configData.value = res;

      if (!store.refs.hasHydratedServerPrefs) {
        store.refs.hasHydratedServerPrefs = true;
        const serverPatch = serverConfigToLocalPrefs(res.config);
        const filteredPatch: Partial<MrViewPrefsLocal> = {};
        for (const [k, v] of Object.entries(serverPatch) as Array<
          [keyof MrViewPrefsLocal, MrViewPrefsLocal[keyof MrViewPrefsLocal]]
        >) {
          if (v !== undefined && !store.refs.dirtyViewPrefs.has(k)) {
            (filteredPatch as Record<string, unknown>)[k] = v;
          }
        }
        if (Object.keys(filteredPatch).length > 0) {
          const merged = writeMrViewPrefs(filteredPatch);
          store.refs.viewPrefs = {
            ...merged,
            mainSidebarCollapsed:
              filteredPatch.mainSidebarCollapsed !== undefined
                ? filteredPatch.mainSidebarCollapsed
                : store.refs.viewPrefs.mainSidebarCollapsed,
          };
          applyLocalPrefsToState(filteredPatch);
          if (filteredPatch.mainSidebarCollapsed !== undefined) {
            onHydrateMainSidebarCollapsed?.(filteredPatch.mainSidebarCollapsed);
          }
        }
      }
      return res;
    } catch {
      return null;
    }
  }, [store, token, applyLocalPrefsToState, onHydrateMainSidebarCollapsed]);

  const handleDiffFontSizeChange = useCallback(
    (nextSize: number) => {
      updateViewPref({ diffFontSize: clampDiffFontSize(nextSize) });
    },
    [updateViewPref],
  );

  const handleToggleRead = useCallback(
    async (filePath: string) => {
      const snap = store.snapshot.peek();
      if (!snap) return;
      const fp = store.fingerprints.peek()[filePath] ?? "";
      const currentRead = store.readPaths.peek();
      const currentlyRead = currentRead.has(filePath);
      const nextRead = !currentlyRead;

      const nextReadSet = new Set(currentRead);
      if (nextRead) nextReadSet.add(filePath);
      else nextReadSet.delete(filePath);

      batch(() => {
        store.readPaths.value = nextReadSet;

        if (nextRead && store.selectedPath.peek() === filePath) {
          const ordered = store.orderedPaths.peek();
          const idx = ordered.indexOf(filePath);
          let nextUnread: string | null = null;
          if (idx >= 0) {
            for (let i = idx + 1; i < ordered.length; i += 1) {
              if (!nextReadSet.has(ordered[i])) {
                nextUnread = ordered[i];
                break;
              }
            }
            if (!nextUnread) {
              for (let i = 0; i < idx; i += 1) {
                if (!nextReadSet.has(ordered[i])) {
                  nextUnread = ordered[i];
                  break;
                }
              }
            }
          } else {
            nextUnread = ordered.find((p) => !nextReadSet.has(p)) ?? null;
          }
          if (!nextUnread) {
            nextUnread = snap.files.find((f) => !nextReadSet.has(f.path))?.path ?? null;
          }
          if (nextUnread) {
            store.selectedPath.value = nextUnread;
            store.infoNotice.value = null;
          }
        }
      });

      try {
        const res = await markMrFileRead(token, {
          canonicalUrl: snap.canonicalUrl,
          path: filePath,
          fingerprint: fp,
          read: nextRead,
        });
        const synced = new Set<string>();
        const fps = store.fingerprints.peek();
        for (const entry of res.readFiles) {
          if (fps[entry.path] === entry.fingerprint) {
            synced.add(entry.path);
          }
        }
        store.readPaths.value = synced;
      } catch (err) {
        const reverted = new Set(store.readPaths.peek());
        if (currentlyRead) reverted.add(filePath);
        else reverted.delete(filePath);
        batch(() => {
          store.readPaths.value = reverted;
          store.loadError.value = err instanceof Error ? err.message : String(err);
        });
      }
    },
    [store, token],
  );

  const handleSaveComment = useCallback(
    async (input: Omit<SaveMrCommentRequest, "canonicalUrl">) => {
      const snap = store.snapshot.peek();
      if (!snap) return;
      const res = await saveMrComment(token, {
        ...input,
        canonicalUrl: snap.canonicalUrl,
      });
      batch(() => {
        store.comments.value = res.comments;
        if (res.markdownPath) {
          store.markdownPath.value = res.markdownPath;
        }
        store.focusedCommentId.value = res.comment.id;
      });
    },
    [store, token],
  );

  const handleDeleteComment = useCallback(
    async (commentId: string) => {
      const snap = store.snapshot.peek();
      if (!snap) return;
      const res = await deleteMrComment(token, commentId, snap.canonicalUrl);
      batch(() => {
        store.comments.value = res.comments;
        if (res.markdownPath) {
          store.markdownPath.value = res.markdownPath;
        }
        if (store.focusedCommentId.peek() === commentId) {
          store.focusedCommentId.value = null;
        }
      });
    },
    [store, token],
  );

  const setTransientCopyFeedback = useCallback(
    (kind: "path" | "prompt") => {
      store.copyFeedback.value = kind;
      if (store.refs.copyFeedbackTimer !== null) {
        window.clearTimeout(store.refs.copyFeedbackTimer);
      }
      store.refs.copyFeedbackTimer = window.setTimeout(() => {
        store.copyFeedback.value = null;
        store.refs.copyFeedbackTimer = null;
      }, 2200);
    },
    [store],
  );

  const handleCopyMarkdownPath = useCallback(() => {
    const snap = store.snapshot.peek();
    const mdPath = store.markdownPath.peek();
    if (!snap || !mdPath) return;
    copyTextFallback(mdPath);
    setTransientCopyFeedback("path");
    void exportMrCommentsMarkdown(token, snap.canonicalUrl)
      .then((res) => {
        if (res.markdownPath) store.markdownPath.value = res.markdownPath;
      })
      .catch(() => {});
  }, [store, token, setTransientCopyFeedback]);

  const handleCopyAgentPrompt = useCallback(() => {
    const snap = store.snapshot.peek();
    const mdPath = store.markdownPath.peek();
    if (!snap || !mdPath) return;
    const prompt = t("mrAgentFixPromptText", {
      path: mdPath,
      count: store.comments.peek().length,
    });
    copyTextFallback(prompt);
    setTransientCopyFeedback("prompt");
    void exportMrCommentsMarkdown(token, snap.canonicalUrl)
      .then((res) => {
        if (res.markdownPath) store.markdownPath.value = res.markdownPath;
      })
      .catch(() => {});
  }, [store, token, t, setTransientCopyFeedback]);

  return {
    updateViewPref,
    refreshConfig,
    handleDiffFontSizeChange,
    handleToggleRead,
    handleSaveComment,
    handleDeleteComment,
    handleCopyMarkdownPath,
    handleCopyAgentPrompt,
  };
}
