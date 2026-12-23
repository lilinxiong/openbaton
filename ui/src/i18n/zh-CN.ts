import { zhCNTraces } from "./zh-CN/traces";
import { zhCNCommon } from "./zh-CN/common";
import { zhCNInsights } from "./zh-CN/insights";
import { zhCNMr } from "./zh-CN/mr";
import { zhCNPlugins } from "./zh-CN/plugins";
import { zhCNProviders } from "./zh-CN/providers";

export const zhCN: Record<string, string> = {
  ...zhCNCommon,
  ...zhCNTraces,
  ...zhCNInsights,
  ...zhCNProviders,
  ...zhCNPlugins,
  ...zhCNMr,
};
