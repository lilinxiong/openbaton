import type {
  ClearNativeHostCookiesResult,
  MrPlatform,
  OpenNativeHostLoginResult,
} from "../types";

export function isNativeAuthBridgeAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.webkit?.messageHandlers?.openbatonAuth?.postMessage === "function"
  );
}

function makeAuthRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `auth-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function openNativeHostLogin(params: {
  url: string;
  host: string;
  platform?: MrPlatform | string;
}): Promise<OpenNativeHostLoginResult> {
  const bridge = window.webkit?.messageHandlers?.openbatonAuth;
  if (!bridge) {
    return Promise.reject(new Error("Native WKWebView auth bridge is unavailable"));
  }
  const requestId = makeAuthRequestId();

  return new Promise<OpenNativeHostLoginResult>((resolve, reject) => {
    const onAuthResult = (event: Event) => {
      const detail = (event as CustomEvent<OpenNativeHostLoginResult & { action?: string }>).detail;
      if (!detail || detail.requestId !== requestId) return;
      if (detail.action === "clearCookies") return;
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve({
        requestId,
        host: detail.host || params.host,
        platform: detail.platform ?? params.platform,
        cookies: Array.isArray(detail.cookies) ? detail.cookies : undefined,
        cancelled: Boolean(detail.cancelled),
        error: typeof detail.error === "string" ? detail.error : undefined,
      });
    };

    window.addEventListener("openbaton:auth-result", onAuthResult);
    try {
      bridge.postMessage({
        action: "login",
        requestId,
        url: params.url,
        host: params.host,
        ...(params.platform ? { platform: params.platform } : {}),
      });
    } catch (error) {
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function clearNativeHostCookies(host: string): Promise<ClearNativeHostCookiesResult | null> {
  const bridge = window.webkit?.messageHandlers?.openbatonAuth;
  if (!bridge) return Promise.resolve(null);
  const requestId = makeAuthRequestId();

  return new Promise<ClearNativeHostCookiesResult | null>((resolve) => {
    const timer = window.setTimeout(() => {
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve(null);
    }, 3000);

    const onAuthResult = (event: Event) => {
      const detail = (event as CustomEvent<ClearNativeHostCookiesResult>).detail;
      if (!detail || detail.action !== "clearCookies") return;
      if (detail.requestId && detail.requestId !== requestId) return;
      window.clearTimeout(timer);
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve(detail);
    };

    window.addEventListener("openbaton:auth-result", onAuthResult);
    try {
      bridge.postMessage({
        action: "clearCookies",
        requestId,
        host,
      });
    } catch {
      window.clearTimeout(timer);
      window.removeEventListener("openbaton:auth-result", onAuthResult);
      resolve(null);
    }
  });
}
