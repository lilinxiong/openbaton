import type {
  EngineReviewResult,
  MrCommentSide,
  MrFileDiff,
  MrReviewComment,
  MrShortcutsConfig,
  ReviewHunkItem,
  SaveMrCommentRequest,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../../types";
import type { ParsedDiffHunk, SplitDiffRow } from "./types";
import type { InlineAiFindingEntry } from "../HunkReviewCard";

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

export type CommentComposerTarget =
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

export interface CommentComposerState {
  target: CommentComposerTarget;
  editingId?: string;
  body: string;
}

export interface SplitBandInlineWidget {
  comments: MrReviewComment[];
  findings: InlineAiFindingEntry[];
  showComposer: boolean;
}

export interface SplitBand {
  rows: Array<{ row: SplitDiffRow; rowIndex: number }>;
  widget: SplitBandInlineWidget | null;
}

export interface SplitScrollMetrics {
  overflowing: boolean;
  trackWidth: number;
  maxScrollLeft: number;
}

export interface OpenLineComposerArgs {
  hunkIndex: number;
  side: "old" | "new";
  oldLine: number | undefined;
  newLine: number | undefined;
  codeSnippet: string;
}

export interface AdoptFindingHandler {
  (
    hunk: ParsedDiffHunk | null,
    input: {
      hunkIndex: number;
      side?: MrCommentSide;
      oldLine?: number;
      newLine?: number;
      body: string;
      sourceEngine: string;
      sourceModel?: string;
      risk: ReviewHunkItem["risk"];
    },
  ): Promise<void>;
}
