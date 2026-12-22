import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { resolveCustomProxyUrl, type EffectiveProxy } from "../../proxy.js";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function assertHttpUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported API URL protocol");
  }
  if (url.username || url.password) {
    throw new Error("API request URL must not include credentials");
  }
}

function agentForUrl(url: URL, proxy: EffectiveProxy): http.Agent | false {
  if (proxy.source === "direct") return false;
  const proxyUrl = resolveCustomProxyUrl(url, proxy);
  if (!proxyUrl) return false;
  if (proxyUrl.protocol.startsWith("socks")) return new SocksProxyAgent(proxyUrl);
  return url.protocol === "https:"
    ? new HttpsProxyAgent(proxyUrl)
    : new HttpProxyAgent(proxyUrl);
}

async function request(
  url: URL,
  method: string,
  headers: Headers,
  body: string | undefined,
  proxy: EffectiveProxy,
  signal?: AbortSignal,
): Promise<Response> {
  const transport = url.protocol === "https:" ? https : http;
  const agent = agentForUrl(url, proxy);
  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(url, {
      agent,
      method,
      headers: Object.fromEntries(headers.entries()),
      signal,
    }, (response) => {
      const status = response.statusCode ?? 500;
      const responseHeaders = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
      }
      const noBody = status === 204 || status === 205 || status === 304 || method === "HEAD";
      if (noBody) response.resume();
      resolve(new Response(
        noBody ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>,
        { status, statusText: response.statusMessage, headers: responseHeaders },
      ));
    });
    req.once("error", reject);
    req.once("close", () => { if (agent) agent.destroy(); });
    req.end(body);
  });
}

/** Fetch using explicitly chosen direct or custom proxy routing and safe same-origin redirects. */
export function createIsolatedFetch(proxy: EffectiveProxy): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let url = new URL(input instanceof Request ? input.url : input);
    assertHttpUrl(url);
    let method = init?.method ?? "GET";
    let body = typeof init?.body === "string" ? init.body : undefined;
    const headers = new Headers(init?.headers);
    // The response is forwarded as a byte stream, so request identity encoding.
    headers.set("accept-encoding", "identity");

    for (let redirects = 0; ; redirects++) {
      const response = await request(url, method, headers, body, proxy, init?.signal ?? undefined);
      const location = response.headers.get("location");
      if (!REDIRECT_STATUSES.has(response.status) || !location) return response;
      await response.body?.cancel();
      if (redirects >= MAX_REDIRECTS) throw new Error("Too many API redirects");
      const next = new URL(location, url);
      assertHttpUrl(next);
      if (next.origin !== url.origin) throw new Error("Cross-origin API redirect refused");

      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      url = next;
    }
  }) as typeof fetch;
}
