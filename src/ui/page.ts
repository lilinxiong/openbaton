import { UI_APP_SCRIPT_HEAD, UI_APP_SCRIPT_TAIL } from "./app-client.js";
import { UI_I18N_SCRIPT } from "./i18n.js";
import { UI_INSIGHTS_SCRIPT } from "./insights-client.js";
import { UI_STYLES } from "./styles.js";

export interface RenderUiPageOptions {
  token: string;
  version: string;
  initialLang?: "zh-CN" | "en";
  initialTheme?: "system" | "light" | "dark";
  initialInsightsRefreshSec?: number;
  initialInsightsPageSize?: number;
  initialActiveTab?: string;
}

function escapeHtml(value: string): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function renderUiPage(options: RenderUiPageOptions): string {
  const safeTitleVersion = escapeHtml(options.version || "");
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
  });

  return `<!doctype html>
<html lang="${options.initialLang === "en" ? "en" : "zh-CN"}" data-theme="${initialTheme}" translate="no" class="notranslate">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="google" content="notranslate" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <title>OpenBaton v${safeTitleVersion}</title>
  <style>
${UI_STYLES}
  </style>
</head>
<body>
  <div id="app"></div>
  <script>
    (function () {
      const BOOTSTRAP = ${bootstrapJson};
      const TOKEN = BOOTSTRAP.token;
      const LANG_STORAGE_KEY = "openbaton_ui_lang";
${UI_I18N_SCRIPT}
${UI_APP_SCRIPT_HEAD}
${UI_INSIGHTS_SCRIPT}
${UI_APP_SCRIPT_TAIL}
    })();
  </script>
</body>
</html>
`;
}
