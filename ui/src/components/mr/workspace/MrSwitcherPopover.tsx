/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import type { MrSnapshot, TranslateFn } from "../../../types";
import { useMrStore } from "./mrSignals";

export interface MrSwitcherPopoverProps {
  t: TranslateFn;
  snapshot: MrSnapshot;
  onExecuteLoadMr: (rawUrl: string, refresh: boolean) => Promise<void>;
  onLocalPullRebase: () => Promise<void>;
}

export function MrSwitcherPopover({
  t,
  snapshot,
  onExecuteLoadMr,
  onLocalPullRebase,
}: MrSwitcherPopoverProps) {
  const store = useMrStore();
  const configData = store.configData.value;
  const repoFound = store.repoFound.value;
  const localSyncBusy = store.localSyncBusy.value;
  const urlInput = store.urlInput.value;
  const loadingMr = store.loadingMr.value;
  const refreshingMr = store.refreshingMr.value;

  const ls = snapshot.localRepoStatus;
  const effectiveState = ls?.state ?? (repoFound ? "aligned" : "not_found");

  return (
    <div
      class="mr-popover mr-popover-mr"
      role="dialog"
      aria-label={t("mrTopbarSwitchTitle")}
    >
      <div class="mr-popover-header">
        <span class="mr-popover-title">{t("mrTopbarSwitchTitle")}</span>
        {snapshot.webUrl && (
          <a
            class="btn btn-sm"
            href={snapshot.webUrl}
            target="_blank"
            rel="noreferrer"
          >
            {t("mrOpenExternal")}
          </a>
        )}
      </div>

      <div class="mr-popover-meta-card">
        <div class="mr-popover-meta-title">{snapshot.title}</div>
        <div class="mr-popover-meta-badges">
          <span class="badge custom">
            {snapshot.platform === "github" ? "GitHub PR" : "GitLab MR"} #{snapshot.iid}
          </span>
          <span class="badge mono">
            {snapshot.base.sha.slice(0, 7)}..{snapshot.head.sha.slice(0, 7)}
          </span>
          <span class="badge">
            {snapshot.source === "local-git"
              ? t("mrSourceLocal")
              : snapshot.source === "hybrid"
                ? t("mrSourceHybrid")
                : t("mrSourceRemote")}
          </span>
          <span class={`badge ${repoFound ? "enabled" : ""}`}>
            {repoFound ? t("mrRepoFound") : t("mrRepoNotFound")}
          </span>
        </div>

        <div class="mr-popover-local-status">
          {effectiveState === "aligned" ? (
            <span class="mr-local-status-text is-aligned">
              ✓{" "}
              {t("mrLocalStatusAligned", {
                branch:
                  ls?.currentBranch ||
                  ls?.sourceBranch ||
                  snapshot.head.ref ||
                  "HEAD",
              })}
            </span>
          ) : effectiveState === "behind_or_diverged" ? (
            <>
              <span class="mr-local-status-text is-warn">
                ⚠ {t("mrLocalStatusBehind")}
              </span>
              <button
                type="button"
                class="btn btn-sm"
                disabled={localSyncBusy || Boolean(ls?.dirty)}
                title={ls?.dirty ? t("mrLocalSyncDirtyTooltip") : undefined}
                onClick={() => void onLocalPullRebase()}
              >
                {localSyncBusy ? t("mrLocalSyncingBtn") : t("mrLocalPullRebaseShortBtn")}
              </button>
            </>
          ) : effectiveState === "other_branch" ? (
            <span class="mr-local-status-text is-info">
              🔀{" "}
              {t("mrLocalStatusOtherBranch", {
                branch: ls?.currentBranch || "HEAD",
              })}
            </span>
          ) : (
            <>
              <span class="mr-local-status-text is-muted">
                ☁ {t("mrLocalStatusNotFound")}
              </span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  batch(() => {
                    store.activePopover.value = null;
                    store.subView.value = "settings";
                  });
                }}
              >
                {t("mrGoToSettingsBtn")}
              </button>
            </>
          )}
        </div>
      </div>

      <form
        class="mr-popover-url-form"
        onSubmit={(e) => {
          e.preventDefault();
          store.activePopover.value = null;
          void onExecuteLoadMr(urlInput, false);
        }}
      >
        <input
          type="url"
          class="input mono"
          value={urlInput}
          placeholder={t("mrUrlPlaceholder")}
          onInput={(e) => {
            store.urlInput.value = (e.currentTarget as HTMLInputElement).value;
          }}
        />
        <div class="mr-popover-url-actions">
          <select
            class="select"
            value=""
            aria-label={t("mrHistoryPlaceholder")}
            onChange={(e) => {
              const chosen = (e.currentTarget as HTMLSelectElement).value;
              if (chosen) {
                batch(() => {
                  store.urlInput.value = chosen;
                  store.activePopover.value = null;
                });
                void onExecuteLoadMr(chosen, false);
              }
            }}
          >
            <option value="">
              {configData?.history?.length
                ? t("mrHistoryPlaceholder")
                : t("mrHistoryEmpty")}
            </option>
            {(configData?.history ?? []).map((item) => (
              <option key={item.canonicalUrl} value={item.canonicalUrl}>
                [{item.platform === "github" ? "PR" : "MR"} !{item.iid}] {item.projectPath} —{" "}
                {item.title}
              </option>
            ))}
          </select>
          <button
            type="submit"
            class="btn btn-sm btn-primary"
            disabled={!urlInput.trim() || loadingMr || refreshingMr}
          >
            {loadingMr ? t("mrLoadingBtn") : t("mrLoadBtn")}
          </button>
        </div>
      </form>
    </div>
  );
}
