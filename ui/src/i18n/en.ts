import { enCommon } from "./en/common";
import { enInsights } from "./en/insights";
import { enMr } from "./en/mr";
import { enPlugins } from "./en/plugins";
import { enProviders } from "./en/providers";

export const en: Record<string, string> = {
  ...enCommon,
  ...enInsights,
  ...enProviders,
  ...enPlugins,
  ...enMr,
};
