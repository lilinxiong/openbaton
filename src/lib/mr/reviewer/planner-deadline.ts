export const PLANNER_IDLE_MS = 180_000;
export const PLANNER_TOTAL_MS = 1_200_000;

/** One rolling idle limit and one fixed limit for the whole planning stage. */
export function createPlannerDeadline(
  parent?: AbortSignal,
  idleMs = PLANNER_IDLE_MS,
  totalMs = PLANNER_TOTAL_MS,
) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const activity = () => {
    if (signal.aborted) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      controller.abort(new Error(`Review planner timed out after ${idleMs / 1000}s (idle)`));
    }, idleMs);
  };
  activity();
  const totalTimer = setTimeout(() => {
    controller.abort(new Error(`Review planner timed out after ${totalMs / 1000}s (total)`));
  }, totalMs);
  const close = () => {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    controller.abort();
  };
  return { signal, deadline: controller.signal, activity, close };
}
