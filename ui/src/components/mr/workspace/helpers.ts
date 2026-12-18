import type {
  FileTriageEntry,
  MrConfigResponse,
  MrFileDiff,
  MrFunnelL1Status,
  MrLoadResponse,
  MrSnapshot,
  ReviewHunkItem,
  TranslateFn,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { classifyMoveFile, parseUnifiedDiffHunks } from "../diffUtils";
import { classifyFileFunnelStage } from "../FileTreeSidebar";
import type {
  MrFunnelProgress,
  MrLoadProgressState,
  MrResolvedL1Diagnostics,
  MrReviewSessionState,
} from "./types";

export function hydrateReviewsFromLoadResponse(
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

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return target.isContentEditable;
}

export function normalizeMrComparisonUrl(raw: string): string | null {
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

export function isSameMrUrl(
  currentCanonicalUrl: string | null | undefined,
  inputUrl: string,
): boolean {
  if (!currentCanonicalUrl) return false;
  const a = normalizeMrComparisonUrl(currentCanonicalUrl);
  const b = normalizeMrComparisonUrl(inputUrl);
  return Boolean(a && b && a === b);
}

export function formatLoadStageLabel(progress: MrLoadProgressState | null, t: TranslateFn): string {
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

export function copyTextFallback(text: string): boolean {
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

export function isFileReviewCovered(
  state: FileReviewRuntimeState | undefined,
  enabledIds: readonly string[],
  isLoadBalance: boolean,
  synthesizerEnabled: boolean,
): boolean {
  if (!state) return false;
  const hasEngineSuccess = (id: string) =>
    state.engineStates.some((es) => es.engineId === id && es.result && !es.result.error);
  if (isLoadBalance) {
    return enabledIds.some((id) => hasEngineSuccess(id));
  }
  return (
    enabledIds.every((id) => hasEngineSuccess(id)) &&
    (!synthesizerEnabled || Boolean(state.synthesis))
  );
}

export function countNonNoneItems(items: readonly ReviewHunkItem[] | undefined): number {
  if (!items) return 0;
  let n = 0;
  for (const it of items) {
    if (it.risk !== "none") n += 1;
  }
  return n;
}

export function basenameOfPath(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

export function computeFunnelInspection(
  snapshot: MrSnapshot | null,
  triageByPath: ReadonlyMap<string, FileTriageEntry>,
  t: TranslateFn,
) {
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
  const l1CategoryCounts = new Map<string, number>();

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
      const cat = triage?.category || "generated_or_noise";
      l1CategoryCounts.set(cat, (l1CategoryCounts.get(cat) ?? 0) + 1);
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
  const L1_CATEGORY_ORDER: Record<string, number> = {
    rename_or_move: 0,
    generated_or_noise: 1,
    doc_only: 2,
    custom_exclusion: 3,
  };
  const l1Breakdown = Array.from(l1CategoryCounts.entries())
    .sort(([a], [b]) => (L1_CATEGORY_ORDER[a] ?? 99) - (L1_CATEGORY_ORDER[b] ?? 99))
    .map(([key, count]) => ({
      key,
      count,
    }));

  const l1PreviewItems = l1Files.map((item) => ({
    file: item.file,
    layer: "l1" as const,
    source: "ai" as const,
    category: item.triage?.category,
    categoryLabel: item.triage?.category
      ? t(`mrFunnelCat_${item.triage.category}`)
      : undefined,
    reason: item.reason,
  }));

  const l0PreviewItems = l0Files.map((item) => ({
    file: item.file,
    layer: "l0" as const,
    source: "rule" as const,
    category: item.triage?.category,
    categoryLabel: t(`mrFunnelL0Bucket_${item.bucket}`),
    reason: item.reason,
  }));

  const prefilterFiles = [...l1PreviewItems, ...l0PreviewItems];

  return {
    l0Files,
    l1Files,
    l2Files,
    l0Breakdown,
    l1Breakdown,
    l0PreviewItems,
    l1PreviewItems,
    prefilterFiles,
  };
}

export function resolveL1Diagnostics(params: {
  funnelProgress: MrFunnelProgress | null;
  l1FilteredCount: number;
  triageByPath: ReadonlyMap<string, FileTriageEntry>;
  mrReviewSession: MrReviewSessionState | null;
  configData: MrConfigResponse | null;
  t: TranslateFn;
}): MrResolvedL1Diagnostics {
  const { funnelProgress, l1FilteredCount, triageByPath, mrReviewSession, configData, t } = params;
  const funnelCfg = configData?.config.funnel;
  const l1Entries = Array.from(triageByPath.values()).filter((e) => e.layer === "l1");
  const hasL1Triages = l1Entries.length > 0;
  const firstL1Entry = l1Entries.find((e) => e.providerId || e.model) ?? l1Entries[0];
  const isMrPreFilterStartup = Boolean(
    mrReviewSession?.running &&
      mrReviewSession.scope === "mr" &&
      (!funnelProgress || funnelProgress.stage === "l0"),
  );
  const status: MrFunnelL1Status | "idle" = funnelProgress?.l1Status
    ? funnelProgress.l1Status
    : funnelProgress?.stage === "l1_start" ||
        funnelProgress?.stage === "l1_progress" ||
        (Boolean(funnelCfg?.l1_enabled) && isMrPreFilterStartup)
      ? "running"
      : hasL1Triages ||
          l1FilteredCount > 0 ||
          funnelProgress?.stage === "l1_done" ||
          funnelProgress?.stage === "l2_start"
        ? "completed"
        : !funnelCfg?.l1_enabled
          ? "disabled"
          : "idle";

  const providerId =
    funnelProgress?.providerId || funnelCfg?.l1_provider_id || firstL1Entry?.providerId || "";
  const providerName =
    funnelProgress?.l1ProviderName ||
    configData?.engines.find((e) => e.id === providerId || e.id === `provider:${providerId}`)
      ?.name ||
    (providerId ? providerId.replace(/^provider:/, "") : "");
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
    inputCount: funnelProgress?.l1InputCount ?? (hasL1Triages ? l1Entries.length : undefined),
    cachedCount: funnelProgress?.l1CachedCount ?? (hasL1Triages ? l1Entries.length : undefined),
    analyzedCount: funnelProgress?.l1AnalyzedCount ?? (hasL1Triages ? 0 : undefined),
    done: funnelProgress?.l1Done,
    total: funnelProgress?.l1Total,
    batchIndex: funnelProgress?.l1BatchIndex,
    totalBatches: funnelProgress?.l1TotalBatches,
    reason,
  };
}
