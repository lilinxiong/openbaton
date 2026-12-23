/** A model title is optional display text, never part of the triage decision. */
export function normalizeTaskTitle(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\p{C}\p{Zl}\p{Zp}<>{}]|\[REDACTED\]/u.test(value)) return;
  const title = value.trim().replace(/ +/g, " ");
  if (!title || Array.from(title).length > 36) return;
  return title;
}

// Only match a complete leading JSON string in visible model output. Never
// search file entries or prose for a title, or report an unfinished string.
export function createTaskTitleReader() {
  let prefix = "";
  let finished = false;
  return (text: string): string | undefined => {
    if (finished) return;
    prefix += text.slice(0, 512 - prefix.length);
    const match = /^\s*(?:\[REDACTED\]\s*)*(?:```(?:json)?\s*)?\{\s*"taskTitle"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(prefix);
    finished = !!match || prefix.length >= 512;
    if (!match) return;
    try {
      return normalizeTaskTitle(JSON.parse(match[1]));
    } catch { return; }
  };
}
