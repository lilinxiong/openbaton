/** @jsxImportSource preact */
import { isMaxSubagentsInvalid } from "../../lib/cliProfileDraft";
import type { SubagentProbeState, TranslateFn, UiAdapterSummary, UiCliProfile } from "../../types";
import { trimStr } from "../ProxyFieldsForm";

interface CliCapacityCardProps {
  adapter: UiAdapterSummary;
  profile: UiCliProfile;
  probe: SubagentProbeState;
  t: TranslateFn;
  onUpdateProfile: (updater: (prev: UiCliProfile) => UiCliProfile) => void;
  onStartProbe: () => void;
  onCancelProbe: () => void;
}

export function CliCapacityCard({
  adapter,
  profile,
  probe,
  t,
  onUpdateProfile,
  onStartProbe,
  onCancelProbe,
}: CliCapacityCardProps) {
  const maxInvalid = isMaxSubagentsInvalid(profile.max_concurrent_subagents);
  const probeNoticeClass =
    probe.status === "completed" ? "success" : probe.status === "failed" ? "error" : probe.status === "cancelled" ? "warning" : "info";

  return (
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">
            <span>{t("capacityTitle")}</span>
            <span class="badge mono">max_concurrent_subagents</span>
          </h3>
          <div class="card-subtitle">{t("capacitySubtitle")}</div>
        </div>
      </div>
      <div class="capacity-row">
        <input
          id="cli-max-subagents"
          type="number" min={1} max={20} step={1} placeholder="3"
          class={`input capacity-input mono ${maxInvalid ? "invalid" : ""}`}
          value={profile.max_concurrent_subagents === "" ? "" : String(profile.max_concurrent_subagents)}
          onInput={(e) => {
            const val = trimStr((e.currentTarget as HTMLInputElement).value);
            const parsed = Number(val);
            onUpdateProfile((prev) => ({
              ...prev,
              max_concurrent_subagents: val === "" ? "" : Number.isFinite(parsed) ? parsed : (val as unknown as number),
            }));
          }}
        />
        {adapter.supports_subagent_test ? (
          probe.status === "running" ? (
            <button type="button" id="btn-cancel-probe" class="btn btn-danger" onClick={onCancelProbe}>
              {t("cancelProbe")}
            </button>
          ) : (
            <button type="button" id="btn-start-probe" class="btn" onClick={onStartProbe}>
              {t("startProbe")}
            </button>
          )
        ) : (
          <span class="field-hint">{t("probeUnsupported")}</span>
        )}
      </div>
      {maxInvalid && <div id="cli-max-subagents-error" class="field-error" style={{ marginTop: "6px" }}>{t("maxSubagentsError")}</div>}
      {probe.status !== "idle" && probe.message && (
        <div class={`notice ${probeNoticeClass}`} style={{ marginTop: "10px" }}>{probe.message}</div>
      )}
    </div>
  );
}
