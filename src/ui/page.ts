import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../lib/paths.js";

export interface RenderUiPageOptions {
  token: string;
  version: string;
  initialLang?: "zh-CN" | "en";
  initialTheme?: "system" | "light" | "dark";
  initialInsightsRefreshSec?: number;
  initialInsightsPageSize?: number;
  initialActiveTab?: string;
  initialWebInspector?: boolean;
  initialMrUrl?: string;
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function uiDistDir(): string {
  return path.join(packageRoot(), "dist", "ui");
}

export function renderUiPage(options: RenderUiPageOptions): string {
  const indexPath = path.join(uiDistDir(), "index.html");
  if (!fs.existsSync(indexPath)) {
    throw new Error(`UI bundle not found at ${indexPath}. Run "npm run build:ui" first.`);
  }

  const initialLang = options.initialLang === "en" ? "en" : "zh-CN";
  const initialTheme =
    options.initialTheme === "light" || options.initialTheme === "dark"
      ? options.initialTheme
      : "system";
  const bootstrapJson = safeJsonForScript({
    token: String(options.token || ""),
    version: String(options.version || ""),
    lang: options.initialLang || "",
    theme: initialTheme,
    insightsRefreshSec:
      typeof options.initialInsightsRefreshSec === "number" ? options.initialInsightsRefreshSec : 0,
    insightsPageSize:
      typeof options.initialInsightsPageSize === "number" ? options.initialInsightsPageSize : 10,
    activeTab: typeof options.initialActiveTab === "string" ? options.initialActiveTab : "",
    webInspector: Boolean(options.initialWebInspector),
    initialMrUrl: typeof options.initialMrUrl === "string" ? options.initialMrUrl.trim() : "",
  });

  const template = fs.readFileSync(indexPath, "utf8");
  const bootstrapTag = `    <script>window.__BATON_BOOTSTRAP__ = ${bootstrapJson};</script>\n  </head>`;

  return template
    .replace(/<html\b[^>]*>/, `<html lang="${initialLang}" data-theme="${initialTheme}" translate="no" class="notranslate">`)
    .replace(/<title>[^<]*<\/title>/, "<title>OpenBaton</title>")
    .replace("</head>", () => bootstrapTag);
}
