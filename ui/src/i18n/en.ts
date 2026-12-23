import { enTraces } from "./en/traces";
import { enCommon } from "./en/common";
import { enInsights } from "./en/insights";
import { enMr } from "./en/mr";
import { enPlugins } from "./en/plugins";
import { enProviders } from "./en/providers";

export const en: Record<string, string> = {
  ...enCommon,
  ...enTraces,
  ...enInsights,
  ...enProviders,
  ...enPlugins,
  ...enMr,
};
