import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PickDirectoryRequest {
  prompt?: string;
  defaultPath?: string;
}

export interface PickDirectoryResult {
  ok: boolean;
  cancelled: boolean;
  supported?: boolean;
  path: string | null;
  error?: string;
}

function normalizePickedDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function runPickerProcess(
  command: string,
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string; enoent?: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      resolve({
        status: null,
        stdout,
        stderr: err.message,
        enoent: err.code === "ENOENT",
      });
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resolve({ status: code, stdout, stderr });
    });
  });
}

/**
 * Open a native OS folder selection dialog (Finder via osascript on macOS,
 * zenity/kdialog on Linux) without shell interpolation.
 */
export async function pickNativeDirectory(
  request: PickDirectoryRequest = {},
): Promise<PickDirectoryResult> {
  const prompt = request.prompt?.trim() || "Select repository or workspace directory";
  const rawDefault = request.defaultPath?.trim();
  const hasDefaultDir = Boolean(rawDefault && fs.existsSync(rawDefault));
  const resolvedDefault = hasDefaultDir ? path.resolve(rawDefault!) : undefined;

  if (process.platform === "darwin") {
    const script = resolvedDefault
      ? [
          "on run argv",
          "  set promptText to item 1 of argv",
          "  set defaultDir to POSIX file (item 2 of argv)",
          "  return POSIX path of (choose folder with prompt promptText default location defaultDir)",
          "end run",
        ].join("\n")
      : [
          "on run argv",
          "  return POSIX path of (choose folder with prompt (item 1 of argv))",
          "end run",
        ].join("\n");
    const args = resolvedDefault
      ? ["-e", script, "--", prompt, resolvedDefault]
      : ["-e", script, "--", prompt];
    const res = await runPickerProcess("osascript", args);
    if (res.enoent) {
      return {
        ok: false,
        supported: false,
        cancelled: false,
        path: null,
        error: "osascript executable not found",
      };
    }
    if (
      res.status === 1 &&
      (/-128\b/.test(res.stderr) || /user cancel(?:ed|led)/i.test(res.stderr))
    ) {
      return { ok: true, cancelled: true, path: null };
    }
    if (res.status === 0 && res.stdout.trim()) {
      return {
        ok: true,
        cancelled: false,
        path: normalizePickedDirectoryPath(res.stdout),
      };
    }
    return {
      ok: false,
      supported: true,
      cancelled: false,
      path: null,
      error: res.stderr.trim() || "Failed to open macOS Finder directory picker",
    };
  }

  if (process.platform === "linux") {
    const zenityArgs = [
      "--file-selection",
      "--directory",
      "--title",
      prompt,
      ...(resolvedDefault ? ["--filename", `${resolvedDefault}/`] : []),
    ];
    const zenityRes = await runPickerProcess("zenity", zenityArgs);
    if (!zenityRes.enoent) {
      if (zenityRes.status === 0 && zenityRes.stdout.trim()) {
        return {
          ok: true,
          cancelled: false,
          path: normalizePickedDirectoryPath(zenityRes.stdout),
        };
      }
      if (zenityRes.status === 1) {
        return { ok: true, cancelled: true, path: null };
      }
      return {
        ok: false,
        supported: true,
        cancelled: false,
        path: null,
        error: zenityRes.stderr.trim() || "zenity directory picker failed",
      };
    }

    const kdialogRes = await runPickerProcess("kdialog", [
      "--getexistingdirectory",
      resolvedDefault ?? os.homedir(),
      "--title",
      prompt,
    ]);
    if (!kdialogRes.enoent) {
      if (kdialogRes.status === 0 && kdialogRes.stdout.trim()) {
        return {
          ok: true,
          cancelled: false,
          path: normalizePickedDirectoryPath(kdialogRes.stdout),
        };
      }
      if (kdialogRes.status === 1) {
        return { ok: true, cancelled: true, path: null };
      }
      return {
        ok: false,
        supported: true,
        cancelled: false,
        path: null,
        error: kdialogRes.stderr.trim() || "kdialog directory picker failed",
      };
    }

    return {
      ok: false,
      supported: false,
      cancelled: false,
      path: null,
      error: "No supported directory picker (zenity or kdialog) found on Linux",
    };
  }

  return {
    ok: false,
    supported: false,
    cancelled: false,
    path: null,
    error: `Native directory picker is not supported on platform "${process.platform}"`,
  };
}
