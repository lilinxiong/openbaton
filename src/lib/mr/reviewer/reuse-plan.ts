import type { ReviewableMrFile, ReviewStreamEvent } from "./types.js";
import type { EngineReviewResult } from "../types.js";
import type { ResolvedReviewEngine } from "../engines.js";

export function buildL2ReusePlan(
  files: readonly ReviewableMrFile[],
  engines: readonly ResolvedReviewEngine[],
  resultsByPath: Map<string, Map<string, EngineReviewResult>>,
  loadBalance: boolean,
): Extract<ReviewStreamEvent, { type: "l2_plan" }> {
  let reusedFiles = 0;
  const counts = Object.fromEntries(engines.map((engine) => [engine.id, { reusedFiles: 0, reviewFiles: 0 }]));
  for (const { file } of files) {
    const cached = resultsByPath.get(file.path);
    const hits = engines.filter((engine) => {
      const result = cached?.get(engine.id);
      return result && !result.error;
    });
    for (const engine of hits) counts[engine.id].reusedFiles++;
    const reused = loadBalance ? hits.length > 0 : hits.length === engines.length;
    if (reused) reusedFiles++;
    if (!loadBalance) {
      for (const engine of engines) {
        if (!hits.includes(engine)) counts[engine.id].reviewFiles++;
      }
    } else if (!reused) {
      const first = engines.find((engine) => engine.available);
      if (first) counts[first.id].reviewFiles++;
    }
  }
  return { type: "l2_plan", totalFiles: files.length, reusedFiles, reviewFiles: files.length - reusedFiles, engines: counts };
}
