import path from "node:path";
import { one, parseFlags } from "../lib/args.js";
import {
  installMacOsAppBundle,
  openMacOsAppBundle,
  uninstallMacOsAppBundle,
  type OpenMacOsAppOptions,
} from "../lib/macos-app.js";
import type { WritableLike } from "../types.js";

export interface AppCommandOptions {
  cwd?: string;
  stdout?: WritableLike;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  version?: string;
  logoPath?: string;
  openImpl?: OpenMacOsAppOptions["openImpl"];
}

function resolveOptionalDir(cwd: string, rawDir: string | undefined): string | undefined {
  if (rawDir === undefined) return undefined;
  const trimmed = rawDir.trim();
  if (!trimmed) {
    throw new Error("--dir must not be empty");
  }
  return path.resolve(cwd, trimmed);
}

/** Handles `baton app <install|uninstall|open>` commands for the standalone macOS app. */
export async function runApp(args: string[], options: AppCommandOptions = {}): Promise<number> {
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const sub = args[0];

  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    throw new Error("usage: baton app <install|uninstall|open> [--dir <path>] [--open] [--json]");
  }

  if (sub === "install") {
    const flags = parseFlags(args.slice(1), ["dir"], ["open", "json"], {
      argumentLabel: "unknown app install argument",
    });
    const dir = resolveOptionalDir(cwd, one(flags, "dir"));
    const shouldOpen = Boolean(flags.open);
    const json = Boolean(flags.json);

    const installed = installMacOsAppBundle({
      dir,
      env,
      platform,
      logoPath: options.logoPath,
      version: options.version,
    });

    if (shouldOpen) {
      openMacOsAppBundle({
        dir,
        env,
        platform,
        openImpl: options.openImpl,
      });
    }

    const payload = {
      ...installed,
      opened: shouldOpen,
    };
    if (json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stdout.write(
        `${installed.rebuilt ? "Installed" : "Updated"} ${installed.appDir}\n` +
          `  executable: ${installed.executable}\n` +
          `  launcher:   ${installed.launcherPath}\n` +
          (shouldOpen ? "  opened:     yes\n" : ""),
      );
    }
    return 0;
  }

  if (sub === "uninstall") {
    const flags = parseFlags(args.slice(1), ["dir"], ["json"], {
      argumentLabel: "unknown app uninstall argument",
    });
    const dir = resolveOptionalDir(cwd, one(flags, "dir"));
    const json = Boolean(flags.json);

    const result = uninstallMacOsAppBundle({ dir, env, platform });
    if (json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.removed) {
      stdout.write(`Removed ${result.appDir}\n`);
    } else {
      stdout.write(`OpenBaton.app is not installed at ${result.appDir}\n`);
    }
    return 0;
  }

  if (sub === "open") {
    const flags = parseFlags(args.slice(1), ["dir"], ["json"], {
      argumentLabel: "unknown app open argument",
    });
    const dir = resolveOptionalDir(cwd, one(flags, "dir"));
    const json = Boolean(flags.json);

    const result = openMacOsAppBundle({
      dir,
      env,
      platform,
      openImpl: options.openImpl,
    });
    if (json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(`Opened ${result.appDir}\n`);
    }
    return 0;
  }

  throw new Error(`usage: baton app <install|uninstall|open> [--dir <path>] [--open] [--json]`);
}
