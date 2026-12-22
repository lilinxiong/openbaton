/** @jsxImportSource preact */
import { useState, type Dispatch, type StateUpdater } from "preact/hooks";
import { AgentRuntimeFields } from "./AgentRuntimeFields";
import { ProxyFieldsForm } from "../ProxyFieldsForm";
import { formatFetchedAt } from "../../i18n";
import type {
  ApiProviderPresetId,
  ApiProviderProtocol,
  ApiProviderStatus,
  ProviderBalanceResult,
  TranslateFn,
  UiLang,
} from "../../types";
import {
  formatCurrencyAmount,
  quotaSeverityClass,
  parseProviderConcurrency,
  validateProviderProxy,
  type ProviderDraft,
} from "./draftHelpers";
import {
  providerSupportsBalanceUi,
  resolveConsoleUrlUi,
  WORK_MODES,
  type NormalizedPreset,
  type ProviderModePoolKey,
} from "./presets";

interface ProviderEditorFormProps {
  compact?: boolean;
  lang: UiLang;
  t: TranslateFn;
  providers: ApiProviderStatus[];
  presets: Record<ApiProviderPresetId, NormalizedPreset>;
  draft: ProviderDraft | null;
  setDraft: Dispatch<StateUpdater<ProviderDraft | null>>;
  poolSearch: string;
  setPoolSearch: Dispatch<StateUpdater<string>>;
  manualModelInput: string;
  setManualModelInput: Dispatch<StateUpdater<string>>;
  filteredPoolModels: string[];
  saving: boolean;
  testing: boolean;
  fetchingModels: boolean;
  deleting: boolean;
  confirmDelete: boolean;
  setConfirmDelete: Dispatch<StateUpdater<boolean>>;
  togglingIds: Record<string, boolean>;
  statusNotice: { type: "success" | "error" | "info"; text: string } | null;
  onDismissStatusNotice: () => void;
  balanceByProviderId: Record<string, ProviderBalanceResult>;
  balanceLoadingId: string | null;
  onToggleEnabled: (provider: ApiProviderStatus, nextEnabled: boolean) => void;
  onSave: () => void;
  onTestConnection: (model?: string) => void;
  onFetchModels: () => void;
  onDelete: () => void;
  onRefreshBalance: () => void;
  onAddManualModel: () => void;
  onRemovePoolModel: (modelId: string) => void;
  onToggleModeModel: (poolKey: ProviderModePoolKey, modelId: string) => void;
  onMoveModeModel: (poolKey: ProviderModePoolKey, index: number, delta: -1 | 1) => void;
}

export function ProviderEditorForm({
  compact,
  lang,
  t,
  providers,
  presets,
  draft,
  setDraft,
  poolSearch,
  setPoolSearch,
  manualModelInput,
  setManualModelInput,
  filteredPoolModels,
  saving,
  testing,
  fetchingModels,
  deleting,
  confirmDelete,
  setConfirmDelete,
  togglingIds,
  statusNotice,
  onDismissStatusNotice,
  balanceByProviderId,
  balanceLoadingId,
  onToggleEnabled,
  onSave,
  onTestConnection,
  onFetchModels,
  onDelete,
  onRefreshBalance,
  onAddManualModel,
  onRemovePoolModel,
  onToggleModeModel,
  onMoveModeModel,
}: ProviderEditorFormProps) {
  const [showConnection, setShowConnection] = useState(false);
  if (!draft) {
    return (
      <div class="providers-detail-col">
        <div class="card providers-empty-detail">
          <div class="field-hint">{t("providersSelectHint")}</div>
        </div>
      </div>
    );
  }

  const proxyError = validateProviderProxy(draft.proxy, t, draft.base_url);
  const invalidConcurrency = parseProviderConcurrency(draft.max_concurrency) === undefined;
  const collapsible = compact && !draft.isNew && !proxyError && !invalidConcurrency && statusNotice?.type !== "error" && !!draft.id.trim() && !!draft.base_url.trim();
  const supportsBal = providerSupportsBalanceUi(draft);
  const bal = balanceByProviderId[draft.id];
  const consoleUrl = bal?.consoleUrl || resolveConsoleUrlUi(draft, presets);
  const isBalLoading = balanceLoadingId === draft.id;
  const hasKeyAvailable =
    Boolean(draft.apiKeyInput.trim()) || (draft.hasApiKey && !draft.clearApiKey);

  return (
    <div class="providers-detail-col">
      <div class="card" id="provider-config-card">
        <div class="card-header">
          <div>
            <h3 class="card-title">
              <span>{draft.name || draft.id}</span>
              <span class="badge mono">{draft.id}</span>
              <span class={`badge ${draft.hasApiKey ? "enabled" : "warn"}`}>
                {draft.hasApiKey
                  ? t("providerApiKeyConfiguredHint", {
                      hint: draft.apiKeyHint || "••••",
                    })
                  : t("providerApiKeyNotSet")}
              </span>
              {!draft.enabled && (
                <span class="badge provider-disabled-badge">
                  {t("providerDisabledBadge")}
                </span>
              )}
            </h3>
          </div>
          <div class="header-actions">
            <label
              class={`toggle provider-detail-toggle ${!draft.isNew && togglingIds[draft.id] ? "is-busy" : ""}`}
              title={t("providerToggleTitle")}
            >
              <input
                id="toggle-provider-detail-enabled"
                type="checkbox"
                checked={draft.enabled}
                disabled={!draft.isNew && Boolean(togglingIds[draft.id])}
                onChange={(e) => {
                  const nextEnabled = (e.currentTarget as HTMLInputElement).checked;
                  if (draft.isNew) {
                    setDraft((prev) => (prev ? { ...prev, enabled: nextEnabled } : prev));
                    return;
                  }
                  const targetProvider = providers.find((p) => p.id === draft.id);
                  if (targetProvider) {
                    onToggleEnabled(targetProvider, nextEnabled);
                  }
                }}
              />
              <span class="toggle-track"><span class="toggle-thumb" /></span>
              <span>
                {draft.enabled ? t("enabled") : t("providerDisabledBadge")}
              </span>
            </label>
            {!draft.isNew && (
              <button
                type="button"
                class="btn btn-sm btn-danger"
                id="btn-provider-delete-toggle"
                disabled={saving || deleting}
                onClick={() => setConfirmDelete((v) => !v)}
              >
                {t("providerDeleteBtn")}
              </button>
            )}
            <button
              type="button"
              class="btn btn-sm"
              id="btn-provider-test-conn"
              disabled={testing || fetchingModels || saving || Boolean(proxyError) || invalidConcurrency || !draft.base_url.trim()}
              onClick={() => onTestConnection()}
            >
              {testing ? t("providerTestingConnBtn") : t("providerTestConnBtn")}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              id="btn-provider-fetch-models"
              disabled={fetchingModels || testing || saving || Boolean(proxyError) || invalidConcurrency || !draft.base_url.trim()}
              onClick={onFetchModels}
            >
              {fetchingModels ? t("providerFetchingModelsBtn") : t("providerFetchModelsBtn")}
            </button>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              id="btn-provider-save"
              disabled={saving || fetchingModels || Boolean(proxyError) || invalidConcurrency || !draft.id.trim() || !draft.base_url.trim()}
              onClick={onSave}
            >
              {saving ? t("providerSavingBtn") : t("providerSaveBtn")}
            </button>
          </div>
        </div>

        {confirmDelete && !draft.isNew && (
          <div class="plugin-inline-panel is-danger" style={{ marginBottom: "12px" }}>
            <div style={{ fontWeight: 600 }}>
              {t("providerDeleteConfirmText", { name: draft.name })}
            </div>
            <div class="plugin-inline-panel-actions">
              <button
                type="button"
                class="btn btn-sm"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                {t("pluginCancelBtn")}
              </button>
              <button
                type="button"
                class="btn btn-sm btn-danger-solid"
                id="btn-provider-delete-confirm"
                disabled={deleting}
                onClick={onDelete}
              >
                {t("providerDeleteBtn")}
              </button>
            </div>
          </div>
        )}

        {statusNotice && (
          <div class={`notice ${statusNotice.type}`} style={{ marginBottom: "12px" }}>
            <span>{statusNotice.text}</span>
            <button
              type="button"
              class="btn btn-sm"
              onClick={onDismissStatusNotice}
            >
              {t("dismiss")}
            </button>
          </div>
        )}

        <div class="field provider-concurrency-field">
          <label class="field-label" htmlFor="input-provider-concurrency">{t("providerConcurrencyLabel")}</label>
          <input class="input" id="input-provider-concurrency" type="text" inputMode="numeric"
            value={draft.max_concurrency} aria-invalid={invalidConcurrency}
            aria-describedby="provider-concurrency-hint"
            onInput={(e) => {
              const value = e.currentTarget.value;
              setDraft((prev) => prev ? { ...prev, max_concurrency: value } : prev);
            }}
          />
          <div class="field-hint" id="provider-concurrency-hint">{t(invalidConcurrency ? "providerConcurrencyError" : "providerConcurrencyHint")}</div>
        </div>
        {collapsible && (
          <button type="button" class="btn btn-sm provider-connection-toggle"
            aria-expanded={showConnection} aria-controls="provider-connection-fields"
            onClick={() => setShowConnection(!showConnection)}>
            {t("providerConnectionSettings")} {showConnection ? "▴" : "▾"}
          </button>
        )}
        <div class="form-grid" id="provider-connection-fields"
          hidden={collapsible && !showConnection}>
          <div class="field">
            <label class="field-label" htmlFor="input-provider-id">
              {t("providerIdLabel")}
            </label>
            <input
              id="input-provider-id"
              type="text"
              class="input mono"
              value={draft.id}
              disabled={!draft.isNew}
              onInput={(e) => {
                const val = (e.currentTarget as HTMLInputElement).value;
                setDraft((p) => (p ? { ...p, id: val } : p));
              }}
            />
          </div>
          <div class="field">
            <label class="field-label" htmlFor="input-provider-name">
              {t("providerNameLabel")}
            </label>
            <input
              id="input-provider-name"
              type="text"
              class="input"
              value={draft.name}
              onInput={(e) => {
                const val = (e.currentTarget as HTMLInputElement).value;
                setDraft((p) => (p ? { ...p, name: val } : p));
              }}
            />
          </div>
          <div class="field">
            <label class="field-label" htmlFor="select-provider-protocol">
              {t("providerProtocolLabel")}
            </label>
            <select
              id="select-provider-protocol"
              class="select"
              value={draft.protocol}
              onChange={(e) => {
                const val = (e.currentTarget as HTMLSelectElement)
                  .value as ApiProviderProtocol;
                setDraft((p) => (p ? { ...p, protocol: val } : p));
              }}
            >
              <option value="openai-compatible">openai-compatible</option>
              <option value="anthropic">anthropic</option>
              <option value="gemini">gemini</option>
            </select>
          </div>
          <div class="field">
            <label class="field-label" htmlFor="input-provider-baseurl">
              {t("providerBaseUrlLabel")}
            </label>
            <input
              id="input-provider-baseurl"
              type="url"
              class="input mono"
              value={draft.base_url}
              placeholder={t("providerBaseUrlPlaceholder")}
              onInput={(e) => {
                const val = (e.currentTarget as HTMLInputElement).value;
                setDraft((p) => (p ? { ...p, base_url: val } : p));
              }}
            />
            {draft.protocol === "anthropic" && (
              <div class="field-hint">{t("providerAnthropicBaseUrlHint")}</div>
            )}
          </div>
          {draft.protocol === "anthropic" && (
            <div class="field full">
              <label class="field-label" htmlFor="select-provider-anthropic-auth">
                {t("providerAnthropicAuthLabel")}
              </label>
              <select
                id="select-provider-anthropic-auth"
                class="select"
                value={draft.anthropic_auth ?? "x-api-key"}
                onChange={(e) => {
                  const auth = e.currentTarget.value === "bearer" ? "bearer" : "x-api-key";
                  setDraft((p) => (p ? { ...p, anthropic_auth: auth } : p));
                }}
              >
                <option value="x-api-key">x-api-key</option>
                <option value="bearer">Authorization: Bearer</option>
              </select>
            </div>
          )}
          <AgentRuntimeFields
            key={draft.id}
            t={t}
            draft={draft}
            setDraft={setDraft}
            busy={testing || fetchingModels || saving || Boolean(proxyError) || invalidConcurrency || !draft.base_url.trim()}
            onTest={onTestConnection}
          />
          <div class="field full">
            <label class="field-label" htmlFor="input-provider-apikey">
              {t("providerApiKeyLabel")}
            </label>
            <div class="mr-inline-add-row">
              <input
                id="input-provider-apikey"
                type="password"
                autocomplete="off"
                class="input mono"
                value={draft.apiKeyInput}
                placeholder={
                  draft.hasApiKey
                    ? t("providerApiKeyReplacePlaceholder")
                    : t("providerApiKeyPlaceholder")
                }
                onInput={(e) => {
                  const val = (e.currentTarget as HTMLInputElement).value;
                  setDraft((p) =>
                    p ? { ...p, apiKeyInput: val, clearApiKey: false } : p,
                  );
                }}
              />
              {draft.hasApiKey && (
                <button
                  type="button"
                  class={`btn btn-sm ${draft.clearApiKey ? "btn-danger-solid" : "btn-danger"}`}
                  id="btn-provider-clear-key"
                  onClick={() =>
                    setDraft((p) =>
                      p
                        ? {
                            ...p,
                            clearApiKey: !p.clearApiKey,
                            apiKeyInput: "",
                          }
                        : p,
                    )
                  }
                >
                  {t("providerClearApiKeyBtn")}
                </button>
              )}
            </div>
            {draft.clearApiKey && (
              <div class="field-hint" style={{ color: "var(--danger)", marginTop: "4px" }}>
                {t("providerClearKeyPending")}
              </div>
            )}
          </div>
          <div class="field full">
            <label class="field-label" htmlFor="provider-proxy-mode">{t("providerProxyTitle")}</label>
            <select
              id="provider-proxy-mode"
              class="select"
              value={draft.proxy.mode}
              onChange={(e) => {
                const mode = e.currentTarget.value as typeof draft.proxy.mode;
                setDraft((prev) => prev ? { ...prev, proxy: { ...prev.proxy, mode } } : prev);
              }}
            >
              <option value="inherit">{t("proxyModeInherit")}</option>
              <option value="custom">{t("proxyModeCustom")}</option>
              <option value="direct">{t("proxyModeDirect")}</option>
            </select>
            <div class="field-hint">{t("providerProxyHint")}</div>
            {proxyError && <div class="field-error" role="alert">{proxyError}</div>}
            {draft.proxy.mode === "custom" && (
              <ProxyFieldsForm
                idPrefix="provider-proxy"
                values={draft.proxy}
                t={t}
                onChange={(key, value) =>
                  setDraft((prev) => prev ? { ...prev, proxy: { ...prev.proxy, [key]: value } } : prev)
                }
              />
            )}
          </div>
        </div>
        <div class="field full">
          <div class="provider-balance-strip" id="provider-balance-strip">
            <div class="provider-balance-main">
              <span class="field-label" style={{ marginBottom: 0 }}>
                {t("providerBalanceLabel")}:
              </span>
              {supportsBal ? (
                bal?.ok && bal.supported && bal.quotas && bal.quotas.length > 0 ? (
                  <div class="provider-quota-list">
                    {bal.quotas.map((q) => (
                      <div key={q.name} class="provider-quota-row">
                        <div class="provider-quota-row-head">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                            {bal.planCode && (
                              <span class="badge mono">{bal.planCode.toUpperCase()}</span>
                            )}
                            <strong>{q.name}</strong>
                          </span>
                          <span class="provider-balance-breakdown">
                            {q.unit === "credits" && q.used !== undefined && q.limit !== undefined
                              ? `${q.used.toLocaleString()} / ${q.limit.toLocaleString()} ${t("providerQuotaCreditsUnit")} · ${t("providerQuotaUsedPct", { pct: q.usedPercent })}`
                              : t("providerQuotaUsedPct", { pct: q.usedPercent })}
                            {q.resetsAt
                              ? ` · ${t("providerQuotaResetsAt", { time: formatFetchedAt(q.resetsAt, lang) || q.resetsAt })}`
                              : ""}
                          </span>
                        </div>
                        <div class="provider-quota-bar">
                          <div
                            class={`provider-quota-fill ${quotaSeverityClass(q.usedPercent)}`}
                            style={{ width: `${Math.min(100, Math.max(0, q.usedPercent))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : bal?.ok && bal.supported && bal.balances && bal.balances.length > 0 ? (
                  <>
                    {bal.balances.map((entry) => (
                      <span
                        key={entry.currency}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          flexWrap: "wrap",
                        }}
                      >
                        <span class="provider-balance-amount">
                          {formatCurrencyAmount(entry.currency, entry.totalBalance)}
                        </span>
                        {(entry.toppedUpBalance !== undefined ||
                          entry.grantedBalance !== undefined) && (
                          <span class="provider-balance-breakdown">
                            (
                            {[
                              entry.toppedUpBalance !== undefined
                                ? t("providerBalanceToppedUp", {
                                    amount: formatCurrencyAmount(
                                      entry.currency,
                                      entry.toppedUpBalance,
                                    ),
                                  })
                                : null,
                              entry.grantedBalance !== undefined
                                ? t("providerBalanceGranted", {
                                    amount: formatCurrencyAmount(
                                      entry.currency,
                                      entry.grantedBalance,
                                    ),
                                  })
                                : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                            )
                          </span>
                        )}
                      </span>
                    ))}
                    {bal.isAvailable === false && (
                      <span class="badge warn">{t("providerBalanceUnavailable")}</span>
                    )}
                  </>
                ) : bal && !bal.ok ? (
                  <span class="field-hint" style={{ color: "var(--danger)", margin: 0 }}>
                    {bal.error}
                  </span>
                ) : !hasKeyAvailable ? (
                  <span class="field-hint" style={{ margin: 0 }}>
                    {t("providerBalanceNeedKey")}
                  </span>
                ) : (
                  <span class="field-hint" style={{ margin: 0 }}>
                    {isBalLoading
                      ? t("providerBalanceRefreshingBtn")
                      : t("providerBalanceNotFetched")}
                  </span>
                )
              ) : (
                <span class="field-hint" style={{ margin: 0 }}>
                  {t("providerBalanceUnsupportedNote")}
                </span>
              )}
            </div>
            <div class="provider-balance-actions">
              {supportsBal && (
                <button
                  type="button"
                  class="btn btn-sm"
                  id="btn-provider-refresh-balance"
                  disabled={isBalLoading || !hasKeyAvailable || Boolean(proxyError) || !draft.base_url.trim()}
                  onClick={onRefreshBalance}
                >
                  {isBalLoading
                    ? t("providerBalanceRefreshingBtn")
                    : t("providerBalanceRefreshBtn")}
                </button>
              )}
              {consoleUrl && (
                <a
                  href={consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="provider-console-link"
                  id="link-provider-console"
                >
                  {supportsBal
                    ? t("providerBalanceConsoleLink")
                    : t("providerBalanceOpenConsoleLink")}
                </a>
              )}
            </div>
          </div>
        </div>
      </div>

      <div class="card" id="provider-models-card">
        <div class="card-header">
          <div>
            <h3 class="card-title">
              {t("providerModelPoolTitle")}
              <span class="badge">{draft.models.length}</span>
            </h3>
            <div class="card-subtitle">{t("providerModelPoolSubtitle")}</div>
          </div>
        </div>

        <div class="mr-inline-add-row" style={{ marginBottom: "10px" }}>
          <input
            id="input-provider-manual-model"
            type="text"
            class="input mono"
            value={manualModelInput}
            placeholder={t("providerModelAddPlaceholder")}
            onInput={(e) =>
              setManualModelInput((e.currentTarget as HTMLInputElement).value)
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onAddManualModel();
              }
            }}
          />
          <button
            type="button"
            class="btn btn-primary"
            id="btn-provider-add-model"
            disabled={!manualModelInput.trim()}
            onClick={onAddManualModel}
          >
            {t("providerModelAddBtn")}
          </button>
        </div>

        {draft.models.length > 6 && (
          <input
            type="search"
            class="input"
            style={{ marginBottom: "10px" }}
            value={poolSearch}
            placeholder={t("providerModelSearchPlaceholder")}
            onInput={(e) => setPoolSearch((e.currentTarget as HTMLInputElement).value)}
          />
        )}

        {draft.models.length === 0 ? (
          <div class="plugin-whitelist-empty">{t("providerModelPoolEmpty")}</div>
        ) : (
          <div class="provider-model-pool-list">
            {filteredPoolModels.map((modelId) => (
              <div key={modelId} class="provider-pool-row">
                <div class="provider-pool-model-info">
                  <span class="mono model-id" title={modelId}>{modelId}</span>
                  <button
                    type="button"
                    class="btn btn-icon btn-danger"
                    title={t("remove")}
                    onClick={() => onRemovePoolModel(modelId)}
                  >
                    ×
                  </button>
                </div>
                <div class="catalog-item-pills">
                  {WORK_MODES.map((wm) => {
                    const added = draft[wm.poolKey].includes(modelId);
                    return (
                      <button
                        key={wm.mode}
                        type="button"
                        aria-pressed={added}
                        class={`pool-quick-pill ${added ? "added" : ""}`}
                        onClick={() => onToggleModeModel(wm.poolKey, modelId)}
                      >
                        {added ? "✓ " : "+ "}
                        {t(`providerModeShort_${wm.mode}`)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        <div class="provider-workmodes-divider" />

        <div style={{ marginBottom: "10px" }}>
          <h4 class="plugin-section-title">{t("providerWorkModesTitle")}</h4>
          <div class="card-subtitle">{t("providerWorkModesSubtitle")}</div>
        </div>

        <div class="provider-workmodes-grid">
          {WORK_MODES.map((wm) => {
            const selected = draft[wm.poolKey];
            const availableToAdd = draft.models.filter((m) => !selected.includes(m));
            return (
              <div key={wm.mode} class="pool-box" id={`provider-pool-${wm.mode}`}>
                <div class="pool-header">
                  <div>
                    <div class="pool-title">
                      <span class="mono">{t(`providerMode_${wm.mode}`)}</span>
                      <span class="badge">{t("poolCount", { count: selected.length })}</span>
                    </div>
                    <div class="pool-desc">{t(`providerModeDesc_${wm.mode}`)}</div>
                  </div>
                </div>

                {selected.length > 0 ? (
                  <div class="pool-list">
                    {selected.map((modelId, index) => (
                      <div key={`${wm.mode}:${modelId}`} class="pool-item">
                        <div class="pool-item-left">
                          <span class="priority-rank mono">#{index + 1}</span>
                          <span class="model-id mono">{modelId}</span>
                        </div>
                        <div class="pool-item-actions">
                          <button
                            type="button"
                            class="btn btn-icon"
                            disabled={index === 0}
                            title={t("moveUp")}
                            onClick={() => onMoveModeModel(wm.poolKey, index, -1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            class="btn btn-icon"
                            disabled={index === selected.length - 1}
                            title={t("moveDown")}
                            onClick={() => onMoveModeModel(wm.poolKey, index, 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            class="btn btn-icon btn-danger"
                            title={t("remove")}
                            onClick={() => onToggleModeModel(wm.poolKey, modelId)}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div class="pool-empty">
                    {t("providerModeEmpty", {
                      short: t(`providerModeShort_${wm.mode}`),
                    })}
                  </div>
                )}

                {availableToAdd.length > 0 && (
                  <select
                    class="select provider-mode-add-select"
                    value=""
                    onChange={(e) => {
                      const picked = (e.currentTarget as HTMLSelectElement).value;
                      if (picked) onToggleModeModel(wm.poolKey, picked);
                    }}
                  >
                    <option value="">
                      {t("providerModePickerPlaceholder", {
                        mode: t(`providerMode_${wm.mode}`),
                      })}
                    </option>
                    {availableToAdd.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
