import { spawnSync } from "node:child_process";
import fs from "node:fs";
import {
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type ApiProviderConfig,
  type Config,
} from "../config.js";
import { normalizeGitRemoteUrl } from "../mr/git-diff.js";

/**
 * Default-deny hard-gate for sending MR diffs/metadata to an external global API provider.
 * Verifies MR enablement, disclaimer acceptance, MR URL host, and local repo origin host.
 */
export function assertProviderHostAllowed(options: {
  provider: ApiProviderConfig;
  canonicalUrl: string;
  repoDir?: string;
  config?: Config;
}): void {
  const { provider } = options;
  if (provider.mr_enabled !== true) {
    throw new Error(`Provider "${provider.id}" is not enabled for MR review`);
  }
  const effectiveDisclaimer =
    provider.disclaimer_accepted_at?.trim() || getGlobalThirdPartyDisclaimerAcceptedAt(options.config);
  if (!effectiveDisclaimer) {
    throw new Error(`Provider "${provider.id}" disclaimer has not been accepted`);
  }

  const unifiedHosts = options.config ? getUnifiedCloudAllowedHosts(options.config) : [];
  const allowed = new Set(
    [...provider.allowed_hosts, ...unifiedHosts]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowed.size === 0) {
    throw new Error(
      `Provider "${provider.id}" host whitelist is empty (default-deny): add the target Git host before running`,
    );
  }

  let urlHost: string;
  try {
    urlHost = new URL(options.canonicalUrl).host.toLowerCase();
  } catch {
    throw new Error(
      `Invalid MR/PR URL for provider "${provider.id}" host whitelist check: "${options.canonicalUrl}"`,
    );
  }

  if (!allowed.has(urlHost)) {
    throw new Error(
      `Host "${urlHost}" is not in provider "${provider.id}" allowed_hosts whitelist`,
    );
  }

  if (options.repoDir && fs.existsSync(options.repoDir)) {
    const res = spawnSync("git", ["-C", options.repoDir, "remote", "get-url", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim()) {
      const rawRemote = res.stdout.trim();
      const normalized = normalizeGitRemoteUrl(rawRemote);
      if (!normalized) {
        throw new Error(
          `Unable to verify local repository origin remote host against provider "${provider.id}" whitelist`,
        );
      }
      const remoteHost = normalized.host.toLowerCase();
      const isSshScheme = /^ssh:\/\//i.test(rawRemote);
      const remoteAllowed =
        allowed.has(remoteHost) ||
        (isSshScheme && allowed.has(normalized.hostname.toLowerCase()));
      if (!remoteAllowed) {
        throw new Error(
          `Local repository origin remote host "${remoteHost}" is not in provider "${provider.id}" allowed_hosts whitelist`,
        );
      }
    }
  }
}
