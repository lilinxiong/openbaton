import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type {
  CommentComposerState,
  DiffViewMode,
  FileReviewRuntimeState,
  SplitScrollMetrics,
} from "./viewer-types";

export interface UseSplitDiffScrollParams {
  diffMode: DiffViewMode;
  wrapLines: boolean;
  filePath?: string;
  filePatch?: string;
  fileLfs?: string;
  diffFontSize: number;
  page: number;
  showLfsPointerView: boolean;
  reviewState: FileReviewRuntimeState | null;
  commentsCount: number;
  composer: CommentComposerState | null;
}

export function useSplitDiffScroll(params: UseSplitDiffScrollParams) {
  const {
    diffMode,
    wrapLines,
    filePath,
    filePatch,
    fileLfs,
    diffFontSize,
    page,
    showLfsPointerView,
    reviewState,
    commentsCount,
    composer,
  } = params;

  const [splitScrollMetrics, setSplitScrollMetrics] = useState<SplitScrollMetrics>({
    overflowing: false,
    trackWidth: 0,
    maxScrollLeft: 0,
  });

  const viewerRef = useRef<HTMLDivElement>(null);
  const diffBodyRef = useRef<HTMLDivElement>(null);
  const splitDockedScrollRef = useRef<HTMLDivElement>(null);
  const splitScrollLeftRef = useRef<number>(0);

  useEffect(() => {
    splitScrollLeftRef.current = 0;
    if (diffBodyRef.current) {
      diffBodyRef.current.scrollTop = 0;
      diffBodyRef.current.scrollLeft = 0;
    }
    if (splitDockedScrollRef.current) {
      splitDockedScrollRef.current.scrollLeft = 0;
    }
  }, [filePath]);

  useEffect(() => {
    splitScrollLeftRef.current = 0;
    if (diffBodyRef.current) {
      diffBodyRef.current.scrollLeft = 0;
    }
    if (splitDockedScrollRef.current) {
      splitDockedScrollRef.current.scrollLeft = 0;
    }
  }, [diffMode, wrapLines, page]);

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
    filePath,
    filePatch,
    fileLfs,
    diffFontSize,
    page,
    showLfsPointerView,
    reviewState,
    commentsCount,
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

  return {
    viewerRef,
    diffBodyRef,
    splitDockedScrollRef,
    splitScrollMetrics,
    measureViewportAndSplit,
    handleSplitHalfScroll,
    handleDockedScrollbarScroll,
    handleSplitWheel,
  };
}
