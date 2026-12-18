/** @jsxImportSource preact */
import { formatFetchedAt } from "../../i18n";
import type { CodeRabbitUsageResponse, TranslateFn, UiLang } from "../../types";

export interface CodeRabbitQuotaSectionProps {
  lang: UiLang;
  t: TranslateFn;
  installed: boolean;
  authenticated: boolean;
  usage: CodeRabbitUsageResponse | null;
  usageLoading: boolean;
  usageError: string | null;
  batchReview: boolean;
  batchSize?: number;
  savingBatch: boolean;
  onRefreshUsage: () => void;
  onToggleBatchReview: (enabled: boolean) => void;
}

function formatCountdownDuration(ms: number, t: TranslateFn): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  if (totalSec < 60) {
    return t("pluginQuotaDurationLessMin");
  }
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin < 60) {
    return t("pluginQuotaDurationMinutes", { mins: totalMin });
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (mins === 0) {
    return t("pluginQuotaDurationHours", { hours });
  }
  return t("pluginQuotaDurationHoursMins", { hours, mins });
}

export function CodeRabbitQuotaSection({
  lang,
  t,
  installed,
  authenticated,
  usage,
  usageLoading,
  usageError,
  batchReview,
  batchSize,
  savingBatch,
  onRefreshUsage,
  onToggleBatchReview,
}: CodeRabbitQuotaSectionProps) {
  const included = usage?.includedReviews ?? null;
  const billing = usage?.billingPeriod ?? null;
  const hasWindowCounts =
    included?.remaining !== undefined &&
    included?.remaining !== null &&
    included?.limit !== undefined &&
    included?.limit !== null;
  const showResetCountdown = Boolean(
    hasWindowCounts &&
      included!.remaining! < included!.limit! &&
      included!.fullCapacityInMs !== undefined &&
      included!.fullCapacityInMs !== null &&
      included!.fullCapacityInMs > 0,
  );
  const hasBillingCount =
    billing?.reviewsCount !== undefined && billing?.reviewsCount !== null;
  const hasBillingCap =
    billing?.reviewSpendingCap !== undefined &&
    billing?.reviewSpendingCap !== null &&
    billing.reviewSpendingCap > 0;
  const billingResetTitle = billing?.resetsAt
    ? t("pluginQuotaBillingResetsAt", {
        time: formatFetchedAt(billing.resetsAt, lang) || billing.resetsAt,
      })
    : undefined;

  return (
    <div class="plugin-quota-panel" id="coderabbit-quota-panel">
      <div class="plugin-quota-row">
        <div class="plugin-quota-meta">
          <span class="field-label" style={{ marginBottom: 0 }}>
            {t("pluginQuotaSectionTitle")}
          </span>
          {!installed || !authenticated ? (
            <span class="field-hint">{t("pluginQuotaSignInHint")}</span>
          ) : usageLoading && !usage ? (
            <span class="field-hint">{t("pluginQuotaLoading")}</span>
          ) : usage?.ok && usage.available ? (
            <div class="plugin-quota-badges">
              {hasWindowCounts ? (
                <span
                  class={`badge mono ${included!.remaining === 0 ? "warn" : "enabled"}`}
                  id="coderabbit-quota-window-badge"
                >
                  {t("pluginQuotaWindowBadge", {
                    remaining: included!.remaining!,
                    limit: included!.limit!,
                  })}
                </span>
              ) : (included?.reason || included?.state) ? (
                <span class="badge" id="coderabbit-quota-window-badge">
                  {included.reason || included.state}
                </span>
              ) : null}

              {showResetCountdown && (
                <span class="field-hint mono" id="coderabbit-quota-reset-countdown">
                  {t("pluginQuotaFullIn", {
                    time: formatCountdownDuration(included!.fullCapacityInMs!, t),
                  })}
                </span>
              )}

              {hasBillingCount && (
                <span
                  class="badge mono"
                  id="coderabbit-quota-billing-badge"
                  title={billingResetTitle}
                >
                  {hasBillingCap
                    ? t("pluginQuotaBillingWithCap", {
                        count: billing!.reviewsCount!,
                        cap: billing!.reviewSpendingCap!,
                      })
                    : t("pluginQuotaBillingCount", {
                        count: billing!.reviewsCount!,
                      })}
                </span>
              )}

              {usage.organization && (
                <span class="field-hint mono">{usage.organization}</span>
              )}
            </div>
          ) : (
            <span class="field-hint" id="coderabbit-quota-unavailable">
              {usageError ||
                usage?.error ||
                included?.reason ||
                t("pluginQuotaUnavailable")}
            </span>
          )}
        </div>

        {installed && authenticated && (
          <button
            type="button"
            class="btn btn-sm btn-icon"
            id="btn-coderabbit-usage-refresh"
            title={t("pluginQuotaRefreshBtn")}
            aria-label={t("pluginQuotaRefreshBtn")}
            disabled={usageLoading}
            onClick={onRefreshUsage}
          >
            {usageLoading ? <span class="mr-mini-spinner" aria-hidden="true" /> : "↻"}
          </button>
        )}
      </div>

      <div class="plugin-batch-row">
        <div class="plugin-batch-text">
          <label class="toggle" htmlFor="chk-coderabbit-batch-review">
            <input
              id="chk-coderabbit-batch-review"
              type="checkbox"
              checked={batchReview}
              disabled={savingBatch}
              onChange={(e) =>
                onToggleBatchReview((e.currentTarget as HTMLInputElement).checked)
              }
            />
            <span class="toggle-track">
              <span class="toggle-thumb" />
            </span>
            <span>
              {t("pluginBatchReviewLabel", { maxFiles: batchSize || 120 })}
            </span>
          </label>
          <div class="field-hint">{t("pluginBatchReviewNote")}</div>
        </div>
      </div>
    </div>
  );
}
