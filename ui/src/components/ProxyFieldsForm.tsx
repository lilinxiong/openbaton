/** @jsxImportSource preact */
import type { ProxyFields, TranslateFn } from "../types";

export type ProxyFieldKey = "http_proxy" | "https_proxy" | "all_proxy" | "no_proxy";

const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks4:", "socks5:", "socks5h:"];

const PROXY_FORM_FIELDS: ReadonlyArray<{
  key: ProxyFieldKey;
  suffix: string;
  label: string;
  placeholder: string;
  validate?: boolean;
  syncFromHttp?: boolean;
}> = [
  { key: "http_proxy", suffix: "http", label: "HTTP Proxy", placeholder: "http://127.0.0.1:7890", validate: true },
  {
    key: "https_proxy",
    suffix: "https",
    label: "HTTPS Proxy",
    placeholder: "http://127.0.0.1:7890",
    validate: true,
    syncFromHttp: true,
  },
  { key: "all_proxy", suffix: "all", label: "ALL Proxy", placeholder: "socks5h://127.0.0.1:7891", validate: true },
  { key: "no_proxy", suffix: "no", label: "NO_PROXY", placeholder: "localhost,127.0.0.1,.local" },
];

export const trimStr = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function hasGlobalProxyUrl(proxy: Pick<ProxyFields, "http_proxy" | "https_proxy" | "all_proxy"> | null | undefined): boolean {
  return Boolean(proxy && (trimStr(proxy.http_proxy) || trimStr(proxy.https_proxy) || trimStr(proxy.all_proxy)));
}

export function validateProxyUrl(value: string, label: string, t: TranslateFn): string | null {
  const trimmed = trimStr(value);
  if (!trimmed) return null;
  if (/[\r\n\s]/.test(trimmed)) return t("proxyErrWhitespace", { label });
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) return t("proxyErrInvalidUrl", { label });
  if (!ALLOWED_PROXY_SCHEMES.includes(`${schemeMatch[1].toLowerCase()}:`)) return t("proxyErrScheme", { label });
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return t("proxyErrInvalidUrl", { label });
  }
  if (!parsed.hostname) return t("proxyErrNoHost", { label });
  if (parsed.hash) return t("proxyErrHash", { label });
  return null;
}

/** Shared 4-field proxy form used by Global Proxy and Per-CLI Custom Proxy. */
export function ProxyFieldsForm({
  idPrefix,
  values,
  t,
  onChange,
  showSchemeHint,
}: {
  idPrefix: string;
  values: Required<ProxyFields>;
  t: TranslateFn;
  onChange: (key: ProxyFieldKey, value: string) => void;
  showSchemeHint?: boolean;
}) {
  return (
    <div class="form-grid">
      {PROXY_FORM_FIELDS.map((field) => {
        const inputId = `${idPrefix}-${field.suffix}`;
        const err = field.validate ? validateProxyUrl(values[field.key], field.label, t) : null;
        return (
          <div class="field" key={field.key}>
            <div class="field-label-row">
              <label class="field-label" for={inputId}>{field.label}</label>
              {field.syncFromHttp && (
                <button
                  type="button"
                  id={`${idPrefix}-sync-https`}
                  class="btn btn-sm"
                  onClick={() => onChange("https_proxy", values.http_proxy)}
                >
                  {t("syncHttpHttps")}
                </button>
              )}
            </div>
            <input
              id={inputId}
              class={`input mono ${err ? "invalid" : ""}`}
              type="text"
              placeholder={field.placeholder}
              value={values[field.key]}
              onInput={(e) => onChange(field.key, (e.currentTarget as HTMLInputElement).value)}
            />
            {err && <div class="field-error">{err}</div>}
          </div>
        );
      })}
      {showSchemeHint && (
        <div class="field full">
          <div class="field-hint">{t("supportedSchemes")}</div>
        </div>
      )}
    </div>
  );
}
