import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Atomically writes UTF-8 text content to `filePath` via a sibling temp file and rename.
 */
export function writeFileAtomicSync(
  filePath: string,
  content: string,
  options?: { dirMode?: number; fileMode?: number },
): void {
  const dirMode = options?.dirMode ?? 0o700;
  const fileMode = options?.fileMode ?? 0o600;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: dirMode });
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: fileMode });
    fs.renameSync(tempPath, filePath);
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
}
