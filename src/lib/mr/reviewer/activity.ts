import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { writeFileAtomicSync } from "../../fs-utils.js";
import { isSqliteExclusivelyLocked, releaseSqliteLock, trySqliteLock } from "../store/sqlite-driver.js";
import type { MrStore } from "../store.js";
import type { ReviewMrOptions, ReviewMrOutput, ReviewStreamEvent } from "./types.js";

interface ReviewActivity {
  headSha: string;
  runId: string;
  stage: "prefilter" | "planner" | "review" | "synthesis";
  traceId?: string;
  done: number;
  total: number;
}

function activityPath(dbPath: string, canonicalUrl: string) {
  const key = createHash("sha256").update(canonicalUrl).digest("hex");
  return `${dbPath}.activity/${key}`;
}

// The JSON is only a snapshot. The live transaction, automatically released by
// the OS on process exit, is authoritative even after a crash leaves JSON behind.
export async function readReviewActivity(dbPath: string, canonicalUrl: string, headSha: string): Promise<ReviewActivity | null> {
  const file = activityPath(dbPath, canonicalUrl);
  if (!fs.existsSync(file + ".json")) return null;
  if (!await isSqliteExclusivelyLocked(file + ".sqlite")) return null;
  try {
    const activity: ReviewActivity = JSON.parse(fs.readFileSync(file + ".json", "utf8"));
    return activity.headSha === headSha ? activity : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function reserveReview(store: MrStore, canonicalUrl: string, headSha: string, total: number, scope: "mr" | "file" = "mr") {
  const file = activityPath(store.dbPath, canonicalUrl);
  const lock = await trySqliteLock(file + ".sqlite", true);
  if (!lock) return null;
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    try {
      fs.rmSync(file + ".json", { force: true });
    } finally {
      releaseSqliteLock(lock);
    }
  };
  const snapshot: ReviewActivity = { headSha, runId: randomUUID(), stage: scope === "file" ? "review" : "prefilter", done: 0, total };
  let last = "";
  function publish() {
    const value = JSON.stringify(snapshot);
    if (value !== last) writeFileAtomicSync(file + ".json", value);
    last = value;
  }
  try {
    publish();
  } catch (error) {
    release();
    throw error;
  }
  function updateProgress(totalFiles: number, fallbackDone = 0) {
    const progress = scope === "mr" ? store.getMrReviewProgress(canonicalUrl, headSha) : null;
    snapshot.total = progress?.totalFiles ?? totalFiles;
    snapshot.done = progress?.reviewedPaths.length ?? fallbackDone;
  }
  function update(event: ReviewStreamEvent) {
    if (closed) return;
    switch (event.type) {
      case "funnel_stage":
        if (event.stage === "l2_start") {
          snapshot.stage = "review";
          updateProgress(event.deepCrFiles);
        } else {
          snapshot.done = event.l1Done ?? 0;
          snapshot.total = event.l1Total ?? event.totalFiles;
        }
        break;
      case "planner_start":
        snapshot.stage = "planner";
        snapshot.traceId = event.traceId;
        updateProgress(event.totalFiles);
        break;
      case "l2_plan":
      case "engine_file_done":
      case "engine_cached": {
        snapshot.stage = "review";
        updateProgress(event.type === "l2_plan" ? event.totalFiles : snapshot.total, event.type === "engine_file_done" ? 1 : 0);
        break;
      }
      case "synthesis_start":
        snapshot.stage = "synthesis";
        snapshot.done = 0;
        snapshot.total = event.totalFiles ?? 0;
        break;
      case "synthesis_file_done":
        if (snapshot.stage !== "synthesis") return;
        snapshot.done = Math.min(snapshot.total, snapshot.done + 1);
        break;
      default:
        return;
    }
    if (snapshot.stage !== "planner") delete snapshot.traceId;
    publish();
  }
  let claimed = false;
  function claim(options: ReviewMrOptions) {
    if (closed || claimed || options.store !== store || options.canonicalUrl !== canonicalUrl || options.headSha !== headSha) {
      throw new Error("Invalid or expired review reservation");
    }
    claimed = true;
  }
  return { claim, release, update };
}

export type ReviewReservation = NonNullable<Awaited<ReturnType<typeof reserveReview>>>;
type ReviewStream = (options: ReviewMrOptions) => AsyncGenerator<ReviewStreamEvent, ReviewMrOutput, void>;

export function withReviewActivity(run: ReviewStream) {
  return async function* (options: ReviewMrOptions, reservation?: ReviewReservation) {
    const { store, canonicalUrl, headSha } = options;
    if (!store || store.dbPath === ":memory:") return yield* run(options);
    const lease = reservation ?? await reserveReview(store, canonicalUrl, headSha, options.files.length);
    if (!lease) throw new Error("A review is already running for this MR");
    lease.claim(options);
    try {
      return yield* run({
        ...options,
        onEvent(event) {
          lease.update(event);
          return options.onEvent?.(event);
        },
      });
    } finally {
      lease.release();
    }
  };
}
