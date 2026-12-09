import fs from "node:fs";
import path from "node:path";
import {
  cleanSnippet,
  normalizeIsoTimestamp,
  readAgyConversationDbFallback,
  readAgySummaryMetadata,
  toNonNegInt,
  type AgySummaryMeta,
} from "./insights-sqlite.js";
import type { TokenUsage } from "./insights-types.js";
import { WORK_MODES } from "./native.js";
import { hostHome } from "./paths.js";
import { extractModelEffort } from "./pricing.js";

const DAY_MS = 86_400_000;

/** Normalized session telemetry scanned from a local Antigravity or Codex host log. */
export interface HostSessionRecord {
  id: string;
  host: "agy" | "codex";
  parentId: string | null;
  cwd: string | null;
  title: string;
  model: string | null;
  effort: string | null;
  timestamp: string;
  endTimestamp: string | null;
  elapsedMs: number | null;
  usage: TokenUsage | null;
  status: "completed" | "retry" | "failed" | "unknown";
  agentName?: string | null;
  batonAttributed?: boolean;
  detectedWorkModes?: string[];
}

const IGNORED_WORK_MODE_TOKENS = new Set([
  "mode",
  "work_mode",
  "workmode",
  "string",
  "null",
  "unknown",
  "unspecified",
  "must",
  "is",
  "be",
  "for",
  "to",
  "in",
  "of",
  "or",
  "and",
  "the",
  "invalid",
]);

function extractBatonWorkModes(raw: string): string[] {
  if (!raw) return [];
  const found: string[] = [];
  const patterns = [
    /"work_mode"\s*:\s*"([a-z][a-z0-9_-]{1,31})"/g,
    /\bbaton\s+(?:spawn|match)\b[^\n]{0,240}?--work-mode(?:=|\s+)(?:["'])?([a-z][a-z0-9_-]{1,31})(?:["'])?/g,
  ];
  const matches: Array<{ index: number; mode: string }> = [];
  for (const re of patterns) {
    for (const m of raw.matchAll(re)) {
      const candidate = (m[1] || "").trim().toLowerCase();
      if (!candidate || IGNORED_WORK_MODE_TOKENS.has(candidate)) continue;
      // Drop truncated prefixes of known work modes (e.g. "implemen" from truncated logs)
      if (WORK_MODES.some((known) => known !== candidate && known.startsWith(candidate))) continue;
      matches.push({ index: m.index ?? 0, mode: candidate });
    }
  }
  matches.sort((a, b) => a.index - b.index);
  for (const item of matches) {
    // Collapse immediate duplicates from command + JSON response right next to each other
    if (found.length === 0 || found[found.length - 1] !== item.mode) {
      found.push(item.mode);
    }
  }
  return found;
}

function hasBatonMarker(raw: string): boolean {
  if (!raw) return false;
  return (
    raw.includes("[Baton worker brief]") ||
    raw.includes("baton spawn") ||
    raw.includes("$baton ") ||
    raw.includes("$baton\n") ||
    raw.includes("/baton ") ||
    raw.includes("/baton\n") ||
    raw.includes("/baton<")
  );
}

/** Resolve the Antigravity data root directory from env or user home. */
export function agyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env.BATON_AGY_DATA_DIR || "").trim();
  return override || path.join(hostHome(env), ".gemini", "antigravity");
}

/** Resolve the Codex home directory from env or user home. */
export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env.BATON_CODEX_HOME || env.CODEX_HOME || "").trim();
  return override || path.join(hostHome(env), ".codex");
}

interface FileCacheEntry {
  mtimeMs: number;
  size: number;
  metaRev: string;
  record: HostSessionRecord;
}

const agySessionCache = new Map<string, FileCacheEntry>();
const codexSessionCache = new Map<string, FileCacheEntry>();

function fileStatRev(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

/** Optional cutoff/limit parameters for scanning local host session logs. */
export interface ScanHostOptions {
  cutoffMs?: number | null;
  limit?: number | null;
}

function normalizeScanOptions(arg?: number | ScanHostOptions): {
  cutoffMs: number | null;
  limit: number | null;
} {
  if (typeof arg === "number") {
    return { cutoffMs: null, limit: arg > 0 ? arg : null };
  }
  return {
    cutoffMs: arg?.cutoffMs ?? null,
    limit: arg?.limit && arg.limit > 0 ? arg.limit : null,
  };
}

/** Scan Antigravity transcripts and optional readonly SQLite metadata into session records. */
export async function scanAntigravitySessions(
  env: NodeJS.ProcessEnv = process.env,
  options?: number | ScanHostOptions,
): Promise<HostSessionRecord[]> {
  const { cutoffMs, limit } = normalizeScanOptions(options);
  const agyDir = agyDataDir(env);
  const brainDir = path.join(agyDir, "brain");
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(brainDir)) return [];
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const mtimeCutoff = cutoffMs !== null ? cutoffMs - DAY_MS : null;
  const candidates: Array<{ id: string; transcriptPath: string; mtimeMs: number; size: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const transcriptPath = path.join(
      brainDir,
      entry.name,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    try {
      const stat = fs.statSync(transcriptPath);
      if (!stat.isFile()) continue;
      if (mtimeCutoff !== null && stat.mtimeMs < mtimeCutoff) continue;
      candidates.push({ id: entry.name, transcriptPath, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      // Skip missing or unreadable transcript_full.jsonl.
    }
  }

  if (candidates.length === 0) return [];
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const selected = limit !== null ? candidates.slice(0, limit) : candidates;

  const summaryRev = `${fileStatRev(path.join(agyDir, "conversation_summaries.db"))}|${fileStatRev(path.join(agyDir, "conversation_summaries.db-wal"))}`;
  let summaries: Map<string, AgySummaryMeta> | null = null;
  const sessions: HostSessionRecord[] = [];

  for (const item of selected) {
    const cached = agySessionCache.get(item.transcriptPath);
    if (
      cached &&
      cached.mtimeMs === item.mtimeMs &&
      cached.size === item.size &&
      cached.metaRev === summaryRev
    ) {
      sessions.push(cached.record);
      continue;
    }

    if (summaries === null) {
      summaries = await readAgySummaryMetadata(agyDir);
    }

    let raw: string;
    try {
      raw = fs.readFileSync(item.transcriptPath, "utf8");
    } catch {
      continue;
    }

    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let plannerCount = 0;
    let model: string | null = null;
    let firstAt: string | null = null;
    let lastAt: string | null = null;
    let fallbackTitle = "";
    let lastStatus: HostSessionRecord["status"] = "unknown";

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const createdAt = normalizeIsoTimestamp(obj.created_at);
      if (createdAt) {
        if (!firstAt) firstAt = createdAt;
        lastAt = createdAt;
      }

      if (!fallbackTitle && obj.type === "USER_INPUT") {
        fallbackTitle = cleanSnippet(obj.content);
      }

      if (obj.type === "PLANNER_RESPONSE") {
        plannerCount += 1;
        const uncached = toNonNegInt(obj.input_tokens);
        const cached = toNonNegInt(obj.cache_read_tokens);
        const output = toNonNegInt(obj.output_tokens);
        inputTokens += uncached + cached;
        cachedTokens += cached;
        outputTokens += output;
        if (typeof obj.model === "string" && obj.model.trim()) {
          model = obj.model.trim();
        }
        if (obj.status === "DONE") lastStatus = "completed";
      }
    }

    let summary = summaries.get(item.id);
    if (!summary) {
      const dbFallback = await readAgyConversationDbFallback(agyDir, item.id);
      if (
        dbFallback.title ||
        dbFallback.cwd ||
        dbFallback.parentId ||
        dbFallback.model
      ) {
        summary = {
          title: summary?.title || dbFallback.title || null,
          cwd: summary?.cwd || dbFallback.cwd || null,
          parentId: summary?.parentId || dbFallback.parentId || null,
          agentName: summary?.agentName || null,
          lastModifiedTime: summary?.lastModifiedTime || null,
          model: summary?.model || dbFallback.model || null,
        };
      }
    }

    const effectiveModel = model || summary?.model || null;
    const totalTokens = inputTokens + outputTokens;
    const usage: TokenUsage | null =
      plannerCount > 0 || totalTokens > 0
        ? {
            input_tokens: inputTokens,
            cached_input_tokens: cachedTokens,
            output_tokens: outputTokens,
            total_tokens: totalTokens,
          }
        : null;

    const timestamp =
      firstAt || summary?.lastModifiedTime || new Date(item.mtimeMs).toISOString();
    const elapsedMs =
      firstAt && lastAt ? Math.max(0, Date.parse(lastAt) - Date.parse(firstAt)) : null;

    const isBaton = hasBatonMarker(raw);
    const record: HostSessionRecord = {
      id: item.id,
      host: "agy",
      parentId: summary?.parentId || null,
      cwd: summary?.cwd || null,
      title: summary?.title || fallbackTitle || summary?.agentName || item.id,
      model: effectiveModel,
      effort: effectiveModel ? extractModelEffort(effectiveModel) : null,
      timestamp,
      endTimestamp: lastAt,
      elapsedMs,
      usage,
      status: lastStatus,
      agentName: summary?.agentName || null,
      batonAttributed: isBaton,
      detectedWorkModes: isBaton ? extractBatonWorkModes(raw) : [],
    };
    agySessionCache.set(item.transcriptPath, {
      mtimeMs: item.mtimeMs,
      size: item.size,
      metaRev: summaryRev,
      record,
    });
    sessions.push(record);
  }

  return sessions;
}

function walkJsonlFiles(
  rootDir: string,
  out: Array<{ filePath: string; mtimeMs: number; size: number }>,
  mtimeCutoff: number | null = null,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(fullPath, out, mtimeCutoff);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stat = fs.statSync(fullPath);
        if (mtimeCutoff !== null && stat.mtimeMs < mtimeCutoff) continue;
        out.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // Ignore stat failures.
      }
    }
  }
}

function parseTokenSnapshot(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const input = toNonNegInt(record.input_tokens);
  const cached = Math.min(toNonNegInt(record.cached_input_tokens), input);
  const output = toNonNegInt(record.output_tokens);
  const declaredTotal = toNonNegInt(record.total_tokens);
  const total = Math.max(declaredTotal, input + output);
  if (input === 0 && output === 0 && total === 0) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    total_tokens: total,
  };
}

function readCodexSessionIndex(codexHome: string): Map<string, string> {
  const indexMap = new Map<string, string>();
  const indexPath = path.join(codexHome, "session_index.jsonl");
  let raw: string;
  try {
    if (!fs.existsSync(indexPath)) return indexMap;
    raw = fs.readFileSync(indexPath, "utf8");
  } catch {
    return indexMap;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      const name = typeof obj.thread_name === "string" ? obj.thread_name.trim() : "";
      if (id && name) indexMap.set(id, name);
    } catch {
      // ignore malformed lines
    }
  }
  return indexMap;
}

/** Scan Codex rollout JSONL logs (both sessions and archived_sessions) into session records. */
export async function scanCodexSessions(
  env: NodeJS.ProcessEnv = process.env,
  options?: number | ScanHostOptions,
): Promise<HostSessionRecord[]> {
  const { cutoffMs, limit } = normalizeScanOptions(options);
  const codexHome = codexHomeDir(env);
  const scanDirs = [
    path.join(codexHome, "sessions"),
    path.join(codexHome, "archived_sessions"),
  ];
  const mtimeCutoff = cutoffMs !== null ? cutoffMs - DAY_MS : null;
  const allFiles: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  for (const dir of scanDirs) {
    try {
      if (fs.existsSync(dir)) walkJsonlFiles(dir, allFiles, mtimeCutoff);
    } catch {
      // Ignore unreadable directory
    }
  }
  if (allFiles.length === 0) return [];

  allFiles.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const selected = limit !== null ? allFiles.slice(0, limit) : allFiles;
  const indexRev = fileStatRev(path.join(codexHome, "session_index.jsonl"));
  let sessionIndex: Map<string, string> | null = null;
  const byId = new Map<string, HostSessionRecord>();

  for (const file of selected) {
    const cached = codexSessionCache.get(file.filePath);
    if (
      cached &&
      cached.mtimeMs === file.mtimeMs &&
      cached.size === file.size &&
      cached.metaRev === indexRev
    ) {
      if (!byId.has(cached.record.id)) byId.set(cached.record.id, cached.record);
      continue;
    }

    if (sessionIndex === null) {
      sessionIndex = readCodexSessionIndex(codexHome);
    }

    let raw: string;
    try {
      raw = fs.readFileSync(file.filePath, "utf8");
    } catch {
      continue;
    }

    let id = path.basename(file.filePath, ".jsonl");
    let parentId: string | null = null;
    let cwd: string | null = null;
    let model: string | null = null;
    let effort: string | null = null;
    let startTimestamp: string | null = null;
    let endTimestamp: string | null = null;
    let title = "";
    let agentRole = "";
    let agentPathLeaf = "";
    let agentNickname = "";
    let completed = false;
    let latestTotalUsage: TokenUsage | null = null;
    let accumulatedLastInput = 0;
    let accumulatedLastCached = 0;
    let accumulatedLastOutput = 0;
    let hasLastDelta = false;

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const lineTimestamp = normalizeIsoTimestamp(obj.timestamp);
      if (lineTimestamp) {
        if (!startTimestamp) startTimestamp = lineTimestamp;
        endTimestamp = lineTimestamp;
      }

      const payload =
        obj.payload && typeof obj.payload === "object"
          ? (obj.payload as Record<string, unknown>)
          : null;

      if (obj.type === "session_meta" && payload) {
        const metaId =
          typeof payload.id === "string" && payload.id.trim()
            ? payload.id.trim()
            : typeof payload.thread_id === "string" && payload.thread_id.trim()
              ? payload.thread_id.trim()
              : null;
        if (metaId) id = metaId;

        const explicitParent =
          typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()
            ? payload.parent_thread_id.trim()
            : null;
        const sessionId =
          typeof payload.session_id === "string" && payload.session_id.trim()
            ? payload.session_id.trim()
            : null;
        if (explicitParent && explicitParent !== id) {
          parentId = explicitParent;
        } else if (sessionId && sessionId !== id) {
          parentId = sessionId;
        }

        if (typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        if (typeof payload.agent_role === "string" && payload.agent_role.trim()) {
          agentRole = payload.agent_role.trim();
        }
        if (typeof payload.agent_path === "string" && payload.agent_path.trim()) {
          const segments = payload.agent_path
            .trim()
            .split("/")
            .map((segment) => segment.trim())
            .filter(Boolean);
          if (segments.length > 0) {
            agentPathLeaf = segments[segments.length - 1];
          }
        }
        if (typeof payload.agent_nickname === "string" && payload.agent_nickname.trim()) {
          agentNickname = payload.agent_nickname.trim();
        }
        const metaTs = normalizeIsoTimestamp(payload.timestamp);
        if (metaTs) startTimestamp = metaTs;
      } else if (obj.type === "turn_context" && payload) {
        if (typeof payload.model === "string" && payload.model.trim()) {
          model = payload.model.trim();
        }
        if (!cwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        const ctxEffort =
          typeof payload.reasoning_effort === "string" && payload.reasoning_effort.trim()
            ? payload.reasoning_effort.trim()
            : typeof payload.effort === "string" && payload.effort.trim()
              ? payload.effort.trim()
              : null;
        if (ctxEffort) effort = ctxEffort;
      } else if (obj.type === "event_msg" && payload) {
        if (payload.type === "thread_settings_applied") {
          const settings =
            payload.thread_settings && typeof payload.thread_settings === "object"
              ? (payload.thread_settings as Record<string, unknown>)
              : null;
          if (!model && settings && typeof settings.model === "string" && settings.model.trim()) {
            model = settings.model.trim();
          }
          if (
            !effort &&
            settings &&
            typeof settings.reasoning_effort === "string" &&
            settings.reasoning_effort.trim()
          ) {
            effort = settings.reasoning_effort.trim();
          }
        } else if (payload.type === "user_message" && !title) {
          title = cleanSnippet(payload.message ?? payload.text ?? payload.content);
        } else if (payload.type === "token_count") {
          const info =
            payload.info && typeof payload.info === "object"
              ? (payload.info as Record<string, unknown>)
              : null;
          if (info) {
            const totalSnap = parseTokenSnapshot(info.total_token_usage);
            if (totalSnap) {
              latestTotalUsage = totalSnap;
            } else {
              const lastSnap = parseTokenSnapshot(info.last_token_usage);
              if (lastSnap) {
                hasLastDelta = true;
                accumulatedLastInput += lastSnap.input_tokens;
                accumulatedLastCached += lastSnap.cached_input_tokens;
                accumulatedLastOutput += lastSnap.output_tokens;
              }
            }
          }
        } else if (payload.type === "task_complete") {
          completed = true;
        }
      } else if (obj.type === "token_count") {
        const info =
          obj.info && typeof obj.info === "object"
            ? (obj.info as Record<string, unknown>)
            : null;
        if (info) {
          const totalSnap = parseTokenSnapshot(info.total_token_usage);
          if (totalSnap) latestTotalUsage = totalSnap;
        }
      }
    }

    const usage: TokenUsage | null =
      latestTotalUsage ||
      (hasLastDelta
        ? {
            input_tokens: accumulatedLastInput,
            cached_input_tokens: accumulatedLastCached,
            output_tokens: accumulatedLastOutput,
            total_tokens: accumulatedLastInput + accumulatedLastOutput,
          }
        : null);

    const effectiveTimestamp = startTimestamp || new Date(file.mtimeMs).toISOString();
    const elapsedMs =
      startTimestamp && endTimestamp
        ? Math.max(0, Date.parse(endTimestamp) - Date.parse(startTimestamp))
        : null;

    const indexedSelf = sessionIndex.get(id) || "";
    const indexedParent = parentId ? sessionIndex.get(parentId) || "" : "";
    const resolvedTitle =
      indexedSelf ||
      (indexedParent ? (agentNickname ? `${indexedParent} · ${agentNickname}` : indexedParent) : "") ||
      title ||
      (cwd ? `${path.basename(cwd)}${agentNickname ? ` · ${agentNickname}` : ""}` : id);

    const isBaton = hasBatonMarker(raw);
    const record: HostSessionRecord = {
      id,
      host: "codex",
      parentId,
      cwd,
      title: resolvedTitle,
      model,
      effort: effort || (model ? extractModelEffort(model) : null),
      timestamp: effectiveTimestamp,
      endTimestamp,
      elapsedMs,
      usage,
      status: completed ? "completed" : usage ? "completed" : "unknown",
      agentName: agentRole || agentPathLeaf || agentNickname || null,
      batonAttributed: isBaton,
      detectedWorkModes: isBaton ? extractBatonWorkModes(raw) : [],
    };
    codexSessionCache.set(file.filePath, {
      mtimeMs: file.mtimeMs,
      size: file.size,
      metaRev: indexRev,
      record,
    });
    if (!byId.has(record.id)) byId.set(record.id, record);
  }

  return [...byId.values()];
}
