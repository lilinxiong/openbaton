import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import type { UpdateFetchLike } from "../../src/lib/self-update.js";

const tempDirs: string[] = [];

export function registerSelfUpdateTestCleanup(): void {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

export function makeTempDir(prefix = "baton-self-update-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function makeIsolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: "/usr/bin:/bin",
    ...extra,
  };
  for (const key of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "NPM_CONFIG_REGISTRY",
    "npm_config_registry",
    "BUN_CONFIG_REGISTRY",
    "BATON_UPDATE_REGISTRY",
    "NPM_CONFIG_USERCONFIG",
    "NPM_CONFIG_PREFIX",
    "npm_config_prefix",
    "BUN_INSTALL",
    "PNPM_HOME",
  ]) {
    if (!(key in extra)) {
      delete env[key];
    }
  }
  return env;
}

export function makeBufferStream() {
  let content = "";
  return {
    stream: {
      write(chunk: string) {
        content += chunk;
        return true;
      },
    },
    text() {
      return content;
    },
  };
}

export function makeFakeRegistryFetch(
  metadata: Record<string, unknown>,
  calls?: string[],
): UpdateFetchLike {
  return async (url) => {
    calls?.push(url);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async json() {
        return metadata;
      },
    };
  };
}
