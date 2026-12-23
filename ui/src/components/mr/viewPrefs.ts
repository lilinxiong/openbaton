import type { MrConfig, MrViewPrefs } from "../../types";

export const MR_VIEW_PREFS_STORAGE_KEY = "openbaton.mr.viewPrefs";
export const LEGACY_SIDEBAR_WIDTH_STORAGE_KEY = "openbaton.mr.sidebarWidth";

export const DEFAULT_SIDEBAR_WIDTH = 284;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 520;

export const MIN_DIFF_FONT_SIZE = 11;
export const MAX_DIFF_FONT_SIZE = 22;
export const DEFAULT_DIFF_FONT_SIZE = 13;

export interface MrViewPrefsLocal {
  riskReview: boolean;
  diffMode: "split" | "unified";
  wrapLines: boolean;
  diffFontSize: number;
  viewMode: "tree" | "flat";
  unreadOnly: boolean;
  hidePureMove: boolean;
  hideFunnelFiltered: boolean;
  sortByChurn: boolean;
  sidebarWidth: number;
  mainSidebarCollapsed: boolean;
  showNoneFindings: boolean;
}

export const DEFAULT_MR_VIEW_PREFS: MrViewPrefsLocal = {
  riskReview: false,
  diffMode: "split",
  wrapLines: false,
  diffFontSize: DEFAULT_DIFF_FONT_SIZE,
  viewMode: "tree",
  unreadOnly: false,
  hidePureMove: false,
  hideFunnelFiltered: false,
  sortByChurn: false,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  mainSidebarCollapsed: false,
  showNoneFindings: false,
};

export function clampSidebarWidth(width: unknown): number {
  const num = typeof width === "number" ? width : Number(width);
  if (!Number.isFinite(num)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(num)));
}

export function clampDiffFontSize(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_DIFF_FONT_SIZE;
  return Math.min(MAX_DIFF_FONT_SIZE, Math.max(MIN_DIFF_FONT_SIZE, Math.round(num)));
}

function normalizePartialPrefs(raw: Record<string, unknown>): Partial<MrViewPrefsLocal> {
  const out: Partial<MrViewPrefsLocal> = {};
  if (typeof raw.riskReview === "boolean") out.riskReview = raw.riskReview;
  if (raw.diffMode === "split" || raw.diffMode === "unified") {
    out.diffMode = raw.diffMode;
  }
  if (typeof raw.wrapLines === "boolean") {
    out.wrapLines = raw.wrapLines;
  }
  if (typeof raw.diffFontSize === "number" && Number.isFinite(raw.diffFontSize)) {
    out.diffFontSize = clampDiffFontSize(raw.diffFontSize);
  }
  if (raw.viewMode === "tree" || raw.viewMode === "flat") {
    out.viewMode = raw.viewMode;
  }
  if (typeof raw.unreadOnly === "boolean") {
    out.unreadOnly = raw.unreadOnly;
  }
  if (typeof raw.hidePureMove === "boolean") {
    out.hidePureMove = raw.hidePureMove;
  }
  if (typeof raw.hideFunnelFiltered === "boolean") {
    out.hideFunnelFiltered = raw.hideFunnelFiltered;
  }
  if (typeof raw.sortByChurn === "boolean") {
    out.sortByChurn = raw.sortByChurn;
  }
  if (typeof raw.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth)) {
    out.sidebarWidth = clampSidebarWidth(raw.sidebarWidth);
  }
  if (typeof raw.mainSidebarCollapsed === "boolean") {
    out.mainSidebarCollapsed = raw.mainSidebarCollapsed;
  }
  if (typeof raw.showNoneFindings === "boolean") {
    out.showNoneFindings = raw.showNoneFindings;
  }
  return out;
}

export function readMrViewPrefs(): MrViewPrefsLocal {
  let parsed: Partial<MrViewPrefsLocal> = {};
  try {
    const raw = window.localStorage.getItem(MR_VIEW_PREFS_STORAGE_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = normalizePartialPrefs(obj as Record<string, unknown>);
      }
    }
    if (parsed.sidebarWidth === undefined) {
      const legacyWidth = window.localStorage.getItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY);
      if (legacyWidth) {
        parsed.sidebarWidth = clampSidebarWidth(Number(legacyWidth));
      }
    }
  } catch {
    // ignore storage errors
  }
  return {
    ...DEFAULT_MR_VIEW_PREFS,
    ...parsed,
  };
}

export function writeMrViewPrefs(patch: Partial<MrViewPrefsLocal>): MrViewPrefsLocal {
  const current = readMrViewPrefs();
  const next: MrViewPrefsLocal = {
    ...current,
    ...normalizePartialPrefs(patch as Record<string, unknown>),
  };
  try {
    window.localStorage.setItem(MR_VIEW_PREFS_STORAGE_KEY, JSON.stringify(next));
    if (patch.sidebarWidth !== undefined) {
      window.localStorage.setItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY, String(next.sidebarWidth));
    }
  } catch {
    // ignore storage errors
  }
  return next;
}

export function serverConfigToLocalPrefs(config: MrConfig): Partial<MrViewPrefsLocal> {
  const out: Partial<MrViewPrefsLocal> = {};
  if (typeof config.diff_font_size === "number" && Number.isFinite(config.diff_font_size)) {
    out.diffFontSize = clampDiffFontSize(config.diff_font_size);
  }
  const vp = config.view_prefs;
  if (!vp) return out;
  if (vp.diff_mode === "split" || vp.diff_mode === "unified") {
    out.diffMode = vp.diff_mode;
  }
  if (typeof vp.wrap_lines === "boolean") {
    out.wrapLines = vp.wrap_lines;
  }
  if (vp.view_mode === "tree" || vp.view_mode === "flat") {
    out.viewMode = vp.view_mode;
  }
  if (typeof vp.unread_only === "boolean") {
    out.unreadOnly = vp.unread_only;
  }
  if (typeof vp.hide_pure_move === "boolean") {
    out.hidePureMove = vp.hide_pure_move;
  }
  if (typeof vp.sort_by_churn === "boolean") {
    out.sortByChurn = vp.sort_by_churn;
  }
  if (typeof vp.sidebar_width === "number" && Number.isFinite(vp.sidebar_width)) {
    out.sidebarWidth = clampSidebarWidth(vp.sidebar_width);
  }
  if (typeof vp.main_sidebar_collapsed === "boolean") {
    out.mainSidebarCollapsed = vp.main_sidebar_collapsed;
  }
  if (typeof vp.show_none_findings === "boolean") {
    out.showNoneFindings = vp.show_none_findings;
  }
  return out;
}

export function localPrefsToServerConfig(prefs: MrViewPrefsLocal): {
  diff_font_size: number;
  view_prefs: MrViewPrefs;
} {
  return {
    diff_font_size: clampDiffFontSize(prefs.diffFontSize),
    view_prefs: {
      diff_mode: prefs.diffMode,
      wrap_lines: prefs.wrapLines,
      view_mode: prefs.viewMode,
      unread_only: prefs.unreadOnly,
      hide_pure_move: prefs.hidePureMove,
      sort_by_churn: prefs.sortByChurn,
      sidebar_width: clampSidebarWidth(prefs.sidebarWidth),
      main_sidebar_collapsed: prefs.mainSidebarCollapsed,
      show_none_findings: prefs.showNoneFindings,
    },
  };
}
