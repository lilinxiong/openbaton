export class ApiHttpError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;

  constructor(status: number, message: string, payload: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.payload = payload;
  }
}

export async function apiFetch<T>(
  token: string,
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (token) headers.set("X-Baton-Token", token);
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, { ...options, headers });
  const text = await response.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!response.ok) {
    const rec = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    const errField = rec.error;
    const errObj =
      typeof errField === "object" && errField !== null
        ? (errField as Record<string, unknown>)
        : null;
    const message =
      errObj?.message ??
      rec.message ??
      (typeof errField === "string" ? errField : undefined) ??
      `Request failed (${response.status})`;
    throw new ApiHttpError(response.status, String(message), rec);
  }

  return data as T;
}

export async function readHttpErrorResponse(
  response: Response,
  fallbackPrefix: string,
): Promise<ApiHttpError> {
  const text = await response.text();
  let rec: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        rec = parsed as Record<string, unknown>;
      }
    } catch {
      rec = { error: text };
    }
  }
  const msg =
    typeof rec.message === "string"
      ? rec.message
      : typeof rec.error === "string"
        ? rec.error
        : `${fallbackPrefix} (${response.status})`;
  return new ApiHttpError(response.status, msg, rec);
}

export async function readNdjsonStream<T extends { type: string }>(
  body: ReadableStream<Uint8Array>,
  onLine: (event: T) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line) {
          let parsed: T | null = null;
          try {
            parsed = JSON.parse(line) as T;
          } catch {
            // ignore malformed NDJSON line
          }
          if (parsed && parsed.type !== "ping") {
            onLine(parsed);
          }
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (tail) {
      let parsed: T | null = null;
      try {
        parsed = JSON.parse(tail) as T;
      } catch {
        // ignore trailing incomplete line
      }
      if (parsed && parsed.type !== "ping") {
        onLine(parsed);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }
}

export async function postStructuredAction<T extends { ok: boolean }>(
  token: string,
  path: string,
  body: unknown,
): Promise<T> {
  try {
    return await apiFetch<T>(token, path, {
      method: "POST",
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof ApiHttpError && typeof err.payload.ok === "boolean") {
      return err.payload as unknown as T;
    }
    throw err;
  }
}
