import crypto from "node:crypto";
import type { Hono } from "hono";
import { getCliAdapter, type CliAdapterProvider, type CliId } from "../../adapters/registry.js";
import { MAX_SUBAGENTS, validateSubagents } from "../../lib/config.js";
import { discoverLiveCatalog } from "../../lib/native.js";
import { applyProxyEnv, redactProxyCredentials } from "../../lib/proxy.js";
import {
  applySelfUpdate,
  checkForUpdate,
  LOCAL_CHECKOUT_UPDATE_HINT,
  type ApplySelfUpdateOptions,
  type ApplyUpdateResult,
  type CheckForUpdateOptions,
  type UpdateCheckResult,
  type UpdateProgressEvent,
  type UpdateStage,
} from "../../lib/self-update.js";
import {
  HttpError,
  loadSavedConfigOptional,
  resolveDraftEffectiveProxy,
  resolveValidatedCli,
} from "../ui-prefs.js";
import {
  assertMethod,
  disallowOtherMethods,
  jsonResponse,
  readOptionalJsonBodyFromContext,
  type UiHonoEnv,
} from "./shared.js";
import { spawnUpdatedUiServer, type RestartUiServerResult } from "./update-spawn.js";

export { spawnUpdatedUiServer, type RestartUiServerResult };

const RELEASES_URL = "https://github.com/lilinxiong/openbaton/releases";
const MAX_UPDATE_LOG_LINES = 2000;

export interface UiUpdateJob {
  id: string;
  status: "running" | "completed" | "failed";
  stage: UpdateStage;
  message: string;
  startedAt: string;
  finishedAt: string | null;
  targetVersion: string | null;
  logs: string[];
  result: ApplyUpdateResult | null;
  error: string | null;
}

function canSelfUpdateMethod(method: UpdateCheckResult["installMethod"]): boolean {
  return method === "npm-global" || method === "bun-global" || method === "pnpm-global";
}

function snapshotUpdateJob(job: UiUpdateJob | null): UiUpdateJob | null {
  if (!job) return null;
  return {
    ...job,
    logs: [...job.logs],
  };
}

function appendJobLog(job: UiUpdateJob, line: string): void {
  if (!line) return;
  job.logs.push(line);
  if (job.logs.length > MAX_UPDATE_LOG_LINES) {
    job.logs.splice(0, job.logs.length - MAX_UPDATE_LOG_LINES);
  }
}

export interface CliAndUpdateRoutesDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  version: string;
  adapterProvider?: CliAdapterProvider;
  checkForUpdateFn?: (options?: CheckForUpdateOptions) => Promise<UpdateCheckResult>;
  applySelfUpdateFn?: (options?: ApplySelfUpdateOptions) => Promise<ApplyUpdateResult>;
  restartServerFn?: (context: {
    cwd: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<RestartUiServerResult> | RestartUiServerResult;
  activeProbes: Map<CliId, { controller: AbortController; finalized: boolean }>;
  isClosing: () => boolean;
  broadcastSse: (eventName: string, data: unknown) => void;
  closeServer: () => Promise<void>;
}

/** Registers `/api/models/*`, `/api/test-subagents/*`, and `/api/update/*` routes. */
export function registerCliAndUpdateRoutes(
  app: Hono<UiHonoEnv>,
  deps: CliAndUpdateRoutesDeps,
): void {
  const { cwd, env, version, activeProbes } = deps;
  let currentUpdateJob: UiUpdateJob | null = null;

  function resolveCliRoute(pathname: string, prefix: string) {
    const rawCli = pathname.slice(prefix.length);
    if (!rawCli || rawCli.includes("/")) {
      throw new HttpError(404, "Not found");
    }
    const { cli, snapshot } = resolveValidatedCli(rawCli, env);
    const adapter = (deps.adapterProvider || ((id: CliId) => getCliAdapter(id, env, snapshot)))(
      cli,
    );
    return { cli, adapter };
  }

  function finalizeUpdateJob(
    job: UiUpdateJob,
    outcome: {
      ok: boolean;
      message: string;
      result: ApplyUpdateResult | null;
      error: string | null;
    },
  ): void {
    const finishedAt = new Date().toISOString();
    job.status = outcome.ok ? "completed" : "failed";
    job.stage = job.status;
    job.message = redactProxyCredentials(outcome.message);
    job.finishedAt = finishedAt;
    job.result = outcome.result;
    job.error = outcome.error ? redactProxyCredentials(outcome.error) : null;
    if (outcome.result) {
      job.targetVersion =
        outcome.result.installedVersion ?? outcome.result.targetVersion ?? job.targetVersion;
      if (Array.isArray(outcome.result.logs) && outcome.result.logs.length > 0) {
        job.logs = outcome.result.logs
          .slice(-MAX_UPDATE_LOG_LINES)
          .map((line) => redactProxyCredentials(line));
      }
    } else {
      appendJobLog(job, job.message);
    }
    deps.broadcastSse("update", {
      jobId: job.id,
      status: job.status,
      stage: job.stage,
      message: job.message,
      currentVersion: version,
      targetVersion: job.targetVersion,
      result: job.result,
      error: job.error,
      timestamp: finishedAt,
    });
  }

  app.all("/api/models/*", async (c) => {
    assertMethod(c.req.method, "POST");
    const { cli, adapter } = resolveCliRoute(c.req.path, "/api/models/");
    const body = await readOptionalJsonBodyFromContext(c);
    const effectiveProxy = resolveDraftEffectiveProxy(
      body,
      loadSavedConfigOptional(cwd, env),
      cli,
    );
    let catalog;
    let fetchedAt: string;
    try {
      ({ catalog, fetchedAt } = await discoverLiveCatalog({
        host: cli,
        cwd,
        env,
        adapter,
        effectiveProxy,
        persistCache: true,
      }));
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
    return jsonResponse(c, 200, {
      cli,
      version: catalog.version ?? null,
      models: catalog.models,
      fetchedAt,
    });
  });

  app.all("/api/test-subagents/*", async (c) => {
    const { cli, adapter } = resolveCliRoute(c.req.path, "/api/test-subagents/");

    if (c.req.method === "DELETE") {
      const active = activeProbes.get(cli);
      if (!active) {
        return jsonResponse(c, 200, { ok: true, cli, cancelled: false, status: "idle" });
      }
      active.controller.abort();
      if (!active.finalized) {
        active.finalized = true;
        activeProbes.delete(cli);
        deps.broadcastSse("subagent_test", { cli, status: "cancelled" });
      }
      return jsonResponse(c, 200, { ok: true, cli, cancelled: true, status: "cancelled" });
    }

    assertMethod(c.req.method, "POST");
    if (!adapter.testSubagents) {
      throw new HttpError(400, `${cli} does not support subagent capacity testing`);
    }
    if (activeProbes.has(cli)) {
      throw new HttpError(409, `Subagent test is already running for ${cli}`);
    }

    const body = await readOptionalJsonBodyFromContext(c);
    if (deps.isClosing()) {
      throw new HttpError(503, "Server is shutting down");
    }
    if (activeProbes.has(cli)) {
      throw new HttpError(409, `Subagent test is already running for ${cli}`);
    }
    const effectiveProxy = resolveDraftEffectiveProxy(
      body,
      loadSavedConfigOptional(cwd, env),
      cli,
    );
    const probeEnv = applyProxyEnv(env, effectiveProxy);
    const controller = new AbortController();
    const entry = { controller, finalized: false };
    activeProbes.set(cli, entry);

    deps.broadcastSse("subagent_test", { cli, status: "running" });

    void adapter
      .testSubagents({ cwd, env: probeEnv, signal: controller.signal })
      .then((result) => {
        if (activeProbes.get(cli) === entry) {
          activeProbes.delete(cli);
        }
        if (entry.finalized) return;
        entry.finalized = true;
        if (controller.signal.aborted) {
          deps.broadcastSse("subagent_test", { cli, status: "cancelled" });
          return;
        }
        validateSubagents(result.capacity);
        if (result.ceiling_reached !== (result.capacity === MAX_SUBAGENTS)) {
          throw new Error("invalid test ceiling");
        }
        deps.broadcastSse("subagent_test", {
          cli,
          status: "completed",
          capacity: result.capacity,
          ceiling_reached: result.ceiling_reached,
        });
      })
      .catch((error) => {
        if (activeProbes.get(cli) === entry) {
          activeProbes.delete(cli);
        }
        if (entry.finalized) return;
        entry.finalized = true;
        const rawMessage = error instanceof Error ? error.message : String(error);
        if (
          controller.signal.aborted ||
          rawMessage.includes("SUBAGENT_TEST_CANCELLED") ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          deps.broadcastSse("subagent_test", { cli, status: "cancelled" });
          return;
        }
        deps.broadcastSse("subagent_test", {
          cli,
          status: "failed",
          error: redactProxyCredentials(rawMessage),
        });
      });

    return jsonResponse(c, 202, { ok: true, cli, status: "running" });
  });

  app.get("/api/update/check", async (c) => {
    const forceParam = c.req.query("force");
    const force = forceParam === "1" || forceParam === "true";
    const requestedVersion = c.req.query("version")?.trim() || undefined;
    const checkFn = deps.checkForUpdateFn || checkForUpdate;
    let checkResult: UpdateCheckResult;
    try {
      checkResult = await checkFn({
        cwd,
        env,
        currentVersion: version,
        ...(force ? { force: true } : {}),
        ...(requestedVersion ? { version: requestedVersion } : {}),
      });
    } catch (error) {
      const message = redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      );
      throw new HttpError(message.startsWith("Invalid ") ? 400 : 502, message);
    }
    return jsonResponse(c, 200, {
      ...checkResult,
      canSelfUpdate: canSelfUpdateMethod(checkResult.installMethod),
      localCheckoutHint: LOCAL_CHECKOUT_UPDATE_HINT,
      releasesUrl: RELEASES_URL,
      job: snapshotUpdateJob(currentUpdateJob),
    });
  });
  disallowOtherMethods(app, "/api/update/check");

  app.post("/api/update/apply", async (c) => {
    const rejectIfBusy = (): Response | null => {
      if (deps.isClosing()) {
        throw new HttpError(503, "Server is shutting down");
      }
      if (currentUpdateJob?.status === "running") {
        return jsonResponse(c, 409, {
          error: "Self-update is already running",
          job: snapshotUpdateJob(currentUpdateJob),
        });
      }
      return null;
    };

    const earlyReject = rejectIfBusy();
    if (earlyReject) return earlyReject;
    const body = await readOptionalJsonBodyFromContext(c);
    const lateReject = rejectIfBusy();
    if (lateReject) return lateReject;

    const requestedVersion =
      typeof body?.version === "string" && body.version.trim()
        ? body.version.trim()
        : undefined;
    const force = body?.force === true;

    const startedAt = new Date().toISOString();
    const job: UiUpdateJob = {
      id: crypto.randomUUID(),
      status: "running",
      stage: "checking",
      message: "Starting OpenBaton update...",
      startedAt,
      finishedAt: null,
      targetVersion: requestedVersion || null,
      logs: [],
      result: null,
      error: null,
    };
    currentUpdateJob = job;

    deps.broadcastSse("update", {
      jobId: job.id,
      status: "running",
      stage: job.stage,
      message: job.message,
      currentVersion: version,
      targetVersion: job.targetVersion,
      timestamp: startedAt,
    });

    const applyFn = deps.applySelfUpdateFn || applySelfUpdate;
    void applyFn({
      cwd,
      env,
      currentVersion: version,
      ...(requestedVersion ? { version: requestedVersion } : {}),
      ...(force ? { force: true } : {}),
      onProgress: (event: UpdateProgressEvent) => {
        const cleanMessage = redactProxyCredentials(event.message || "");
        const cleanLogLine = event.logLine ? redactProxyCredentials(event.logLine) : undefined;
        job.stage = event.stage;
        if (cleanMessage) job.message = cleanMessage;
        if (event.targetVersion !== undefined) {
          job.targetVersion = event.targetVersion ?? null;
        }
        if (cleanLogLine) {
          appendJobLog(job, cleanLogLine);
        } else if (cleanMessage && event.stage !== "completed" && event.stage !== "failed") {
          appendJobLog(job, cleanMessage);
        }
        if (event.stage !== "completed" && event.stage !== "failed") {
          deps.broadcastSse("update", {
            jobId: job.id,
            status: "running",
            stage: event.stage,
            message: cleanMessage,
            ...(cleanLogLine ? { logLine: cleanLogLine } : {}),
            ...(event.stream ? { stream: event.stream } : {}),
            currentVersion: event.currentVersion || version,
            targetVersion: event.targetVersion ?? job.targetVersion,
            timestamp: event.timestamp || new Date().toISOString(),
          });
        }
      },
    })
      .then((result) => {
        finalizeUpdateJob(job, {
          ok: result.ok,
          message: result.message,
          result,
          error: result.ok ? null : result.error || result.message,
        });
      })
      .catch((error) => {
        const errMsg = error instanceof Error ? error.message : String(error);
        finalizeUpdateJob(job, { ok: false, message: errMsg, result: null, error: errMsg });
      });

    return jsonResponse(c, 202, { started: true, job: snapshotUpdateJob(job) });
  });
  disallowOtherMethods(app, "/api/update/apply");

  app.post("/api/update/restart", async (c) => {
    if (deps.isClosing()) {
      throw new HttpError(503, "Server is shutting down");
    }
    if (currentUpdateJob?.status === "running") {
      throw new HttpError(409, "Cannot restart while self-update is running");
    }
    let restarted: RestartUiServerResult;
    try {
      restarted = deps.restartServerFn
        ? await deps.restartServerFn({ cwd, env })
        : await spawnUpdatedUiServer({
            cwd,
            env,
            preferredBatonPath: currentUpdateJob?.result?.newBatonPath,
          });
    } catch (error) {
      throw new HttpError(
        500,
        redactProxyCredentials(error instanceof Error ? error.message : String(error)),
      );
    }
    if (!restarted || typeof restarted.url !== "string" || !restarted.url) {
      throw new HttpError(500, "Restarted UI server did not return a valid URL");
    }

    const scheduleClose = () => {
      const timer = setTimeout(() => {
        void deps.closeServer();
      }, 150);
      timer.unref?.();
    };

    const outgoing = c.env?.outgoing;
    if (outgoing) {
      if (outgoing.writableFinished) {
        scheduleClose();
      } else {
        outgoing.once("finish", scheduleClose);
      }
    } else {
      scheduleClose();
    }

    return jsonResponse(c, 200, { ok: true, mode: "redirect", url: restarted.url });
  });
  disallowOtherMethods(app, "/api/update/restart");
}
