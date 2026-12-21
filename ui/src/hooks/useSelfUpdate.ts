import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { applySelfUpdate, checkForUpdate, fetchUpdateStatus, restartUiServer } from "../api";
import type { UiUpdateJob, UpdateCheckResponse, UpdateSseEventPayload } from "../types";

/** Manages self-update check, apply, SSE progress, and restart state. */
export function useSelfUpdate(token: string, initialized: boolean) {
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResponse | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateCheckError, setUpdateCheckError] = useState<string | null>(null);
  const [updateStarting, setUpdateStarting] = useState(false);
  const [updateJob, setUpdateJob] = useState<UiUpdateJob | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const initialUpdateCheckedRef = useRef(false);
  const updateEventRevision = useRef(0);
  const nextRequestId = useRef(0);
  const latestAppliedRequestId = useRef(0);

  // A snapshot can only replace the job if no SSE event or newer request has
  // already supplied newer job state since the snapshot request started.
  const beginSnapshot = useCallback(() => {
    const revision = updateEventRevision.current;
    const requestId = ++nextRequestId.current;
    return () => {
      if (revision !== updateEventRevision.current || requestId < latestAppliedRequestId.current) {
        return false;
      }
      latestAppliedRequestId.current = requestId;
      return true;
    };
  }, []);

  const handleUpdateSseEvent = useCallback((raw: UpdateSseEventPayload) => {
    updateEventRevision.current += 1;
    setUpdateJob((prev) => {
      const nextId = raw.jobId || prev?.id || "live";
      const isNewJob = Boolean(raw.jobId && prev?.id && raw.jobId !== prev.id);
      const baseLogs = isNewJob ? [] : [...(prev?.logs ?? [])];
      const line = raw.logLine || (raw.status === "running" && raw.message ? raw.message : undefined);
      if (line && baseLogs[baseLogs.length - 1] !== line) {
        baseLogs.push(line);
      }
      const result = raw.result !== undefined ? raw.result : isNewJob ? null : (prev?.result ?? null);
      const nextLogs =
        result && Array.isArray(result.logs) && result.logs.length > 0
          ? result.logs
          : baseLogs;
      const nextStatus =
        raw.status ||
        (raw.stage === "completed" ? "completed" : raw.stage === "failed" ? "failed" : "running");
      const nextStage = raw.stage || prev?.stage || "checking";
      const nextStartedAt =
        raw.startedAt ||
        (isNewJob ? raw.timestamp : prev?.startedAt) ||
        raw.timestamp ||
        new Date().toISOString();
      const stageChanged = !prev || isNewJob || (raw.stage !== undefined && raw.stage !== prev.stage);
      const nextStageStartedAt =
        raw.stageStartedAt ||
        (stageChanged ? raw.timestamp || new Date().toISOString() : prev?.stageStartedAt || nextStartedAt);
      const nextStages = Array.isArray(raw.stages)
        ? raw.stages
        : isNewJob
          ? undefined
          : prev?.stages;
      const nextTarget =
        raw.targetVersion !== undefined
          ? raw.targetVersion
          : isNewJob
            ? null
            : (prev?.targetVersion ?? null);
      return {
        id: nextId,
        status: nextStatus,
        stage: nextStage,
        stageStartedAt: nextStageStartedAt,
        message: raw.message || prev?.message || "",
        startedAt: nextStartedAt,
        finishedAt:
          nextStatus === "completed" || nextStatus === "failed"
            ? (raw.finishedAt ?? raw.timestamp ?? new Date().toISOString())
            : null,
        targetVersion: nextTarget,
        ...(nextStages ? { stages: nextStages } : {}),
        logs: nextLogs,
        result,
        error:
          raw.error !== undefined
            ? raw.error
            : nextStatus === "failed"
              ? (raw.message || prev?.error || null)
              : null,
      };
    });
  }, []);

  const refreshUpdateStatus = useCallback(async () => {
    const acceptSnapshot = beginSnapshot();
    try {
      const res = await fetchUpdateStatus(token);
      if (!acceptSnapshot()) return;
      setUpdateJob((prev) => {
        if (res.job) return res.job;
        return prev?.status === "running" ? null : prev;
      });
    } catch {
      // Silent resync: keep current local state on transient network errors.
    }
  }, [token, beginSnapshot]);

  const handleCheckUpdate = useCallback(
    async (force = true) => {
      const acceptSnapshot = beginSnapshot();
      setUpdateChecking(true);
      setUpdateCheckError(null);
      try {
        const res = await checkForUpdate(token, { force });
        setUpdateInfo(res);
        if (res.job && acceptSnapshot()) {
          setUpdateJob(res.job);
        }
        if (res.updateAvailable) {
          setUpdateBannerDismissed(false);
        }
      } catch (err) {
        setUpdateCheckError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpdateChecking(false);
      }
    },
    [token, beginSnapshot],
  );

  const handleApplyUpdate = useCallback(async () => {
    const acceptSnapshot = beginSnapshot();
    setUpdateStarting(true);
    setUpdateCheckError(null);
    setRestartError(null);
    try {
      const res = await applySelfUpdate(token);
      if (res.job && acceptSnapshot()) {
        setUpdateJob(res.job);
      }
    } catch (err) {
      if (!acceptSnapshot()) return;
      const msg = err instanceof Error ? err.message : String(err);
      setUpdateJob((prev) => ({
        id: prev?.id || "error",
        status: "failed",
        stage: "failed",
        message: msg,
        startedAt: prev?.startedAt || new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        targetVersion: prev?.targetVersion ?? updateInfo?.targetVersion ?? null,
        logs: prev?.logs ?? [],
        result: null,
        error: msg,
      }));
    } finally {
      setUpdateStarting(false);
    }
  }, [token, updateInfo?.targetVersion, beginSnapshot]);

  const handleRestartToApply = useCallback(async () => {
    setRestartError(null);
    setRestarting(true);
    const macHost = window.webkit?.messageHandlers?.openbatonHost;
    if (macHost && typeof macHost.postMessage === "function") {
      try {
        macHost.postMessage({ action: "restartServer" });
      } catch (err) {
        setRestarting(false);
        setRestartError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    try {
      const res = await restartUiServer(token);
      if (res?.url) {
        window.location.replace(res.url);
        return;
      }
      setRestarting(false);
      setRestartError("Missing redirect URL from restart endpoint");
    } catch (err) {
      setRestarting(false);
      setRestartError(err instanceof Error ? err.message : String(err));
    }
  }, [token]);

  const dismissUpdateBanner = useCallback(() => {
    setUpdateBannerDismissed(true);
  }, []);

  useEffect(() => {
    if (!initialized || initialUpdateCheckedRef.current) return;
    initialUpdateCheckedRef.current = true;
    const acceptSnapshot = beginSnapshot();
    checkForUpdate(token)
      .then((res) => {
        setUpdateInfo(res);
        if (res.job && acceptSnapshot()) {
          setUpdateJob(res.job);
        }
      })
      .catch(() => {
        // Silent background check: ignore network/registry failures on mount.
      });
  }, [initialized, token, beginSnapshot]);

  return {
    updateInfo,
    updateChecking,
    updateCheckError,
    updateStarting,
    updateJob,
    updateBannerDismissed,
    restarting,
    restartError,
    handleUpdateSseEvent,
    refreshUpdateStatus,
    handleCheckUpdate,
    handleApplyUpdate,
    handleRestartToApply,
    dismissUpdateBanner,
  };
}
