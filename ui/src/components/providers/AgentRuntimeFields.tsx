/** @jsxImportSource preact */
import { useState, type Dispatch, type StateUpdater } from "preact/hooks";
import type { TranslateFn } from "../../types";
import type { ProviderDraft } from "./draftHelpers";

export function AgentRuntimeFields({ t, draft, setDraft, busy, onTest }: {
  t: TranslateFn;
  draft: ProviderDraft;
  setDraft: Dispatch<StateUpdater<ProviderDraft | null>>;
  busy: boolean;
  onTest: (model: string) => void;
}) {
  const [selected, setSelected] = useState("");
  const models = [...new Set([...draft.models, ...draft.triage_models, ...draft.review_models])];
  const model = models.includes(selected) ? selected : "";
  return (
    <div class="field full">
      <label class="field-label" htmlFor="select-provider-agent-runtime">
        {t("providerAgentRuntime")}
      </label>
      <select
        id="select-provider-agent-runtime"
        class="select"
        value={draft.agent_runtime ?? ""}
        onChange={(e) => {
          const value = e.currentTarget.value;
          const agent_runtime = value === "codex" || value === "claude" || value === "google"
            ? value : undefined;
          setDraft((p) => p ? { ...p, agent_runtime } : p);
        }}
      >
        <option value="">{t("providerDirectApi")}</option>
        <option value="codex">Codex</option>
        <option value="claude">Claude</option>
        <option value="google">Google</option>
      </select>
      <div class="field-hint">{t("providerAgentRuntimeHint")}</div>
      {draft.agent_runtime && (
        <>
          <div class="mr-inline-add-row">
            <select class="select" aria-label={t("agentTestModel")} value={model}
              onChange={(e) => setSelected(e.currentTarget.value)}>
              <option value="">{t("agentTestModel")}</option>
              {models.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
            <button type="button" class="btn btn-sm" id="btn-provider-test-agent"
              disabled={busy || !model} onClick={() => onTest(model)}>
              {t("agentTest")}
            </button>
          </div>
          <div class="field-hint">{t("agentTestHint")}</div>
        </>
      )}
    </div>
  );
}
