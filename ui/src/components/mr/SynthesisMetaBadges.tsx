/** @jsxImportSource preact */
import type { ReviewHunkItem, SynthesisVerdict, TranslateFn } from "../../types";
import {
  resolveSynthesisVerdict,
  riskLabel,
  shouldShowOriginalRisk,
} from "./diffUtils";

export function getSynthesisVerdictBadgeClass(verdict: SynthesisVerdict): string {
  switch (verdict) {
    case "adopted":
      return "mr-verdict-badge is-adopted";
    case "rejected":
      return "mr-verdict-badge is-rejected";
    case "needs_verification":
      return "mr-verdict-badge is-needs-verification";
  }
}

export function getSynthesisVerdictLabel(verdict: SynthesisVerdict, t: TranslateFn): string {
  switch (verdict) {
    case "adopted":
      return t("mrVerdictAdopted");
    case "rejected":
      return t("mrVerdictRejected");
    case "needs_verification":
      return t("mrVerdictNeedsVerification");
  }
}

export function getSynthesisCardVerdictClass(verdict: SynthesisVerdict | null): string {
  if (verdict === "rejected") return " is-verdict-rejected";
  if (verdict === "needs_verification") return " is-verdict-needs-verification";
  return "";
}

export function SynthesisVerdictBadge({
  verdict,
  t,
}: {
  verdict: SynthesisVerdict | null;
  t: TranslateFn;
}) {
  if (!verdict) return null;
  return (
    <span class={getSynthesisVerdictBadgeClass(verdict)}>
      {getSynthesisVerdictLabel(verdict, t)}
    </span>
  );
}

export function SynthesisSourcesChip({
  sourceEngines,
  t,
}: {
  sourceEngines?: readonly string[];
  t: TranslateFn;
}) {
  if (!sourceEngines || sourceEngines.length === 0) return null;
  return (
    <span class="mr-synth-sources-chip mono" title={t("mrSynthSourcesTitle")}>
      {t("mrSynthSourcesLabel", { engines: sourceEngines.join(", ") })}
    </span>
  );
}

export function SynthesisOriginalRiskPill({
  item,
  t,
}: {
  item: ReviewHunkItem;
  t: TranslateFn;
}) {
  if (!shouldShowOriginalRisk(item) || !item.originalRisk) return null;
  return (
    <span class="mr-original-risk-pill">
      {t("mrOriginalRiskLabel", { risk: riskLabel(item.originalRisk, t) })}
    </span>
  );
}

export function resolveSynthCardRiskBadge(item: ReviewHunkItem, t: TranslateFn) {
  const verdict = resolveSynthesisVerdict(item);
  return {
    verdict,
    riskText: riskLabel(item.risk, t),
  };
}
