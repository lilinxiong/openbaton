import { spawnSync } from "node:child_process";
import {
  getHostCookies,
  getHostToken,
  type MrSecretsOptions,
  type MrSecretsTarget,
} from "./secrets.js";
import type { BrowserCookieEntry, MrPlatform } from "./types.js";

export interface MrAuthRequiredErrorInfo {
  host: string;
  platform: MrPlatform;
  loginUrl: string;
  canonicalUrl?: string;
  status?: number;
  reason?: string;
}

export class MrAuthRequiredError extends Error {
  readonly code = "MR_AUTH_REQUIRED";
  readonly host: string;
  readonly platform: MrPlatform;
  readonly loginUrl: string;
  readonly canonicalUrl?: string;
  readonly status?: number;
  readonly reason?: string;

  constructor(info: MrAuthRequiredErrorInfo, message?: string) {
    const defaultMsg =
      message ??
      `Authentication required for ${info.platform} host "${info.host}"${
        info.status ? ` (HTTP ${info.status})` : ""
      }`;
    super(defaultMsg);
    this.name = "MrAuthRequiredError";
    this.host = info.host;
    this.platform = info.platform;
    this.loginUrl = info.loginUrl;
    if (info.canonicalUrl !== undefined) {
      this.canonicalUrl = info.canonicalUrl;
    }
    if (info.status !== undefined) {
      this.status = info.status;
    }
    if (info.reason !== undefined) {
      this.reason = info.reason;
    }
  }
}

export function defaultLoginUrl(hostOrOrigin: string, platform: MrPlatform): string {
  const origin =
    hostOrOrigin.startsWith("http://") || hostOrOrigin.startsWith("https://")
      ? hostOrOrigin.replace(/\/+$/, "")
      : `https://${hostOrOrigin.trim().toLowerCase()}`;
  return platform === "gitlab" ? `${origin}/users/sign_in` : `${origin}/login`;
}

export function stripHostPort(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket !== -1) {
      return trimmed.slice(0, endBracket + 1);
    }
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
}

function cookieDomainMatches(hostname: string, cookieDomain: string): boolean {
  const cleanCookieDomain = cookieDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!cleanCookieDomain) return false;
  return (
    hostname === cleanCookieDomain ||
    hostname.endsWith(`.${cleanCookieDomain}`)
  );
}

function cookiePathMatches(requestPath: string, cookiePath: string): boolean {
  const normalizedReqPath = requestPath || "/";
  const normalizedCookiePath = cookiePath || "/";
  if (normalizedReqPath === normalizedCookiePath) {
    return true;
  }
  if (!normalizedReqPath.startsWith(normalizedCookiePath)) {
    return false;
  }
  return (
    normalizedCookiePath.endsWith("/") ||
    normalizedReqPath[normalizedCookiePath.length] === "/"
  );
}

function isCookieExpired(cookie: BrowserCookieEntry, nowMs: number): boolean {
  if (typeof cookie.expires !== "number" || !Number.isFinite(cookie.expires)) {
    return false;
  }
  const expiresMs = cookie.expires > 1e11 ? cookie.expires : cookie.expires * 1000;
  return expiresMs <= nowMs;
}

export interface BuildCookieHeaderOptions {
  nowMs?: number;
  isHttps?: boolean;
}

/**
 * Filter cookies by domain, path, expiry (and optional secure flag) and format a Cookie header.
 */
export function buildCookieHeader(
  cookies: readonly BrowserCookieEntry[],
  host: string,
  pathname = "/",
  options?: BuildCookieHeaderOptions,
): string {
  const hostname = stripHostPort(host);
  if (!hostname) return "";
  const nowMs = options?.nowMs ?? Date.now();
  const reqPath = pathname || "/";

  const matching = cookies.filter((cookie) => {
    if (!cookie.name || !cookie.domain) return false;
    if (options?.isHttps === false && cookie.secure === true) return false;
    if (isCookieExpired(cookie, nowMs)) return false;
    if (!cookieDomainMatches(hostname, cookie.domain)) return false;
    if (!cookiePathMatches(reqPath, cookie.path || "/")) return false;
    return true;
  });

  matching.sort((a, b) => (b.path || "/").length - (a.path || "/").length);

  return matching.map((c) => `${c.name}=${c.value}`).join("; ");
}

export type CliTokenRunner = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => { status: number | null; stdout: string };

export interface ResolveHostAuthOptions extends MrSecretsOptions {
  target?: MrSecretsTarget;
  skipCli?: boolean;
  cliTimeoutMs?: number;
  cliRunner?: CliTokenRunner;
  nowMs?: number;
}

export type HostAuthMethod =
  | "browser-cookies"
  | "host-token"
  | "env-token"
  | "cli-token"
  | "none";

export interface ResolvedHostAuth {
  host: string;
  platform: MrPlatform;
  method: HostAuthMethod;
  cookies?: BrowserCookieEntry[];
  token?: string;
  tokenSource?: "host-token" | "env" | "cli";
}

function defaultCliRunner(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): { status: number | null; stdout: string } {
  try {
    const res = spawnSync(command, args, {
      env: options.env,
      encoding: "utf8",
      timeout: options.timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return {
      status: res.status,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
    };
  } catch {
    return { status: null, stdout: "" };
  }
}

function resolveEnvToken(
  host: string,
  platform: MrPlatform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const hostname = stripHostPort(host);
  if (platform === "gitlab") {
    const configuredHost = env.GITLAB_HOST?.trim();
    if (configuredHost && stripHostPort(configuredHost) !== hostname) {
      return undefined;
    }
    const token = env.GITLAB_TOKEN?.trim();
    return token || undefined;
  }

  const configuredHost = env.GH_HOST?.trim();
  if (configuredHost && stripHostPort(configuredHost) !== hostname) {
    return undefined;
  }
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  return token || undefined;
}

function resolveCliToken(
  host: string,
  platform: MrPlatform,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  runner: CliTokenRunner,
): string | undefined {
  const hostname = stripHostPort(host);
  if (!hostname || hostname.startsWith("-")) {
    return undefined;
  }

  if (platform === "github") {
    const res = runner("gh", ["auth", "token", "--hostname", hostname], {
      env,
      timeoutMs,
    });
    if (res.status === 0) {
      const token = res.stdout.trim();
      if (token) return token;
    }
    return undefined;
  }

  const res = runner("glab", ["config", "get", "token", "--host", hostname], {
    env,
    timeoutMs,
  });
  if (res.status === 0) {
    const token = res.stdout.trim();
    if (token) return token;
  }
  return undefined;
}

/**
 * Resolve authentication for a GitLab/GitHub host in priority order:
 * (a) browser cookies from getHostCookies,
 * (b) stored host token from getHostToken,
 * (c) platform-matched env vars (GITLAB_TOKEN / GITHUB_TOKEN),
 * (d) optional `gh` / `glab` CLI token fallback with short timeout.
 */
export function resolveHostAuth(
  host: string,
  platform: MrPlatform,
  targetOrOptions?: MrSecretsTarget | ResolveHostAuthOptions,
): ResolvedHostAuth {
  const normalizedHost = host.trim().toLowerCase();
  const opts: ResolveHostAuthOptions =
    typeof targetOrOptions === "string"
      ? { homeDir: targetOrOptions }
      : (targetOrOptions ?? {});

  const secretsTarget: MrSecretsTarget | undefined =
    opts.target ??
    (opts.homeDir
      ? opts.homeDir
      : opts.env
        ? { env: opts.env }
        : undefined);

  const env = opts.env ?? process.env;
  const nowMs = opts.nowMs ?? Date.now();

  const cookieRecord = getHostCookies(normalizedHost, secretsTarget);
  const validCookies =
    cookieRecord?.cookies.filter(
      (c) =>
        Boolean(c.name && c.domain) &&
        !isCookieExpired(c, nowMs) &&
        cookieDomainMatches(stripHostPort(normalizedHost), c.domain),
    ) ?? [];

  const hostToken = getHostToken(normalizedHost, secretsTarget)?.trim() || undefined;
  const envToken = resolveEnvToken(normalizedHost, platform, env);

  let token = hostToken ?? envToken;
  let tokenSource: ResolvedHostAuth["tokenSource"] = hostToken
    ? "host-token"
    : envToken
      ? "env"
      : undefined;

  if (validCookies.length === 0 && !token && !opts.skipCli) {
    const cliToken = resolveCliToken(
      normalizedHost,
      platform,
      env,
      opts.cliTimeoutMs ?? 2000,
      opts.cliRunner ?? defaultCliRunner,
    );
    if (cliToken) {
      token = cliToken;
      tokenSource = "cli";
    }
  }

  if (validCookies.length > 0) {
    return {
      host: normalizedHost,
      platform,
      method: "browser-cookies",
      cookies: validCookies,
      ...(token ? { token, tokenSource } : {}),
    };
  }

  if (hostToken) {
    return {
      host: normalizedHost,
      platform,
      method: "host-token",
      token: hostToken,
      tokenSource: "host-token",
    };
  }

  if (envToken) {
    return {
      host: normalizedHost,
      platform,
      method: "env-token",
      token: envToken,
      tokenSource: "env",
    };
  }

  if (token) {
    return {
      host: normalizedHost,
      platform,
      method: "cli-token",
      token,
      tokenSource: "cli",
    };
  }

  return {
    host: normalizedHost,
    platform,
    method: "none",
  };
}

const LOGIN_PATH_PATTERNS = [
  /\/users\/sign_in(?:$|[/?#])/i,
  /\/login(?:$|[/?#])/i,
  /\/sign_in(?:$|[/?#])/i,
  /\/session(?:s)?\/new(?:$|[/?#])/i,
  /\/oauth\/authorize(?:$|[/?#])/i,
];

export function isLoginRedirectLocation(location: string, baseUrl: string): boolean {
  if (!location) return false;
  try {
    const target = new URL(location, baseUrl);
    const pathAndQuery = `${target.pathname}${target.search}`;
    return LOGIN_PATH_PATTERNS.some((pattern) => pattern.test(pathAndQuery));
  } catch {
    return LOGIN_PATH_PATTERNS.some((pattern) => pattern.test(location));
  }
}

export interface FetchNoRedirectOptions extends RequestInit {
  platform?: MrPlatform;
  host?: string;
  canonicalUrl?: string;
  loginUrl?: string;
  fetchImpl?: typeof fetch;
  /** If true, returns 401/403 responses instead of throwing MrAuthRequiredError. */
  allowAuthStatus?: boolean;
}

/**
 * Perform fetch with `redirect: "manual"` so credentials are never leaked across redirects.
 * Detects login redirects and 401/403 responses and throws `MrAuthRequiredError`.
 */
export async function fetchNoRedirect(
  url: string,
  init: FetchNoRedirectOptions = {},
): Promise<Response> {
  const {
    platform: explicitPlatform,
    host: explicitHost,
    canonicalUrl,
    loginUrl: explicitLoginUrl,
    fetchImpl = fetch,
    allowAuthStatus = false,
    ...requestInit
  } = init;

  const parsedUrl = new URL(url);
  const host = (explicitHost ?? parsedUrl.host).toLowerCase();
  const platform: MrPlatform =
    explicitPlatform ??
    (parsedUrl.hostname.includes("github") ? "github" : "gitlab");
  const loginUrl =
    explicitLoginUrl ?? defaultLoginUrl(parsedUrl.origin, platform);

  const response = await fetchImpl(url, {
    ...requestInit,
    redirect: "manual",
  });

  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    const location = response.headers.get("location") ?? "";
    if (isLoginRedirectLocation(location, url)) {
      let resolvedLogin = loginUrl;
      try {
        const target = new URL(location, url);
        if (target.origin === parsedUrl.origin) {
          resolvedLogin = target.toString();
        }
      } catch {
        // keep default loginUrl
      }
      throw new MrAuthRequiredError({
        host,
        platform,
        loginUrl: resolvedLogin,
        canonicalUrl,
        status: response.status,
        reason: `Redirected to login page (${location || "unknown"})`,
      });
    }
    throw new Error(
      `Refused HTTP ${response.status} redirect from ${url}${
        location ? ` to ${location}` : ""
      }`,
    );
  }

  if (!allowAuthStatus && (response.status === 401 || response.status === 403)) {
    throw new MrAuthRequiredError({
      host,
      platform,
      loginUrl,
      canonicalUrl,
      status: response.status,
      reason: `Remote host returned HTTP ${response.status}`,
    });
  }

  return response;
}
