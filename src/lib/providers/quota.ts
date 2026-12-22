import { withProviderSlot } from "./concurrency.js";
import { isRecord } from "../../types.js";
import type { ApiProviderConfig } from "../config.js";
import { httpJsonRequest } from "../mr/engines.js";
import { resolveProviderEffectiveProxy } from "../proxy.js";
import {
  extractUrlHost,
  hostMatchesDomain,
  redactProviderSecret,
  resolveProviderConsoleUrl,
  resolveProviderEndpointFields,
  type ProviderQuotaInfo,
  type ProviderQuotaWindow,
  type ProviderRequestOptions,
} from "./presets.js";

const DEFAULT_QUOTA_REQUEST_TIMEOUT_MS = 12_000;
const MIMO_CONSOLE_URL = "https://platform.xiaomimimo.com/console/plan-manage";

function toFiniteQuotaNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function formatQuotaCurrency(currency: string, amount: number): string {
  const upper = currency.trim().toUpperCase();
  const formatted = amount.toFixed(2);
  if (upper === "CNY" || upper === "RMB") return `¥${formatted}`;
  if (upper === "USD") return `$${formatted}`;
  return `${formatted} ${upper}`;
}

function computePercentRemaining(remaining?: number, used?: number, limit?: number): number | undefined {
  if (limit === undefined || limit <= 0) return undefined;
  const effRemaining =
    remaining !== undefined ? remaining : used !== undefined ? Math.max(0, limit - used) : undefined;
  if (effRemaining === undefined) return undefined;
  return Math.max(0, Math.min(100, Math.round((effRemaining / limit) * 100)));
}

function formatRollingWindowLabel(durationMinutes?: number, fallback?: string): string {
  if (durationMinutes !== undefined && durationMinutes > 0) {
    if (durationMinutes >= 60 && durationMinutes % 60 === 0) {
      return `${durationMinutes / 60}h`;
    }
    return `${durationMinutes}m`;
  }
  return fallback?.trim() || "Window";
}

type QuotaProviderKind = "deepseek" | "kimi-coding" | "kimi-standard" | "mimo" | "unsupported";

function detectQuotaProviderKind(
  provider: Partial<Pick<ApiProviderConfig, "preset" | "base_url">>,
): QuotaProviderKind {
  const rawBase = typeof provider.base_url === "string" ? provider.base_url.trim().toLowerCase() : "";
  const host = extractUrlHost(provider.base_url);
  if (provider.preset === "deepseek" || host.includes("deepseek")) {
    return "deepseek";
  }
  if (rawBase.includes("/coding") || host.includes("kimi.com")) {
    return "kimi-coding";
  }
  if (provider.preset === "kimi" || host.includes("moonshot")) {
    return "kimi-standard";
  }
  if (provider.preset === "mimo" || host.includes("xiaomimimo")) {
    return "mimo";
  }
  return "unsupported";
}

/**
 * Query live quota, usage windows, or account balance for supported providers
 * (DeepSeek, Kimi Coding, Moonshot Standard, and best-effort Xiaomi MiMo).
 * Unsupported providers and MiMo console-only responses return cleanly without errors.
 */
export async function fetchProviderQuota(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url" | "proxy" | "max_concurrency">,
  apiKey: string,
  opts: ProviderRequestOptions = {},
): Promise<ProviderQuotaInfo> {
  const checkedAt = new Date().toISOString();
  const consoleUrl = resolveProviderConsoleUrl(provider);
  const kind = detectQuotaProviderKind(provider);
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";

  if (!cleanKey) {
    return {
      supported: false,
      ok: false,
      kind: "unsupported",
      summary: "No API key",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
    };
  }

  if (kind === "unsupported") {
    return {
      supported: false,
      ok: true,
      kind: "unsupported",
      summary: "N/A",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
    };
  }

  const { baseUrl } = resolveProviderEndpointFields(provider);
  if (!baseUrl) {
    if (kind === "mimo") {
      return {
        supported: false,
        ok: true,
        kind: "unsupported",
        summary: "Console only",
        consoleUrl: consoleUrl || MIMO_CONSOLE_URL,
        checkedAt,
      };
    }
    return {
      supported: true,
      ok: false,
      kind: kind === "kimi-coding" ? "usage" : "balance",
      summary: "Error",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
      error: `Missing base_url for provider "${provider.id}"`,
    };
  }

  const cleanBase = baseUrl.replace(/\/+$/, "");
  const normalizedBaseUrl = /\/v1$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1`;
  const effectiveProxy = resolveProviderEffectiveProxy(opts.config?.proxy, provider.proxy);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_QUOTA_REQUEST_TIMEOUT_MS;

  if (kind === "mimo") {
    const mimoConsole = consoleUrl || MIMO_CONSOLE_URL;
    try {
      const { status, text } = await withProviderSlot({
        providerId: provider.id,
        limit: (opts.config?.providers?.[provider.id] ?? provider).max_concurrency,
        env: opts.env,
        signal: opts.signal,
      }, () => httpJsonRequest({
        method: "GET",
        url: `${normalizedBaseUrl}/platform/token_plan`,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${cleanKey}`,
        },
        effectiveProxy,
        baseEnv: opts.env ?? process.env,
        timeoutMs,
        signal: opts.signal,
        fetchOverride: opts.fetchOverride,
      }));

      if (status === 200) {
        const parsed = JSON.parse(text) as unknown;
        if (isRecord(parsed)) {
          const payload = isRecord(parsed.data) ? parsed.data : parsed;
          const balance =
            toFiniteQuotaNumber(payload.available_balance) ??
            toFiniteQuotaNumber(payload.balance) ??
            toFiniteQuotaNumber(payload.credit) ??
            toFiniteQuotaNumber(payload.remaining) ??
            toFiniteQuotaNumber(payload.total_balance);
          if (balance !== undefined) {
            const currency =
              typeof payload.currency === "string" && payload.currency.trim()
                ? payload.currency.trim().toUpperCase()
                : "CNY";
            return {
              supported: true,
              ok: true,
              kind: "balance",
              summary: formatQuotaCurrency(currency, balance),
              currency,
              availableBalance: balance,
              consoleUrl: mimoConsole,
              checkedAt,
            };
          }
        }
      }
    } catch {
      // MiMo does not guarantee a public quota endpoint; fall through cleanly.
    }
    return {
      supported: false,
      ok: true,
      kind: "unsupported",
      summary: "Console only",
      consoleUrl: mimoConsole,
      checkedAt,
    };
  }

  let url: string;
  if (kind === "deepseek") {
    let origin: string;
    try {
      origin = new URL(cleanBase).origin;
    } catch {
      origin = cleanBase.replace(/\/v1$/i, "");
    }
    url = `${origin}/user/balance`;
  } else if (kind === "kimi-coding") {
    url = `${normalizedBaseUrl}/usages`;
  } else {
    url = `${normalizedBaseUrl}/users/me/balance`;
  }

  const quotaKind: "balance" | "usage" = kind === "kimi-coding" ? "usage" : "balance";

  try {
    const { status, text } = await withProviderSlot({
      providerId: provider.id,
      limit: (opts.config?.providers?.[provider.id] ?? provider).max_concurrency,
      env: opts.env,
      signal: opts.signal,
    }, () => httpJsonRequest({
      method: "GET",
      url,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${cleanKey}`,
      },
      effectiveProxy,
      baseEnv: opts.env ?? process.env,
      timeoutMs,
      signal: opts.signal,
      fetchOverride: opts.fetchOverride,
    }));

    if (status < 200 || status >= 300) {
      const snippet = redactProviderSecret(text.trim().slice(0, 400), cleanKey);
      return {
        supported: true,
        ok: false,
        kind: quotaKind,
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" quota HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return {
        supported: true,
        ok: false,
        kind: quotaKind,
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" returned non-JSON quota response: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }

    if (!isRecord(parsed)) {
      return {
        supported: true,
        ok: false,
        kind: quotaKind,
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" quota response is not a JSON object`,
      };
    }

    if (kind === "deepseek") {
      const rawInfos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
      const firstInfo = rawInfos.find((entry) => isRecord(entry));
      if (!firstInfo || !isRecord(firstInfo)) {
        return {
          supported: true,
          ok: true,
          kind: "balance",
          summary: parsed.is_available === false ? "Unavailable" : "N/A",
          ...(consoleUrl ? { consoleUrl } : {}),
          checkedAt,
        };
      }
      const currency =
        typeof firstInfo.currency === "string" && firstInfo.currency.trim()
          ? firstInfo.currency.trim().toUpperCase()
          : "CNY";
      const total = toFiniteQuotaNumber(firstInfo.total_balance) ?? 0;
      const toppedUp = toFiniteQuotaNumber(firstInfo.topped_up_balance);
      const granted = toFiniteQuotaNumber(firstInfo.granted_balance);
      const detailParts: string[] = [];
      if (toppedUp !== undefined) detailParts.push(`Cash ${formatQuotaCurrency(currency, toppedUp)}`);
      if (granted !== undefined) detailParts.push(`Granted ${formatQuotaCurrency(currency, granted)}`);
      if (parsed.is_available === false) detailParts.push("Unavailable");
      return {
        supported: true,
        ok: true,
        kind: "balance",
        summary: formatQuotaCurrency(currency, total),
        ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
        currency,
        availableBalance: total,
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
      };
    }

    if (kind === "kimi-coding") {
      const windows: ProviderQuotaWindow[] = [];
      const usageObj = isRecord(parsed.usage) ? parsed.usage : null;
      if (usageObj) {
        const limit = toFiniteQuotaNumber(usageObj.limit);
        const used = toFiniteQuotaNumber(usageObj.used);
        const remaining =
          toFiniteQuotaNumber(usageObj.remaining) ??
          (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
        const percentRemaining = computePercentRemaining(remaining, used, limit);
        const resetAt = typeof usageObj.resetTime === "string" ? usageObj.resetTime : undefined;
        windows.push({
          label: "Total",
          ...(used !== undefined ? { used } : {}),
          ...(remaining !== undefined ? { remaining } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(percentRemaining !== undefined ? { percentRemaining } : {}),
          ...(resetAt ? { resetAt } : {}),
        });
      }

      const rawLimits = Array.isArray(parsed.limits) ? parsed.limits : [];
      for (const item of rawLimits) {
        if (!isRecord(item)) continue;
        const winMeta = isRecord(item.window) ? item.window : null;
        const detailMeta = isRecord(item.detail) ? item.detail : item;
        const duration = toFiniteQuotaNumber(winMeta?.duration);
        const label = formatRollingWindowLabel(
          duration,
          typeof item.name === "string" ? item.name : undefined,
        );
        const limit = toFiniteQuotaNumber(detailMeta.limit);
        const used = toFiniteQuotaNumber(detailMeta.used);
        const remaining =
          toFiniteQuotaNumber(detailMeta.remaining) ??
          (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
        const percentRemaining = computePercentRemaining(remaining, used, limit);
        const resetAt = typeof detailMeta.resetTime === "string" ? detailMeta.resetTime : undefined;
        windows.push({
          label,
          ...(used !== undefined ? { used } : {}),
          ...(remaining !== undefined ? { remaining } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(percentRemaining !== undefined ? { percentRemaining } : {}),
          ...(resetAt ? { resetAt } : {}),
        });
      }

      const userObj = isRecord(parsed.user) ? parsed.user : null;
      const membershipObj = userObj && isRecord(userObj.membership) ? userObj.membership : null;
      const membershipLevel =
        membershipObj && typeof membershipObj.level === "string"
          ? membershipObj.level.trim()
          : "";

      const summaryParts = windows
        .slice(0, 2)
        .map((w) => {
          if (w.percentRemaining !== undefined) {
            return w.label === "Total" ? `${w.percentRemaining}%` : `${w.label} ${w.percentRemaining}%`;
          }
          if (w.remaining !== undefined && w.limit !== undefined) {
            return `${w.label} ${w.remaining}/${w.limit}`;
          }
          return w.label;
        })
        .filter(Boolean);

      const detailParts: string[] = [];
      if (membershipLevel) detailParts.push(`Tier: ${membershipLevel}`);
      if (windows[0]?.remaining !== undefined && windows[0]?.limit !== undefined) {
        detailParts.push(`${windows[0].remaining}/${windows[0].limit}`);
      }

      return {
        supported: true,
        ok: true,
        kind: "usage",
        summary: summaryParts.length > 0 ? summaryParts.join(" · ") : "Active",
        ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
        ...(windows.length > 0 ? { windows } : {}),
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
      };
    }

    // Kimi / Moonshot Standard
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (!data) {
      return {
        supported: true,
        ok: false,
        kind: "balance",
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" quota response missing data object`,
      };
    }
    const host = extractUrlHost(cleanBase);
    const currency = host && hostMatchesDomain(host, "moonshot.ai") ? "USD" : "CNY";
    const available = toFiniteQuotaNumber(data.available_balance) ?? 0;
    const cash = toFiniteQuotaNumber(data.cash_balance);
    const voucher = toFiniteQuotaNumber(data.voucher_balance);
    const detailParts: string[] = [];
    if (cash !== undefined) detailParts.push(`Cash ${formatQuotaCurrency(currency, cash)}`);
    if (voucher !== undefined) detailParts.push(`Voucher ${formatQuotaCurrency(currency, voucher)}`);

    return {
      supported: true,
      ok: true,
      kind: "balance",
      summary: formatQuotaCurrency(currency, available),
      ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
      currency,
      availableBalance: available,
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      supported: true,
      ok: false,
      kind: quotaKind,
      summary: "Error",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
      error: redactProviderSecret(rawMsg, cleanKey),
    };
  }
}
