import { LRUCache } from "lru-cache";

type Result = { truncated?: boolean; isError?: boolean; content: { type: "text"; text: string }[] };
type Pending = { controller: AbortController; result: Promise<Result>; consumers: number };

const results = new LRUCache<string, Result>({
  max: 512,
  maxSize: 8 * 1024 * 1024,
  sizeCalculation: (value, key) => Buffer.byteLength(key) + Buffer.byteLength(value.content[0].text),
  ttl: 10 * 60_000,
});
const pending = new Map<string, Pending>();

export function cancelledResult(): Result {
  return { isError: true, content: [{ type: "text", text: "Snapshot request cancelled or timed out." }] };
}

// Each caller owns its deadline and disconnect signal. Stop the Git process
// only when its last consumer leaves. Never reuse a cancelled flight.
export async function snapshotRead(key: string, signal: AbortSignal, execute: (signal: AbortSignal) => Promise<Result>,
  trace: { cache?: "hit" | "miss" | "joined" }) {
  if (signal.aborted) return cancelledResult();
  const cached = results.get(key);
  if (cached) {
    trace.cache = "hit";
    return cached;
  }
  let flight = pending.get(key);
  trace.cache = flight ? "joined" : "miss";
  if (!flight) {
    const controller = new AbortController();
    const result = execute(controller.signal).then(value => {
      if (!value.isError && !controller.signal.aborted) results.set(key, value);
      return value;
    }).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    flight = { controller, result, consumers: 0 };
    pending.set(key, flight);
  }
  flight.consumers++;
  let cancel: () => void;
  const promise = new Promise<Result>(resolve => { cancel = () => resolve(cancelledResult()); });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([flight.result, promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (--flight.consumers === 0 && pending.get(key) === flight) {
      pending.delete(key);
      flight.controller.abort();
    }
  }
}
