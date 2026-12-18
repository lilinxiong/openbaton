import { en } from "./i18n/en";
import { zhCN } from "./i18n/zh-CN";
import type { TranslateFn, UiLang } from "./types";

export type Locale = UiLang;

export const I18N: Record<UiLang, Record<string, string>> = {
  "zh-CN": zhCN,
  en,
};

export function createTranslator(lang: UiLang): TranslateFn {
  return (key: string, vars?: Record<string, string | number>): string => {
    const dict = I18N[lang] || I18N["zh-CN"];
    let text = dict[key] ?? I18N["zh-CN"][key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v ?? ""));
      }
    }
    return text;
  };
}

export function formatFetchedAt(raw: string | null | undefined, lang: UiLang): string {
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN", { hour12: false });
  }
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}
