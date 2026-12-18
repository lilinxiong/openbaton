import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import {
  DEFAULT_CODERABBIT_BATCH_SIZE,
  defaultCodeRabbitPluginConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  MAX_CODERABBIT_BATCH_SIZE,
  MIN_CODERABBIT_BATCH_SIZE,
  normalizeAllowedGitHost,
  normalizeConfig,
  saveConfig,
  type CodeRabbitPluginConfig,
  type Config,
} from "../lib/config.js";
import { getCachedMrSnapshot } from "../lib/mr/export.js";
import { findLocalRepo } from "../lib/mr/git-diff.js";
import { parseMrUrl } from "../lib/mr/url.js";
import {
  getCodeRabbitStatus,
  getCodeRabbitUsage,
  resolveCodeRabbitBinary,
  runCodeRabbitPluginAction,
  type CodeRabbitPluginStatus,
  type PluginJobAction,
  type PluginJobState,
  type PluginSubprocessRunner,
} from "../lib/plugins/coderabbit.js";
import { redactProxyCredentials } from "../lib/proxy.js";
import {
  HttpError,
  isRecord,
  loadSavedConfigOptional,
  readOptionalJsonBody,
  sendJson,
} from "./ui-prefs.js";

const MAX_PLUGIN_JOB_LOGS = 2000;

const VALID_PLUGIN_ACTIONS = new Set<PluginJobAction>([
  "install",
  "update",
  "uninstall",
  "doctor",
  "auth_login",
  "auth_api_key",
  "auth_logout",
]);

export interface PluginJobSseEvent {
  type: "started" | "log" | "done";
  job: PluginJobState;
  line?: string;
  plugin?: CodeRabbitPluginStatus;
}

export interface CreatePluginsRouteHandlerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  broadcastSse: (eventName: string, data: unknown) => void;
  activeAbortControllers?: Set<AbortController>;
  isClosing?: () => boolean;
  subprocessRunner?: PluginSubprocessRunner;
}

function assertMethod(method: string, expected: string): void {
  if (method !== expected) {
    throw new HttpError(405, "Method not allowed");
  }
}

function snapshotPluginJob(job: PluginJobState | null): PluginJobState | null {
  if (!job) return null;
  return {
    ...job,
    logs: [...job.logs],
  };
}

function appendPluginJobLog(job: PluginJobState, line: string): void {
  if (!line) return;
  job.logs.push(line);
  if (job.logs.length > MAX_PLUGIN_JOB_LOGS) {
    job.logs.splice(0, job.logs.length - MAX_PLUGIN_JOB_LOGS);
  }
}

/** Creates the HTTP route handler for all `/api/plugins*` endpoints. */
export function createPluginsRouteHandler(
  options: CreatePluginsRouteHandlerOptions,
) {
  const { cwd, env, broadcastSse, activeAbortControllers, isClosing, subprocessRunner } = options;
  let activeJob: PluginJobState | null = null;
  let lastJob: PluginJobState | null = null;
  let lastDoctor: { ok: boolean; summary?: string; checkedAt?: string } | null = null;

  async function buildCodeRabbitStatus(config?: Config): Promise<CodeRabbitPluginStatus> {
    const saved = config ?? loadSavedConfigOptional(cwd, env) ?? normalizeConfig({});
    const base = await getCodeRabbitStatus({
      config: saved,
      env,
      subprocessRunner,
    });
    const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(saved);
    const unifiedHosts = getUnifiedCloudAllowedHosts(saved);
    const effectiveConfig: CodeRabbitPluginConfig = {
      ...base.config,
      ...(globalDisclaimer && !base.config.disclaimer_accepted_at
        ? { disclaimer_accepted_at: globalDisclaimer }
        : {}),
      ...(base.config.allowed_hosts.length === 0 && unifiedHosts.length > 0
        ? { allowed_hosts: unifiedHosts }
        : {}),
    };
    const currentJob = snapshotPluginJob(activeJob ?? lastJob);
    return {
      ...base,
      config: effectiveConfig,
      activeJob: snapshotPluginJob(activeJob),
      lastJob: snapshotPluginJob(lastJob),
      job: currentJob,
      doctor: lastDoctor,
    };
  }

  return async function handlePluginsApiRoute(
    pathname: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (pathname !== "/api/plugins" && !pathname.startsWith("/api/plugins/")) {
      return false;
    }

    if (pathname === "/api/plugins") {
      assertMethod(method, "GET");
      const saved = loadSavedConfigOptional(cwd, env) ?? normalizeConfig({});
      const coderabbit = await buildCodeRabbitStatus(saved);
      sendJson(res, 200, {
        ok: true,
        thirdPartyDisclaimerAcceptedAt: getGlobalThirdPartyDisclaimerAcceptedAt(saved) ?? null,
        plugins: { coderabbit },
      });
      return true;
    }

    if (pathname === "/api/plugins/coderabbit/usage") {
      assertMethod(method, "GET");
      const saved = loadSavedConfigOptional(cwd, env) ?? normalizeConfig({});
      const reqUrl = new URL(req.url || pathname, "http://127.0.0.1");
      const rawCanonicalUrl = reqUrl.searchParams.get("canonicalUrl")?.trim() || "";

      let usageCwd: string | undefined;
      if (rawCanonicalUrl) {
        let parsedMr;
        try {
          parsedMr = parseMrUrl(rawCanonicalUrl);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        const cached = getCachedMrSnapshot(parsedMr.canonicalUrl);
        let resolvedRepoDir =
          cached?.repoDir && fs.existsSync(cached.repoDir) ? cached.repoDir : null;
        if (!resolvedRepoDir) {
          resolvedRepoDir = findLocalRepo(
            parsedMr.host,
            parsedMr.projectPath,
            saved.mr?.workspace_dirs ?? [],
            cwd,
            {
              env,
              sourceBranch: cached?.snapshot.head.ref?.trim() || undefined,
              headSha: cached?.snapshot.head.sha?.trim() || undefined,
            },
          );
        }
        usageCwd =
          resolvedRepoDir && fs.existsSync(resolvedRepoDir) ? resolvedRepoDir : os.tmpdir();
      } else {
        usageCwd = fs.existsSync(cwd) ? cwd : undefined;
      }

      const usage = await getCodeRabbitUsage({
        config: saved,
        env,
        cwd: usageCwd,
        subprocessRunner,
      });
      sendJson(res, 200, {
        ok: true,
        ...usage,
      });
      return true;
    }

    if (pathname === "/api/plugins/coderabbit/config") {
      assertMethod(method, "PUT");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }

      if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
        throw new HttpError(400, "enabled must be a boolean");
      }
      if (body.acceptDisclaimer !== undefined && typeof body.acceptDisclaimer !== "boolean") {
        throw new HttpError(400, "acceptDisclaimer must be a boolean");
      }
      if (body.batchReview !== undefined && typeof body.batchReview !== "boolean") {
        throw new HttpError(400, "batchReview must be a boolean");
      }
      if (body.batchSize !== undefined) {
        if (
          typeof body.batchSize !== "number" ||
          !Number.isSafeInteger(body.batchSize) ||
          body.batchSize < MIN_CODERABBIT_BATCH_SIZE ||
          body.batchSize > MAX_CODERABBIT_BATCH_SIZE
        ) {
          throw new HttpError(
            400,
            `batchSize must be an integer from ${MIN_CODERABBIT_BATCH_SIZE} to ${MAX_CODERABBIT_BATCH_SIZE}`,
          );
        }
      }
      if (body.removeHost !== undefined && typeof body.removeHost !== "string") {
        throw new HttpError(400, "removeHost must be a string");
      }
      if (body.addHost !== undefined && !isRecord(body.addHost)) {
        throw new HttpError(400, "addHost must be an object");
      }

      const savedConfig = loadSavedConfigOptional(cwd, env);
      const baseConfig = savedConfig ?? normalizeConfig({});
      const currentCr: CodeRabbitPluginConfig = baseConfig.plugins?.coderabbit
        ? {
            ...baseConfig.plugins.coderabbit,
            allowed_hosts: [...baseConfig.plugins.coderabbit.allowed_hosts],
          }
        : defaultCodeRabbitPluginConfig();

      const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(baseConfig);
      let disclaimerAcceptedAt = currentCr.disclaimer_accepted_at ?? globalDisclaimer;
      if (body.acceptDisclaimer === true && !disclaimerAcceptedAt) {
        disclaimerAcceptedAt = new Date().toISOString();
      }

      if (body.acceptDisclaimer === false && (body.enabled === true || body.addHost !== undefined)) {
        throw new HttpError(
          400,
          "Disclaimer must be accepted before enabling CodeRabbit or adding allowed hosts",
        );
      }

      if ((body.enabled === true || body.addHost !== undefined) && !disclaimerAcceptedAt) {
        throw new HttpError(
          400,
          "Disclaimer must be accepted before enabling CodeRabbit or adding allowed hosts",
        );
      }

      const unifiedHosts = getUnifiedCloudAllowedHosts(baseConfig);
      let nextHosts = baseConfig.plugins?.coderabbit
        ? [...currentCr.allowed_hosts]
        : [...unifiedHosts];
      let nextCloudHosts = [...(baseConfig.cloud_allowed_hosts ?? [])];
      let hasHostMutation = false;

      if (isRecord(body.addHost)) {
        if (body.addHost.confirmRiskAccepted !== true) {
          throw new HttpError(
            400,
            "confirmRiskAccepted must be true before adding a Git host to the CodeRabbit whitelist",
          );
        }
        let normalizedHost: string;
        let normalizedConfirm: string;
        try {
          normalizedHost = normalizeAllowedGitHost(body.addHost.host);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        try {
          normalizedConfirm = normalizeAllowedGitHost(body.addHost.confirmHostMatch);
        } catch (error) {
          throw new HttpError(
            400,
            `Host confirmation mismatch: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (normalizedConfirm !== normalizedHost) {
          throw new HttpError(
            400,
            `Host confirmation mismatch: expected "${normalizedHost}"`,
          );
        }
        if (!nextHosts.includes(normalizedHost)) {
          nextHosts.push(normalizedHost);
        }
        if (!nextCloudHosts.includes(normalizedHost)) {
          nextCloudHosts.push(normalizedHost);
        }
        hasHostMutation = true;
      }

      if (typeof body.removeHost === "string") {
        const rawRemove = body.removeHost.trim().toLowerCase();
        if (!rawRemove) {
          throw new HttpError(400, "removeHost must not be empty");
        }
        let normalizedRemove = rawRemove;
        try {
          normalizedRemove = normalizeAllowedGitHost(rawRemove);
        } catch {
          // Allow removing a raw host string even if it was hand-edited
        }
        const matchesRemove = (h: string) =>
          h.toLowerCase() !== normalizedRemove && h.toLowerCase() !== rawRemove;
        nextHosts = nextHosts.filter(matchesRemove);
        nextCloudHosts = nextCloudHosts.filter(matchesRemove);
        hasHostMutation = true;
      }

      if (body.enabled === true) {
        const binaryPath = resolveCodeRabbitBinary(env);
        if (!binaryPath) {
          throw new HttpError(
            400,
            "CodeRabbit CLI is not installed; install it before enabling the plugin",
          );
        }
      }

      const nextBatchReview =
        typeof body.batchReview === "boolean" ? body.batchReview : currentCr.batch_review;
      const nextBatchSize =
        typeof body.batchSize === "number" ? body.batchSize : currentCr.batch_size;

      const nextCr: CodeRabbitPluginConfig = {
        enabled: typeof body.enabled === "boolean" ? body.enabled : currentCr.enabled,
        ...(disclaimerAcceptedAt ? { disclaimer_accepted_at: disclaimerAcceptedAt } : {}),
        allowed_hosts: nextHosts,
        ...(nextBatchReview === true ? { batch_review: true } : {}),
        ...(nextBatchSize !== undefined && nextBatchSize !== DEFAULT_CODERABBIT_BATCH_SIZE
          ? { batch_size: nextBatchSize }
          : {}),
      };

      const nextConfig: Config = {
        ...baseConfig,
        ...(body.acceptDisclaimer === true &&
        !baseConfig.third_party_disclaimer_accepted_at &&
        disclaimerAcceptedAt
          ? { third_party_disclaimer_accepted_at: disclaimerAcceptedAt }
          : {}),
        ...(hasHostMutation ? { cloud_allowed_hosts: nextCloudHosts } : {}),
        plugins: {
          ...(baseConfig.plugins ?? {}),
          coderabbit: nextCr,
        },
      };

      try {
        saveConfig(cwd, nextConfig, { env });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }

      const plugin = await buildCodeRabbitStatus(nextConfig);
      sendJson(res, 200, { ok: true, plugin });
      return true;
    }

    if (pathname === "/api/plugins/coderabbit/action") {
      assertMethod(method, "POST");
      const rejectIfBusy = (): boolean => {
        if (isClosing?.()) {
          throw new HttpError(503, "Server is shutting down");
        }
        if (activeJob?.status === "running") {
          sendJson(res, 409, {
            error: "A CodeRabbit plugin job is already running",
            job: snapshotPluginJob(activeJob),
          });
          return true;
        }
        return false;
      };

      if (rejectIfBusy()) return true;
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      if (rejectIfBusy()) return true;

      const rawAction = typeof body.action === "string" ? body.action.trim() : "";
      if (!VALID_PLUGIN_ACTIONS.has(rawAction as PluginJobAction)) {
        throw new HttpError(
          400,
          `Invalid plugin action "${rawAction}": expected one of ${Array.from(VALID_PLUGIN_ACTIONS).join(", ")}`,
        );
      }
      const action = rawAction as PluginJobAction;

      let apiKey: string | undefined;
      let region: string | undefined;
      let purgeData = false;

      if (action === "auth_api_key") {
        if (typeof body.apiKey !== "string" || !body.apiKey.trim()) {
          throw new HttpError(400, "apiKey must be a non-empty string");
        }
        apiKey = body.apiKey.trim();
        if (body.region !== undefined && body.region !== null && body.region !== "") {
          if (typeof body.region !== "string" || /[\s\r\n]/.test(body.region.trim())) {
            throw new HttpError(400, "region must be a valid region identifier");
          }
          region = body.region.trim();
        }
      }

      if (body.purgeData !== undefined) {
        if (typeof body.purgeData !== "boolean") {
          throw new HttpError(400, "purgeData must be a boolean");
        }
        purgeData = body.purgeData;
      }

      const job: PluginJobState = {
        id: crypto.randomUUID(),
        pluginId: "coderabbit",
        action,
        status: "running",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        logs: [],
        exitCode: null,
        error: null,
      };
      activeJob = job;
      lastJob = job;

      const redactLine = (text: string): string => {
        let out = redactProxyCredentials(text);
        if (apiKey) {
          out = out.split(apiKey).join("***");
        }
        return out;
      };

      const startedEvent: PluginJobSseEvent = {
        type: "started",
        job: snapshotPluginJob(job)!,
      };
      broadcastSse("plugin_job", startedEvent);

      const savedConfig = loadSavedConfigOptional(cwd, env) ?? normalizeConfig({});
      const controller = new AbortController();
      activeAbortControllers?.add(controller);

      void runCodeRabbitPluginAction({
        action,
        apiKey,
        region,
        purgeData,
        config: savedConfig,
        env,
        cwd,
        signal: controller.signal,
        subprocessRunner,
        onLog: (line) => {
          const cleanLine = redactLine(line);
          if (!cleanLine.trim()) return;
          appendPluginJobLog(job, cleanLine);
          const logEvent: PluginJobSseEvent = {
            type: "log",
            job: snapshotPluginJob(job)!,
            line: cleanLine,
          };
          broadcastSse("plugin_job", logEvent);
        },
      })
        .then(async (result) => {
          job.status = "completed";
          job.finishedAt = new Date().toISOString();
          job.exitCode = result.exitCode;
          job.error = null;
          if (action === "doctor") {
            const summaryLine =
              job.logs.slice(-3).join(" | ").trim() || "CodeRabbit doctor passed";
            lastDoctor = {
              ok: true,
              summary: summaryLine,
              checkedAt: job.finishedAt,
            };
          }
          if (activeJob === job) {
            activeJob = null;
          }
          if (isClosing?.()) return;
          const plugin = await buildCodeRabbitStatus();
          const doneEvent: PluginJobSseEvent = {
            type: "done",
            job: snapshotPluginJob(job)!,
            plugin,
          };
          broadcastSse("plugin_job", doneEvent);
        })
        .catch(async (error) => {
          const errMsg = redactLine(
            error instanceof Error ? error.message : String(error),
          );
          job.status = "failed";
          job.finishedAt = new Date().toISOString();
          job.error = errMsg;
          appendPluginJobLog(job, `Error: ${errMsg}`);
          if (action === "doctor") {
            lastDoctor = {
              ok: false,
              summary: errMsg,
              checkedAt: job.finishedAt,
            };
          }
          if (activeJob === job) {
            activeJob = null;
          }
          if (isClosing?.()) return;
          const plugin = await buildCodeRabbitStatus();
          const doneEvent: PluginJobSseEvent = {
            type: "done",
            job: snapshotPluginJob(job)!,
            plugin,
          };
          broadcastSse("plugin_job", doneEvent);
        })
        .finally(() => {
          activeAbortControllers?.delete(controller);
        });

      sendJson(res, 202, {
        ok: true,
        started: true,
        job: snapshotPluginJob(job),
      });
      return true;
    }

    return false;
  };
}
