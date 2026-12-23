import { redactProxyCredentials } from "../proxy.js";

const hidden = "[REDACTED]";
const sensitive = /(?:authorization|cookie|apikey|password|passwd|secret|credentials?|privatekey|token|signature|env|environment|envvars|environmentvariables|thinking(?:content|text|delta)?|reasoning(?:content|text|delta)?|chainofthought|thoughts?)$/i;
const thought = /^(?:redacted[-_])?(?:thinking|reasoning|thought)(?:[-_].*)?$/i;

export function createRedactor(secrets: string[]) {
  const keys = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  function text(value: string) {
    for (const key of keys) value = value.replaceAll(key, hidden);
    return (value.includes("@") ? redactProxyCredentials(value) : value)
      .replace(/<(think(?:ing)?|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, hidden)
      .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, hidden)
      .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|glpat-[\w-]+)/g, hidden)
      .replace(/(?:^|[\s"'?&;,({])(?:[\w-]*[_-])?(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|thinking|reasoning)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi, hidden);
  }

  const ancestors = new WeakSet();
  function clean(value: unknown, depth: number): unknown {
    if (depth > 48) return hidden;
    if (typeof value === "string") {
      // MCP tools often return JSON serialized inside a text block.
      if (/^\s*[{[]/.test(value) && /(?:env|reasoning|thinking|thought|credential|token|password|api[_-]?key|authorization)/i.test(value)) {
        try {
          const parsed = JSON.parse(value);
          const sanitized = JSON.stringify(clean(parsed, depth + 1));
          return sanitized === JSON.stringify(parsed) ? value : sanitized;
        } catch { /* plain text or incomplete JSON */ }
      }
      return text(value);
    }
    if (typeof value === "bigint") return String(value);
    if (!value || typeof value !== "object") return value;
    if (ancestors.has(value)) return hidden;
    ancestors.add(value);
    try {
      return Array.isArray(value) ? value.map(child => clean(child, depth + 1))
        : cleanRecord(value as Record<string, unknown>, depth);
    } finally {
      ancestors.delete(value);
    }
  }
  function cleanRecord(record: Record<string, unknown>, depth: number) {
    if (record.thought === true || [record.type, record.kind, record.role].some(
      tag => typeof tag === "string" && thought.test(tag),
    )) return hidden;
    const result = Object.create(null);
    for (const [key, item] of Object.entries(record)) {
      const normalized = key.replace(/[^a-z0-9]/gi, "");
      const privateKey = keys.some(secret => secret === key || (secret.length >= 8 && key.includes(secret)));
      result[privateKey ? hidden : key] = sensitive.test(normalized) ? hidden : clean(item, depth + 1);
    }
    return result;
  }
  return (data: Record<string, unknown>) => {
    const result = clean(data, 0);
    return result === hidden ? { redacted: true } : result as Record<string, unknown>;
  };
}

// Hold a delta only when it could end in the middle of a configured secret.
// Coalesce those adjacent fragments before redaction, never writing a raw prefix.
export function protectDeltas(
  secrets: string[],
  emit: (type: string, data: Record<string, unknown>) => void,
) {
  const keys = secrets.filter(key => key?.length > 1);
  let pending: Record<string, unknown> & { text: string } | undefined;
  function incomplete(text: string): boolean {
    for (const key of keys) {
      const start = Math.max(0, text.length - key.length + 1);
      for (let i = text.indexOf(key[0], start); i !== -1; i = text.indexOf(key[0], i + 1)) {
        if (key.startsWith(text.slice(i))) return true;
      }
    }
    return false;
  }
  return (type: string, data: Record<string, unknown>) => {
    const delta = type === "text.delta" && typeof data.text === "string";
    if (pending) {
      if (delta && data.id === pending.id && data.index === pending.index) {
        data = { ...data, text: pending.text + data.text };
      } else {
        emit("text.delta", pending);
      }
      pending = undefined;
    }
    if (delta && incomplete(data.text as string)) {
      pending = { ...data, text: data.text as string };
    } else {
      emit(type, data);
    }
  };
}
