import { useEffect, useRef, useState } from "preact/hooks";
import type { MrFileDiff, MrReviewComment, SaveMrCommentRequest } from "../../../types";
import type { AdoptFindingInput } from "../HunkReviewCard";
import { extractLineWindowSnippet } from "./patch";
import { extractHunkSnippet } from "./diff-helpers";
import type { ParsedDiffHunk } from "./types";
import type {
  CommentComposerState,
  CommentComposerTarget,
  OpenLineComposerArgs,
} from "./viewer-types";

export interface UseDiffCommentsParams {
  file: MrFileDiff | null;
  fileComments: readonly MrReviewComment[];
  fileCommentSignal?: number;
  onSaveComment: (input: Omit<SaveMrCommentRequest, "canonicalUrl">) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
}

export function useDiffComments({
  file,
  fileComments,
  fileCommentSignal,
  onSaveComment,
  onDeleteComment,
}: UseDiffCommentsParams) {
  const [composer, setComposer] = useState<CommentComposerState | null>(null);
  const [savingComment, setSavingComment] = useState(false);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);

  const commentTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevFileCommentSignalRef = useRef<number>(fileCommentSignal ?? 0);

  useEffect(() => {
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

  const openLineComposer = (args: OpenLineComposerArgs) => {
    setCommentError(null);
    setComposer({
      target: {
        kind: "line",
        hunkIndex: args.hunkIndex,
        side: args.side,
        ...(args.oldLine !== undefined ? { oldLine: args.oldLine } : {}),
        ...(args.newLine !== undefined ? { newLine: args.newLine } : {}),
        codeSnippet: args.codeSnippet,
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

  const handleCancelComposer = () => {
    setComposer(null);
    setCommentError(null);
  };

  const handleChangeComposerBody = (body: string) => {
    setComposer((prev) => (prev ? { ...prev, body } : prev));
  };

  const handleSubmitComposer = async () => {
    if (!file || !composer || savingComment) return;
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
        ...(existing?.sourceEngineId ? { sourceEngineId: existing.sourceEngineId } : {}),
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
    if (!file) return;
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
      ...(input.sourceEngineId ? { sourceEngineId: input.sourceEngineId } : {}),
      ...(input.sourceModel ? { sourceModel: input.sourceModel } : {}),
      risk: input.risk,
    });
  };

  return {
    composer,
    savingComment,
    deletingCommentId,
    commentError,
    commentTextareaRef,
    openFileComposer,
    openHunkComposer,
    openLineComposer,
    openEditComposer,
    handleCancelComposer,
    handleChangeComposerBody,
    handleSubmitComposer,
    handleDeleteCommentClick,
    handleAdoptFinding,
  };
}
