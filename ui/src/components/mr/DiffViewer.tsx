/** @jsxImportSource preact */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  EngineReviewResult,
  MrFileDiff,
  MrReviewComment,
  MrShortcutsConfig,
  ReviewHunkItem,
  SaveMrCommentRequest,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import { DEFAULT_MR_SHORTCUTS, formatShortcutLabel, matchesShortcut } from "./shortcuts";
import {
  buildSplitDiffRows,
  classifyMoveFile,
  computeUnifiedIntralineMap,
  DEFAULT_DIFF_PAGE_LINES,
  extractLineWindowSnippet,
  getReviewFindingKey,
  getRiskBadgeClass,
  isPureMoveFile,
  paginateDiffHunks,
  parseUnifiedDiffHunks,
  riskLabel,
  type IntralineSegment,
  type ParsedDiffHunk,
  type ParsedDiffLine,
  type SplitDiffRow,
} from "./diffUtils";
import {
  HunkReviewCard,
  InlineAiFindingList,
  type AdoptFindingInput,
  type HunkEngineFindingState,
  type InlineAiFindingEntry,
} from "./HunkReviewCard";
import { DEFAULT_DIFF_FONT_SIZE, MAX_DIFF_FONT_SIZE, MIN_DIFF_FONT_SIZE } from "./viewPrefs";

export type DiffViewMode = "split" | "unified";

export interface FileReviewRuntimeState {
  reviewing: boolean;
  engineStates: Array<{
    engineId: string;
    engineName: string;
    model?: string;
    status: "pending" | "running" | "cached" | "done" | "error";
    batchDone?: number;
    batchTotal?: number;
    result?: EngineReviewResult;
    error?: string;
  }>;
  synthesis: SynthesizedReviewResult | null;
  synthesizing: { engineId: string; engineName: string } | null;
  synthesisError: string | null;
  streamError: string | null;
}

export interface DiffViewerProps {
  file: MrFileDiff | null;
  pointerFile: MrFileDiff | null;
  isRead: boolean;
  lfsState: {
    expanding: boolean;
    error: string | null;
  };
  reviewState: FileReviewRuntimeState | null;
  enginePresetsById?: ReadonlyMap<string, string>;
  fileComments: readonly MrReviewComment[];
  focusedCommentId?: string | null;
  aiEnabled: boolean;
  synthesizerEnabled: boolean;
  diffMode: DiffViewMode;
  wrapLines: boolean;
  diffFontSize: number;
  showNoneFindings?: boolean;
  shortcuts?: MrShortcutsConfig;
  fileCommentSignal?: number;
  t: TranslateFn;
  onDiffModeChange: (mode: DiffViewMode) => void;
  onWrapLinesChange: (wrap: boolean) => void;
  onDiffFontSizeChange: (size: number) => void;
  onShowNoneFindingsChange?: (show: boolean) => void;
  onToggleRead: (filePath: string) => void;
  onReviewFile: (filePath: string, opts?: { force?: boolean; forceSynthesis?: boolean }) => void;
  onRetryLfsExpand: (filePath: string) => void;
  onSaveComment: (input: Omit<SaveMrCommentRequest, "canonicalUrl">) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
}

type CommentComposerTarget =
  | { kind: "file" }
  | { kind: "hunk"; hunkIndex: number; codeSnippet?: string }
  | {
      kind: "line";
      hunkIndex: number;
      side: "old" | "new";
      oldLine?: number;
      newLine?: number;
      codeSnippet?: string;
    };

interface CommentComposerState {
  target: CommentComposerTarget;
  editingId?: string;
  body: string;
}

interface SplitBandInlineWidget {
  comments: MrReviewComment[];
  findings: InlineAiFindingEntry[];
  showComposer: boolean;
}

interface SplitBand {
  rows: Array<{ row: SplitDiffRow; rowIndex: number }>;
  widget: SplitBandInlineWidget | null;
}

function renderHighlightedSegments(
  segments: readonly IntralineSegment[] | undefined,
  fallbackText: string,
  lineType: "add" | "del" | "context" | "no_newline",
) {
  if (!segments || segments.length === 0) {
    return fallbackText || " ";
  }
  const markClass =
    lineType === "add"
      ? "mr-intraline-mark mr-intraline-add"
      : lineType === "del"
        ? "mr-intraline-mark mr-intraline-del"
        : "mr-intraline-mark";
  return segments.map((seg, idx) =>
    seg.changed ? (
      <mark key={idx} class={markClass}>
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

function extractHunkSnippet(hunk: ParsedDiffHunk, maxLines = 8): string | undefined {
  const changed = hunk.lines
    .filter((l) => l.type === "add" || l.type === "del")
    .slice(0, maxLines)
    .map((l) => `${l.type === "add" ? "+" : "-"}${l.content}`);
  if (changed.length > 0) return changed.join("\n");
  const fallback = hunk.lines
    .filter((l) => l.type === "context")
    .slice(0, maxLines)
    .map((l) => ` ${l.content}`);
  return fallback.length > 0 ? fallback.join("\n") : undefined;
}

function formatCommentLocationLabel(comment: MrReviewComment, t: TranslateFn): string {
  if (comment.side === "file") {
    return t("mrFileLevelCommentTag");
  }
  if (comment.side === "old" && comment.oldLine !== undefined) {
    return t("mrLineCommentTagOld", { line: comment.oldLine });
  }
  if (comment.newLine !== undefined) {
    return t("mrLineCommentTagNew", { line: comment.newLine });
  }
  if (comment.oldLine !== undefined) {
    return t("mrLineCommentTagOld", { line: comment.oldLine });
  }
  if (comment.hunkIndex !== undefined) {
    return t("mrHunkCommentTag", { index: comment.hunkIndex });
  }
  return t("mrFileLevelCommentTag");
}

function isSameLineTarget(
  a: CommentComposerTarget,
  hunkIndex: number,
  side: "old" | "new",
  lineNum: number,
): boolean {
  if (a.kind !== "line" || a.hunkIndex !== hunkIndex || a.side !== side) return false;
  return side === "old" ? a.oldLine === lineNum : a.newLine === lineNum;
}

function resolveFindingLineTarget(
  item: ReviewHunkItem,
): { side: "old" | "new"; line: number } | null {
  if (item.side === "file" || item.hunk === 0) return null;
  const targetOld = item.endOldLine ?? item.oldLine;
  const targetNew = item.endNewLine ?? item.newLine;
  if (item.side === "old" && targetOld !== undefined) {
    return { side: "old", line: targetOld };
  }
  if (targetNew !== undefined) {
    return { side: "new", line: targetNew };
  }
  if (targetOld !== undefined) {
    return { side: "old", line: targetOld };
  }
  return null;
}

function doesFindingMatchUnifiedLine(item: ReviewHunkItem, line: ParsedDiffLine): boolean {
  const target = resolveFindingLineTarget(item);
  if (!target) return false;
  if (target.side === "old") {
    return (line.type === "del" || line.type === "context") && line.oldLine === target.line;
  }
  return (line.type === "add" || line.type === "context") && line.newLine === target.line;
}

function doesFindingMatchSplitRow(
  item: ReviewHunkItem,
  left: ParsedDiffLine | null,
  right: ParsedDiffLine | null,
): boolean {
  const target = resolveFindingLineTarget(item);
  if (!target) return false;
  if (target.side === "old") {
    return left !== null && left.oldLine !== null && left.oldLine === target.line;
  }
  return right !== null && right.newLine !== null && right.newLine === target.line;
}

export function DiffViewer({
  file,
  pointerFile,
  isRead,
  lfsState,
  reviewState,
  enginePresetsById,
  fileComments,
  focusedCommentId,
  aiEnabled,
  synthesizerEnabled,
  diffMode,
  wrapLines,
  diffFontSize,
  showNoneFindings,
  shortcuts,
  fileCommentSignal,
  t,
  onDiffModeChange,
  onWrapLinesChange,
  onDiffFontSizeChange,
  onShowNoneFindingsChange,
  onToggleRead,
  onReviewFile,
  onRetryLfsExpand,
  onSaveComment,
  onDeleteComment,
}: DiffViewerProps) {
  const [page, setPage] = useState(1);
  const [showLfsPointerView, setShowLfsPointerView] = useState(false);
  const [composer, setComposer] = useState<CommentComposerState | null>(null);
  const [savingComment, setSavingComment] = useState(false);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [splitScrollMetrics, setSplitScrollMetrics] = useState<{
    overflowing: boolean;
    trackWidth: number;
    maxScrollLeft: number;
  }>({ overflowing: false, trackWidth: 0, maxScrollLeft: 0 });

  const viewerRef = useRef<HTMLDivElement>(null);
  const diffBodyRef = useRef<HTMLDivElement>(null);
  const splitDockedScrollRef = useRef<HTMLDivElement>(null);
  const splitScrollLeftRef = useRef<number>(0);
  const commentTextareaRef = useRef<HTMLTextAreaElement>(null);
  const prevFileCommentSignalRef = useRef<number>(fileCommentSignal ?? 0);
  const activeShortcuts = shortcuts ?? DEFAULT_MR_SHORTCUTS;

  useEffect(() => {
    setPage(1);
    setShowLfsPointerView(false);
    setComposer(null);
    setCommentError(null);
  }, [file?.path, file?.lfs, file?.patch]);

  // Clean up composer if the comment being edited was pruned on MR refresh
  useEffect(() => {
    if (composer?.editingId && !fileComments.some((c) => c.id === composer.editingId)) {
      setComposer(null);
      setCommentError(null);
    }
  }, [composer?.editingId, fileComments]);

  useEffect(() => {
    splitScrollLeftRef.current = 0;
    if (diffBodyRef.current) {
      diffBodyRef.current.scrollTop = 0;
      diffBodyRef.current.scrollLeft = 0;
    }
    if (splitDockedScrollRef.current) {
      splitDockedScrollRef.current.scrollLeft = 0;
    }
  }, [file?.path]);

  useEffect(() => {
    splitScrollLeftRef.current = 0;
    if (diffBodyRef.current) {
      diffBodyRef.current.scrollLeft = 0;
    }
    if (splitDockedScrollRef.current) {
      splitDockedScrollRef.current.scrollLeft = 0;
    }
  }, [diffMode, wrapLines, page]);

  useEffect(() => {
    const sig = fileCommentSignal ?? 0;
    if (sig <= prevFileCommentSignalRef.current) {
      prevFileCommentSignalRef.current = sig;
      return;
    }
    prevFileCommentSignalRef.current = sig;
    if (!file) return;
    setCommentError(null);
    setComposer((prev) =>
      prev && prev.target.kind === "file" && !prev.editingId
        ? prev
        : { target: { kind: "file" }, body: "" },
    );
    const timer = window.setTimeout(() => {
      const ta = commentTextareaRef.current;
      if (ta) {
        ta.focus();
        ta.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [fileCommentSignal, file]);

  const effectiveFile = useMemo(() => {
    if (!file) return null;
    if (showLfsPointerView && pointerFile) return pointerFile;
    return file;
  }, [file, pointerFile, showLfsPointerView]);

  const hunks = useMemo(
    () => (effectiveFile ? parseUnifiedDiffHunks(effectiveFile.patch) : []),
    [effectiveFile],
  );

  // If user jumps to a focused comment, ensure the page containing its hunk is active and scroll to it
  useEffect(() => {
    if (!focusedCommentId || !effectiveFile) return;
    const target = fileComments.find((c) => c.id === focusedCommentId);
    if (!target) return;
    if (target.hunkIndex !== undefined && hunks.length > 0) {
      for (let p = 1; p <= hunks.length; p += 1) {
        const sliced = paginateDiffHunks(hunks, p, DEFAULT_DIFF_PAGE_LINES);
        if (sliced.slices.some((s) => s.hunk.index === target.hunkIndex)) {
          setPage(p);
          break;
        }
        if (p >= sliced.totalPages) break;
      }
    }
    const timer = window.setTimeout(() => {
      const container = diffBodyRef.current;
      if (!container) return;
      const nodes = container.querySelectorAll<HTMLElement>("[data-comment-id]");
      for (const el of nodes) {
        if (el.dataset.commentId === focusedCommentId) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          break;
        }
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [focusedCommentId, effectiveFile, fileComments, hunks]);

  const paginated = useMemo(
    () => paginateDiffHunks(hunks, page, DEFAULT_DIFF_PAGE_LINES),
    [hunks, page],
  );

  const syncSplitScrollLeft = useCallback((nextLeft: number, source?: HTMLElement | null) => {
    const safeLeft = Math.max(0, nextLeft);
    splitScrollLeftRef.current = safeLeft;
    const body = diffBodyRef.current;
    if (body) {
      const halves = body.querySelectorAll<HTMLElement>(".mr-split-half");
      for (const half of halves) {
        if (half !== source && Math.abs(half.scrollLeft - safeLeft) >= 1) {
          half.scrollLeft = safeLeft;
        }
      }
    }
    const docked = splitDockedScrollRef.current;
    if (docked && docked !== source && Math.abs(docked.scrollLeft - safeLeft) >= 1) {
      docked.scrollLeft = safeLeft;
    }
  }, []);

  const handleSplitHalfScroll = useCallback(
    (e: Event) => {
      const el = e.currentTarget as HTMLElement;
      if (Math.abs(el.scrollLeft - splitScrollLeftRef.current) < 1) return;
      syncSplitScrollLeft(el.scrollLeft, el);
    },
    [syncSplitScrollLeft],
  );

  const handleDockedScrollbarScroll = useCallback(
    (e: Event) => {
      const el = e.currentTarget as HTMLElement;
      if (Math.abs(el.scrollLeft - splitScrollLeftRef.current) < 1) return;
      syncSplitScrollLeft(el.scrollLeft, el);
    },
    [syncSplitScrollLeft],
  );

  const measureViewportAndSplit = useCallback(() => {
    const viewer = viewerRef.current;
    const body = diffBodyRef.current;
    if (!viewer || !body) return;

    const viewportW = body.clientWidth;
    if (viewportW > 0) {
      viewer.style.setProperty("--mr-diff-viewport-w", `${viewportW}px`);
    }

    if (diffMode === "split" && !wrapLines) {
      viewer.style.setProperty("--mr-split-max-scroll-w", "0px");
      const halves = body.querySelectorAll<HTMLElement>(".mr-split-half");
      let halfClientW = 0;
      let maxScrollW = 0;
      for (const half of halves) {
        if (half.clientWidth > 0) {
          halfClientW = halfClientW === 0 ? half.clientWidth : Math.min(halfClientW, half.clientWidth);
        }
        const table = half.querySelector<HTMLElement>("table.mr-diff-split-half");
        const w = table ? Math.max(table.scrollWidth, half.clientWidth) : half.scrollWidth;
        if (w > maxScrollW) maxScrollW = w;
      }
      if (maxScrollW > 0) {
        viewer.style.setProperty("--mr-split-max-scroll-w", `${maxScrollW}px`);
      }

      const maxScrollLeft = halfClientW > 0 ? Math.max(0, maxScrollW - halfClientW) : 0;
      const overflowing = maxScrollLeft > 1;
      const dockedW = splitDockedScrollRef.current?.clientWidth || viewportW;
      const trackWidth = overflowing ? dockedW + maxScrollLeft : 0;

      const clampedLeft = Math.min(splitScrollLeftRef.current, maxScrollLeft);
      splitScrollLeftRef.current = clampedLeft;
      for (const half of halves) {
        if (Math.abs(half.scrollLeft - clampedLeft) >= 1) {
          half.scrollLeft = clampedLeft;
        }
      }
      if (splitDockedScrollRef.current && Math.abs(splitDockedScrollRef.current.scrollLeft - clampedLeft) >= 1) {
        splitDockedScrollRef.current.scrollLeft = clampedLeft;
      }

      setSplitScrollMetrics((prev) =>
        prev.overflowing === overflowing &&
        prev.trackWidth === trackWidth &&
        prev.maxScrollLeft === maxScrollLeft
          ? prev
          : { overflowing, trackWidth, maxScrollLeft },
      );
    } else {
      viewer.style.removeProperty("--mr-split-max-scroll-w");
      setSplitScrollMetrics((prev) =>
        !prev.overflowing && prev.trackWidth === 0 && prev.maxScrollLeft === 0
          ? prev
          : { overflowing: false, trackWidth: 0, maxScrollLeft: 0 },
      );
    }
  }, [diffMode, wrapLines]);

  useLayoutEffect(() => {
    measureViewportAndSplit();
  }, [
    measureViewportAndSplit,
    file?.path,
    file?.patch,
    file?.lfs,
    diffFontSize,
    page,
    showLfsPointerView,
    reviewState,
    fileComments.length,
    composer,
  ]);

  useEffect(() => {
    const body = diffBodyRef.current;
    if (!body || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      measureViewportAndSplit();
    });
    ro.observe(body);
    return () => ro.disconnect();
  }, [measureViewportAndSplit]);

  const handleSplitWheel = useCallback(
    (e: WheelEvent) => {
      if (diffMode !== "split" || wrapLines) return;
      if (!e.shiftKey || e.deltaY === 0 || e.deltaX !== 0) return;
      if (splitScrollMetrics.maxScrollLeft <= 0) return;
      e.preventDefault();
      const nextLeft = Math.min(
        splitScrollMetrics.maxScrollLeft,
        Math.max(0, splitScrollLeftRef.current + e.deltaY),
      );
      syncSplitScrollLeft(nextLeft);
    },
    [diffMode, wrapLines, splitScrollMetrics.maxScrollLeft, syncSplitScrollLeft],
  );

  if (!file || !effectiveFile) {
    return (
      <div class="mr-diff-empty">
        <p>{t("mrSelectFilePrompt")}</p>
      </div>
    );
  }

  const pureMove = isPureMoveFile(effectiveFile);
  const moveKind = classifyMoveFile(effectiveFile);
  const isLfsFile = Boolean(file.isLfsPointer || file.lfs === "expanded");
  const isLfsExpanded = file.lfs === "expanded";
  const hasAnyFindings = Boolean(
    reviewState &&
      (reviewState.synthesis ||
        reviewState.engineStates.some((e) => e.result && e.result.items.length > 0)),
  );
  const hasSucceededEngine = Boolean(
    reviewState?.engineStates.some((e) => e.result && !e.result.error && e.result.items.length > 0),
  );

  const fileLevelAiFindings: InlineAiFindingEntry[] = [];
  if (reviewState?.synthesis) {
    reviewState.synthesis.items.forEach((item, idx) => {
      if (item.hunk !== 0 && item.side !== "file") return;
      if (item.risk === "none" && !showNoneFindings) return;
      fileLevelAiFindings.push({
        key: `file:syn:${getReviewFindingKey(item)}:${idx}`,
        kind: "synthesis",
        engineId: reviewState.synthesis!.synthesizerEngineId,
        engineName: reviewState.synthesis!.synthesizerName,
        model: reviewState.synthesis!.model,
        item,
      });
    });
  }
  if (reviewState) {
    for (const eng of reviewState.engineStates) {
      const items = eng.result?.items ?? [];
      items.forEach((item, idx) => {
        if (item.hunk !== 0 && item.side !== "file") return;
        if (item.risk === "none" && !showNoneFindings) return;
        fileLevelAiFindings.push({
          key: `file:eng:${eng.engineId}:${getReviewFindingKey(item)}:${idx}`,
          kind: "engine",
          engineId: eng.engineId,
          engineName: eng.engineName,
          preset: enginePresetsById?.get(eng.engineId),
          model: eng.model ?? eng.result?.model,
          item,
        });
      });
    }
  }

  const fileLevelComments = fileComments.filter(
    (c) =>
      c.side === "file" ||
      (c.hunkIndex === undefined && c.oldLine === undefined && c.newLine === undefined),
  );

  const openFileComposer = () => {
    setCommentError(null);
    setComposer({ target: { kind: "file" }, body: "" });
  };

  const openHunkComposer = (hunk: ParsedDiffHunk) => {
    setCommentError(null);
    setComposer({
      target: {
        kind: "hunk",
        hunkIndex: hunk.index,
        codeSnippet: extractHunkSnippet(hunk),
      },
      body: "",
    });
  };

  const openLineComposer = (
    hunkIndex: number,
    side: "old" | "new",
    oldLine: number | undefined,
    newLine: number | undefined,
    codeSnippet: string,
  ) => {
    setCommentError(null);
    setComposer({
      target: {
        kind: "line",
        hunkIndex,
        side,
        ...(oldLine !== undefined ? { oldLine } : {}),
        ...(newLine !== undefined ? { newLine } : {}),
        codeSnippet,
      },
      body: "",
    });
  };

  const openEditComposer = (comment: MrReviewComment) => {
    setCommentError(null);
    const target: CommentComposerTarget =
      comment.side === "file" ||
      (comment.hunkIndex === undefined &&
        comment.oldLine === undefined &&
        comment.newLine === undefined)
        ? { kind: "file" }
        : comment.oldLine !== undefined || comment.newLine !== undefined
          ? {
              kind: "line",
              hunkIndex: comment.hunkIndex ?? 1,
              side: comment.side === "old" ? "old" : "new",
              oldLine: comment.oldLine,
              newLine: comment.newLine,
              codeSnippet: comment.codeSnippet,
            }
          : {
              kind: "hunk",
              hunkIndex: comment.hunkIndex ?? 1,
              codeSnippet: comment.codeSnippet,
            };
    setComposer({
      target,
      editingId: comment.id,
      body: comment.body,
    });
  };

  const handleSubmitComposer = async () => {
    if (!composer || savingComment) return;
    const trimmed = composer.body.trim();
    if (!trimmed) return;
    setSavingComment(true);
    setCommentError(null);
    try {
      const existing = composer.editingId
        ? fileComments.find((c) => c.id === composer.editingId)
        : undefined;
      const target = composer.target;
      const payload: Omit<SaveMrCommentRequest, "canonicalUrl"> = {
        ...(composer.editingId ? { id: composer.editingId } : {}),
        path: file.path,
        body: trimmed,
        ...(target.kind === "file"
          ? { side: "file" as const }
          : target.kind === "hunk"
            ? {
                hunkIndex: target.hunkIndex,
                side: existing?.side ?? ("new" as const),
                ...(target.codeSnippet ? { codeSnippet: target.codeSnippet } : {}),
              }
            : {
                hunkIndex: target.hunkIndex,
                side: target.side,
                ...(target.oldLine !== undefined ? { oldLine: target.oldLine } : {}),
                ...(target.newLine !== undefined ? { newLine: target.newLine } : {}),
                ...(target.codeSnippet ? { codeSnippet: target.codeSnippet } : {}),
              }),
        ...(existing?.sourceEngine ? { sourceEngine: existing.sourceEngine } : {}),
        ...(existing?.sourceModel ? { sourceModel: existing.sourceModel } : {}),
        ...(existing?.risk ? { risk: existing.risk } : {}),
      };
      await onSaveComment(payload);
      setComposer(null);
    } catch (err) {
      setCommentError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingComment(false);
    }
  };

  const handleDeleteCommentClick = async (commentId: string) => {
    if (deletingCommentId) return;
    setDeletingCommentId(commentId);
    setCommentError(null);
    try {
      await onDeleteComment(commentId);
      if (composer?.editingId === commentId) {
        setComposer(null);
      }
    } catch (err) {
      setCommentError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingCommentId(null);
    }
  };

  const handleAdoptFinding = async (hunk: ParsedDiffHunk | null, input: AdoptFindingInput) => {
    const snippet = hunk
      ? (extractLineWindowSnippet(hunk, input.side, input.oldLine, input.newLine) ??
        extractHunkSnippet(hunk))
      : undefined;
    await onSaveComment({
      path: file.path,
      hunkIndex: input.hunkIndex,
      side: input.side ?? "new",
      ...(input.oldLine !== undefined ? { oldLine: input.oldLine } : {}),
      ...(input.newLine !== undefined ? { newLine: input.newLine } : {}),
      ...(snippet ? { codeSnippet: snippet } : {}),
      body: input.body,
      sourceEngine: input.sourceEngine,
      ...(input.sourceModel ? { sourceModel: input.sourceModel } : {}),
      risk: input.risk,
    });
  };

  const renderComposerBox = () => {
    if (!composer) return null;
    const saveShortcutLabel = formatShortcutLabel(activeShortcuts.save_comment);
    const placeholderText = saveShortcutLabel
      ? t("mrCommentPlaceholderWithShortcut", { shortcut: saveShortcutLabel })
      : t("mrCommentPlaceholder");
    const saveBtnLabel = saveShortcutLabel
      ? `${t("mrSaveCommentBtn")} (${saveShortcutLabel})`
      : t("mrSaveCommentBtn");
    return (
      <div class="mr-comment-composer">
        {commentError && <div class="notice error mr-comment-error">{commentError}</div>}
        <textarea
          ref={commentTextareaRef}
          class="textarea mr-comment-textarea"
          rows={3}
          autoFocus
          value={composer.body}
          placeholder={placeholderText}
          onInput={(e) =>
            setComposer((prev) =>
              prev ? { ...prev, body: (e.currentTarget as HTMLTextAreaElement).value } : prev,
            )
          }
          onKeyDown={(e) => {
            if (matchesShortcut(e, activeShortcuts.save_comment)) {
              e.preventDefault();
              void handleSubmitComposer();
            } else if (e.key === "Escape" && !savingComment) {
              e.preventDefault();
              setComposer(null);
            }
          }}
        />
        <div class="mr-comment-composer-actions">
          <button
            type="button"
            class="btn btn-sm"
            disabled={savingComment}
            onClick={() => {
              setComposer(null);
              setCommentError(null);
            }}
          >
            {t("mrCancelBtn")}
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            disabled={savingComment || !composer.body.trim()}
            onClick={() => void handleSubmitComposer()}
          >
            {savingComment ? t("mrSavingCommentBtn") : saveBtnLabel}
          </button>
        </div>
      </div>
    );
  };

  const renderCommentCard = (comment: MrReviewComment) => {
    const isEditing = composer?.editingId === comment.id;
    const isFocused = focusedCommentId === comment.id;
    return (
      <div
        key={comment.id}
        data-comment-id={comment.id}
        class={`mr-comment-card ${isFocused ? "is-focused" : ""}`}
      >
        <div class="mr-comment-card-header">
          <div class="mr-comment-card-meta">
            <span class="mr-comment-loc-badge mono">
              {formatCommentLocationLabel(comment, t)}
            </span>
            {comment.risk && (
              <span class={getRiskBadgeClass(comment.risk)}>
                {riskLabel(comment.risk, t)}
              </span>
            )}
            {comment.sourceEngine && (
              <span class="mr-comment-source-badge">
                {t("mrCommentAdoptedFrom", {
                  source: comment.sourceModel
                    ? `${comment.sourceEngine} (${comment.sourceModel})`
                    : comment.sourceEngine,
                })}
              </span>
            )}
          </div>
          <div class="mr-comment-card-actions">
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => openEditComposer(comment)}
            >
              {t("mrEditCommentBtn")}
            </button>
            <button
              type="button"
              class="btn btn-sm btn-danger"
              disabled={deletingCommentId === comment.id}
              onClick={() => void handleDeleteCommentClick(comment.id)}
            >
              {t("mrDeleteCommentBtn")}
            </button>
          </div>
        </div>
        {isEditing ? (
          renderComposerBox()
        ) : (
          <div class="mr-comment-card-body">{comment.body}</div>
        )}
      </div>
    );
  };

  const viewerStyle = {
    "--mr-diff-font-size": `${diffFontSize}px`,
  } as Record<string, string>;

  const withShortcut = (label: string, binding: string): string => {
    const formatted = formatShortcutLabel(binding);
    return formatted ? `${label} (${formatted})` : label;
  };

  const renderHunksContent = () => {
    if (pureMove) {
      return <div class="mr-diff-notice">{t("mrPureMoveNotice")}</div>;
    }
    if (hunks.length === 0) {
      return <div class="mr-diff-notice">{t("mrEmptyPatchNotice")}</div>;
    }

    return paginated.slices.map((slice) => {
      const hunk = slice.hunk;
      const unifiedHl =
        diffMode === "unified" ? computeUnifiedIntralineMap(slice.lines) : null;
      const splitRows =
        diffMode === "split" ? buildSplitDiffRows(slice.lines) : null;

      const hunkAllComments = fileComments.filter(
        (c) => c.hunkIndex === hunk.index && c.side !== "file",
      );
      const matchedLineCommentIds = new Set<string>();

      const findUnifiedLineComments = (line: ParsedDiffLine): MrReviewComment[] => {
        const matched: MrReviewComment[] = [];
        for (const c of hunkAllComments) {
          if (c.oldLine === undefined && c.newLine === undefined) continue;
          const hits =
            line.type === "del"
              ? c.side === "old" && c.oldLine !== undefined && c.oldLine === line.oldLine
              : line.type === "add"
                ? c.side !== "old" && c.newLine !== undefined && c.newLine === line.newLine
                : line.type === "context"
                  ? (c.side === "old" &&
                      c.oldLine !== undefined &&
                      c.oldLine === line.oldLine) ||
                    (c.side !== "old" &&
                      c.newLine !== undefined &&
                      c.newLine === line.newLine)
                  : false;
          if (hits) {
            matchedLineCommentIds.add(c.id);
            matched.push(c);
          }
        }
        return matched;
      };

      const findSplitRowComments = (
        left: ParsedDiffLine | null,
        right: ParsedDiffLine | null,
      ): MrReviewComment[] => {
        const matched: MrReviewComment[] = [];
        for (const c of hunkAllComments) {
          if (c.oldLine === undefined && c.newLine === undefined) continue;
          const hitLeft =
            left &&
            left.oldLine !== null &&
            c.side === "old" &&
            c.oldLine === left.oldLine;
          const hitRight =
            right &&
            right.newLine !== null &&
            c.side !== "old" &&
            c.newLine === right.newLine;
          if (hitLeft || hitRight) {
            matchedLineCommentIds.add(c.id);
            matched.push(c);
          }
        }
        return matched;
      };

      // Partition AI findings in this hunk into line-anchored vs hunk-end fallback
      const rawHunkSynthesisItems = (reviewState?.synthesis?.items ?? []).filter(
        (it) => it.hunk === hunk.index && it.side !== "file",
      );
      const rawHunkEngineEntries = (reviewState?.engineStates ?? []).map((eng) => ({
        eng,
        items: (eng.result?.items ?? []).filter(
          (it) => it.hunk === hunk.index && it.side !== "file",
        ),
      }));

      const candidateLineFindings: InlineAiFindingEntry[] = [];
      rawHunkSynthesisItems.forEach((item, idx) => {
        if (!resolveFindingLineTarget(item)) return;
        if (item.risk === "none" && !showNoneFindings) return;
        candidateLineFindings.push({
          key: `h${hunk.index}:syn:${getReviewFindingKey(item)}:${idx}`,
          kind: "synthesis",
          engineId: reviewState!.synthesis!.synthesizerEngineId,
          engineName: reviewState!.synthesis!.synthesizerName,
          model: reviewState!.synthesis!.model,
          item,
        });
      });
      for (const { eng, items } of rawHunkEngineEntries) {
        items.forEach((item, idx) => {
          if (!resolveFindingLineTarget(item)) return;
          if (item.risk === "none" && !showNoneFindings) return;
          candidateLineFindings.push({
            key: `h${hunk.index}:eng:${eng.engineId}:${getReviewFindingKey(item)}:${idx}`,
            kind: "engine",
            engineId: eng.engineId,
            engineName: eng.engineName,
            preset: enginePresetsById?.get(eng.engineId),
            model: eng.model ?? eng.result?.model,
            item,
          });
        });
      }

      // Check against the full hunk.lines so paginated slices don't dump matched findings to hunk end
      const fullHunkMatchedKeys = new Set<string>();
      for (const entry of candidateLineFindings) {
        if (hunk.lines.some((line) => doesFindingMatchUnifiedLine(entry.item, line))) {
          fullHunkMatchedKeys.add(entry.key);
        }
      }

      const sliceMatchedFindingKeys = new Set<string>();
      const unifiedLineComments =
        diffMode === "unified" ? slice.lines.map((line) => findUnifiedLineComments(line)) : null;
      const unifiedLineFindings =
        diffMode === "unified"
          ? slice.lines.map((line) => {
              const matched: InlineAiFindingEntry[] = [];
              for (const entry of candidateLineFindings) {
                if (sliceMatchedFindingKeys.has(entry.key)) continue;
                if (doesFindingMatchUnifiedLine(entry.item, line)) {
                  sliceMatchedFindingKeys.add(entry.key);
                  matched.push(entry);
                }
              }
              return matched;
            })
          : null;

      const splitRowComments =
        diffMode === "split"
          ? splitRows!.map((row) => findSplitRowComments(row.left, row.right))
          : null;
      const splitRowFindings =
        diffMode === "split"
          ? splitRows!.map((row) => {
              const matched: InlineAiFindingEntry[] = [];
              for (const entry of candidateLineFindings) {
                if (sliceMatchedFindingKeys.has(entry.key)) continue;
                if (doesFindingMatchSplitRow(entry.item, row.left, row.right)) {
                  sliceMatchedFindingKeys.add(entry.key);
                  matched.push(entry);
                }
              }
              return matched;
            })
          : null;

      const fallbackSynthesisItems = rawHunkSynthesisItems.filter(
        (item, idx) =>
          !fullHunkMatchedKeys.has(`h${hunk.index}:syn:${getReviewFindingKey(item)}:${idx}`),
      );
      const hunkEngineStates: HunkEngineFindingState[] = rawHunkEngineEntries.map(
        ({ eng, items }) => ({
          engineId: eng.engineId,
          engineName: eng.engineName,
          preset: enginePresetsById?.get(eng.engineId),
          model: eng.model ?? eng.result?.model,
          status: eng.status,
          batchDone: eng.batchDone,
          batchTotal: eng.batchTotal,
          items: items.filter(
            (item, idx) =>
              !fullHunkMatchedKeys.has(
                `h${hunk.index}:eng:${eng.engineId}:${getReviewFindingKey(item)}:${idx}`,
              ),
          ),
          error: eng.error ?? eng.result?.error,
        }),
      );

      const hunkOnlyComments = slice.isHunkEnd
        ? hunkAllComments.filter(
            (c) =>
              (c.oldLine === undefined && c.newLine === undefined) ||
              !matchedLineCommentIds.has(c.id),
          )
        : [];

      const showHunkComposer =
        composer?.target.kind === "hunk" &&
        composer.target.hunkIndex === hunk.index &&
        !composer.editingId;

      const renderSplitBandsForNowrap = () => {
        const bands: SplitBand[] = [];
        let currentRows: Array<{ row: SplitDiffRow; rowIndex: number }> = [];

        splitRows!.forEach((row, idx) => {
          const rowComments = splitRowComments![idx] ?? [];
          const rowFindings = splitRowFindings![idx] ?? [];
          const leftCanComment =
            row.left !== null &&
            row.left.oldLine !== null &&
            (row.left.type === "del" || row.left.type === "context");
          const rightCanComment =
            row.right !== null &&
            row.right.newLine !== null &&
            (row.right.type === "add" || row.right.type === "context");
          const hasLeftComposer = Boolean(
            composer &&
              !composer.editingId &&
              leftCanComment &&
              row.left?.oldLine != null &&
              isSameLineTarget(composer.target, hunk.index, "old", row.left.oldLine),
          );
          const hasRightComposer = Boolean(
            composer &&
              !composer.editingId &&
              rightCanComment &&
              row.right?.newLine != null &&
              isSameLineTarget(composer.target, hunk.index, "new", row.right.newLine),
          );

          currentRows.push({ row, rowIndex: idx });
          const hasWidget =
            rowComments.length > 0 ||
            rowFindings.length > 0 ||
            hasLeftComposer ||
            hasRightComposer;
          if (hasWidget) {
            bands.push({
              rows: currentRows,
              widget: {
                comments: rowComments,
                findings: rowFindings,
                showComposer: hasLeftComposer || hasRightComposer,
              },
            });
            currentRows = [];
          }
        });

        if (currentRows.length > 0) {
          bands.push({ rows: currentRows, widget: null });
        }

        return (
          <div class="mr-split-bands-wrap">
            {bands.map((band, bandIdx) => (
              <div key={`band-${hunk.index}-${bandIdx}`}>
                <div class="mr-split-band">
                  <div class="mr-split-half is-left" onScroll={handleSplitHalfScroll}>
                    <table class="mr-diff-table mr-diff-split-half mono">
                      <tbody>
                        {band.rows.map(({ row, rowIndex }) => {
                          const leftCanComment =
                            row.left !== null &&
                            row.left.oldLine !== null &&
                            (row.left.type === "del" || row.left.type === "context");
                          return (
                            <tr key={`sl-${rowIndex}`} class="mr-split-row">
                              <td
                                class={`mr-ln mr-diff-ln mr-ln-old ${
                                  row.left ? `mr-line-${row.left.type}` : "mr-line-empty"
                                }`}
                              >
                                {leftCanComment && row.left?.oldLine != null && (
                                  <button
                                    type="button"
                                    class="mr-line-add-comment-btn"
                                    title={t("mrAddLineCommentTitle")}
                                    aria-label={t("mrAddLineCommentTitle")}
                                    onClick={() =>
                                      openLineComposer(
                                        hunk.index,
                                        "old",
                                        row.left!.oldLine ?? undefined,
                                        undefined,
                                        row.left!.content,
                                      )
                                    }
                                  >
                                    +
                                  </button>
                                )}
                                <span>{row.left?.oldLine ?? ""}</span>
                              </td>
                              <td
                                class={`mr-code mr-diff-code ${
                                  row.left ? `mr-line-${row.left.type}` : "mr-line-empty"
                                }`}
                              >
                                {row.left ? (
                                  <span class="mr-split-line-content">
                                    <span class="mr-inline-sign">
                                      {row.left.type === "del"
                                        ? "-"
                                        : row.left.type === "context"
                                          ? " "
                                          : ""}
                                    </span>
                                    {renderHighlightedSegments(
                                      row.leftSegments,
                                      row.left.content,
                                      row.left.type,
                                    )}
                                  </span>
                                ) : (
                                  " "
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div class="mr-split-half is-right" onScroll={handleSplitHalfScroll}>
                    <table class="mr-diff-table mr-diff-split-half mono">
                      <tbody>
                        {band.rows.map(({ row, rowIndex }) => {
                          const rightCanComment =
                            row.right !== null &&
                            row.right.newLine !== null &&
                            (row.right.type === "add" || row.right.type === "context");
                          return (
                            <tr key={`sr-${rowIndex}`} class="mr-split-row">
                              <td
                                class={`mr-ln mr-diff-ln mr-ln-new ${
                                  row.right ? `mr-line-${row.right.type}` : "mr-line-empty"
                                }`}
                              >
                                {rightCanComment && row.right?.newLine != null && (
                                  <button
                                    type="button"
                                    class="mr-line-add-comment-btn"
                                    title={t("mrAddLineCommentTitle")}
                                    aria-label={t("mrAddLineCommentTitle")}
                                    onClick={() =>
                                      openLineComposer(
                                        hunk.index,
                                        "new",
                                        undefined,
                                        row.right!.newLine ?? undefined,
                                        row.right!.content,
                                      )
                                    }
                                  >
                                    +
                                  </button>
                                )}
                                <span>{row.right?.newLine ?? ""}</span>
                              </td>
                              <td
                                class={`mr-code mr-diff-code ${
                                  row.right ? `mr-line-${row.right.type}` : "mr-line-empty"
                                }`}
                              >
                                {row.right ? (
                                  <span class="mr-split-line-content">
                                    <span class="mr-inline-sign">
                                      {row.right.type === "add"
                                        ? "+"
                                        : row.right.type === "context"
                                          ? " "
                                          : ""}
                                    </span>
                                    {renderHighlightedSegments(
                                      row.rightSegments,
                                      row.right.content,
                                      row.right.type,
                                    )}
                                  </span>
                                ) : (
                                  " "
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
                {band.widget && (
                  <div class="mr-split-inline-widget">
                    {(band.widget.comments.length > 0 || band.widget.showComposer) && (
                      <div class="mr-inline-comment-wrap">
                        {band.widget.comments.map(renderCommentCard)}
                        {band.widget.showComposer && renderComposerBox()}
                      </div>
                    )}
                    {band.widget.findings.length > 0 && (
                      <div class="mr-inline-finding-wrap">
                        <InlineAiFindingList
                          entries={band.widget.findings}
                          comments={fileComments}
                          t={t}
                          onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        );
      };

      return (
        <section key={`${file.path}::${hunk.index}-${paginated.page}`} class="mr-hunk-block">
          <div class="mr-hunk-header mono">
            <div class="mr-hunk-header-left">
              <span class="mr-hunk-index">{t("mrHunkLabel", { index: hunk.index })}</span>
              <span class="mr-hunk-range" title={hunk.header}>
                {hunk.header}
              </span>
            </div>
            <button
              type="button"
              class="btn btn-sm mr-hunk-comment-btn"
              onClick={() => openHunkComposer(hunk)}
            >
              {t("mrAddHunkComment")}
            </button>
          </div>

          {diffMode === "unified" ? (
            <div
              key={`u-${file.path}::${hunk.index}-${paginated.page}`}
              class="mr-diff-table-scroll mr-diff-scroll"
            >
              <table
                class={`mr-diff-table mr-diff-unified mono ${
                  wrapLines ? "mr-diff-wrap" : "mr-diff-nowrap"
                }`}
              >
                <tbody>
                  {slice.lines.map((line: ParsedDiffLine, idx: number) => {
                    const prefix =
                      line.type === "add"
                        ? "+"
                        : line.type === "del"
                          ? "-"
                          : line.type === "context"
                            ? " "
                            : "";
                    const segs = unifiedHl?.get(line);
                    const lineComments = unifiedLineComments![idx] ?? [];
                    const lineFindings = unifiedLineFindings![idx] ?? [];
                    const targetSide: "old" | "new" | null =
                      line.type === "del" && line.oldLine !== null
                        ? "old"
                        : (line.type === "add" || line.type === "context") &&
                            line.newLine !== null
                          ? "new"
                          : null;
                    const targetLineNum =
                      targetSide === "old"
                        ? line.oldLine
                        : targetSide === "new"
                          ? line.newLine
                          : null;
                    const hasActiveComposer =
                      composer &&
                      !composer.editingId &&
                      targetSide !== null &&
                      targetLineNum !== null &&
                      isSameLineTarget(
                        composer.target,
                        hunk.index,
                        targetSide,
                        targetLineNum,
                      );

                    return (
                      <>
                        <tr key={`line-${idx}`} class={`mr-line-row mr-line-${line.type}`}>
                          <td class="mr-ln mr-diff-ln mr-ln-old">
                            {targetSide && targetLineNum !== null && (
                              <button
                                type="button"
                                class="mr-line-add-comment-btn"
                                title={t("mrAddLineCommentTitle")}
                                aria-label={t("mrAddLineCommentTitle")}
                                onClick={() =>
                                  openLineComposer(
                                    hunk.index,
                                    targetSide,
                                    line.oldLine ?? undefined,
                                    line.newLine ?? undefined,
                                    line.content,
                                  )
                                }
                              >
                                +
                              </button>
                            )}
                            <span>{line.oldLine ?? ""}</span>
                          </td>
                          <td class="mr-ln mr-diff-ln mr-ln-new">{line.newLine ?? ""}</td>
                          <td class="mr-sign">{prefix}</td>
                          <td class="mr-code mr-diff-code">
                            {renderHighlightedSegments(segs, line.content, line.type)}
                          </td>
                        </tr>
                        {(lineComments.length > 0 || lineFindings.length > 0 || hasActiveComposer) && (
                          <tr key={`comment-${idx}`} class="mr-comment-row">
                            <td colSpan={4}>
                              {(lineComments.length > 0 || hasActiveComposer) && (
                                <div class="mr-inline-comment-wrap">
                                  {lineComments.map(renderCommentCard)}
                                  {hasActiveComposer && renderComposerBox()}
                                </div>
                              )}
                              {lineFindings.length > 0 && (
                                <div class="mr-inline-finding-wrap">
                                  <InlineAiFindingList
                                    entries={lineFindings}
                                    comments={fileComments}
                                    t={t}
                                    onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
                                  />
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : !wrapLines ? (
            renderSplitBandsForNowrap()
          ) : (
            <div
              key={`s-${file.path}::${hunk.index}-${paginated.page}`}
              class="mr-diff-table-scroll mr-diff-scroll"
            >
              <table class="mr-diff-table mr-diff-split mr-diff-wrap mono">
                <colgroup>
                  <col class="mr-col-ln" />
                  <col class="mr-col-code" />
                  <col class="mr-col-ln" />
                  <col class="mr-col-code" />
                </colgroup>
                <tbody>
                  {splitRows!.map((row, idx) => {
                    const rowComments = splitRowComments![idx] ?? [];
                    const rowFindings = splitRowFindings![idx] ?? [];
                    const leftCanComment =
                      row.left !== null &&
                      row.left.oldLine !== null &&
                      (row.left.type === "del" || row.left.type === "context");
                    const rightCanComment =
                      row.right !== null &&
                      row.right.newLine !== null &&
                      (row.right.type === "add" || row.right.type === "context");
                    const hasLeftComposer =
                      composer &&
                      !composer.editingId &&
                      leftCanComment &&
                      row.left?.oldLine != null &&
                      isSameLineTarget(
                        composer.target,
                        hunk.index,
                        "old",
                        row.left.oldLine,
                      );
                    const hasRightComposer =
                      composer &&
                      !composer.editingId &&
                      rightCanComment &&
                      row.right?.newLine != null &&
                      isSameLineTarget(
                        composer.target,
                        hunk.index,
                        "new",
                        row.right.newLine,
                      );

                    return (
                      <>
                        <tr key={`sline-${idx}`} class="mr-split-row">
                          <td
                            class={`mr-ln mr-diff-ln mr-ln-old ${row.left ? `mr-line-${row.left.type}` : "mr-line-empty"}`}
                          >
                            {leftCanComment && row.left?.oldLine != null && (
                              <button
                                type="button"
                                class="mr-line-add-comment-btn"
                                title={t("mrAddLineCommentTitle")}
                                aria-label={t("mrAddLineCommentTitle")}
                                onClick={() =>
                                  openLineComposer(
                                    hunk.index,
                                    "old",
                                    row.left!.oldLine ?? undefined,
                                    undefined,
                                    row.left!.content,
                                  )
                                }
                              >
                                +
                              </button>
                            )}
                            <span>{row.left?.oldLine ?? ""}</span>
                          </td>
                          <td
                            class={`mr-code mr-diff-code ${row.left ? `mr-line-${row.left.type}` : "mr-line-empty"}`}
                          >
                            {row.left ? (
                              <div class="mr-split-code-cell">
                                <span class="mr-inline-sign">
                                  {row.left.type === "del"
                                    ? "-"
                                    : row.left.type === "context"
                                      ? " "
                                      : ""}
                                </span>
                                {renderHighlightedSegments(
                                  row.leftSegments,
                                  row.left.content,
                                  row.left.type,
                                )}
                              </div>
                            ) : (
                              ""
                            )}
                          </td>
                          <td
                            class={`mr-ln mr-diff-ln mr-ln-new ${row.right ? `mr-line-${row.right.type}` : "mr-line-empty"}`}
                          >
                            {rightCanComment && row.right?.newLine != null && (
                              <button
                                type="button"
                                class="mr-line-add-comment-btn"
                                title={t("mrAddLineCommentTitle")}
                                aria-label={t("mrAddLineCommentTitle")}
                                onClick={() =>
                                  openLineComposer(
                                    hunk.index,
                                    "new",
                                    undefined,
                                    row.right!.newLine ?? undefined,
                                    row.right!.content,
                                  )
                                }
                              >
                                +
                              </button>
                            )}
                            <span>{row.right?.newLine ?? ""}</span>
                          </td>
                          <td
                            class={`mr-code mr-diff-code ${row.right ? `mr-line-${row.right.type}` : "mr-line-empty"}`}
                          >
                            {row.right ? (
                              <div class="mr-split-code-cell">
                                <span class="mr-inline-sign">
                                  {row.right.type === "add"
                                    ? "+"
                                    : row.right.type === "context"
                                      ? " "
                                      : ""}
                                </span>
                                {renderHighlightedSegments(
                                  row.rightSegments,
                                  row.right.content,
                                  row.right.type,
                                )}
                              </div>
                            ) : (
                              ""
                            )}
                          </td>
                        </tr>
                        {(rowComments.length > 0 ||
                          rowFindings.length > 0 ||
                          hasLeftComposer ||
                          hasRightComposer) && (
                          <tr key={`scomment-${idx}`} class="mr-comment-row">
                            <td colSpan={4}>
                              {(rowComments.length > 0 || hasLeftComposer || hasRightComposer) && (
                                <div class="mr-inline-comment-wrap">
                                  {rowComments.map(renderCommentCard)}
                                  {(hasLeftComposer || hasRightComposer) && renderComposerBox()}
                                </div>
                              )}
                              {rowFindings.length > 0 && (
                                <div class="mr-inline-finding-wrap">
                                  <InlineAiFindingList
                                    entries={rowFindings}
                                    comments={fileComments}
                                    t={t}
                                    onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
                                  />
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {(hunkOnlyComments.length > 0 || showHunkComposer) && (
            <div class="mr-hunk-comments-wrap">
              {hunkOnlyComments.map(renderCommentCard)}
              {showHunkComposer && renderComposerBox()}
            </div>
          )}

          {slice.isHunkEnd && (
            <HunkReviewCard
              hunkIndex={hunk.index}
              synthesis={reviewState?.synthesis ?? null}
              synthesisItems={fallbackSynthesisItems}
              synthesizing={reviewState?.synthesizing ?? null}
              synthesisError={reviewState?.synthesisError ?? null}
              engineStates={hunkEngineStates}
              hunkComments={hunkAllComments}
              showNoneFindings={showNoneFindings}
              onShowNoneFindingsChange={onShowNoneFindingsChange}
              t={t}
              onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
            />
          )}
        </section>
      );
    });
  };

  const innerSections = (
    <>
      {(fileLevelComments.length > 0 ||
        fileLevelAiFindings.length > 0 ||
        (composer?.target.kind === "file" && !composer.editingId)) && (
        <div class="mr-file-comments-section">
          {fileLevelComments.map(renderCommentCard)}
          {composer?.target.kind === "file" && !composer.editingId && renderComposerBox()}
          {fileLevelAiFindings.length > 0 && (
            <InlineAiFindingList
              title={t("mrInlineFindingFileTitle")}
              entries={fileLevelAiFindings}
              comments={fileComments}
              t={t}
              onAdoptFinding={(input) => handleAdoptFinding(null, input)}
            />
          )}
        </div>
      )}

      {moveKind === "mechanical_move" && (
        <div class="notice info mr-mech-move-banner">{t("mrMechMoveNotice")}</div>
      )}

      {renderHunksContent()}
    </>
  );

  return (
    <div
      ref={viewerRef}
      class={`mr-diff-viewer ${diffMode === "split" ? "is-split" : "is-unified"} ${
        wrapLines ? "is-wrapped" : "is-nowrap"
      }`}
      style={viewerStyle}
    >
      <div class="mr-diff-header">
        <div class="mr-diff-file-title-wrap">
          <span class={`mr-status-badge mr-status-${file.status.toLowerCase()}`}>
            {file.status}
          </span>
          <span class="mr-diff-file-path mono" title={file.path}>
            {file.path}
          </span>
          {file.oldPath && file.oldPath !== file.path && (
            <span
              class="mr-diff-rename-info mono"
              title={t("mrRenamedFrom", { oldPath: file.oldPath })}
            >
              {t("mrRenamedFrom", { oldPath: file.oldPath })}
            </span>
          )}
          <span class="mr-churn mono">
            <span class="mr-churn-plus">+{file.plus}</span>{" "}
            <span class="mr-churn-minus">-{file.minus}</span>
          </span>
        </div>

        <div class="mr-diff-toolbar">
          <div class="theme-segmented mr-diff-mode-seg" role="group">
            <button
              type="button"
              class={`theme-seg-btn ${diffMode === "split" ? "active" : ""}`}
              onClick={() => onDiffModeChange("split")}
            >
              {t("mrDiffSplit")}
            </button>
            <button
              type="button"
              class={`theme-seg-btn ${diffMode === "unified" ? "active" : ""}`}
              onClick={() => onDiffModeChange("unified")}
            >
              {t("mrDiffUnified")}
            </button>
          </div>

          <div
            class="theme-segmented mr-diff-font-seg"
            role="group"
            aria-label={t("mrDiffFontSizeLabel")}
          >
            <button
              type="button"
              class="theme-seg-btn"
              disabled={diffFontSize <= MIN_DIFF_FONT_SIZE}
              title={withShortcut(t("mrDiffFontSmallerTitle"), activeShortcuts.font_decrease)}
              onClick={() =>
                onDiffFontSizeChange(Math.max(MIN_DIFF_FONT_SIZE, diffFontSize - 1))
              }
            >
              A-
            </button>
            <button
              type="button"
              class="theme-seg-btn mono mr-diff-font-readout"
              title={withShortcut(t("mrDiffFontResetTitle"), activeShortcuts.font_reset)}
              onClick={() => onDiffFontSizeChange(DEFAULT_DIFF_FONT_SIZE)}
            >
              {diffFontSize}px
            </button>
            <button
              type="button"
              class="theme-seg-btn"
              disabled={diffFontSize >= MAX_DIFF_FONT_SIZE}
              title={withShortcut(t("mrDiffFontLargerTitle"), activeShortcuts.font_increase)}
              onClick={() =>
                onDiffFontSizeChange(Math.min(MAX_DIFF_FONT_SIZE, diffFontSize + 1))
              }
            >
              A+
            </button>
          </div>

          <button
            type="button"
            class={`btn btn-sm ${wrapLines ? "btn-primary" : ""}`}
            onClick={() => onWrapLinesChange(!wrapLines)}
          >
            {withShortcut(t("mrDiffWrap"), activeShortcuts.toggle_wrap)}
          </button>

          <button type="button" class="btn btn-sm" onClick={openFileComposer}>
            {withShortcut(t("mrAddFileComment"), activeShortcuts.file_comment)}
          </button>

          <button
            type="button"
            class={`btn btn-sm ${isRead ? "mr-btn-read-active" : ""}`}
            onClick={() => onToggleRead(file.path)}
          >
            {withShortcut(
              isRead ? `✓ ${t("mrMarkUnread")}` : t("mrMarkRead"),
              activeShortcuts.toggle_read,
            )}
          </button>

          {!pureMove && hunks.length > 0 && (
            <>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                disabled={Boolean(reviewState?.reviewing) || !aiEnabled}
                onClick={() => onReviewFile(file.path, { force: hasAnyFindings })}
              >
                {reviewState?.reviewing
                  ? t("mrReviewingBtn")
                  : hasAnyFindings
                    ? t("mrRereviewFileBtn")
                    : t("mrReviewFileBtn")}
              </button>
              {synthesizerEnabled && hasSucceededEngine && !reviewState?.reviewing && (
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={!aiEnabled}
                  onClick={() => onReviewFile(file.path, { forceSynthesis: true })}
                >
                  {t("mrResynthesizeBtn")}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {isLfsFile && (
        <div class={`mr-lfs-bar ${lfsState.error ? "is-error" : ""}`}>
          <div class="mr-lfs-bar-left">
            <span class="mr-mini-badge lfs">LFS</span>
            {lfsState.expanding ? (
              <span>
                <span class="mr-mini-spinner" aria-hidden="true" /> {t("mrLfsExpanding")}
              </span>
            ) : lfsState.error ? (
              <span class="mr-lfs-error">{t("mrLfsExpandError", { err: lfsState.error })}</span>
            ) : isLfsExpanded ? (
              <span>{t("mrLfsExpandedLabel")}</span>
            ) : (
              <span>{t("mrLfsPointerLabel")}</span>
            )}
          </div>
          <div class="mr-lfs-bar-actions">
            {isLfsExpanded && pointerFile && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setShowLfsPointerView((v) => !v)}
              >
                {showLfsPointerView ? t("mrLfsViewDiff") : t("mrLfsViewPointer")}
              </button>
            )}
            {(!isLfsExpanded || lfsState.error) && !lfsState.expanding && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => onRetryLfsExpand(file.path)}
              >
                {t("mrLfsRetryExpand")}
              </button>
            )}
          </div>
        </div>
      )}

      {reviewState?.streamError && (
        <div class="notice error mr-diff-stream-error">{reviewState.streamError}</div>
      )}

      {paginated.totalPages > 1 && (
        <div class="mr-pagination-bar">
          <span class="mr-pagination-info">
            {t("mrPageInfo", {
              page: paginated.page,
              totalPages: paginated.totalPages,
              from: paginated.startLine,
              to: paginated.endLine,
              totalLines: paginated.totalLines,
            })}
          </span>
          <div class="mr-pagination-actions">
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t("mrPrevPage")}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page >= paginated.totalPages}
              onClick={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
            >
              {t("mrNextPage")}
            </button>
          </div>
        </div>
      )}

      <div class="mr-diff-body" ref={diffBodyRef} onWheel={handleSplitWheel}>
        {diffMode === "unified" && !wrapLines ? (
          <div class="mr-unified-canvas">{innerSections}</div>
        ) : (
          innerSections
        )}
      </div>

      {diffMode === "split" && !wrapLines && splitScrollMetrics.overflowing && (
        <div
          class="mr-split-docked-scrollbar"
          ref={splitDockedScrollRef}
          onScroll={handleDockedScrollbarScroll}
          aria-label="Horizontal diff scrollbar"
        >
          <div
            class="mr-split-docked-spacer"
            style={{ width: `${splitScrollMetrics.trackWidth}px` }}
          />
        </div>
      )}

      {paginated.totalPages > 1 && (
        <div class="mr-pagination-bar mr-pagination-bottom">
          <span class="mr-pagination-info">
            {t("mrPageInfo", {
              page: paginated.page,
              totalPages: paginated.totalPages,
              from: paginated.startLine,
              to: paginated.endLine,
              totalLines: paginated.totalLines,
            })}
          </span>
          <div class="mr-pagination-actions">
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t("mrPrevPage")}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page >= paginated.totalPages}
              onClick={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
            >
              {t("mrNextPage")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
