/** @jsxImportSource preact */
import type {
  ApiProviderPresetId,
  ApiProviderStatus,
  ProviderBalanceResult,
  TranslateFn,
} from "../../types";
import {
  DEFAULT_PROVIDER_CONCURRENCY,
  formatCurrencyAmount,
  formatQuotaWindowShortLabel,
  quotaSeverityClass,
  type ProviderDraft,
} from "./draftHelpers";
import { PRESET_ORDER } from "./presets";

interface ProviderSidebarListProps {
  t: TranslateFn;
  providers: ApiProviderStatus[];
  loading: boolean;
  selectedId: string | null;
  draft: ProviderDraft | null;
  togglingIds: Record<string, boolean>;
  toggleError: string | null;
  balanceByProviderId: Record<string, ProviderBalanceResult>;
  onDismissToggleError: () => void;
  onSelectProvider: (provider: ApiProviderStatus) => void;
  onToggleEnabled: (provider: ApiProviderStatus, nextEnabled: boolean) => void;
  onQuickAddPreset: (presetId: ApiProviderPresetId) => void;
}

export function ProviderSidebarList({
  t,
  providers,
  loading,
  selectedId,
  draft,
  togglingIds,
  toggleError,
  balanceByProviderId,
  onDismissToggleError,
  onSelectProvider,
  onToggleEnabled,
  onQuickAddPreset,
}: ProviderSidebarListProps) {
  return (
    <aside class="card providers-sidebar-card">
      <div class="providers-sidebar-section">
        <div class="field-label" style={{ marginBottom: "8px" }}>
          {t("providersListTitle")}
        </div>
        {toggleError && (
          <div class="notice error provider-toggle-error" role="alert">
            <span>{toggleError}</span>
            <button type="button" class="btn btn-sm" onClick={onDismissToggleError}>
              {t("dismiss")}
            </button>
          </div>
        )}
        {loading && providers.length === 0 ? (
          <div class="field-hint">{t("loadingState")}</div>
        ) : providers.length === 0 && !draft?.isNew ? (
          <div class="field-hint">{t("providersEmptyList")}</div>
        ) : (
          <div class="providers-list">
            {providers.map((p) => {
              const active = !draft?.isNew && selectedId === p.id;
              const isEnabled = p.enabled !== false;
              const isToggling = Boolean(togglingIds[p.id]);
              const bal = balanceByProviderId[p.id];
              const primaryBal = bal?.ok && bal.supported ? bal.balances?.[0] : undefined;
              const cardQuotas =
                bal?.ok && bal.supported && bal.quotas && bal.quotas.length > 0
                  ? bal.quotas.slice(0, 2)
                  : [];
              return (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  class={`provider-list-item ${active ? "active" : ""} ${!isEnabled ? "is-disabled" : ""}`}
                  data-provider-id={p.id}
                  onClick={() => onSelectProvider(p)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectProvider(p);
                    }
                  }}
                >
                  <div class="provider-list-item-top">
                    <strong class="provider-list-name">{p.name}</strong>
                    <span class="provider-list-item-controls">
                      <span
                        class={`dot ${p.hasApiKey ? "on" : "warn"}`}
                        title={
                          p.hasApiKey
                            ? t("providerApiKeyConfiguredHint", { hint: p.apiKeyHint || "••••" })
                            : t("providerApiKeyNotSet")
                        }
                      />
                      <label
                        class={`toggle provider-card-toggle ${isToggling ? "is-busy" : ""}`}
                        title={t("providerToggleTitle")}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      >
                        <input
                          id={`toggle-provider-card-${p.id}`}
                          type="checkbox"
                          aria-label={p.name}
                          checked={isEnabled}
                          disabled={isToggling}
                          onChange={(e) => {
                            e.stopPropagation();
                            onToggleEnabled(p, (e.currentTarget as HTMLInputElement).checked);
                          }}
                        />
                        <span class="toggle-track"><span class="toggle-thumb" /></span>
                      </label>
                    </span>
                  </div>
                  {(cardQuotas.length > 0 || primaryBal) && (
                    <div class="provider-list-balance">
                      {cardQuotas.length > 1 ? (
                        cardQuotas.map((q) => (
                          <span
                            key={q.name}
                            class={`provider-balance-pill ${quotaSeverityClass(q.usedPercent)}`}
                            title={`${q.name}: ${t("providerQuotaUsedPct", { pct: q.usedPercent })}`}
                          >
                            {`${formatQuotaWindowShortLabel(q.name)} ${q.usedPercent}%`}
                          </span>
                        ))
                      ) : cardQuotas.length === 1 ? (
                        <span
                          class={`provider-balance-pill ${quotaSeverityClass(cardQuotas[0].usedPercent)}`}
                          title={`${cardQuotas[0].name}: ${t("providerQuotaUsedPct", { pct: cardQuotas[0].usedPercent })}`}
                        >
                          {bal?.planCode
                            ? `${bal.planCode.toLowerCase()} · ${cardQuotas[0].usedPercent}%`
                            : t("providerQuotaUsedShort", { pct: cardQuotas[0].usedPercent })}
                        </span>
                      ) : primaryBal ? (
                        <span
                          class={`provider-balance-pill ${bal?.isAvailable === false ? "is-empty" : "is-ok"}`}
                        >
                          {formatCurrencyAmount(primaryBal.currency, primaryBal.totalBalance)}
                        </span>
                      ) : null}
                    </div>
                  )}
                  <div class="provider-list-item-meta">
                    <span class="badge mono">{p.id}</span>
                    <span class="badge">{p.protocol}</span>
                    <span class="badge provider-concurrency-badge" title={t("providerConcurrencyHint")}>
                      {t("providerConcurrencyBadge", { count: p.max_concurrency ?? DEFAULT_PROVIDER_CONCURRENCY })}
                    </span>
                    {p.proxy?.mode === "custom" && <span class="badge custom">{t("badgeCustomProxy")}</span>}
                    {p.proxy?.mode === "direct" && <span class="badge direct">{t("badgeDirect")}</span>}
                    {!isEnabled ? (
                      <span class="badge provider-disabled-badge">
                        {t("providerDisabledBadge")}
                      </span>
                    ) : (
                      p.mr_enabled && (
                        <span class="badge enabled">{t("providerMrActiveBadge")}</span>
                      )
                    )}
                  </div>
                </div>
              );
            })}
            {draft?.isNew && (
              <div class="provider-list-item active is-draft">
                <div class="provider-list-item-top">
                  <strong class="provider-list-name">{draft.name || draft.id}</strong>
                  <span class="badge warn">new</span>
                </div>
                <div class="provider-list-item-meta">
                  <span class="badge mono">{draft.id}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div class="providers-sidebar-section providers-presets-section">
        <div class="field-label" style={{ marginBottom: "8px" }}>
          {t("providersQuickAddTitle")}
        </div>
        <div class="providers-preset-grid">
          {PRESET_ORDER.map((presetId) => (
            <button
              key={presetId}
              type="button"
              class="btn btn-sm providers-preset-btn"
              id={`btn-add-preset-${presetId}`}
              onClick={() => onQuickAddPreset(presetId)}
            >
              + {t(`providerPreset_${presetId}`)}
            </button>
          ))}
        </div>
      </div>
    </aside>
  );
}
