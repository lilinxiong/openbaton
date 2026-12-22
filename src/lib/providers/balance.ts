import { withProviderSlot } from "./concurrency.js";
import { isRecord } from "../../types.js";
import type { ApiProviderConfig } from "../config.js";
import { httpJsonRequest } from "../mr/engines.js";
import { resolveProviderEffectiveProxy } from "../proxy.js";
import {
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  detectBalanceProviderKind,
  extractUrlHost,
  hostMatchesDomain,
  redactProviderSecret,
  resolveProviderConsoleUrl,
  resolveProviderEndpointFields,
  type ProviderBalanceEntry,
  type ProviderBalanceResult,
  type ProviderQuotaWindow,
  type ProviderRequestOptions,
} from "./presets.js";

function formatBalanceNumber(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw.toFixed(2);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n.toFixed(2) : trimmed;
  }
  return undefined;
}

function normalizeUtcTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed.replace(" ", "T")}Z`;
  }
  return trimmed;
}

function computeUsedPercent(used: number, limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  if (!Number.isFinite(used) || used <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 1000) / 10);
}

function formatKimiWindowName(windowObj: unknown): string {
  if (!isRecord(windowObj)) return "Limit";
  const duration = Number(windowObj.duration);
  const unit = typeof windowObj.timeUnit === "string" ? windowObj.timeUnit : "";
  if (!Number.isFinite(duration) || duration <= 0) return "Limit";
  if (unit.includes("MINUTE")) {
    if (duration % 60 === 0) {
      const hrs = duration / 60;
      return `${hrs} ${hrs === 1 ? "hour" : "hours"}`;
    }
    return `${duration} ${duration === 1 ? "minute" : "minutes"}`;
  }
  if (unit.includes("HOUR")) {
    return `${duration} ${duration === 1 ? "hour" : "hours"}`;
  }
  if (unit.includes("DAY")) {
    return `${duration} ${duration === 1 ? "day" : "days"}`;
  }
  return `${duration}`;
}

function buildKimiQuotaFromDetail(name: string, detail: Record<string, unknown>): ProviderQuotaWindow {
  const limitNum = Number(detail.limit);
  const hasLimit = Number.isFinite(limitNum) && limitNum > 0;
  const rawUsed = detail.used != null ? Number(detail.used) : NaN;
  const rawRemaining = detail.remaining != null ? Number(detail.remaining) : NaN;
  const used = Number.isFinite(rawUsed)
    ? Math.max(0, rawUsed)
    : hasLimit && Number.isFinite(rawRemaining)
      ? Math.max(0, limitNum - rawRemaining)
      : 0;
  const remaining = Number.isFinite(rawRemaining)
    ? Math.max(0, rawRemaining)
    : hasLimit
      ? Math.max(0, limitNum - used)
      : undefined;
  const resetsAt = normalizeUtcTimestamp(detail.resetTime ?? detail.reset_time ?? detail.resetAt);
  return {
    name,
    usedPercent: hasLimit ? computeUsedPercent(used, limitNum) : 0,
    used,
    ...(hasLimit ? { limit: limitNum } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

export interface FetchProviderBalanceOptions extends ProviderRequestOptions {
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url" | "proxy" | "max_concurrency">;
  apiKey: string;
}

/**
 * Query live account balance for supported providers (DeepSeek, Kimi/Moonshot).
 * Unsupported providers return `{ ok: true, supported: false, consoleUrl, fetchedAt }`
 * without making any outbound HTTP requests.
 */
export async function fetchProviderBalance(
  options: FetchProviderBalanceOptions,
): Promise<ProviderBalanceResult> {
  const { provider, apiKey } = options;
  const startMs = Date.now();
  const fetchedAt = new Date().toISOString();
  const consoleUrl = resolveProviderConsoleUrl(provider);
  const kind = detectBalanceProviderKind(provider);

  if (!kind) {
    return {
      ok: true,
      supported: false,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
    };
  }

  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!cleanKey) {
    return {
      ok: false,
      supported: true,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      error: "API key is not configured",
    };
  }

  const { baseUrl } = resolveProviderEndpointFields(provider);
  if (!baseUrl) {
    return {
      ok: false,
      supported: true,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      error: `Missing base_url for provider "${provider.id}"`,
    };
  }

  const cleanBase = baseUrl.replace(/\/+$/, "");
  let url: string;
  if (kind === "deepseek") {
    url = `${cleanBase.replace(/\/v1$/i, "")}/user/balance`;
  } else if (kind === "kimi") {
    url = /\/v1$/i.test(cleanBase)
      ? `${cleanBase}/users/me/balance`
      : `${cleanBase}/v1/users/me/balance`;
  } else if (kind === "kimi-coding") {
    url = /\/coding$/i.test(cleanBase) ? `${cleanBase}/v1/usages` : `${cleanBase}/usages`;
  } else if (kind === "mimo-token-plan") {
    const host = extractUrlHost(cleanBase);
    url = `https://${host}/v1/platform/token_plan`;
  } else {
    const host = extractUrlHost(cleanBase) || "api.xiaomimimo.com";
    url = `https://${host}/v1/platform/balance`;
  }

  const effectiveProxy = resolveProviderEffectiveProxy(options.config?.proxy, provider.proxy);

  try {
    const { status, text } = await withProviderSlot({
      providerId: provider.id,
      limit: (options.config?.providers?.[provider.id] ?? provider).max_concurrency,
      env: options.env,
      signal: options.signal,
    }, () => httpJsonRequest({
      method: "GET",
      url,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${cleanKey}`,
      },
      effectiveProxy,
      baseEnv: options.env ?? process.env,
      timeoutMs: options.timeoutMs ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      signal: options.signal,
      fetchOverride: options.fetchOverride,
    }));

    if (status < 200 || status >= 300) {
      const snippet = redactProviderSecret(text.trim().slice(0, 400), cleanKey);
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" balance HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" returned non-JSON balance response: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }

    if (!isRecord(parsed)) {
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" balance response is not a JSON object`,
      };
    }

    if (kind === "deepseek") {
      const rawInfos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
      const balances: ProviderBalanceEntry[] = [];
      for (const info of rawInfos) {
        if (!isRecord(info)) continue;
        const currency = typeof info.currency === "string" ? info.currency.trim() : "";
        const totalBalance = formatBalanceNumber(info.total_balance);
        if (!currency || totalBalance === undefined) continue;
        const grantedBalance = formatBalanceNumber(info.granted_balance);
        const toppedUpBalance = formatBalanceNumber(info.topped_up_balance);
        balances.push({
          currency,
          totalBalance,
          ...(grantedBalance !== undefined ? { grantedBalance } : {}),
          ...(toppedUpBalance !== undefined ? { toppedUpBalance } : {}),
        });
      }
      return {
        ok: true,
        supported: true,
        isAvailable: Boolean(parsed.is_available),
        balances,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    if (kind === "mimo-token-plan") {
      const quota = isRecord(parsed.quota) ? parsed.quota : null;
      if (!quota) {
        return {
          ok: false,
          supported: true,
          ...(consoleUrl ? { consoleUrl } : {}),
          fetchedAt,
          latencyMs: Date.now() - startMs,
          error: `Provider "${provider.id}" token_plan response missing quota object`,
        };
      }
      const period = isRecord(parsed.period) ? parsed.period : null;
      const resetsAt = normalizeUtcTimestamp(period?.end_at);
      const rawUsed = Number(quota.used_credits);
      const used = Number.isFinite(rawUsed) ? Math.max(0, rawUsed) : 0;
      const rawLimit = Number(quota.total_credits);
      const limit = Number.isFinite(rawLimit) ? Math.max(0, rawLimit) : 0;
      const rawRemaining =
        quota.remaining_credits != null ? Number(quota.remaining_credits) : Math.max(0, limit - used);
      const remaining = Number.isFinite(rawRemaining) ? Math.max(0, rawRemaining) : Math.max(0, limit - used);
      const usedPercent = computeUsedPercent(used, limit);
      const planCode =
        typeof parsed.plan_code === "string" && parsed.plan_code.trim()
          ? parsed.plan_code.trim()
          : undefined;

      return {
        ok: true,
        supported: true,
        isAvailable: remaining > 0,
        ...(planCode ? { planCode } : {}),
        quotas: [
          {
            name: "Credits",
            usedPercent,
            used,
            limit,
            remaining,
            unit: "credits",
            ...(resetsAt ? { resetsAt } : {}),
          },
        ],
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    if (kind === "mimo") {
      const rawInfos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
      const balances: ProviderBalanceEntry[] = [];
      for (const info of rawInfos) {
        if (!isRecord(info)) continue;
        const currency = typeof info.currency === "string" ? info.currency.trim() : "";
        const totalBalance = formatBalanceNumber(info.total_available);
        if (!currency || totalBalance === undefined) continue;
        balances.push({
          currency,
          totalBalance,
        });
      }
      return {
        ok: true,
        supported: true,
        isAvailable: balances.some((b) => Number(b.totalBalance) > 0),
        balances,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    if (kind === "kimi-coding") {
      const quotas: ProviderQuotaWindow[] = [];
      const seenNames = new Set<string>();
      const pushQuota = (q: ProviderQuotaWindow) => {
        const key = q.name.trim().toLowerCase();
        if (seenNames.has(key)) return;
        seenNames.add(key);
        quotas.push(q);
      };
      if (isRecord(parsed.usage)) {
        pushQuota(buildKimiQuotaFromDetail("7 days", parsed.usage));
      }
      if (Array.isArray(parsed.limits)) {
        for (const item of parsed.limits) {
          if (!isRecord(item) || !isRecord(item.detail)) continue;
          const label = formatKimiWindowName(item.window);
          pushQuota(buildKimiQuotaFromDetail(label, item.detail));
        }
      }
      if (isRecord(parsed.usages)) {
        const usageKeyMap: ReadonlyArray<[string, string]> = [
          ["limit_5h", "5 hours"],
          ["limit_7d", "7 days"],
          ["limit_month_total", "Month"],
          ["limit_month_code", "Month (Code)"],
        ];
        for (const [key, label] of usageKeyMap) {
          const entry = parsed.usages[key];
          if (!isRecord(entry)) continue;
          const rawRatio = Number(entry.used_ratio ?? entry.usedRatio);
          if (!Number.isFinite(rawRatio)) continue;
          const pct =
            rawRatio <= 1
              ? Math.min(100, Math.round(rawRatio * 1000) / 10)
              : Math.min(100, Math.round(rawRatio * 10) / 10);
          const resetsAt = normalizeUtcTimestamp(entry.reset_time ?? entry.resetTime ?? entry.resetAt);
          pushQuota({
            name: label,
            usedPercent: Math.max(0, pct),
            ...(resetsAt ? { resetsAt } : {}),
          });
        }
      }
      return {
        ok: true,
        supported: true,
        isAvailable: quotas.every((q) => q.usedPercent < 100),
        quotas,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    // Kimi / Moonshot pay-as-you-go
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (!data) {
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" balance response missing data object`,
      };
    }

    const host = extractUrlHost(cleanBase);
    const currency = host && hostMatchesDomain(host, "moonshot.ai") ? "USD" : "CNY";
    const availableNum = Number(data.available_balance);
    const totalBalance = formatBalanceNumber(data.available_balance) ?? "0.00";
    const grantedBalance = formatBalanceNumber(data.voucher_balance);
    const toppedUpBalance = formatBalanceNumber(data.cash_balance);

    return {
      ok: true,
      supported: true,
      isAvailable: Number.isFinite(availableNum) && availableNum > 0,
      balances: [
        {
          currency,
          totalBalance,
          ...(grantedBalance !== undefined ? { grantedBalance } : {}),
          ...(toppedUpBalance !== undefined ? { toppedUpBalance } : {}),
        },
      ],
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      latencyMs: Date.now() - startMs,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      supported: true,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      latencyMs: Date.now() - startMs,
      error: redactProviderSecret(rawMsg, cleanKey),
    };
  }
}
