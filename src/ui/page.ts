export interface RenderUiPageOptions {
  token: string;
  version: string;
  initialLang?: "zh-CN" | "en";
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
  const bootstrapJson = safeJsonForScript({
    token: String(options.token || ""),
    version: String(options.version || ""),
    lang: options.initialLang || "",
  });

  return `<!doctype html>
<html lang="zh-CN" translate="no" class="notranslate">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="google" content="notranslate" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <title>OpenBaton v${safeTitleVersion}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg-app: #f3f5f8;
      --bg-sidebar: #eaedf2;
      --bg-surface: #ffffff;
      --bg-subtle: #f7f8fa;
      --bg-hover: rgba(15, 23, 42, 0.05);
      --bg-active: rgba(11, 99, 206, 0.11);
      --bg-input: #ffffff;
      --border: #dcdfe6;
      --border-strong: #c4cad4;
      --text-primary: #141821;
      --text-secondary: #535c6e;
      --text-muted: #7a8396;
      --accent: #0b63ce;
      --accent-hover: #0952ab;
      --accent-text: #ffffff;
      --success: #16794c;
      --success-bg: rgba(22, 121, 76, 0.12);
      --warning: #a15c00;
      --warning-bg: rgba(180, 105, 14, 0.13);
      --danger: #c62828;
      --danger-bg: rgba(198, 40, 40, 0.11);
      --info-bg: rgba(11, 99, 206, 0.08);
      --info-border: rgba(11, 99, 206, 0.25);
      --chart-purple: #6e56cf;
      --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
      --shadow-md: 0 8px 24px rgba(15, 23, 42, 0.08);
      --radius-sm: 6px;
      --radius-md: 10px;
      --radius-lg: 14px;
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --font-mono: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg-app: #121418;
        --bg-sidebar: #171a20;
        --bg-surface: #1d2129;
        --bg-subtle: #232832;
        --bg-hover: rgba(255, 255, 255, 0.06);
        --bg-active: rgba(76, 154, 255, 0.16);
        --bg-input: #15181e;
        --border: #2c323d;
        --border-strong: #3c4452;
        --text-primary: #edf1f7;
        --text-secondary: #a8b1c2;
        --text-muted: #7c8699;
        --accent: #4c9aff;
        --accent-hover: #6aadff;
        --accent-text: #0b1220;
        --success: #3fb97a;
        --success-bg: rgba(63, 185, 122, 0.16);
        --warning: #f0a838;
        --warning-bg: rgba(240, 168, 56, 0.16);
        --danger: #f46a6a;
        --danger-bg: rgba(244, 106, 106, 0.16);
        --info-bg: rgba(76, 154, 255, 0.12);
        --info-border: rgba(76, 154, 255, 0.3);
        --chart-purple: #8b74ff;
        --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.25);
        --shadow-md: 0 10px 28px rgba(0, 0, 0, 0.35);
      }
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg-app);
      color: var(--text-primary);
      font-family: var(--font-sans);
      font-size: 13.5px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    button, input, select {
      font: inherit;
      color: inherit;
    }

    .mono { font-family: var(--font-mono); }

    /* Shell layout */
    .app-shell {
      display: grid;
      grid-template-columns: 244px 1fr;
      height: 100vh;
      overflow: hidden;
    }

    .sidebar {
      background: var(--bg-sidebar);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-height: 0;
      user-select: none;
    }

    .sidebar-brand {
      padding: 16px 16px 12px;
      border-bottom: 1px solid var(--border);
    }

    .brand-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .brand-title {
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.01em;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .brand-logo {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      object-fit: cover;
      flex-shrink: 0;
      display: block;
    }
    .brand-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 6px;
      background: var(--accent);
      color: var(--accent-text);
      font-size: 12px;
      font-weight: 700;
    }

    .version-pill {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--bg-surface);
      border: 1px solid var(--border);
      color: var(--text-secondary);
    }

    .brand-meta {
      margin-top: 6px;
      font-size: 11.5px;
      color: var(--text-muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }

    .sse-status {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      color: var(--text-secondary);
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--text-muted);
    }
    .dot.on { background: var(--success); }
    .dot.warn { background: var(--warning); }
    .dot.err { background: var(--danger); }

    .sidebar-scroll {
      flex: 1;
      overflow-y: auto;
      padding: 12px 10px;
    }

    .nav-section-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--text-muted);
      padding: 6px 8px 4px;
      letter-spacing: 0.02em;
    }

    .nav-item {
      width: 100%;
      border: 1px solid transparent;
      background: transparent;
      border-radius: var(--radius-sm);
      padding: 8px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: pointer;
      text-align: left;
      transition: background 0.12s ease, border-color 0.12s ease;
      margin-bottom: 2px;
    }

    .nav-item:hover {
      background: var(--bg-hover);
    }

    .nav-item.active {
      background: var(--bg-active);
      border-color: var(--info-border);
      color: var(--accent);
      font-weight: 600;
    }

    .nav-item-main {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }

    .nav-item-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .nav-badges {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .badge {
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg-surface);
      color: var(--text-secondary);
      white-space: nowrap;
    }
    .badge.custom {
      color: var(--accent);
      background: var(--info-bg);
      border-color: var(--info-border);
    }
    .badge.direct {
      color: var(--warning);
      background: var(--warning-bg);
      border-color: transparent;
    }
    .badge.enabled {
      color: var(--success);
      background: var(--success-bg);
      border-color: transparent;
    }
    .badge.warn {
      color: var(--warning);
      background: var(--warning-bg);
      border-color: transparent;
    }

    .sidebar-footer-info {
      padding: 10px 14px;
      border-top: 1px solid var(--border);
      font-size: 11px;
      color: var(--text-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Main Workspace */
    .workspace {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      height: 100vh;
    }

    .workspace-scroll {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 20px 24px 28px;
    }

    .content-container {
      max-width: 820px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .card {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 16px 18px;
      box-shadow: var(--shadow-sm);
    }

    .card-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }

    .card-title {
      font-size: 15px;
      font-weight: 650;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .card-subtitle {
      font-size: 12.5px;
      color: var(--text-secondary);
      margin-top: 2px;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    /* Buttons & Inputs */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--bg-surface);
      color: var(--text-primary);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
    }
    .btn:hover:not(:disabled) {
      background: var(--bg-hover);
    }
    .btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-text);
      font-weight: 600;
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }
    .btn-danger {
      color: var(--danger);
      border-color: var(--danger);
      background: transparent;
    }
    .btn-danger:hover:not(:disabled) {
      background: var(--danger-bg);
    }
    .btn-sm {
      padding: 4px 9px;
      font-size: 12px;
    }
    .btn-icon {
      padding: 3px 7px;
      font-size: 12px;
      min-width: 26px;
    }

    .input, .select {
      width: 100%;
      padding: 7px 10px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--bg-input);
      color: var(--text-primary);
      font-size: 13px;
      outline: none;
      transition: border-color 0.12s ease, box-shadow 0.12s ease;
    }
    .input:focus, .select:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--info-bg);
    }
    .input.invalid {
      border-color: var(--danger);
    }

    /* Toggle switch */
    .toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      user-select: none;
      font-weight: 500;
    }
    .toggle input {
      position: absolute;
      opacity: 0;
      width: 0;
      height: 0;
    }
    .toggle-track {
      width: 36px;
      height: 20px;
      border-radius: 999px;
      background: var(--border-strong);
      position: relative;
      transition: background 0.15s ease;
      flex-shrink: 0;
    }
    .toggle-thumb {
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #ffffff;
      position: absolute;
      top: 2px;
      left: 2px;
      transition: transform 0.15s ease;
      box-shadow: 0 1px 2px rgba(0,0,0,0.2);
    }
    .toggle input:checked + .toggle-track {
      background: var(--accent);
    }
    .toggle input:checked + .toggle-track .toggle-thumb {
      transform: translateX(16px);
    }

    /* Banners */
    .notice {
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      font-size: 12.5px;
      border: 1px solid var(--border);
      background: var(--bg-subtle);
      color: var(--text-secondary);
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }
    .notice.info {
      background: var(--info-bg);
      border-color: var(--info-border);
      color: var(--text-primary);
    }
    .notice.success {
      background: var(--success-bg);
      border-color: transparent;
      color: var(--success);
    }
    .notice.warning {
      background: var(--warning-bg);
      border-color: transparent;
      color: var(--warning);
    }
    .notice.error {
      background: var(--danger-bg);
      border-color: transparent;
      color: var(--danger);
    }

    /* Form grids */
    .form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .field.full {
      grid-column: 1 / -1;
    }
    .field-label-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .field-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-secondary);
    }
    .field-hint {
      font-size: 11.5px;
      color: var(--text-muted);
    }
    .field-error {
      font-size: 11.5px;
      color: var(--danger);
    }

    /* Capacity row */
    .capacity-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .capacity-input {
      width: 92px;
      text-align: center;
    }

    /* Model pools */
    .pools-stack {
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    /* Model Workbench: Available Catalog Pool -> Work Mode Pools */
    .model-workbench {
      display: grid;
      grid-template-columns: minmax(250px, 0.95fr) minmax(320px, 1.35fr);
      gap: 14px;
      align-items: start;
    }
    .catalog-pane {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      position: sticky;
      top: 16px;
      max-height: calc(100vh - 112px);
      min-height: 0;
    }
    .catalog-pane-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-shrink: 0;
    }
    .catalog-pane-title {
      font-weight: 650;
      font-size: 13.5px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .catalog-search {
      width: 100%;
      flex-shrink: 0;
    }
    .catalog-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 2px 6px 2px 2px;
    }
    .catalog-item {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-surface);
      padding: 8px 10px;
      cursor: grab;
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex-shrink: 0;
      min-width: 0;
      transition: border-color 0.12s ease, background 0.12s ease, opacity 0.12s ease;
    }
    @media (max-width: 780px) {
      .model-workbench {
        grid-template-columns: 1fr;
      }
      .catalog-pane {
        position: static;
        top: auto;
        max-height: min(420px, 55vh);
      }
    }
    .catalog-item:hover {
      border-color: var(--accent);
    }
    .catalog-item:active { cursor: grabbing; }
    .catalog-item.dragging { opacity: 0.45; }
    .catalog-item-top {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .catalog-item-pills {
      display: flex;
      align-items: center;
      align-content: flex-start;
      gap: 5px;
      flex-wrap: wrap;
      padding-left: 18px;
      min-width: 0;
      max-width: 100%;
    }
    .pool-quick-pill {
      border: 1px solid var(--border-strong);
      background: var(--bg-subtle);
      color: var(--text-secondary);
      border-radius: 999px;
      padding: 1px 7px;
      font-size: 11px;
      line-height: 1.4;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: all 0.12s ease;
    }
    .pool-quick-pill:hover {
      border-color: var(--accent);
      color: var(--accent);
    }
    .pool-quick-pill.added {
      border-color: var(--accent);
      background: var(--bg-active);
      color: var(--accent);
      font-weight: 600;
    }
    .catalog-empty {
      padding: 18px 12px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius-sm);
      color: var(--text-muted);
      font-size: 12px;
      text-align: center;
    }

    .pool-box {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      padding: 12px;
      min-width: 0;
      transition: border-color 0.12s ease, background 0.12s ease, box-shadow 0.12s ease;
    }
    .pool-box.pool-drop-active {
      border-color: var(--accent);
      background: var(--info-bg);
      box-shadow: inset 0 0 0 1px var(--accent);
    }
    .pool-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
      flex-wrap: wrap;
    }
    .pool-title {
      font-weight: 650;
      font-size: 13.5px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .pool-desc {
      font-size: 12px;
      color: var(--text-secondary);
    }
    .pool-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .pool-empty {
      padding: 14px 12px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius-sm);
      color: var(--text-muted);
      font-size: 12px;
      text-align: center;
    }
    .pool-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-surface);
      cursor: grab;
      transition: border-color 0.12s ease, background 0.12s ease, opacity 0.12s ease;
    }
    .pool-item:active { cursor: grabbing; }
    .pool-item.dragging { opacity: 0.45; }
    .pool-item.drag-over {
      border-color: var(--accent);
      box-shadow: 0 -2px 0 0 var(--accent);
    }
    .pool-item-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }
    .drag-handle {
      color: var(--text-muted);
      font-size: 13px;
      letter-spacing: -1px;
      cursor: grab;
      user-select: none;
    }
    .priority-rank {
      font-size: 11px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--bg-subtle);
      color: var(--text-secondary);
      border: 1px solid var(--border);
      flex-shrink: 0;
    }
    .model-name-wrap {
      min-width: 0;
      display: flex;
      align-items: baseline;
      gap: 6px;
      flex-wrap: wrap;
    }
    .model-id {
      font-family: var(--font-mono);
      font-size: 12.5px;
      font-weight: 600;
      word-break: break-all;
    }
    .model-display {
      font-size: 12px;
      color: var(--text-secondary);
    }
    .pool-item-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    /* Segmented mode control */
    .segmented {
      display: inline-flex;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      overflow: hidden;
      background: var(--bg-subtle);
    }
    .segmented button {
      border: none;
      background: transparent;
      padding: 6px 12px;
      font-size: 12.5px;
      cursor: pointer;
      color: var(--text-secondary);
      border-right: 1px solid var(--border);
    }
    .segmented button:last-child { border-right: none; }
    .segmented button.active {
      background: var(--accent);
      color: var(--accent-text);
      font-weight: 600;
    }

    /* Sticky Footer */
    .sticky-footer {
      border-top: 1px solid var(--border);
      background: var(--bg-surface);
      padding: 11px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
      box-shadow: 0 -2px 10px rgba(0, 0, 0, 0.04);
    }
    .footer-status {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      font-size: 12.5px;
    }
    .footer-path {
      color: var(--text-muted);
      font-size: 11.5px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 340px;
    }
    .footer-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    /* Welcome / Loading */
    .center-screen {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .welcome-card {
      width: 100%;
      max-width: 520px;
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 28px;
      box-shadow: var(--shadow-md);
    }
    .welcome-title {
      font-size: 20px;
      font-weight: 700;
      margin: 12px 0 6px;
    }
    .welcome-desc {
      color: var(--text-secondary);
      margin: 0 0 16px;
    }
    .welcome-list {
      margin: 0 0 20px;
      padding-left: 18px;
      color: var(--text-secondary);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    /* Insights Dashboard */
    .tabular-nums {
      font-variant-numeric: tabular-nums;
    }
    .insights-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .insights-kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
    }
    .kpi-card {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 14px 16px;
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .kpi-card.dimmed {
      opacity: 0.62;
      background: var(--bg-subtle);
    }
    .kpi-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .kpi-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-secondary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .kpi-value {
      font-size: 23px;
      font-weight: 700;
      line-height: 1.2;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
      color: var(--text-primary);
    }
    .kpi-sub {
      font-size: 11.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }
    .badge.observed {
      color: var(--success);
      background: var(--success-bg);
      border-color: transparent;
    }
    .badge.estimated {
      color: var(--accent);
      background: var(--info-bg);
      border-color: var(--info-border);
    }
    .badge.route-only {
      color: var(--text-secondary);
      background: var(--bg-subtle);
      border-color: var(--border);
    }
    .insights-tuning-banner {
      align-items: center;
      flex-wrap: wrap;
    }
    .insights-dist-bar {
      height: 12px;
      border-radius: 999px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      overflow: hidden;
      display: flex;
      gap: 2px;
      padding: 1px;
    }
    .insights-dist-seg {
      height: 100%;
      border-radius: 999px;
      min-width: 4px;
      transition: width 0.2s ease;
    }
    .insights-legend-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      margin-top: 12px;
    }
    .insights-legend-card {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .insights-legend-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
    }
    .insights-legend-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .insights-legend-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
    }
    .insights-legend-meta {
      font-size: 11.5px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }
    .insights-chart-legend {
      display: flex;
      align-items: center;
      gap: 14px;
      font-size: 12px;
      color: var(--text-secondary);
      margin-bottom: 8px;
      flex-wrap: wrap;
    }
    .insights-chart-wrap {
      width: 100%;
      overflow-x: auto;
    }
    .insights-chart-svg {
      width: 100%;
      min-width: 420px;
      height: auto;
      display: block;
    }
    .insights-runs-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .insights-run-item {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      overflow: hidden;
    }
    .insights-run-summary {
      width: 100%;
      border: none;
      background: transparent;
      padding: 10px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      cursor: pointer;
      text-align: left;
      transition: background 0.12s ease;
    }
    .insights-run-summary:hover {
      background: var(--bg-hover);
    }
    .insights-run-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
      flex-wrap: wrap;
    }
    .insights-run-chevron {
      font-size: 11px;
      color: var(--text-muted);
      width: 12px;
      text-align: center;
      flex-shrink: 0;
    }
    .insights-run-title {
      font-weight: 600;
      font-size: 13px;
      color: var(--text-primary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 280px;
    }
    .insights-run-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
      font-size: 12px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
      flex-wrap: wrap;
    }
    .insights-run-detail {
      border-top: 1px solid var(--border);
      background: var(--bg-surface);
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .insights-run-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      font-size: 11.5px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }
    .insights-task-tree {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .insights-task-node {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      flex-wrap: wrap;
    }
    .insights-task-node.worker {
      margin-left: 18px;
      border-left: 2px solid var(--accent);
    }
    .insights-task-left {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      flex: 1;
      flex-wrap: wrap;
    }
    .insights-task-right {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 11.5px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }
    .insights-empty {
      padding: 20px 14px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius-sm);
      color: var(--text-muted);
      font-size: 12.5px;
      text-align: center;
    }
    @media (max-width: 960px) {
      .insights-kpi-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    @media (max-width: 560px) {
      .insights-kpi-grid {
        grid-template-columns: 1fr;
      }
    }

    @media (max-width: 720px) {
      .app-shell {
        grid-template-columns: 1fr;
        grid-template-rows: auto 1fr;
      }
      .sidebar {
        border-right: none;
        border-bottom: 1px solid var(--border);
        max-height: 180px;
      }
      .workspace {
        height: auto;
        min-height: 0;
      }
      .form-grid {
        grid-template-columns: 1fr;
      }
      .footer-path {
        display: none;
      }
    }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>
    (function () {
      const BOOTSTRAP = ${bootstrapJson};
      const TOKEN = BOOTSTRAP.token;
      const LANG_STORAGE_KEY = "openbaton_ui_lang";
      const I18N = {
        "zh-CN": {
          pageTitle: "OpenBaton 配置中心 v{version}",
          brandCenter: "OpenBaton 配置中心",
          loadingState: "正在加载 OpenBaton 状态...",
          connectFailed: "无法连接到 OpenBaton 本地服务",
          retryConnect: "重试连接",
          welcomeTitle: "尚未初始化 OpenBaton",
          welcomeDesc: "当前用户目录 {dir} 尚未完成初始化。点击下方按钮一键完成初始化：",
          welcomeItem1: "安装内置 CLI 适配器到 Baton 工作目录",
          welcomeItem2: "生成默认配置文件 {path}",
          welcomeItem3: "安装宿主 SKILL.md 调度指令",
          initializing: "正在初始化...",
          initBaton: "初始化 Baton",
          initDoneBanner: "Baton 初始化完成，可以开始配置各 CLI 模型与代理。",
          sseOpen: "实时连接",
          sseError: "连接重连中",
          sseClosed: "连接已关闭",
          sseConnecting: "连接中",
          navOverviewSection: "概览",
          navInsights: "效率概览",
          navCliSection: "Agent 列表",
          navNoCli: "未检测到已接入的 Agent",
          navSystemSection: "系统",
          navGlobalProxy: "全局代理",
          navSettings: "设置",
          insightsTitle: "效率概览",
          insightsSubtitle: "本地统计主对话卸载率、Worker 分级分布与等效旗舰成本节省",
          insightsHostAll: "全部",
          insightsHostCodex: "Codex",
          insightsHostAgy: "Antigravity",
          insightsRange7d: "近 7 天",
          insightsRange30d: "近 30 天",
          insightsRangeAll: "全部",
          insightsRefresh: "刷新",
          insightsRefreshing: "加载中...",
          insightsUpdatedAt: "更新于 {time}",
          insightsLoadError: "效率数据加载失败：{err}",
          insightsRetry: "重试",
          insightsBadgeObserved: "实测",
          insightsBadgeEstimated: "估算",
          insightsBadgeRouteOnly: "仅路由",
          insightsKpiDispatches: "卸载调度次数",
          insightsKpiIsolation: "主上下文隔离",
          insightsKpiTokens: "Worker 实际用量",
          insightsKpiSaving: "等效旗舰节省",
          insightsAcceptedRate: "一次通过率 {pct}%",
          insightsNoDispatches: "暂无调度记录",
          insightsAvgBriefChars: "平均简报 {chars} 字符",
          insightsIsolationSub: "子代理在独立上下文中执行",
          insightsCacheHit: "缓存命中 {pct}%",
          insightsTotalTokensSub: "总用量 {total}",
          insightsNoUsageHint: "未检测到本地宿主 Token 日志",
          insightsEstSavedUsd: "约省 {usd}（对比旗舰模型）",
          insightsSavingDesc: "按公开模型定价对比旗舰基线",
          insightsSavingUnavailable: "需本地宿主 Token 用量以估算",
          insightsTuningTip: "调优建议：{host} 的 {mode} 模式近期重试率为 {rate}%（样本 {count} 次），建议调整该模式的模型优先级。",
          insightsConfigureHost: "前往 {host} 配置",
          insightsDistTitle: "任务与用量分布",
          insightsDistSubtitle: "按模型分级或工作模式查看调度次数与 Token 占比",
          insightsDistByTier: "按模型分级",
          insightsDistByMode: "按工作模式",
          insightsTierLight: "轻量 (Light)",
          insightsTierBalanced: "均衡 (Balanced)",
          insightsTierFlagship: "旗舰 (Flagship)",
          insightsModeExecution: "执行 (execution)",
          insightsModeImplementation: "实现 (implementation)",
          insightsModeInvestigation: "调研 (investigation)",
          insightsModeReview: "审查 (review)",
          insightsModeUnknown: "未分类",
          insightsRunsCount: "{count} 次",
          insightsTokensShort: "{tokens} tokens",
          insightsNoData: "当前筛选范围内暂无数据",
          insightsTrendTitle: "每日趋势",
          insightsTrendSubtitle: "轻量模型 vs 重度模型每日堆叠柱状图",
          insightsMetricDispatches: "调度次数",
          insightsMetricTokens: "Token 用量",
          insightsTokensDisabledTip: "未检测到本地宿主 Token 日志，自动使用调度次数视图",
          insightsLegendLight: "轻量模型",
          insightsLegendHeavy: "均衡 / 旗舰",
          insightsRunsTitle: "近期运行与协作树",
          insightsRunsSubtitle: "点击展开 Root → Worker 任务树，查看模型、缓存命中率与等效节省",
          insightsNoRuns: "当前筛选范围内暂无运行记录",
          insightsRoleRoot: "主控 Root",
          insightsRoleWorker: "子代理 Worker",
          insightsStatusCompleted: "完成",
          insightsStatusRetry: "重试",
          insightsStatusFailed: "失败",
          insightsStatusUnknown: "未知",
          insightsRetriesBadge: "{count} 次重试",
          insightsCacheHitShort: "缓存 {pct}%",
          insightsSavedShort: "省 {val}",
          insightsMetaCwd: "工作目录",
          insightsMetaElapsed: "耗时",
          insightsMetaBrief: "简报长度",
          insightsMetaBaseline: "对比基线",
          insightsCostBreakdown: "实际 {actual} vs 基线 {baseline}",
          enabled: "已启用",
          disabled: "未启用",
          badgeCustomProxy: "自定义代理",
          badgeDirect: "直连",
          proxyScopeLabel: "代理作用域说明：",
          proxyScopeBody: "全局代理仅用于 OpenBaton 执行模型列表发现与并发容量探测等适配器子进程调用，不会修改宿主 CLI 自身的日常对话或系统全局网络配置。",
          globalProxyTitle: "全局代理设置",
          globalProxySubtitle: "为所有设置为「跟随全局 (inherit)」的 CLI 提供默认代理环境变量。",
          syncHttpHttps: "同步 HTTP → HTTPS",
          supportedSchemes: "支持协议：http://、https://、socks4://、socks5://、socks5h://。",
          globalProxyDisabledSummary: "当前全局代理未启用，将直接连接。",
          globalProxyInheritSummary: "当前将继承全局代理：{parts}",
          globalProxyEmptySummary: "全局代理已启用，但尚未填写具体代理地址。",
          globalProxyRequiredError: "已启用全局代理，请至少填写 HTTP Proxy、HTTPS Proxy 或 ALL Proxy 中的一项。",
          catalogLoading: "正在从本地 CLI 拉取可用模型列表...",
          catalogError: "拉取模型失败：{err}",
          catalogRetry: "重试拉取",
          catalogEmpty: "尚未加载可用模型列表",
          catalogFetchNow: "立即拉取模型",
          catalogNoMatch: "没有匹配 “{query}” 的模型",
          catalogTitle: "可用模型池",
          catalogRefreshing: "拉取中...",
          catalogRefresh: "刷新",
          catalogSearchPlaceholder: "搜索可用模型...",
          catalogDragHint: "拖拽到右侧任意工作模式池",
          catalogRemoveTitle: "点击从 {pool} 移出",
          catalogAddTitle: "点击加入 {pool}",
          poolExecDesc: "常规执行 — 适合确定性命令、脚本任务与标准修改",
          poolImplDesc: "复杂实现 — 适合架构设计、跨文件开发与复杂重构",
          poolInvDesc: "调研分析 — 适合代码探索、缺陷定位与只读审计",
          poolReviewDesc: "代码审查 — 适合代码评审、变更验收与风险检查",
          poolExecShort: "执行",
          poolImplShort: "实现",
          poolInvShort: "调研",
          poolReviewShort: "审查",
          poolCount: "{count} 个模型",
          poolEmpty: "将左侧模型拖拽到此处，或点击模型上的 + {short} 添加",
          poolDragHint: "拖拽调整优先级或拖到其他模式",
          poolMissingBadge: "目录未见",
          poolMissingTitle: "当前 CLI 返回的可用模型目录中未包含此 ID",
          moveUp: "上移",
          moveDown: "下移",
          remove: "移除",
          cliLoadedModels: "已加载 {count} 个可用模型（刷新于 {time}）",
          cliClickRefresh: "点击右侧“刷新模型列表”从本地 CLI 获取可用模型。",
          refreshingModels: "刷新中...",
          refreshModels: "刷新模型列表",
          modelDiscoverFailed: "模型发现失败：{err}",
          capacityTitle: "并发容量设置",
          capacitySubtitle: "设置该 CLI 允许同时运行的原生子代理数量（1–20，留空则默认 3）。",
          cancelProbe: "取消探测",
          startProbe: "探测并发上限",
          probeUnsupported: "当前适配器未声明并发探测能力，请手动填写 1–20。",
          maxSubagentsError: "请输入 1 到 20 之间的整数（或留空使用默认值 3）。",
          workModePoolsTitle: "工作模式模型池",
          workModePoolsSubtitle: "从左侧可用模型池拖拽（或点击快捷按钮）加入右侧各模式，#1 为首选，支持池内拖拽或 ↑ / ↓ 排序。",
          cliProxyTitle: "独立代理设置",
          cliProxySubtitle: "仅作用于 OpenBaton 调用该 CLI 进行模型发现与并发探测时注入的代理环境变量。",
          testProxyRefreshing: "测试刷新中...",
          testProxyRefresh: "用当前代理测试刷新",
          proxyModeInherit: "跟随全局 (inherit)",
          proxyModeCustom: "自定义 (custom)",
          proxyModeDirect: "强制直连 (direct)",
          proxyDirectNotice: "此 CLI 已设为强制直连（direct），将忽略全局代理配置。",
          dirtyWarning: "有未保存的更改",
          allSaved: "所有更改已保存",
          reset: "重置",
          saving: "保存中...",
          saveConfig: "保存配置",
          savedBanner: "配置已保存。",
          saveFailedBanner: "保存失败：{err}",
          resetBanner: "已撤销未保存的更改。",
          dismiss: "关闭",
          settingsTitle: "界面设置",
          settingsSubtitle: "自定义 OpenBaton 独立配置窗口的显示偏好。",
          languageLabel: "显示语言",
          languageHint: "语言偏好保存在 ~/.baton/ui-prefs.json 中，切换后立即生效并持久保留，不会修改 ~/.baton/config.toml。",
          langZh: "简体中文",
          langEn: "English",
        },
        en: {
          pageTitle: "OpenBaton Settings v{version}",
          brandCenter: "OpenBaton Control Center",
          loadingState: "Loading OpenBaton state...",
          connectFailed: "Unable to connect to local OpenBaton server",
          retryConnect: "Retry Connection",
          welcomeTitle: "OpenBaton is not initialized",
          welcomeDesc: "Home directory {dir} has not been initialized yet. Click below to initialize:",
          welcomeItem1: "Install bundled CLI adapters into Baton workspace",
          welcomeItem2: "Create default config file {path}",
          welcomeItem3: "Install host SKILL.md runtime instructions",
          initializing: "Initializing...",
          initBaton: "Initialize Baton",
          initDoneBanner: "Baton initialized. You can now configure CLI models and proxy settings.",
          sseOpen: "Connected",
          sseError: "Reconnecting",
          sseClosed: "Disconnected",
          sseConnecting: "Connecting",
          navOverviewSection: "Overview",
          navInsights: "Insights",
          navCliSection: "Agents",
          navNoCli: "No agents detected",
          navSystemSection: "System",
          navGlobalProxy: "Global Proxy",
          navSettings: "Settings",
          insightsTitle: "Efficiency & Usage Insights",
          insightsSubtitle: "Local overview of main-context offloading, worker tier mix, and equivalent flagship savings",
          insightsHostAll: "All",
          insightsHostCodex: "Codex",
          insightsHostAgy: "Antigravity",
          insightsRange7d: "7d",
          insightsRange30d: "30d",
          insightsRangeAll: "All",
          insightsRefresh: "Refresh",
          insightsRefreshing: "Loading...",
          insightsUpdatedAt: "Updated {time}",
          insightsLoadError: "Failed to load insights: {err}",
          insightsRetry: "Retry",
          insightsBadgeObserved: "Observed",
          insightsBadgeEstimated: "Estimated",
          insightsBadgeRouteOnly: "Route-only",
          insightsKpiDispatches: "Offloaded Dispatches",
          insightsKpiIsolation: "Main Context Isolation",
          insightsKpiTokens: "Worker Actual Tokens",
          insightsKpiSaving: "Equivalent Flagship Saving",
          insightsAcceptedRate: "{pct}% accepted",
          insightsNoDispatches: "No dispatches yet",
          insightsAvgBriefChars: "Avg brief {chars} chars",
          insightsIsolationSub: "Executed in isolated worker contexts",
          insightsCacheHit: "{pct}% cache hit",
          insightsTotalTokensSub: "Total {total}",
          insightsNoUsageHint: "No local host token logs found",
          insightsEstSavedUsd: "Est. {usd} saved vs flagship",
          insightsSavingDesc: "Compared against flagship baseline pricing",
          insightsSavingUnavailable: "Requires local host token usage",
          insightsTuningTip: "Tuning tip: {host} {mode} mode saw a {rate}% retry rate across {count} runs. Consider adjusting its model priority.",
          insightsConfigureHost: "Configure {host}",
          insightsDistTitle: "Workload Distribution",
          insightsDistSubtitle: "Breakdown of dispatches and tokens by model tier or work mode",
          insightsDistByTier: "Model Tier",
          insightsDistByMode: "Work Mode",
          insightsTierLight: "Light",
          insightsTierBalanced: "Balanced",
          insightsTierFlagship: "Flagship",
          insightsModeExecution: "Execution",
          insightsModeImplementation: "Implementation",
          insightsModeInvestigation: "Investigation",
          insightsModeReview: "Review",
          insightsModeUnknown: "Other",
          insightsRunsCount: "{count} runs",
          insightsTokensShort: "{tokens} tokens",
          insightsNoData: "No data for the selected filter",
          insightsTrendTitle: "Daily Trend",
          insightsTrendSubtitle: "Daily stacked breakdown of light vs heavy workloads",
          insightsMetricDispatches: "Dispatches",
          insightsMetricTokens: "Tokens",
          insightsTokensDisabledTip: "No host token logs detected; showing dispatch counts",
          insightsLegendLight: "Light Tier",
          insightsLegendHeavy: "Balanced / Flagship",
          insightsRunsTitle: "Recent Runs",
          insightsRunsSubtitle: "Expand a run to inspect the root → worker task tree, cache hit %, and equivalent savings",
          insightsNoRuns: "No recent runs in this range",
          insightsRoleRoot: "Root",
          insightsRoleWorker: "Worker",
          insightsStatusCompleted: "Completed",
          insightsStatusRetry: "Retry",
          insightsStatusFailed: "Failed",
          insightsStatusUnknown: "Unknown",
          insightsRetriesBadge: "{count} retries",
          insightsCacheHitShort: "Cache {pct}%",
          insightsSavedShort: "Saved {val}",
          insightsMetaCwd: "CWD",
          insightsMetaElapsed: "Elapsed",
          insightsMetaBrief: "Brief",
          insightsMetaBaseline: "Baseline",
          insightsCostBreakdown: "Actual {actual} vs Baseline {baseline}",
          enabled: "Enabled",
          disabled: "Disabled",
          badgeCustomProxy: "Custom Proxy",
          badgeDirect: "Direct",
          proxyScopeLabel: "Proxy scope: ",
          proxyScopeBody: "Global proxy applies only when OpenBaton spawns adapter subprocesses for model discovery and concurrency probing. It does not change the host CLI's own chat traffic or system proxy.",
          globalProxyTitle: "Global Proxy Settings",
          globalProxySubtitle: "Default proxy environment variables for CLIs set to Inherit.",
          syncHttpHttps: "Copy HTTP → HTTPS",
          supportedSchemes: "Supported schemes: http://, https://, socks4://, socks5://, socks5h://.",
          globalProxyDisabledSummary: "Global proxy is disabled; connections will go direct.",
          globalProxyInheritSummary: "Inheriting global proxy: {parts}",
          globalProxyEmptySummary: "Global proxy is enabled, but no proxy URLs are configured yet.",
          globalProxyRequiredError: "Global proxy is enabled. Provide at least one of HTTP Proxy, HTTPS Proxy, or ALL Proxy.",
          catalogLoading: "Fetching available models from local CLI...",
          catalogError: "Failed to fetch models: {err}",
          catalogRetry: "Retry",
          catalogEmpty: "Model catalog not loaded yet",
          catalogFetchNow: "Fetch Models",
          catalogNoMatch: 'No models matching "{query}"',
          catalogTitle: "Available Models",
          catalogRefreshing: "Fetching...",
          catalogRefresh: "Refresh",
          catalogSearchPlaceholder: "Filter models...",
          catalogDragHint: "Drag into any work mode pool on the right",
          catalogRemoveTitle: "Click to remove from {pool}",
          catalogAddTitle: "Click to add to {pool}",
          poolExecDesc: "Execution — deterministic commands, scripts, and routine edits",
          poolImplDesc: "Implementation — architecture design, multi-file features, and refactors",
          poolInvDesc: "Investigation — code exploration, debugging, and read-only audits",
          poolReviewDesc: "Review — code review, diff inspection, and verification",
          poolExecShort: "exec",
          poolImplShort: "impl",
          poolInvShort: "inv",
          poolReviewShort: "rev",
          poolCount: "{count} models",
          poolEmpty: "Drag models from the left pool here, or click + {short} on a model",
          poolDragHint: "Drag to reorder priority or copy to another mode",
          poolMissingBadge: "Not in catalog",
          poolMissingTitle: "This model ID is not present in the latest catalog from this CLI",
          moveUp: "Move up",
          moveDown: "Move down",
          remove: "Remove",
          cliLoadedModels: "Loaded {count} available models (updated {time})",
          cliClickRefresh: 'Click "Refresh Models" to fetch available models from the local CLI.',
          refreshingModels: "Refreshing...",
          refreshModels: "Refresh Models",
          modelDiscoverFailed: "Model discovery failed: {err}",
          capacityTitle: "Concurrency Capacity",
          capacitySubtitle: "Maximum concurrent native subagents for this CLI (1–20; blank defaults to 3).",
          cancelProbe: "Cancel Probe",
          startProbe: "Probe Capacity",
          probeUnsupported: "This adapter does not support automated capacity probing. Enter 1–20 manually.",
          maxSubagentsError: "Enter an integer between 1 and 20 (or leave blank for default 3).",
          workModePoolsTitle: "Work Mode Model Pools",
          workModePoolsSubtitle: "Drag models from the left catalog (or click quick pills) into each mode. #1 has highest priority; drag or use ↑ / ↓ to reorder.",
          cliProxyTitle: "Per-CLI Proxy Settings",
          cliProxySubtitle: "Injected only when OpenBaton invokes this CLI for model discovery and capacity probing.",
          testProxyRefreshing: "Testing...",
          testProxyRefresh: "Test & Refresh with Proxy",
          proxyModeInherit: "Inherit Global",
          proxyModeCustom: "Custom",
          proxyModeDirect: "Direct",
          proxyDirectNotice: "This CLI is set to Direct and ignores global proxy settings.",
          dirtyWarning: "Unsaved changes",
          allSaved: "All changes saved",
          reset: "Reset",
          saving: "Saving...",
          saveConfig: "Save Config",
          savedBanner: "Configuration saved.",
          saveFailedBanner: "Save failed: {err}",
          resetBanner: "Reverted unsaved changes.",
          dismiss: "Dismiss",
          settingsTitle: "Settings",
          settingsSubtitle: "Customize display preferences for the OpenBaton standalone window.",
          languageLabel: "Language",
          languageHint: "Saved to ~/.baton/ui-prefs.json. Takes effect immediately and persists across restarts without modifying ~/.baton/config.toml.",
          langZh: "简体中文",
          langEn: "English",
        },
      };

      function detectInitialLang() {
        if (BOOTSTRAP.lang === "zh-CN" || BOOTSTRAP.lang === "en") return BOOTSTRAP.lang;
        try {
          const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
          if (saved === "zh-CN" || saved === "en") return saved;
        } catch {
          // ignore storage access errors
        }
        const navLang = String(navigator.language || "").toLowerCase();
        return navLang.startsWith("zh") ? "zh-CN" : "en";
      }

      function t(key, vars) {
        const dict = I18N[state.lang] || I18N["zh-CN"];
        let text = dict[key] ?? I18N["zh-CN"][key] ?? key;
        if (vars) {
          for (const [k, v] of Object.entries(vars)) {
            text = text.replaceAll("{" + k + "}", String(v ?? ""));
          }
        }
        return text;
      }

      function setLanguage(nextLang) {
        if (nextLang !== "zh-CN" && nextLang !== "en") return;
        state.lang = nextLang;
        try {
          window.localStorage.setItem(LANG_STORAGE_KEY, nextLang);
        } catch {
          // ignore storage access errors
        }
        document.documentElement.lang = nextLang;
        document.title = t("pageTitle", { version: state.version });
        render();
        apiFetch("/api/ui-prefs", {
          method: "PUT",
          body: JSON.stringify({ lang: nextLang }),
        }).catch(() => {
          // best-effort persistence
        });
      }

      const POOLS = [
        { key: "execution_models", title: "execution", descKey: "poolExecDesc", shortKey: "poolExecShort" },
        { key: "implementation_models", title: "implementation", descKey: "poolImplDesc", shortKey: "poolImplShort" },
        { key: "investigation_models", title: "investigation", descKey: "poolInvDesc", shortKey: "poolInvShort" },
        { key: "review_models", title: "review", descKey: "poolReviewDesc", shortKey: "poolReviewShort" },
      ];
      const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks4:", "socks5:", "socks5h:"];

      const state = {
        lang: detectInitialLang(),
        loading: true,
        initializing: false,
        saving: false,
        loadError: null,
        initError: null,
        banner: null,
        initialized: false,
        version: BOOTSTRAP.version || "",
        homeDir: "",
        configPath: "",
        adapters: [],
        savedConfig: null,
        draftConfig: null,
        activeTab: null, // "__insights__", adapter id, or "__settings__"
        sseStatus: "connecting", // connecting | open | error | closed
        modelsByCli: {}, // { [cli]: { loading, version, models, error, fetchedAt } }
        probeByCli: {}, // { [cli]: { status, message, capacity, ceiling_reached } }
        catalogSearchByCli: {}, // { [cli]: query }
        dragSource: null, // { type: "catalog", cli, modelId } | { type: "pool", cli, poolKey, index, modelId }
        insights: {
          range: "7d",
          host: "all",
          distMode: "tier", // "tier" | "mode"
          trendMetric: "dispatches", // "dispatches" | "tokens"
          loading: false,
          error: null,
          report: null,
          lastKey: null,
          expandedRuns: {},
        },
      };

      let eventSource = null;
      const BANNER_AUTO_DISMISS_MS = 3800;
      let bannerDismissTimer = null;
      let lastRenderedTab = null;

      function clearBannerTimer() {
        if (bannerDismissTimer !== null) {
          clearTimeout(bannerDismissTimer);
          bannerDismissTimer = null;
        }
      }

      function dismissBanner() {
        clearBannerTimer();
        state.banner = null;
        const bannerEl = document.getElementById("workspace-banner");
        if (bannerEl) {
          bannerEl.remove();
        } else {
          render();
        }
      }

      function setBanner(banner) {
        clearBannerTimer();
        state.banner = banner || null;
        if (state.banner && (state.banner.type === "success" || state.banner.type === "info")) {
          const expectedBanner = state.banner;
          bannerDismissTimer = setTimeout(() => {
            bannerDismissTimer = null;
            if (state.banner === expectedBanner) {
              dismissBanner();
            }
          }, BANNER_AUTO_DISMISS_MS);
        }
      }

      function clearBanner() {
        clearBannerTimer();
        state.banner = null;
      }

      function escapeHtml(value) {
        return String(value == null ? "" : value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function deepClone(value) {
        return JSON.parse(JSON.stringify(value));
      }

      function trimStr(value) {
        return typeof value === "string" ? value.trim() : "";
      }

      function validateProxyUrl(value, label) {
        const trimmed = trimStr(value);
        if (!trimmed) return null;
        if (/[\\r\\n\\s]/.test(trimmed)) {
          return label + " 不能包含空白字符或换行符";
        }
        const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\//.exec(trimmed);
        if (!schemeMatch) {
          return label + " 格式无效（需包含协议，例如 http://127.0.0.1:7890）";
        }
        const scheme = schemeMatch[1].toLowerCase() + ":";
        if (!ALLOWED_PROXY_SCHEMES.includes(scheme)) {
          return label + " 协议不支持（仅支持 http://, https://, socks4://, socks5://, socks5h://）";
        }
        let parsed;
        try {
          parsed = new URL(trimmed);
        } catch {
          return label + " 格式无效（需包含协议，例如 http://127.0.0.1:7890）";
        }
        if (!parsed.hostname) {
          return label + " 缺少主机名";
        }
        if (parsed.hash) {
          return label + " 不能包含 # 片段（若密码含 # 请编码为 %23）";
        }
        return null;
      }

      function normalizeProxyFields(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        return {
          http_proxy: trimStr(src.http_proxy),
          https_proxy: trimStr(src.https_proxy),
          all_proxy: trimStr(src.all_proxy),
          no_proxy: trimStr(src.no_proxy),
        };
      }

      function normalizeCliProxy(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        const mode = src.mode === "custom" || src.mode === "direct" ? src.mode : "inherit";
        return {
          mode,
          ...normalizeProxyFields(src),
        };
      }

      function normalizeCliProfile(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        const unique = (arr) =>
          Array.isArray(arr)
            ? Array.from(new Set(arr.map((v) => trimStr(v)).filter(Boolean)))
            : [];
        const rawMax = src.max_concurrent_subagents;
        const maxSubagents =
          typeof rawMax === "number" && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 20
            ? rawMax
            : "";
        return {
          enabled: src.enabled === true,
          max_concurrent_subagents: maxSubagents,
          execution_models: unique(src.execution_models),
          implementation_models: unique(src.implementation_models),
          investigation_models: unique(src.investigation_models),
          review_models: unique(src.review_models),
          proxy: normalizeCliProxy(src.proxy),
        };
      }

      function normalizeConfigForUi(raw, adapters) {
        const src = raw && typeof raw === "object" ? raw : {};
        const rawProxy = src.proxy && typeof src.proxy === "object" ? src.proxy : {};
        const cli = {};
        const rawCli = src.cli && typeof src.cli === "object" ? src.cli : {};
        for (const key of Object.keys(rawCli)) {
          cli[key] = normalizeCliProfile(rawCli[key]);
        }
        for (const adapter of adapters || []) {
          if (!cli[adapter.id]) {
            cli[adapter.id] = normalizeCliProfile({});
          }
        }
        return {
          schema_version: typeof src.schema_version === "number" ? src.schema_version : 4,
          proxy: {
            enabled: rawProxy.enabled === true,
            ...normalizeProxyFields(rawProxy),
          },
          cli,
        };
      }

      function serializeProxyDraft(proxy) {
        const out = { enabled: proxy.enabled === true };
        for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
          const v = trimStr(proxy[key]);
          if (v) out[key] = v;
        }
        return out;
      }

      function serializeCliProxyDraft(cliProxy) {
        const mode = cliProxy?.mode || "inherit";
        if (mode !== "custom") {
          return { mode };
        }
        const out = { mode: "custom" };
        for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
          const v = trimStr(cliProxy[key]);
          if (v) out[key] = v;
        }
        return out;
      }

      function serializeConfigForSave(uiConfig) {
        const out = {
          schema_version: uiConfig.schema_version || 4,
          cli: {},
        };
        const globalProxy = serializeProxyDraft(uiConfig.proxy || {});
        const hasGlobalValues =
          globalProxy.enabled ||
          globalProxy.http_proxy ||
          globalProxy.https_proxy ||
          globalProxy.all_proxy ||
          globalProxy.no_proxy;
        if (hasGlobalValues) {
          out.proxy = globalProxy;
        }
        for (const [id, profile] of Object.entries(uiConfig.cli || {})) {
          const entry = { enabled: profile.enabled === true };
          const maxVal = Number(profile.max_concurrent_subagents);
          if (profile.max_concurrent_subagents !== "" && Number.isInteger(maxVal)) {
            entry.max_concurrent_subagents = maxVal;
          }
          if (profile.execution_models.length) {
            entry.execution_models = [...profile.execution_models];
          }
          if (profile.implementation_models.length) {
            entry.implementation_models = [...profile.implementation_models];
          }
          if (profile.investigation_models.length) {
            entry.investigation_models = [...profile.investigation_models];
          }
          if (profile.review_models.length) {
            entry.review_models = [...profile.review_models];
          }
          const cliProxy = serializeCliProxyDraft(profile.proxy);
          if (cliProxy.mode !== "inherit") {
            entry.proxy = cliProxy;
          }
          const hasMeaningfulContent =
            entry.enabled ||
            entry.max_concurrent_subagents !== undefined ||
            entry.execution_models ||
            entry.implementation_models ||
            entry.investigation_models ||
            entry.review_models ||
            entry.proxy;
          if (hasMeaningfulContent) {
            out.cli[id] = entry;
          }
        }
        return out;
      }

      function isDirty() {
        if (!state.savedConfig || !state.draftConfig) return false;
        if (
          JSON.stringify(serializeConfigForSave(state.draftConfig)) !==
          JSON.stringify(serializeConfigForSave(state.savedConfig))
        ) {
          return true;
        }
        const draftCli = state.draftConfig.cli || {};
        const savedCli = state.savedConfig.cli || {};
        for (const cliId of new Set([...Object.keys(draftCli), ...Object.keys(savedCli)])) {
          const dMax = draftCli[cliId]?.max_concurrent_subagents ?? "";
          const sMax = savedCli[cliId]?.max_concurrent_subagents ?? "";
          if (String(dMax) !== String(sMax)) {
            return true;
          }
        }
        return false;
      }

      function hasGlobalProxyUrl(proxy) {
        if (!proxy) return false;
        return Boolean(
          trimStr(proxy.http_proxy) ||
            trimStr(proxy.https_proxy) ||
            trimStr(proxy.all_proxy),
        );
      }

      function validateDraftConfig() {
        const errors = [];
        const cfg = state.draftConfig;
        if (!cfg) return errors;
        if (cfg.proxy?.enabled && !hasGlobalProxyUrl(cfg.proxy)) {
          errors.push(t("globalProxyRequiredError"));
        }
        for (const [key, label] of [
          ["http_proxy", "全局 HTTP Proxy"],
          ["https_proxy", "全局 HTTPS Proxy"],
          ["all_proxy", "全局 ALL Proxy"],
        ]) {
          const err = validateProxyUrl(cfg.proxy[key], label);
          if (err) errors.push(err);
        }
        for (const [cliId, profile] of Object.entries(cfg.cli || {})) {
          if (profile.max_concurrent_subagents !== "") {
            const n = Number(profile.max_concurrent_subagents);
            if (!Number.isInteger(n) || n < 1 || n > 20) {
              errors.push(cliId + " 的 max_concurrent_subagents 必须为 1–20 的整数");
            }
          }
          if (profile.proxy?.mode === "custom") {
            for (const [key, label] of [
              ["http_proxy", cliId + " HTTP Proxy"],
              ["https_proxy", cliId + " HTTPS Proxy"],
              ["all_proxy", cliId + " ALL Proxy"],
            ]) {
              const err = validateProxyUrl(profile.proxy[key], label);
              if (err) errors.push(err);
            }
          }
        }
        return errors;
      }

      async function apiFetch(path, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set("X-Baton-Token", TOKEN);
        if (options.body !== undefined && !headers.has("Content-Type")) {
          headers.set("Content-Type", "application/json");
        }
        const response = await fetch(path, { ...options, headers });
        const text = await response.text();
        let data = {};
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { error: text };
          }
        }
        if (!response.ok) {
          const message =
            data?.error?.message ||
            data?.error ||
            data?.message ||
            "请求失败 (" + response.status + ")";
          throw new Error(String(message));
        }
        return data;
      }

      function formatFetchedAt(raw) {
        if (!raw) return "";
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) return String(raw);
        const now = new Date();
        const sameDay =
          d.getFullYear() === now.getFullYear() &&
          d.getMonth() === now.getMonth() &&
          d.getDate() === now.getDate();
        if (sameDay) {
          return d.toLocaleTimeString(state.lang === "en" ? "en-US" : "zh-CN", { hour12: false });
        }
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const hh = String(d.getHours()).padStart(2, "0");
        const mi = String(d.getMinutes()).padStart(2, "0");
        return mm + "-" + dd + " " + hh + ":" + mi;
      }

      function applyServerState(payload) {
        const next = payload && payload.state ? payload.state : payload;
        state.initialized = Boolean(next.initialized);
        if (next.uiPrefs && (next.uiPrefs.lang === "zh-CN" || next.uiPrefs.lang === "en")) {
          state.lang = next.uiPrefs.lang;
        }
        state.version = next.version || state.version;
        state.homeDir = next.homeDir || "";
        state.configPath = next.configPath || "";
        state.adapters = Array.isArray(next.adapters) ? next.adapters : [];
        if (next.modelCatalogCache && typeof next.modelCatalogCache === "object") {
          for (const [cliId, entry] of Object.entries(next.modelCatalogCache)) {
            if (!entry || !Array.isArray(entry.models) || !entry.fetchedAt) continue;
            const existing = state.modelsByCli[cliId];
            if (existing && (existing.loading || existing.fetchedAt)) continue;
            state.modelsByCli[cliId] = {
              loading: false,
              version: entry.version || null,
              models: entry.models,
              error: null,
              fetchedAt: entry.fetchedAt,
            };
          }
        }
        const normalized = normalizeConfigForUi(next.config, state.adapters);
        state.savedConfig = deepClone(normalized);
        state.draftConfig = deepClone(normalized);
        if (!state.activeTab) {
          state.activeTab = state.adapters[0]?.id || "__settings__";
        } else if (
          state.activeTab !== "__settings__" &&
          state.activeTab !== "__insights__" &&
          !state.adapters.some((a) => a.id === state.activeTab)
        ) {
          state.activeTab = state.adapters[0]?.id || "__settings__";
        }
      }

      function ensureModelsLoaded(cliId) {
        if (!state.initialized || !cliId || cliId === "__settings__" || cliId === "__insights__") return;
        if (!state.adapters.some((a) => a.id === cliId)) return;
        const current = state.modelsByCli[cliId];
        if (current && (current.loading || current.fetchedAt || current.error)) return;
        handleRefreshModels(cliId);
      }

      async function fetchInsights(force) {
        const key = state.insights.range + "|" + state.insights.host;
        if (!force && state.insights.loading && state.insights.lastKey === key) return;
        state.insights.loading = true;
        state.insights.error = null;
        state.insights.lastKey = key;
        render();
        try {
          const query =
            "/api/insights?range=" +
            encodeURIComponent(state.insights.range) +
            "&host=" +
            encodeURIComponent(state.insights.host);
          const data = await apiFetch(query);
          if (key === state.insights.range + "|" + state.insights.host) {
            state.insights.report = data;
            if (!data?.usage_available && state.insights.trendMetric === "tokens") {
              state.insights.trendMetric = "dispatches";
            }
          }
        } catch (err) {
          if (key === state.insights.range + "|" + state.insights.host) {
            state.insights.error = err instanceof Error ? err.message : String(err);
          }
        } finally {
          state.insights.loading = false;
          render();
        }
      }

      function ensureInsightsLoaded() {
        if (!state.initialized) return;
        const key = state.insights.range + "|" + state.insights.host;
        if (state.insights.loading) return;
        if (state.insights.report && state.insights.lastKey === key && !state.insights.error) return;
        fetchInsights(false);
      }

      async function loadInitialState() {
        state.loading = true;
        state.loadError = null;
        render();
        try {
          const data = await apiFetch("/api/state");
          applyServerState(data);
        } catch (err) {
          state.loadError = err instanceof Error ? err.message : String(err);
        } finally {
          state.loading = false;
          render();
          if (state.initialized) ensureModelsLoaded(state.activeTab);
        }
      }

      function handleSubagentEvent(raw) {
        if (!raw || typeof raw !== "object") return;
        const cli = raw.cli || raw.adapter_id;
        if (!cli) return;
        const status = String(raw.status || raw.state || "running").toLowerCase();
        const current = state.probeByCli[cli] || {};
        if (status === "completed" || status === "done" || status === "succeeded") {
          const capacity =
            typeof raw.capacity === "number" && Number.isInteger(raw.capacity)
              ? raw.capacity
              : current.capacity;
          const ceilingReached = Boolean(raw.ceiling_reached);
          if (
            typeof capacity === "number" &&
            capacity >= 1 &&
            capacity <= 20 &&
            state.draftConfig?.cli?.[cli]
          ) {
            state.draftConfig.cli[cli].max_concurrent_subagents = capacity;
          }
          state.probeByCli[cli] = {
            status: "completed",
            capacity,
            ceiling_reached: ceilingReached,
            message:
              raw.message ||
              "探测完成：最大并发 " +
                capacity +
                (ceilingReached ? "（已达上限 20）" : "（已触及宿主并发限制）") +
                "，已填入上方输入框，请点击底部“保存配置”。",
          };
        } else if (status === "cancelled" || status === "aborted") {
          state.probeByCli[cli] = {
            status: "cancelled",
            message: raw.message || "并发探测已取消。",
          };
        } else if (status === "failed" || status === "error") {
          state.probeByCli[cli] = {
            status: "failed",
            message: raw.error || raw.message || "并发探测失败。",
          };
        } else {
          state.probeByCli[cli] = {
            status: "running",
            message:
              raw.message ||
              (typeof raw.current === "number"
                ? "正在探测并发能力：当前测试 " + raw.current + "..."
                : "正在运行并发能力探测..."),
          };
        }
        render();
      }

      function closeEventSource() {
        if (eventSource) {
          eventSource.close();
          eventSource = null;
        }
      }

      function getSseStatusPresentation(status) {
        if (status === "open") return { dot: "on", label: t("sseOpen") };
        if (status === "error") return { dot: "err", label: t("sseError") };
        if (status === "closed") return { dot: "", label: t("sseClosed") };
        return { dot: "warn", label: t("sseConnecting") };
      }

      function updateSseStatus(nextStatus) {
        if (state.sseStatus === nextStatus) return;
        state.sseStatus = nextStatus;
        const el = document.getElementById("sse-status");
        if (el) {
          const info = getSseStatusPresentation(nextStatus);
          el.innerHTML = '<span class="dot ' + info.dot + '"></span>' + info.label;
        }
      }

      function connectSse() {
        closeEventSource();
        state.sseStatus = "connecting";
        const url = "/api/events?token=" + encodeURIComponent(TOKEN);
        eventSource = new EventSource(url);
        eventSource.onopen = () => {
          if (state.sseStatus === "closed") return;
          updateSseStatus("open");
        };
        eventSource.onerror = () => {
          if (state.sseStatus === "closed") return;
          updateSseStatus("error");
        };
        eventSource.addEventListener("lifecycle", (event) => {
          let data = null;
          try {
            data = event?.data ? JSON.parse(event.data) : null;
          } catch {
            // ignore malformed lifecycle payload
          }
          if (data?.type === "closing") {
            closeEventSource();
            state.sseStatus = "closed";
            render();
            return;
          }
          updateSseStatus("open");
        });
        eventSource.addEventListener("heartbeat", () => {
          if (state.sseStatus === "closed") return;
          updateSseStatus("open");
        });
        eventSource.addEventListener("subagent_test", (event) => {
          try {
            handleSubagentEvent(JSON.parse(event.data));
          } catch {
            // ignore malformed event payload
          }
        });
        eventSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data?.type === "subagent_test" || data?.event === "subagent_test") {
              handleSubagentEvent(data.payload || data);
            } else if (data?.type === "lifecycle") {
              if (data.status === "closing" || data.state === "closing") {
                closeEventSource();
                state.sseStatus = "closed";
                render();
                return;
              }
              updateSseStatus("open");
            } else if (data?.type === "heartbeat") {
              if (state.sseStatus === "closed") return;
              updateSseStatus("open");
            }
          } catch {
            // ignore heartbeat text comments
          }
        };
      }

      async function handleInitBaton() {
        state.initializing = true;
        state.initError = null;
        render();
        try {
          const data = await apiFetch("/api/init", { method: "POST" });
          applyServerState(data);
          setBanner({ type: "success", text: t("initDoneBanner") });
        } catch (err) {
          state.initError = err instanceof Error ? err.message : String(err);
        } finally {
          state.initializing = false;
          render();
          if (state.initialized) ensureModelsLoaded(state.activeTab);
        }
      }

      function prepareCliProxyRequest(cliId, profile) {
        const validationErrors = [];
        const mode = profile?.proxy?.mode || "inherit";
        const globalEnabled = Boolean(state.draftConfig?.proxy?.enabled);

        if (mode === "inherit" && globalEnabled) {
          for (const [key, label] of [
            ["http_proxy", "全局 HTTP Proxy"],
            ["https_proxy", "全局 HTTPS Proxy"],
            ["all_proxy", "全局 ALL Proxy"],
          ]) {
            const err = validateProxyUrl(state.draftConfig.proxy[key], label);
            if (err) validationErrors.push(err);
          }
        } else if (mode === "custom") {
          for (const [key, label] of [
            ["http_proxy", cliId + " HTTP Proxy"],
            ["https_proxy", cliId + " HTTPS Proxy"],
            ["all_proxy", cliId + " ALL Proxy"],
          ]) {
            const err = validateProxyUrl(profile.proxy[key], label);
            if (err) validationErrors.push(err);
          }
        }

        if (validationErrors.length) {
          return { error: validationErrors[0], body: null };
        }

        const body = {
          cliProxy: serializeCliProxyDraft(profile.proxy),
        };
        if (mode === "inherit" && globalEnabled) {
          body.proxy = serializeProxyDraft(state.draftConfig.proxy);
        } else if (mode === "inherit" && state.savedConfig?.proxy?.enabled) {
          // Override saved enabled=true without sending unvalidated global draft URLs
          body.proxy = { enabled: false };
        }
        return { error: null, body };
      }

      async function handleRefreshModels(cliId) {
        if (state.modelsByCli[cliId]?.loading) return;
        const profile = state.draftConfig?.cli?.[cliId];
        if (!profile) return;
        const { error: validationError, body } = prepareCliProxyRequest(cliId, profile);
        if (validationError) {
          state.modelsByCli[cliId] = {
            ...(state.modelsByCli[cliId] || {}),
            loading: false,
            error: validationError,
          };
          render();
          return;
        }

        state.modelsByCli[cliId] = {
          ...(state.modelsByCli[cliId] || {}),
          loading: true,
          error: null,
        };
        render();

        try {
          const res = await apiFetch("/api/models/" + encodeURIComponent(cliId), {
            method: "POST",
            body: JSON.stringify(body),
          });
          const models = Array.isArray(res.models) ? res.models : [];
          state.modelsByCli[cliId] = {
            loading: false,
            version: res.version || null,
            models,
            error: null,
            fetchedAt: res.fetchedAt || new Date().toISOString(),
          };
        } catch (err) {
          state.modelsByCli[cliId] = {
            ...(state.modelsByCli[cliId] || {}),
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        render();
      }

      async function handleStartProbe(cliId) {
        const profile = state.draftConfig?.cli?.[cliId];
        let body;
        if (profile) {
          const prepared = prepareCliProxyRequest(cliId, profile);
          if (prepared.error) {
            state.probeByCli[cliId] = {
              status: "failed",
              message: prepared.error,
            };
            render();
            return;
          }
          body = prepared.body;
        }
        state.probeByCli[cliId] = {
          status: "running",
          message: "正在启动并发能力探测...",
        };
        render();
        try {
          const res = await apiFetch("/api/test-subagents/" + encodeURIComponent(cliId), {
            method: "POST",
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
          if (typeof res?.capacity === "number") {
            handleSubagentEvent({ cli: cliId, status: "completed", ...res });
          } else if (res?.status) {
            const currentStatus = state.probeByCli[cliId]?.status;
            const nextStatus = String(res.status).toLowerCase();
            const isTerminal =
              currentStatus === "completed" ||
              currentStatus === "failed" ||
              currentStatus === "cancelled";
            if (isTerminal && nextStatus === "running") {
              return;
            }
            handleSubagentEvent({ cli: cliId, ...res });
          }
        } catch (err) {
          state.probeByCli[cliId] = {
            status: "failed",
            message: err instanceof Error ? err.message : String(err),
          };
          render();
        }
      }

      async function handleCancelProbe(cliId) {
        try {
          await apiFetch("/api/test-subagents/" + encodeURIComponent(cliId), {
            method: "DELETE",
          });
          state.probeByCli[cliId] = {
            status: "cancelled",
            message: "已请求取消并发探测。",
          };
        } catch (err) {
          state.probeByCli[cliId] = {
            status: "failed",
            message: err instanceof Error ? err.message : String(err),
          };
        }
        render();
      }

      async function handleSaveConfig() {
        const errors = validateDraftConfig();
        if (errors.length) {
          setBanner({ type: "error", text: errors[0] });
          render();
          return;
        }
        state.saving = true;
        clearBanner();
        render();
        try {
          const payload = { config: serializeConfigForSave(state.draftConfig) };
          const res = await apiFetch("/api/config", {
            method: "PUT",
            body: JSON.stringify(payload),
          });
          const saved = normalizeConfigForUi(res.config || payload.config, state.adapters);
          state.savedConfig = deepClone(saved);
          state.draftConfig = deepClone(saved);
          if (res.configPath) state.configPath = res.configPath;
          setBanner({ type: "success", text: t("savedBanner") });
        } catch (err) {
          setBanner({
            type: "error",
            text: t("saveFailedBanner", { err: err instanceof Error ? err.message : String(err) }),
          });
        } finally {
          state.saving = false;
          render();
        }
      }

      function handleResetConfig() {
        if (!state.savedConfig) return;
        state.draftConfig = deepClone(state.savedConfig);
        setBanner({ type: "info", text: t("resetBanner") });
        render();
      }

      function movePoolItem(cliId, poolKey, fromIndex, toIndex) {
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= list.length ||
          toIndex >= list.length ||
          fromIndex === toIndex
        ) {
          return;
        }
        const [item] = list.splice(fromIndex, 1);
        list.splice(toIndex, 0, item);
        render();
      }

      function insertPoolItem(cliId, poolKey, modelId, targetIndex) {
        const id = trimStr(modelId);
        if (!id) return;
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        const existingIndex = list.indexOf(id);
        if (existingIndex !== -1) {
          if (typeof targetIndex !== "number") return;
          const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
          if (existingIndex === clamped) return;
          list.splice(existingIndex, 1);
          list.splice(clamped, 0, id);
          render();
          return;
        }
        if (typeof targetIndex === "number" && targetIndex >= 0 && targetIndex <= list.length) {
          list.splice(targetIndex, 0, id);
        } else {
          list.push(id);
        }
        render();
      }

      function togglePoolItem(cliId, poolKey, modelId) {
        const id = trimStr(modelId);
        if (!id) return;
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        const idx = list.indexOf(id);
        if (idx !== -1) {
          list.splice(idx, 1);
        } else {
          list.push(id);
        }
        render();
      }

      function removePoolItem(cliId, poolKey, index) {
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        list.splice(index, 1);
        render();
      }

      function renderWelcome() {
        return (
          '<div class="center-screen">' +
          '<div class="welcome-card">' +
          '<div class="brand-row">' +
          '<div class="brand-title"><img class="brand-logo" src="/favicon.png" alt="OpenBaton" />' + escapeHtml(t("brandCenter")) + "</div>" +
          '<span class="version-pill mono">v' + escapeHtml(state.version) + "</span>" +
          "</div>" +
          '<h1 class="welcome-title">' + escapeHtml(t("welcomeTitle")) + "</h1>" +
          '<p class="welcome-desc">' +
          escapeHtml(t("welcomeDesc", { dir: state.homeDir || "~/.baton" })) +
          "</p>" +
          '<ul class="welcome-list">' +
          "<li>" + escapeHtml(t("welcomeItem1")) + "</li>" +
          "<li>" + escapeHtml(t("welcomeItem2", { path: state.configPath || "~/.baton/config.toml" })) + "</li>" +
          "<li>" + escapeHtml(t("welcomeItem3")) + "</li>" +
          "</ul>" +
          (state.initError
            ? '<div class="notice error" style="margin-bottom:14px">' + escapeHtml(state.initError) + "</div>"
            : "") +
          '<button id="btn-init" class="btn btn-primary" ' +
          (state.initializing ? "disabled" : "") +
          ">" +
          escapeHtml(state.initializing ? t("initializing") : t("initBaton")) +
          "</button>" +
          "</div>" +
          "</div>"
        );
      }

      function renderSidebar() {
        const adapters = state.adapters;
        const cfg = state.draftConfig;
        const sseInfo = getSseStatusPresentation(state.sseStatus);
        const sseLabel = sseInfo.label;
        const sseDot = sseInfo.dot;

        const cliItems = adapters
          .map((adapter) => {
            const profile = cfg.cli[adapter.id] || normalizeCliProfile({});
            const isActive = state.activeTab === adapter.id;
            const proxyMode = profile.proxy?.mode || "inherit";
            const proxyBadge =
              proxyMode === "custom"
                ? '<span class="badge custom">' + escapeHtml(t("badgeCustomProxy")) + "</span>"
                : proxyMode === "direct"
                  ? '<span class="badge direct">' + escapeHtml(t("badgeDirect")) + "</span>"
                  : "";
            const label = adapter.display_name || adapter.id;
            return (
              '<button class="nav-item ' +
              (isActive ? "active" : "") +
              '" data-nav="' +
              escapeHtml(adapter.id) +
              '">' +
              '<span class="nav-item-main">' +
              '<span class="dot ' +
              (profile.enabled ? "on" : "") +
              '" title="' +
              escapeHtml(profile.enabled ? t("enabled") : t("disabled")) +
              '"></span>' +
              '<span class="nav-item-label">' +
              escapeHtml(label) +
              "</span>" +
              "</span>" +
              '<span class="nav-badges">' +
              proxyBadge +
              "</span>" +
              "</button>"
            );
          })
          .join("");

        const insightsActive = state.activeTab === "__insights__";
        const settingsActive = state.activeTab === "__settings__";
        const globalEnabledBadge = cfg.proxy?.enabled
          ? '<span class="badge enabled">Proxy</span>'
          : "";

        return (
          '<aside class="sidebar">' +
          '<div class="sidebar-brand">' +
          '<div class="brand-row">' +
          '<div class="brand-title"><img class="brand-logo" src="/favicon.png" alt="OpenBaton" />OpenBaton</div>' +
          '<span class="version-pill mono">v' + escapeHtml(state.version) + "</span>" +
          "</div>" +
          '<div class="brand-meta">' +
          '<span class="sse-status" id="sse-status"><span class="dot ' + sseDot + '"></span>' + escapeHtml(sseLabel) + "</span>" +
          "</div>" +
          "</div>" +
          '<div class="sidebar-scroll">' +
          '<div class="nav-section-label">' + escapeHtml(t("navOverviewSection")) + "</div>" +
          '<button class="nav-item ' +
          (insightsActive ? "active" : "") +
          '" data-nav="__insights__">' +
          '<span class="nav-item-main">' +
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="flex-shrink:0">' +
          '<rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor" opacity="0.65"></rect>' +
          '<rect x="6.5" y="5" width="3" height="9" rx="1" fill="currentColor" opacity="0.85"></rect>' +
          '<rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor"></rect>' +
          "</svg>" +
          '<span class="nav-item-label">' + escapeHtml(t("navInsights")) + "</span>" +
          "</span>" +
          "</button>" +
          '<div class="nav-section-label" style="margin-top:12px">' + escapeHtml(t("navCliSection")) + "</div>" +
          (cliItems || '<div class="field-hint" style="padding:6px 8px">' + escapeHtml(t("navNoCli")) + "</div>") +
          '<div class="nav-section-label" style="margin-top:12px">' + escapeHtml(t("navSystemSection")) + "</div>" +
          '<button class="nav-item ' +
          (settingsActive ? "active" : "") +
          '" data-nav="__settings__">' +
          '<span class="nav-item-main">' +
          '<span class="nav-item-label">' + escapeHtml(t("navSettings")) + "</span>" +
          "</span>" +
          '<span class="nav-badges">' +
          globalEnabledBadge +
          "</span>" +
          "</button>" +
          "</div>" +
          '<div class="sidebar-footer-info mono" title="' +
          escapeHtml(state.homeDir) +
          '">' +
          escapeHtml(state.homeDir || "~/.baton") +
          "</div>" +
          "</aside>"
        );
      }

      function renderSettingsView() {
        const proxy = state.draftConfig.proxy;
        const httpErr = validateProxyUrl(proxy.http_proxy, "HTTP Proxy");
        const httpsErr = validateProxyUrl(proxy.https_proxy, "HTTPS Proxy");
        const allErr = validateProxyUrl(proxy.all_proxy, "ALL Proxy");
        const missingGlobalUrl = Boolean(proxy.enabled && !hasGlobalProxyUrl(proxy));

        return (
          '<div class="content-container">' +
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h2 class="card-title">' + escapeHtml(t("settingsTitle")) + "</h2>" +
          '<div class="card-subtitle">' + escapeHtml(t("settingsSubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="field">' +
          '<label class="field-label" for="ui-lang-select">' + escapeHtml(t("languageLabel")) + "</label>" +
          '<select id="ui-lang-select" class="select" style="max-width:240px">' +
          '<option value="zh-CN" ' + (state.lang === "zh-CN" ? "selected" : "") + ">" + escapeHtml(t("langZh")) + "</option>" +
          '<option value="en" ' + (state.lang === "en" ? "selected" : "") + ">" + escapeHtml(t("langEn")) + "</option>" +
          "</select>" +
          '<div class="field-hint" style="margin-top:8px">' + escapeHtml(t("languageHint")) + "</div>" +
          "</div>" +
          "</div>" +

          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h2 class="card-title">' + escapeHtml(t("globalProxyTitle")) + "</h2>" +
          '<div class="card-subtitle">' + escapeHtml(t("globalProxySubtitle")) + "</div>" +
          "</div>" +
          '<label class="toggle">' +
          '<input type="checkbox" id="global-proxy-enabled" ' +
          (proxy.enabled ? "checked" : "") +
          " />" +
          '<span class="toggle-track"><span class="toggle-thumb"></span></span>' +
          "<span>" + escapeHtml(proxy.enabled ? t("enabled") : t("disabled")) + "</span>" +
          "</label>" +
          "</div>" +
          '<div class="notice info" style="margin-bottom:14px">' +
          '<div><strong>' + escapeHtml(t("proxyScopeLabel")) + "</strong>" + escapeHtml(t("proxyScopeBody")) + "</div>" +
          "</div>" +
          '<div id="gp-required-error" class="notice error" style="margin-bottom:12px' +
          (missingGlobalUrl ? "" : ";display:none") +
          '">' +
          (missingGlobalUrl ? escapeHtml(t("globalProxyRequiredError")) : "") +
          "</div>" +
          '<div class="form-grid">' +
          '<div class="field">' +
          '<div class="field-label-row"><label class="field-label" for="gp-http">HTTP Proxy</label></div>' +
          '<input id="gp-http" class="input mono ' + (httpErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(proxy.http_proxy) + '" />' +
          (httpErr ? '<div class="field-error">' + escapeHtml(httpErr) + "</div>" : "") +
          "</div>" +
          '<div class="field">' +
          '<div class="field-label-row">' +
          '<label class="field-label" for="gp-https">HTTPS Proxy</label>' +
          '<button type="button" class="btn btn-sm" id="gp-sync-https">' + escapeHtml(t("syncHttpHttps")) + "</button>" +
          "</div>" +
          '<input id="gp-https" class="input mono ' + (httpsErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(proxy.https_proxy) + '" />' +
          (httpsErr ? '<div class="field-error">' + escapeHtml(httpsErr) + "</div>" : "") +
          "</div>" +
          '<div class="field">' +
          '<div class="field-label-row"><label class="field-label" for="gp-all">ALL Proxy</label></div>' +
          '<input id="gp-all" class="input mono ' + (allErr ? "invalid" : "") + '" type="text" placeholder="socks5h://127.0.0.1:7891" value="' + escapeHtml(proxy.all_proxy) + '" />' +
          (allErr ? '<div class="field-error">' + escapeHtml(allErr) + "</div>" : "") +
          "</div>" +
          '<div class="field">' +
          '<div class="field-label-row"><label class="field-label" for="gp-no">NO_PROXY</label></div>' +
          '<input id="gp-no" class="input mono" type="text" placeholder="localhost,127.0.0.1,.local" value="' + escapeHtml(proxy.no_proxy) + '" />' +
          "</div>" +
          '<div class="field full">' +
          '<div class="field-hint">' + escapeHtml(t("supportedSchemes")) + "</div>" +
          "</div>" +
          "</div>" +
          "</div>" +
          "</div>"
        );
      }

      function renderGlobalProxySummary() {
        const gp = state.draftConfig.proxy;
        if (!gp.enabled) {
          return t("globalProxyDisabledSummary");
        }
        const parts = [];
        if (gp.http_proxy) parts.push("HTTP=" + gp.http_proxy);
        if (gp.https_proxy) parts.push("HTTPS=" + gp.https_proxy);
        if (gp.all_proxy) parts.push("ALL=" + gp.all_proxy);
        if (gp.no_proxy) parts.push("NO_PROXY=" + gp.no_proxy);
        return parts.length
          ? t("globalProxyInheritSummary", { parts: parts.join(" · ") })
          : t("globalProxyEmptySummary");
      }

      function renderCatalogListItems(cliId, profile, modelState, visibleModels) {
        if (modelState.loading) {
          return '<div class="catalog-empty">' + escapeHtml(t("catalogLoading")) + "</div>";
        }
        if (modelState.error && !visibleModels.length) {
          return (
            '<div class="catalog-empty">' +
            '<div style="color:var(--danger);margin-bottom:8px">' + escapeHtml(t("catalogError", { err: modelState.error })) + "</div>" +
            '<button type="button" class="btn btn-sm" id="btn-retry-catalog">' + escapeHtml(t("catalogRetry")) + "</button>" +
            "</div>"
          );
        }
        if (!visibleModels.length) {
          return (
            '<div class="catalog-empty">' +
            '<div style="margin-bottom:8px">' + escapeHtml(t("catalogEmpty")) + "</div>" +
            '<button type="button" class="btn btn-sm" id="btn-retry-catalog">' + escapeHtml(t("catalogFetchNow")) + "</button>" +
            "</div>"
          );
        }
        const query = trimStr(state.catalogSearchByCli[cliId] || "").toLowerCase();
        const filtered = query
          ? visibleModels.filter((m) => {
              const idText = String(m.id || "").toLowerCase();
              const nameText = String(m.display_name || "").toLowerCase();
              return idText.includes(query) || nameText.includes(query);
            })
          : visibleModels;

        if (!filtered.length) {
          return '<div class="catalog-empty">' + escapeHtml(t("catalogNoMatch", { query })) + "</div>";
        }

        return filtered
          .map((model) => {
            const displayName =
              model.display_name && model.display_name !== model.id ? model.display_name : "";
            const pillsHtml = POOLS.map((pool) => {
              const added = Array.isArray(profile[pool.key]) && profile[pool.key].includes(model.id);
              const shortLabel = t(pool.shortKey);
              return (
                '<button type="button" class="pool-quick-pill ' +
                (added ? "added" : "") +
                '" data-catalog-toggle-pool="' +
                pool.key +
                '" data-model-id="' +
                escapeHtml(model.id) +
                '" title="' +
                escapeHtml(added ? t("catalogRemoveTitle", { pool: pool.title }) : t("catalogAddTitle", { pool: pool.title })) +
                '">' +
                (added ? "✓ " : "+ ") +
                escapeHtml(shortLabel) +
                "</button>"
              );
            }).join("");

            return (
              '<div class="catalog-item" draggable="true" data-catalog-model="' +
              escapeHtml(model.id) +
              '">' +
              '<div class="catalog-item-top">' +
              '<span class="drag-handle" title="' + escapeHtml(t("catalogDragHint")) + '">⋮⋮</span>' +
              '<div class="model-name-wrap">' +
              '<span class="model-id">' + escapeHtml(model.id) + "</span>" +
              (displayName ? '<span class="model-display">' + escapeHtml(displayName) + "</span>" : "") +
              "</div>" +
              "</div>" +
              '<div class="catalog-item-pills">' + pillsHtml + "</div>" +
              "</div>"
            );
          })
          .join("");
      }

      function renderCatalogPane(cliId, profile, modelState, visibleModels) {
        const query = state.catalogSearchByCli[cliId] || "";
        return (
          '<div class="catalog-pane">' +
          '<div class="catalog-pane-header">' +
          '<div class="catalog-pane-title">' + escapeHtml(t("catalogTitle")) + ' <span class="badge">' + visibleModels.length + "</span></div>" +
          '<button type="button" class="btn btn-sm" id="btn-catalog-refresh" ' +
          (modelState.loading ? "disabled" : "") +
          ">" +
          escapeHtml(modelState.loading ? t("catalogRefreshing") : t("catalogRefresh")) +
          "</button>" +
          "</div>" +
          '<input id="catalog-search" type="text" class="input catalog-search" placeholder="' + escapeHtml(t("catalogSearchPlaceholder")) + '" value="' +
          escapeHtml(query) +
          '" />' +
          '<div class="catalog-list" id="catalog-list">' +
          renderCatalogListItems(cliId, profile, modelState, visibleModels) +
          "</div>" +
          "</div>"
        );
      }

      function isMaxSubagentsInvalid(maxVal) {
        return (
          maxVal !== "" &&
          (!Number.isInteger(Number(maxVal)) || Number(maxVal) < 1 || Number(maxVal) > 20)
        );
      }

      function renderPoolBox(cliId, pool, profile, allModels, catalogLoaded) {
        const selectedIds = profile[pool.key] || [];
        const modelMap = new Map(allModels.map((m) => [m.id, m]));

        const itemsHtml = selectedIds.length
          ? '<div class="pool-list">' +
            selectedIds
              .map((modelId, index) => {
                const info = modelMap.get(modelId);
                const displayName =
                  info && info.display_name && info.display_name !== modelId
                    ? info.display_name
                    : "";
                const missingInCatalog = catalogLoaded && !info;
                return (
                  '<div class="pool-item" draggable="true" data-pool="' +
                  pool.key +
                  '" data-index="' +
                  index +
                  '" data-model-id="' +
                  escapeHtml(modelId) +
                  '">' +
                  '<div class="pool-item-left">' +
                  '<span class="drag-handle" title="' + escapeHtml(t("poolDragHint")) + '">⋮⋮</span>' +
                  '<span class="priority-rank mono">#' + (index + 1) + "</span>" +
                  '<div class="model-name-wrap">' +
                  '<span class="model-id">' + escapeHtml(modelId) + "</span>" +
                  (displayName
                    ? '<span class="model-display">' + escapeHtml(displayName) + "</span>"
                    : "") +
                  (missingInCatalog
                    ? '<span class="badge warn" title="' + escapeHtml(t("poolMissingTitle")) + '">' + escapeHtml(t("poolMissingBadge")) + "</span>"
                    : "") +
                  "</div>" +
                  "</div>" +
                  '<div class="pool-item-actions">' +
                  '<button type="button" class="btn btn-icon" data-pool-up="' + pool.key + '" data-index="' + index + '" ' + (index === 0 ? "disabled" : "") + ' title="' + escapeHtml(t("moveUp")) + '">↑</button>' +
                  '<button type="button" class="btn btn-icon" data-pool-down="' + pool.key + '" data-index="' + index + '" ' + (index === selectedIds.length - 1 ? "disabled" : "") + ' title="' + escapeHtml(t("moveDown")) + '">↓</button>' +
                  '<button type="button" class="btn btn-icon btn-danger" data-pool-remove="' + pool.key + '" data-index="' + index + '" title="' + escapeHtml(t("remove")) + '">×</button>' +
                  "</div>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : '<div class="pool-empty">' + escapeHtml(t("poolEmpty", { short: t(pool.shortKey) })) + "</div>";

        return (
          '<div class="pool-box" data-drop-pool="' + pool.key + '">' +
          '<div class="pool-header">' +
          "<div>" +
          '<div class="pool-title"><span class="mono">' + pool.title + '</span><span class="badge">' + escapeHtml(t("poolCount", { count: selectedIds.length })) + "</span></div>" +
          '<div class="pool-desc">' + escapeHtml(t(pool.descKey)) + "</div>" +
          "</div>" +
          "</div>" +
          itemsHtml +
          "</div>"
        );
      }

      function renderCliView(adapter) {
        const cliId = adapter.id;
        const profile = state.draftConfig.cli[cliId] || normalizeCliProfile({});
        const modelState = state.modelsByCli[cliId] || { loading: false, models: [], error: null };
        const allModels = Array.isArray(modelState.models) ? modelState.models.filter(Boolean) : [];
        const visibleModels = allModels.filter((m) => !m.hidden);
        const probe = state.probeByCli[cliId] || { status: "idle" };
        const probeRunning = probe.status === "running";

        const maxVal = profile.max_concurrent_subagents;
        const maxInvalid = isMaxSubagentsInvalid(maxVal);

        const cliProxy = profile.proxy || { mode: "inherit" };
        const cliHttpErr = cliProxy.mode === "custom" ? validateProxyUrl(cliProxy.http_proxy, "HTTP Proxy") : null;
        const cliHttpsErr = cliProxy.mode === "custom" ? validateProxyUrl(cliProxy.https_proxy, "HTTPS Proxy") : null;
        const cliAllErr = cliProxy.mode === "custom" ? validateProxyUrl(cliProxy.all_proxy, "ALL Proxy") : null;

        return (
          '<div class="content-container">' +
          // Header Card
          '<div class="card">' +
          '<div class="card-header" style="margin-bottom:0">' +
          "<div>" +
          '<h2 class="card-title">' +
          escapeHtml(adapter.display_name || cliId) +
          '<span class="version-pill mono">' + escapeHtml(cliId) + "</span>" +
          (modelState.version
            ? '<span class="version-pill mono">CLI ' + escapeHtml(modelState.version) + "</span>"
            : "") +
          "</h2>" +
          '<div class="card-subtitle">' +
          escapeHtml(
            modelState.fetchedAt
              ? t("cliLoadedModels", { count: visibleModels.length, time: formatFetchedAt(modelState.fetchedAt) })
              : t("cliClickRefresh"),
          ) +
          "</div>" +
          "</div>" +
          '<div class="header-actions">' +
          '<button type="button" class="btn" id="btn-refresh-models" ' +
          (modelState.loading ? "disabled" : "") +
          ">" +
          escapeHtml(modelState.loading ? t("refreshingModels") : t("refreshModels")) +
          "</button>" +
          '<label class="toggle">' +
          '<input type="checkbox" id="cli-enabled" ' + (profile.enabled ? "checked" : "") + " />" +
          '<span class="toggle-track"><span class="toggle-thumb"></span></span>' +
          "<span>" + escapeHtml(profile.enabled ? t("enabled") : t("disabled")) + "</span>" +
          "</label>" +
          "</div>" +
          "</div>" +
          (modelState.error
            ? '<div class="notice error" style="margin-top:12px">' + escapeHtml(t("modelDiscoverFailed", { err: modelState.error })) + "</div>"
            : "") +
          "</div>" +

          // Concurrency Card
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("capacityTitle")) + ' <span class="badge mono">max_concurrent_subagents</span></h3>' +
          '<div class="card-subtitle">' + escapeHtml(t("capacitySubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="capacity-row">' +
          '<input id="cli-max-subagents" type="number" min="1" max="20" step="1" class="input capacity-input mono ' +
          (maxInvalid ? "invalid" : "") +
          '" placeholder="3" value="' +
          escapeHtml(maxVal === "" ? "" : String(maxVal)) +
          '" />' +
          (adapter.supports_subagent_test
            ? probeRunning
              ? '<button type="button" class="btn btn-danger" id="btn-cancel-probe">' + escapeHtml(t("cancelProbe")) + "</button>"
              : '<button type="button" class="btn" id="btn-start-probe">' + escapeHtml(t("startProbe")) + "</button>"
            : '<span class="field-hint">' + escapeHtml(t("probeUnsupported")) + "</span>") +
          "</div>" +
          '<div id="cli-max-subagents-error" class="field-error" style="margin-top:6px' +
          (maxInvalid ? "" : ";display:none") +
          '">' +
          (maxInvalid ? escapeHtml(t("maxSubagentsError")) : "") +
          "</div>" +
          (probe.status !== "idle" && probe.message
            ? '<div class="notice ' +
              (probe.status === "completed"
                ? "success"
                : probe.status === "failed"
                  ? "error"
                  : probe.status === "cancelled"
                    ? "warning"
                    : "info") +
              '" style="margin-top:10px">' +
              escapeHtml(probe.message) +
              "</div>"
            : "") +
          "</div>" +

          // Work mode model pools
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("workModePoolsTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("workModePoolsSubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="model-workbench">' +
          renderCatalogPane(cliId, profile, modelState, visibleModels) +
          '<div class="pools-stack">' +
          POOLS.map((pool) => renderPoolBox(cliId, pool, profile, allModels, Boolean(modelState.fetchedAt))).join("") +
          "</div>" +
          "</div>" +
          "</div>" +

          // Per-CLI Proxy Card
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("cliProxyTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("cliProxySubtitle")) + "</div>" +
          "</div>" +
          '<button type="button" class="btn btn-sm" id="btn-test-proxy-refresh" ' +
          (modelState.loading ? "disabled" : "") +
          ">" +
          escapeHtml(modelState.loading ? t("testProxyRefreshing") : t("testProxyRefresh")) +
          "</button>" +
          "</div>" +
          '<div style="margin-bottom:12px">' +
          '<div class="segmented" role="radiogroup" aria-label="' + escapeHtml(t("cliProxyTitle")) + '">' +
          '<button type="button" data-cli-proxy-mode="inherit" class="' + (cliProxy.mode === "inherit" ? "active" : "") + '">' + escapeHtml(t("proxyModeInherit")) + "</button>" +
          '<button type="button" data-cli-proxy-mode="custom" class="' + (cliProxy.mode === "custom" ? "active" : "") + '">' + escapeHtml(t("proxyModeCustom")) + "</button>" +
          '<button type="button" data-cli-proxy-mode="direct" class="' + (cliProxy.mode === "direct" ? "active" : "") + '">' + escapeHtml(t("proxyModeDirect")) + "</button>" +
          "</div>" +
          "</div>" +
          (cliProxy.mode === "inherit"
            ? '<div class="notice">' + escapeHtml(renderGlobalProxySummary()) + "</div>"
            : cliProxy.mode === "direct"
              ? '<div class="notice warning">' + escapeHtml(t("proxyDirectNotice")) + "</div>"
              : '<div class="form-grid">' +
                '<div class="field">' +
                '<label class="field-label" for="cp-http">HTTP Proxy</label>' +
                '<input id="cp-http" class="input mono ' + (cliHttpErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(cliProxy.http_proxy || "") + '" />' +
                (cliHttpErr ? '<div class="field-error">' + escapeHtml(cliHttpErr) + "</div>" : "") +
                "</div>" +
                '<div class="field">' +
                '<div class="field-label-row">' +
                '<label class="field-label" for="cp-https">HTTPS Proxy</label>' +
                '<button type="button" class="btn btn-sm" id="cp-sync-https">' + escapeHtml(t("syncHttpHttps")) + "</button>" +
                "</div>" +
                '<input id="cp-https" class="input mono ' + (cliHttpsErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(cliProxy.https_proxy || "") + '" />' +
                (cliHttpsErr ? '<div class="field-error">' + escapeHtml(cliHttpsErr) + "</div>" : "") +
                "</div>" +
                '<div class="field">' +
                '<label class="field-label" for="cp-all">ALL Proxy</label>' +
                '<input id="cp-all" class="input mono ' + (cliAllErr ? "invalid" : "") + '" type="text" placeholder="socks5h://127.0.0.1:7891" value="' + escapeHtml(cliProxy.all_proxy || "") + '" />' +
                (cliAllErr ? '<div class="field-error">' + escapeHtml(cliAllErr) + "</div>" : "") +
                "</div>" +
                '<div class="field">' +
                '<label class="field-label" for="cp-no">NO_PROXY</label>' +
                '<input id="cp-no" class="input mono" type="text" placeholder="localhost,127.0.0.1,.local" value="' + escapeHtml(cliProxy.no_proxy || "") + '" />' +
                "</div>" +
                "</div>") +
          "</div>" +
          "</div>"
        );
      }

      function renderFooter() {
        const dirty = isDirty();
        const errors = validateDraftConfig();
        return (
          '<footer class="sticky-footer">' +
          '<div class="footer-status">' +
          (dirty
            ? '<span class="dot warn"></span><strong style="color:var(--warning)">' + escapeHtml(t("dirtyWarning")) + "</strong>"
            : '<span class="dot on"></span><span style="color:var(--text-secondary)">' + escapeHtml(t("allSaved")) + "</span>") +
          (state.configPath
            ? '<span class="footer-path mono" title="' + escapeHtml(state.configPath) + '">' + escapeHtml(state.configPath) + "</span>"
            : "") +
          "</div>" +
          '<div class="footer-actions">' +
          '<button type="button" class="btn" id="btn-reset" ' + (!dirty || state.saving ? "disabled" : "") + ">" + escapeHtml(t("reset")) + "</button>" +
          '<button type="button" class="btn btn-primary" id="btn-save" ' + (!dirty || state.saving || errors.length ? "disabled" : "") + ">" +
          escapeHtml(state.saving ? t("saving") : t("saveConfig")) +
          "</button>" +
          "</div>" +
          "</footer>"
        );
      }

      function formatCompactTokens(value) {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
        const num = Number(value);
        if (num >= 1000000) return Number((num / 1000000).toFixed(2)) + "M";
        if (num >= 1000) return Number((num / 1000).toFixed(1)) + "K";
        return Math.round(num).toLocaleString();
      }

      function formatUsd(value) {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
        const num = Number(value);
        if (num >= 100) return "$" + num.toFixed(0);
        if (num >= 1) return "$" + num.toFixed(2);
        if (num > 0) return "$" + num.toFixed(3);
        return "$0.00";
      }

      function formatDurationMs(ms) {
        if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "";
        const num = Number(ms);
        if (num < 1000) return Math.round(num) + "ms";
        if (num < 60000) return Number((num / 1000).toFixed(1)) + "s";
        return Math.floor(num / 60000) + "m " + Math.round((num % 60000) / 1000) + "s";
      }

      function computeCacheHitPct(usage) {
        if (!usage || !Number.isFinite(Number(usage.input_tokens)) || Number(usage.input_tokens) <= 0) {
          return null;
        }
        const cached = Number(usage.cached_input_tokens || 0);
        const input = Number(usage.input_tokens);
        return Math.max(0, Math.min(100, Math.round((cached / input) * 100)));
      }

      function getInsightsDistColor(mode, key) {
        if (mode === "tier") {
          if (key === "light") return "var(--success)";
          if (key === "balanced") return "var(--accent)";
          if (key === "flagship") return "var(--warning)";
          return "var(--text-muted)";
        }
        if (key === "execution") return "var(--success)";
        if (key === "implementation") return "var(--accent)";
        if (key === "investigation") return "var(--chart-purple)";
        if (key === "review") return "var(--warning)";
        return "var(--text-muted)";
      }

      function getInsightsDistLabel(mode, key) {
        if (mode === "tier") {
          if (key === "light") return t("insightsTierLight");
          if (key === "balanced") return t("insightsTierBalanced");
          if (key === "flagship") return t("insightsTierFlagship");
          return String(key || "");
        }
        if (key === "execution") return t("insightsModeExecution");
        if (key === "implementation") return t("insightsModeImplementation");
        if (key === "investigation") return t("insightsModeInvestigation");
        if (key === "review") return t("insightsModeReview");
        return key === "unknown" || !key ? t("insightsModeUnknown") : String(key);
      }

      function getInsightStatusInfo(status) {
        if (status === "completed") return { cls: "enabled", label: t("insightsStatusCompleted") };
        if (status === "retry") return { cls: "warn", label: t("insightsStatusRetry") };
        if (status === "failed") return { cls: "direct", label: t("insightsStatusFailed") };
        return { cls: "", label: t("insightsStatusUnknown") };
      }

      function renderInsightsTrendSvg(trend, metric, usageAvailable) {
        const activeMetric = metric === "tokens" && usageAvailable ? "tokens" : "dispatches";
        const rows = Array.isArray(trend) ? trend : [];
        const getLight = (pt) =>
          activeMetric === "tokens" ? Number(pt?.light_tokens || 0) : Number(pt?.light_runs || 0);
        const getHeavy = (pt) =>
          activeMetric === "tokens" ? Number(pt?.heavy_tokens || 0) : Number(pt?.heavy_runs || 0);
        const maxTotal = rows.reduce((max, pt) => Math.max(max, getLight(pt) + getHeavy(pt)), 0);

        if (!rows.length || maxTotal <= 0) {
          return '<div class="insights-empty">' + escapeHtml(t("insightsNoData")) + "</div>";
        }

        const W = 720;
        const H = 190;
        const padL = 48;
        const padR = 16;
        const padT = 14;
        const padB = 28;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;
        const slotW = plotW / rows.length;
        const barW = Math.max(4, Math.min(28, slotW * 0.62));
        const labelStep = Math.max(1, Math.ceil(rows.length / 8));

        const ticks = [0, 0.5, 1]
          .map((ratio) => {
            const val = maxTotal * ratio;
            const y = padT + plotH * (1 - ratio);
            const text =
              activeMetric === "tokens" ? formatCompactTokens(val) : String(Math.round(val));
            return (
              '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="3 3" stroke-width="1"></line>' +
              '<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" fill="var(--text-muted)" font-size="10.5" style="font-variant-numeric:tabular-nums">' +
              escapeHtml(text) +
              "</text>"
            );
          })
          .join("");

        const bars = rows
          .map((pt, i) => {
            const light = Math.max(0, getLight(pt));
            const heavy = Math.max(0, getHeavy(pt));
            const lightH = (light / maxTotal) * plotH;
            const heavyH = (heavy / maxTotal) * plotH;
            const x = padL + i * slotW + (slotW - barW) / 2;
            const lightY = padT + plotH - lightH;
            const heavyY = lightY - heavyH;
            const dayRaw = String(pt?.day || "");
            const dayShort = dayRaw.length >= 10 ? dayRaw.slice(5, 10) : dayRaw;
            const fmtVal = (v) =>
              activeMetric === "tokens" ? formatCompactTokens(v) : String(Math.round(v));
            const tooltip =
              dayRaw +
              " · " +
              t("insightsLegendLight") +
              ": " +
              fmtVal(light) +
              " · " +
              t("insightsLegendHeavy") +
              ": " +
              fmtVal(heavy);
            const showXLabel = i % labelStep === 0 || i === rows.length - 1;

            return (
              "<g>" +
              "<title>" + escapeHtml(tooltip) + "</title>" +
              (lightH > 0
                ? '<rect x="' + x.toFixed(1) + '" y="' + lightY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(1.5, lightH).toFixed(1) + '" rx="' + (heavyH > 0 ? "0" : "2") + '" fill="var(--success)"></rect>'
                : "") +
              (heavyH > 0
                ? '<rect x="' + x.toFixed(1) + '" y="' + heavyY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(1.5, heavyH).toFixed(1) + '" rx="2" fill="var(--accent)"></rect>'
                : "") +
              (showXLabel
                ? '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="var(--text-muted)" font-size="10.5">' + escapeHtml(dayShort) + "</text>"
                : "") +
              "</g>"
            );
          })
          .join("");

        return (
          '<div class="insights-chart-wrap">' +
          '<svg class="insights-chart-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + escapeHtml(t("insightsTrendTitle")) + '">' +
          ticks +
          bars +
          "</svg>" +
          "</div>"
        );
      }

      function renderInsightsView() {
        const ins = state.insights;
        const report = ins.report;
        const kpis = report?.kpis || {
          total_dispatches: 0,
          offload_pct: 0,
          avg_brief_chars: null,
          total_tokens: null,
          worker_tokens: null,
          cached_tokens: null,
          cache_hit_pct: null,
          accepted_rate_pct: null,
          est_saved_pct: null,
          est_saved_usd: null,
        };
        const usageAvailable = Boolean(report?.usage_available);
        const distMode = ins.distMode === "mode" ? "mode" : "tier";
        const trendMetric =
          ins.trendMetric === "tokens" && usageAvailable ? "tokens" : "dispatches";

        // Block 1: Header Bar
        const headerCard =
          '<div class="card">' +
          '<div class="card-header" style="margin-bottom:0">' +
          "<div>" +
          '<h2 class="card-title">' + escapeHtml(t("insightsTitle")) + "</h2>" +
          '<div class="card-subtitle">' +
          escapeHtml(t("insightsSubtitle")) +
          (report?.generated_at
            ? " · " + escapeHtml(t("insightsUpdatedAt", { time: formatFetchedAt(report.generated_at) }))
            : "") +
          "</div>" +
          "</div>" +
          '<div class="insights-toolbar">' +
          '<div class="segmented" role="group" aria-label="Host filter">' +
          '<button type="button" data-insights-host="all" class="' + (ins.host === "all" ? "active" : "") + '">' + escapeHtml(t("insightsHostAll")) + "</button>" +
          '<button type="button" data-insights-host="codex" class="' + (ins.host === "codex" ? "active" : "") + '">' + escapeHtml(t("insightsHostCodex")) + "</button>" +
          '<button type="button" data-insights-host="agy" class="' + (ins.host === "agy" ? "active" : "") + '">' + escapeHtml(t("insightsHostAgy")) + "</button>" +
          "</div>" +
          '<div class="segmented" role="group" aria-label="Time range">' +
          '<button type="button" data-insights-range="7d" class="' + (ins.range === "7d" ? "active" : "") + '">' + escapeHtml(t("insightsRange7d")) + "</button>" +
          '<button type="button" data-insights-range="30d" class="' + (ins.range === "30d" ? "active" : "") + '">' + escapeHtml(t("insightsRange30d")) + "</button>" +
          '<button type="button" data-insights-range="all" class="' + (ins.range === "all" ? "active" : "") + '">' + escapeHtml(t("insightsRangeAll")) + "</button>" +
          "</div>" +
          '<button type="button" class="btn btn-sm" id="btn-insights-refresh" ' + (ins.loading ? "disabled" : "") + ">" +
          escapeHtml(ins.loading ? t("insightsRefreshing") : t("insightsRefresh")) +
          "</button>" +
          "</div>" +
          "</div>" +
          (ins.error
            ? '<div class="notice error" style="margin-top:12px"><span>' +
              escapeHtml(t("insightsLoadError", { err: ins.error })) +
              '</span><button type="button" class="btn btn-sm" id="btn-insights-retry">' +
              escapeHtml(t("insightsRetry")) +
              "</button></div>"
            : "") +
          "</div>";

        if (!report && ins.loading) {
          return (
            '<div class="content-container" id="insights-view">' +
            headerCard +
            '<div class="card"><div class="insights-empty">' + escapeHtml(t("insightsRefreshing")) + "</div></div>" +
            "</div>"
          );
        }

        // Block 2: 4 KPI Cards
        const dispatchesVal = Number(kpis.total_dispatches || 0).toLocaleString();
        const dispatchesSub =
          kpis.accepted_rate_pct !== null && kpis.accepted_rate_pct !== undefined
            ? t("insightsAcceptedRate", { pct: Math.round(kpis.accepted_rate_pct) })
            : t("insightsNoDispatches");
        const dispatchesBadge = usageAvailable
          ? '<span class="badge observed">' + escapeHtml(t("insightsBadgeObserved")) + "</span>"
          : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const hasIsolation = Number(kpis.total_dispatches || 0) > 0 || (report?.runs?.length || 0) > 0;
        const isolationVal = hasIsolation ? Math.round(Number(kpis.offload_pct || 0)) + "%" : "—";
        const isolationSub =
          kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
            ? t("insightsAvgBriefChars", { chars: Math.round(kpis.avg_brief_chars).toLocaleString() })
            : t("insightsIsolationSub");
        const isolationBadge =
          kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
            ? '<span class="badge observed">' + escapeHtml(t("insightsBadgeObserved")) + "</span>"
            : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const rawWorkerTokens =
          kpis.worker_tokens !== null && kpis.worker_tokens !== undefined
            ? kpis.worker_tokens
            : kpis.total_tokens;
        const tokensVal = usageAvailable ? formatCompactTokens(rawWorkerTokens) : "—";
        const tokensSubParts = [];
        if (usageAvailable) {
          if (kpis.cache_hit_pct !== null && kpis.cache_hit_pct !== undefined) {
            tokensSubParts.push(t("insightsCacheHit", { pct: Math.round(kpis.cache_hit_pct) }));
          }
          if (
            kpis.total_tokens !== null &&
            kpis.total_tokens !== undefined &&
            kpis.total_tokens !== rawWorkerTokens
          ) {
            tokensSubParts.push(t("insightsTotalTokensSub", { total: formatCompactTokens(kpis.total_tokens) }));
          }
        }
        const tokensSub = usageAvailable
          ? tokensSubParts.join(" · ") || t("insightsTotalTokensSub", { total: formatCompactTokens(rawWorkerTokens) })
          : t("insightsNoUsageHint");
        const tokensBadge = usageAvailable
          ? '<span class="badge observed">' + escapeHtml(t("insightsBadgeObserved")) + "</span>"
          : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const hasSaving =
          usageAvailable &&
          ((kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined) ||
            (kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined));
        const savingVal = hasSaving
          ? kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined
            ? Math.round(kpis.est_saved_pct) + "%"
            : formatUsd(kpis.est_saved_usd)
          : "—";
        const savingSub = hasSaving
          ? kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined
            ? t("insightsEstSavedUsd", { usd: formatUsd(kpis.est_saved_usd) })
            : t("insightsSavingDesc")
          : t("insightsSavingUnavailable");
        const savingBadge = hasSaving
          ? '<span class="badge estimated">' + escapeHtml(t("insightsBadgeEstimated")) + "</span>"
          : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const kpiGrid =
          '<div class="insights-kpi-grid">' +
          '<div class="kpi-card">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiDispatches")) + "</span>" + dispatchesBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(dispatchesVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(dispatchesSub) + "</div>" +
          "</div>" +
          '<div class="kpi-card">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiIsolation")) + "</span>" + isolationBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(isolationVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(isolationSub) + "</div>" +
          "</div>" +
          '<div class="kpi-card ' + (usageAvailable ? "" : "dimmed") + '">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiTokens")) + "</span>" + tokensBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(tokensVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(tokensSub) + "</div>" +
          "</div>" +
          '<div class="kpi-card ' + (hasSaving ? "" : "dimmed") + '">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiSaving")) + "</span>" + savingBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(savingVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(savingSub) + "</div>" +
          "</div>" +
          "</div>";

        // Block 3: Optional Gentle Tuning Hint Banner
        const hint = report?.tuning_hint;
        const tuningBanner = hint
          ? '<div class="notice info insights-tuning-banner" id="insights-tuning-banner">' +
            "<span>" +
            escapeHtml(
              t("insightsTuningTip", {
                host: hint.host,
                mode: hint.work_mode,
                rate: Math.round(Number(hint.retry_rate_pct || 0)),
                count: Number(hint.sample_count || 0),
              }),
            ) +
            "</span>" +
            '<button type="button" class="btn btn-sm" data-insights-goto-host="' + escapeHtml(hint.host) + '">' +
            escapeHtml(t("insightsConfigureHost", { host: hint.host })) +
            "</button>" +
            "</div>"
          : "";

        // Block 4a: Distribution Card
        const distItemsRaw =
          distMode === "mode"
            ? report?.distribution?.by_mode || []
            : report?.distribution?.by_tier || [];
        const distTotalPct = distItemsRaw.reduce((s, it) => s + Number(it.pct || 0), 0);
        const distTotalRuns = distItemsRaw.reduce((s, it) => s + Number(it.runs || 0), 0);
        const distSegmentsHtml = distItemsRaw
          .filter((it) => Number(it.pct || 0) > 0 || (distTotalPct === 0 && Number(it.runs || 0) > 0))
          .map((it) => {
            const widthPct =
              Number(it.pct || 0) > 0
                ? Number(it.pct)
                : distTotalRuns > 0
                  ? (Number(it.runs || 0) / distTotalRuns) * 100
                  : 0;
            const color = getInsightsDistColor(distMode, it.key);
            const label = getInsightsDistLabel(distMode, it.key);
            return (
              '<div class="insights-dist-seg" style="width:' +
              widthPct.toFixed(1) +
              "%;background:" +
              color +
              '" title="' +
              escapeHtml(label + ": " + Math.round(widthPct) + "%") +
              '"></div>'
            );
          })
          .join("");

        const distLegendsHtml = distItemsRaw.length
          ? '<div class="insights-legend-grid">' +
            distItemsRaw
              .map((it) => {
                const color = getInsightsDistColor(distMode, it.key);
                const label = getInsightsDistLabel(distMode, it.key);
                const pctText = Math.round(Number(it.pct || 0)) + "%";
                const metaParts = [t("insightsRunsCount", { count: Number(it.runs || 0) })];
                if (usageAvailable && Number(it.tokens || 0) > 0) {
                  metaParts.push(t("insightsTokensShort", { tokens: formatCompactTokens(it.tokens) }));
                }
                return (
                  '<div class="insights-legend-card">' +
                  '<div class="insights-legend-head">' +
                  '<span class="insights-legend-title"><span class="insights-legend-dot" style="background:' + color + '"></span>' + escapeHtml(label) + "</span>" +
                  '<span class="tabular-nums">' + escapeHtml(pctText) + "</span>" +
                  "</div>" +
                  '<div class="insights-legend-meta">' + escapeHtml(metaParts.join(" · ")) + "</div>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : "";

        const distCard =
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("insightsDistTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("insightsDistSubtitle")) + "</div>" +
          "</div>" +
          '<div class="segmented" role="group" aria-label="' + escapeHtml(t("insightsDistTitle")) + '">' +
          '<button type="button" data-insights-dist="tier" class="' + (distMode === "tier" ? "active" : "") + '">' + escapeHtml(t("insightsDistByTier")) + "</button>" +
          '<button type="button" data-insights-dist="mode" class="' + (distMode === "mode" ? "active" : "") + '">' + escapeHtml(t("insightsDistByMode")) + "</button>" +
          "</div>" +
          "</div>" +
          (distItemsRaw.length
            ? '<div class="insights-dist-bar">' + distSegmentsHtml + "</div>" + distLegendsHtml
            : '<div class="insights-empty">' + escapeHtml(t("insightsNoData")) + "</div>") +
          "</div>";

        // Block 4b: Native Inline SVG Stacked Trend Chart Card
        const trendCard =
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("insightsTrendTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("insightsTrendSubtitle")) + "</div>" +
          "</div>" +
          '<div class="segmented" role="group" aria-label="' + escapeHtml(t("insightsTrendTitle")) + '">' +
          '<button type="button" data-insights-metric="dispatches" class="' + (trendMetric === "dispatches" ? "active" : "") + '">' + escapeHtml(t("insightsMetricDispatches")) + "</button>" +
          '<button type="button" data-insights-metric="tokens" class="' + (trendMetric === "tokens" ? "active" : "") + '" ' +
          (usageAvailable ? "" : 'disabled title="' + escapeHtml(t("insightsTokensDisabledTip")) + '"') +
          ">" +
          escapeHtml(t("insightsMetricTokens")) +
          "</button>" +
          "</div>" +
          "</div>" +
          '<div class="insights-chart-legend">' +
          '<span class="insights-legend-title"><span class="insights-legend-dot" style="background:var(--success)"></span>' + escapeHtml(t("insightsLegendLight")) + "</span>" +
          '<span class="insights-legend-title"><span class="insights-legend-dot" style="background:var(--accent)"></span>' + escapeHtml(t("insightsLegendHeavy")) + "</span>" +
          (!usageAvailable
            ? '<span class="field-hint">' + escapeHtml(t("insightsTokensDisabledTip")) + "</span>"
            : "") +
          "</div>" +
          renderInsightsTrendSvg(report?.trend || [], trendMetric, usageAvailable) +
          "</div>";

        // Block 4c: Expandable Recent Runs List
        const runs = Array.isArray(report?.runs) ? report.runs : [];
        const runsHtml = runs.length
          ? '<div class="insights-runs-list">' +
            runs
              .map((run) => {
                const expanded = Boolean(ins.expandedRuns[run.id]);
                const runUsage = run.worker_usage || run.usage;
                const cacheHit = computeCacheHitPct(runUsage || run.usage);
                const savedVal =
                  run.saving?.saved_pct !== null && run.saving?.saved_pct !== undefined
                    ? Math.round(run.saving.saved_pct) + "%"
                    : run.saving?.saved_usd !== null && run.saving?.saved_usd !== undefined
                      ? formatUsd(run.saving.saved_usd)
                      : null;
                const durationStr = formatDurationMs(run.elapsed_ms);

                const tasks =
                  Array.isArray(run.tasks) && run.tasks.length > 0
                    ? run.tasks
                    : [
                        ...(run.root_model
                          ? [
                              {
                                id: run.id + ":root",
                                role: "root",
                                model: run.root_model,
                                tier: "flagship",
                                effort: null,
                                status: "completed",
                                note: "",
                                usage: null,
                              },
                            ]
                          : []),
                        {
                          id: run.id + ":worker",
                          role: "worker",
                          model: run.worker_model,
                          tier: run.worker_tier || "balanced",
                          effort: run.effort || null,
                          status: run.accepted ? "completed" : run.retries > 0 ? "retry" : "unknown",
                          note: "",
                          usage: run.worker_usage || run.usage || null,
                        },
                      ];

                const tasksHtml =
                  '<div class="insights-task-tree">' +
                  tasks
                    .map((task) => {
                      const isWorker = task.role === "worker";
                      const st = getInsightStatusInfo(task.status);
                      const taskCache = computeCacheHitPct(task.usage);
                      const taskTokens = task.usage ? formatCompactTokens(task.usage.total_tokens) : "";
                      return (
                        '<div class="insights-task-node ' + (isWorker ? "worker" : "root") + '">' +
                        '<div class="insights-task-left">' +
                        '<span class="badge ' + (isWorker ? "custom" : "") + '">' +
                        escapeHtml(isWorker ? t("insightsRoleWorker") : t("insightsRoleRoot")) +
                        "</span>" +
                        '<span class="mono" style="font-size:12px;font-weight:600">' + escapeHtml(task.model || "—") + "</span>" +
                        '<span class="badge">' + escapeHtml(task.tier || "balanced") + "</span>" +
                        (task.effort ? '<span class="badge mono">' + escapeHtml(task.effort) + "</span>" : "") +
                        '<span class="badge ' + st.cls + '">' + escapeHtml(st.label) + "</span>" +
                        (task.note ? '<span class="field-hint">' + escapeHtml(task.note) + "</span>" : "") +
                        "</div>" +
                        '<div class="insights-task-right">' +
                        (taskTokens ? "<span>" + escapeHtml(taskTokens) + " tok</span>" : "") +
                        (taskCache !== null
                          ? '<span class="badge observed">' + escapeHtml(t("insightsCacheHitShort", { pct: taskCache })) + "</span>"
                          : "") +
                        "</div>" +
                        "</div>"
                      );
                    })
                    .join("") +
                  "</div>";

                const metaItems = [];
                if (run.cwd) metaItems.push(t("insightsMetaCwd") + ": " + run.cwd);
                if (durationStr) metaItems.push(t("insightsMetaElapsed") + ": " + durationStr);
                if (run.brief_chars !== null && run.brief_chars !== undefined) {
                  metaItems.push(t("insightsMetaBrief") + ": " + run.brief_chars + " chars");
                }
                if (run.saving?.baseline_model) {
                  metaItems.push(t("insightsMetaBaseline") + ": " + run.saving.baseline_model);
                }
                if (
                  run.saving?.actual_usd !== null &&
                  run.saving?.actual_usd !== undefined &&
                  run.saving?.baseline_usd !== null &&
                  run.saving?.baseline_usd !== undefined
                ) {
                  metaItems.push(
                    t("insightsCostBreakdown", {
                      actual: formatUsd(run.saving.actual_usd),
                      baseline: formatUsd(run.saving.baseline_usd),
                    }),
                  );
                }

                return (
                  '<div class="insights-run-item">' +
                  '<button type="button" class="insights-run-summary" data-insights-toggle-run="' +
                  escapeHtml(run.id) +
                  '" aria-expanded="' +
                  (expanded ? "true" : "false") +
                  '">' +
                  '<span class="insights-run-left">' +
                  '<span class="insights-run-chevron">' + (expanded ? "▾" : "▸") + "</span>" +
                  '<span class="insights-run-title" title="' + escapeHtml(run.title || run.id) + '">' + escapeHtml(run.title || run.id) + "</span>" +
                  '<span class="badge mono">' + escapeHtml(run.host) + "</span>" +
                  (run.work_mode ? '<span class="badge mono">' + escapeHtml(run.work_mode) + "</span>" : "") +
                  (run.retries > 0
                    ? '<span class="badge warn">' + escapeHtml(t("insightsRetriesBadge", { count: run.retries })) + "</span>"
                    : "") +
                  "</span>" +
                  '<span class="insights-run-right">' +
                  '<span class="mono" style="font-size:11.5px">' + escapeHtml(run.worker_model) + "</span>" +
                  (runUsage ? "<span>" + escapeHtml(formatCompactTokens(runUsage.total_tokens)) + " tok</span>" : "") +
                  (cacheHit !== null
                    ? '<span class="badge observed">' + escapeHtml(t("insightsCacheHitShort", { pct: cacheHit })) + "</span>"
                    : "") +
                  (savedVal !== null
                    ? '<span class="badge estimated">' + escapeHtml(t("insightsSavedShort", { val: savedVal })) + "</span>"
                    : "") +
                  '<span class="field-hint">' + escapeHtml(formatFetchedAt(run.timestamp)) + "</span>" +
                  "</span>" +
                  "</button>" +
                  (expanded
                    ? '<div class="insights-run-detail">' +
                      (metaItems.length
                        ? '<div class="insights-run-meta">' +
                          metaItems.map((m) => '<span class="mono">' + escapeHtml(m) + "</span>").join("") +
                          "</div>"
                        : "") +
                      tasksHtml +
                      "</div>"
                    : "") +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : '<div class="insights-empty">' + escapeHtml(t("insightsNoRuns")) + "</div>";

        const runsCard =
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("insightsRunsTitle")) + ' <span class="badge">' + runs.length + "</span></h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("insightsRunsSubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          runsHtml +
          "</div>";

        return (
          '<div class="content-container" id="insights-view">' +
          headerCard +
          kpiGrid +
          tuningBanner +
          distCard +
          trendCard +
          runsCard +
          "</div>"
        );
      }

      function renderWorkspace() {
        const activeAdapter = state.adapters.find((a) => a.id === state.activeTab);
        const mainHtml =
          state.activeTab === "__insights__"
            ? renderInsightsView()
            : state.activeTab === "__settings__" || !activeAdapter
              ? renderSettingsView()
              : renderCliView(activeAdapter);

        const bannerHtml = state.banner
          ? '<div class="content-container" id="workspace-banner" style="margin-bottom:14px"><div class="notice ' +
            escapeHtml(state.banner.type || "info") +
            '"><span>' +
            escapeHtml(state.banner.text) +
            '</span><button type="button" class="btn btn-sm" id="btn-dismiss-banner">' + escapeHtml(t("dismiss")) + "</button></div></div>"
          : "";

        return (
          '<div class="app-shell">' +
          renderSidebar() +
          '<div class="workspace">' +
          '<main class="workspace-scroll">' +
          bannerHtml +
          mainHtml +
          "</main>" +
          renderFooter() +
          "</div>" +
          "</div>"
        );
      }

      function bindEvents() {
        const root = document.getElementById("app");
        if (!root) return;

        const btnRetry = document.getElementById("btn-retry-load");
        if (btnRetry) btnRetry.onclick = loadInitialState;

        const btnInit = document.getElementById("btn-init");
        if (btnInit) btnInit.onclick = handleInitBaton;

        const btnDismissBanner = document.getElementById("btn-dismiss-banner");
        if (btnDismissBanner) {
          btnDismissBanner.onclick = dismissBanner;
        }

        root.querySelectorAll("[data-nav]").forEach((el) => {
          el.addEventListener("click", () => {
            state.activeTab = el.getAttribute("data-nav");
            render();
            if (state.activeTab === "__insights__") {
              ensureInsightsLoaded();
            } else {
              ensureModelsLoaded(state.activeTab);
            }
          });
        });

        // Insights view bindings
        if (state.activeTab === "__insights__") {
          const btnInsightsRefresh = document.getElementById("btn-insights-refresh");
          if (btnInsightsRefresh) btnInsightsRefresh.onclick = () => fetchInsights(true);

          const btnInsightsRetry = document.getElementById("btn-insights-retry");
          if (btnInsightsRetry) btnInsightsRetry.onclick = () => fetchInsights(true);

          root.querySelectorAll("[data-insights-host]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextHost = btn.getAttribute("data-insights-host");
              if (!nextHost || nextHost === state.insights.host) return;
              state.insights.host = nextHost;
              fetchInsights(true);
            });
          });

          root.querySelectorAll("[data-insights-range]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextRange = btn.getAttribute("data-insights-range");
              if (!nextRange || nextRange === state.insights.range) return;
              state.insights.range = nextRange;
              fetchInsights(true);
            });
          });

          root.querySelectorAll("[data-insights-dist]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextDist = btn.getAttribute("data-insights-dist");
              if (nextDist !== "tier" && nextDist !== "mode") return;
              state.insights.distMode = nextDist;
              render();
            });
          });

          root.querySelectorAll("[data-insights-metric]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextMetric = btn.getAttribute("data-insights-metric");
              if (nextMetric !== "dispatches" && nextMetric !== "tokens") return;
              if (nextMetric === "tokens" && !state.insights.report?.usage_available) return;
              state.insights.trendMetric = nextMetric;
              render();
            });
          });

          root.querySelectorAll("[data-insights-goto-host]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const host = btn.getAttribute("data-insights-goto-host") || "";
              const lower = host.toLowerCase();
              const target =
                state.adapters.find((a) => a.id === host) ||
                state.adapters.find((a) => a.id.toLowerCase() === lower) ||
                state.adapters.find((a) => lower.includes(a.id.toLowerCase())) ||
                state.adapters[0];
              if (!target) return;
              state.activeTab = target.id;
              render();
              ensureModelsLoaded(target.id);
            });
          });

          root.querySelectorAll("[data-insights-toggle-run]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const runId = btn.getAttribute("data-insights-toggle-run");
              if (!runId) return;
              state.insights.expandedRuns[runId] = !state.insights.expandedRuns[runId];
              render();
            });
          });
        }

        const langSelect = document.getElementById("ui-lang-select");
        if (langSelect) {
          langSelect.onchange = (e) => {
            setLanguage(e.target.value);
          };
        }

        const btnReset = document.getElementById("btn-reset");
        if (btnReset) btnReset.onclick = handleResetConfig;

        const btnSave = document.getElementById("btn-save");
        if (btnSave) btnSave.onclick = handleSaveConfig;

        // Global proxy bindings
        const gpEnabled = document.getElementById("global-proxy-enabled");
        if (gpEnabled) {
          gpEnabled.onchange = (e) => {
            state.draftConfig.proxy.enabled = Boolean(e.target.checked);
            render();
          };
        }
        for (const [id, key] of [
          ["gp-http", "http_proxy"],
          ["gp-https", "https_proxy"],
          ["gp-all", "all_proxy"],
          ["gp-no", "no_proxy"],
        ]) {
          const input = document.getElementById(id);
          if (input) {
            input.oninput = (e) => {
              state.draftConfig.proxy[key] = e.target.value;
              updateValidationAndFooterWithoutBlur(input, key, e.target.value);
            };
          }
        }
        const gpSync = document.getElementById("gp-sync-https");
        if (gpSync) {
          gpSync.onclick = () => {
            state.draftConfig.proxy.https_proxy = state.draftConfig.proxy.http_proxy || "";
            render();
          };
        }

        // CLI-specific bindings
        const cliId = state.activeTab;
        const profile =
          cliId && cliId !== "__settings__" && cliId !== "__insights__"
            ? state.draftConfig?.cli?.[cliId]
            : null;
        if (!profile) return;

        const cliEnabled = document.getElementById("cli-enabled");
        if (cliEnabled) {
          cliEnabled.onchange = (e) => {
            profile.enabled = Boolean(e.target.checked);
            render();
          };
        }

        const btnRefresh = document.getElementById("btn-refresh-models");
        if (btnRefresh) btnRefresh.onclick = () => handleRefreshModels(cliId);

        const btnCatalogRefresh = document.getElementById("btn-catalog-refresh");
        if (btnCatalogRefresh) btnCatalogRefresh.onclick = () => handleRefreshModels(cliId);

        const btnTestProxyRefresh = document.getElementById("btn-test-proxy-refresh");
        if (btnTestProxyRefresh) btnTestProxyRefresh.onclick = () => handleRefreshModels(cliId);

        const btnStartProbe = document.getElementById("btn-start-probe");
        if (btnStartProbe) btnStartProbe.onclick = () => handleStartProbe(cliId);

        const btnCancelProbe = document.getElementById("btn-cancel-probe");
        if (btnCancelProbe) btnCancelProbe.onclick = () => handleCancelProbe(cliId);

        const maxInput = document.getElementById("cli-max-subagents");
        if (maxInput) {
          maxInput.oninput = (e) => {
            const val = trimStr(e.target.value);
            const parsed = Number(val);
            profile.max_concurrent_subagents =
              val === "" ? "" : Number.isFinite(parsed) ? parsed : val;
            updateMaxSubagentsValidation(maxInput, profile.max_concurrent_subagents);
          };
        }

        // Per-CLI proxy controls
        root.querySelectorAll("[data-cli-proxy-mode]").forEach((btn) => {
          btn.addEventListener("click", () => {
            profile.proxy.mode = btn.getAttribute("data-cli-proxy-mode") || "inherit";
            render();
          });
        });

        for (const [id, key] of [
          ["cp-http", "http_proxy"],
          ["cp-https", "https_proxy"],
          ["cp-all", "all_proxy"],
          ["cp-no", "no_proxy"],
        ]) {
          const input = document.getElementById(id);
          if (input) {
            input.oninput = (e) => {
              profile.proxy[key] = e.target.value;
              updateValidationAndFooterWithoutBlur(input, key, e.target.value);
            };
          }
        }
        const cpSync = document.getElementById("cp-sync-https");
        if (cpSync) {
          cpSync.onclick = () => {
            profile.proxy.https_proxy = profile.proxy.http_proxy || "";
            render();
          };
        }

        // Pool actions: up/down/remove
        root.querySelectorAll("[data-pool-up]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const poolKey = btn.getAttribute("data-pool-up");
            const index = Number(btn.getAttribute("data-index"));
            movePoolItem(cliId, poolKey, index, index - 1);
          });
        });
        root.querySelectorAll("[data-pool-down]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const poolKey = btn.getAttribute("data-pool-down");
            const index = Number(btn.getAttribute("data-index"));
            movePoolItem(cliId, poolKey, index, index + 1);
          });
        });
        root.querySelectorAll("[data-pool-remove]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const poolKey = btn.getAttribute("data-pool-remove");
            const index = Number(btn.getAttribute("data-index"));
            removePoolItem(cliId, poolKey, index);
          });
        });

        // Catalog search & drag/quick-toggle bindings
        function bindCatalogListEvents() {
          const catalogList = document.getElementById("catalog-list");
          if (!catalogList) return;
          const retryBtn = catalogList.querySelector("#btn-retry-catalog");
          if (retryBtn) retryBtn.addEventListener("click", () => handleRefreshModels(cliId));

          catalogList.querySelectorAll("[data-catalog-toggle-pool]").forEach((btn) => {
            btn.addEventListener("click", (e) => {
              e.stopPropagation();
              const poolKey = btn.getAttribute("data-catalog-toggle-pool");
              const modelId = btn.getAttribute("data-model-id");
              togglePoolItem(cliId, poolKey, modelId);
            });
          });

          catalogList.querySelectorAll(".catalog-item").forEach((item) => {
            item.addEventListener("dragstart", (e) => {
              const modelId = item.getAttribute("data-catalog-model");
              state.dragSource = { type: "catalog", cli: cliId, modelId };
              item.classList.add("dragging");
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "copy";
                e.dataTransfer.setData("text/plain", modelId || "");
              }
            });
            item.addEventListener("dragend", () => {
              state.dragSource = null;
              root.querySelectorAll(".catalog-item, .pool-item, .pool-box").forEach((node) => {
                node.classList.remove("dragging", "drag-over", "pool-drop-active");
              });
            });
          });
        }

        const catalogSearch = document.getElementById("catalog-search");
        if (catalogSearch) {
          catalogSearch.oninput = (e) => {
            state.catalogSearchByCli[cliId] = e.target.value;
            const catalogList = document.getElementById("catalog-list");
            if (catalogList) {
              const modelState = state.modelsByCli[cliId] || { loading: false, models: [], error: null };
              const visibleModels = Array.isArray(modelState.models)
                ? modelState.models.filter((m) => m && !m.hidden)
                : [];
              const prevScrollTop = catalogList.scrollTop;
              catalogList.innerHTML = renderCatalogListItems(cliId, profile, modelState, visibleModels);
              bindCatalogListEvents();
              catalogList.scrollTop = prevScrollTop;
            }
          };
        }
        bindCatalogListEvents();

        // HTML5 Drag & Drop: catalog -> pool, cross-pool, and within-pool reordering
        root.querySelectorAll(".pool-box[data-drop-pool]").forEach((box) => {
          const targetPool = box.getAttribute("data-drop-pool");
          box.addEventListener("dragover", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            if (e.dataTransfer) {
              e.dataTransfer.dropEffect =
                state.dragSource.type === "pool" && state.dragSource.poolKey === targetPool
                  ? "move"
                  : "copy";
            }
            box.classList.add("pool-drop-active");
          });
          box.addEventListener("dragleave", (e) => {
            if (!box.contains(e.relatedTarget)) {
              box.classList.remove("pool-drop-active");
            }
          });
          box.addEventListener("drop", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            box.classList.remove("pool-drop-active");
            const src = state.dragSource;
            state.dragSource = null;
            if (src.type === "catalog") {
              insertPoolItem(cliId, targetPool, src.modelId);
            } else if (src.type === "pool") {
              if (src.poolKey === targetPool) {
                const list = state.draftConfig?.cli?.[cliId]?.[targetPool];
                if (Array.isArray(list) && list.length > 1) {
                  movePoolItem(cliId, targetPool, src.index, list.length - 1);
                }
              } else {
                insertPoolItem(cliId, targetPool, src.modelId);
              }
            }
          });
        });

        root.querySelectorAll(".pool-item").forEach((item) => {
          item.addEventListener("dragstart", (e) => {
            const poolKey = item.getAttribute("data-pool");
            const index = Number(item.getAttribute("data-index"));
            const modelId = item.getAttribute("data-model-id");
            state.dragSource = { type: "pool", cli: cliId, poolKey, index, modelId };
            item.classList.add("dragging");
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = "copyMove";
              e.dataTransfer.setData("text/plain", modelId || "");
            }
          });
          item.addEventListener("dragend", () => {
            state.dragSource = null;
            root.querySelectorAll(".catalog-item, .pool-item, .pool-box").forEach((node) => {
              node.classList.remove("dragging", "drag-over", "pool-drop-active");
            });
          });
          item.addEventListener("dragover", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            const targetPool = item.getAttribute("data-pool");
            if (e.dataTransfer) {
              e.dataTransfer.dropEffect =
                state.dragSource.type === "pool" && state.dragSource.poolKey === targetPool
                  ? "move"
                  : "copy";
            }
            item.classList.add("drag-over");
          });
          item.addEventListener("dragleave", (e) => {
            if (!item.contains(e.relatedTarget)) {
              item.classList.remove("drag-over");
            }
          });
          item.addEventListener("drop", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            e.stopPropagation();
            root.querySelectorAll(".pool-item.drag-over, .pool-box.pool-drop-active").forEach((node) => {
              node.classList.remove("drag-over", "pool-drop-active");
            });
            const targetPool = item.getAttribute("data-pool");
            const targetIndex = Number(item.getAttribute("data-index"));
            const src = state.dragSource;
            state.dragSource = null;
            if (src.type === "catalog") {
              insertPoolItem(cliId, targetPool, src.modelId, targetIndex);
            } else if (src.type === "pool") {
              if (src.poolKey === targetPool) {
                movePoolItem(cliId, targetPool, src.index, targetIndex);
              } else {
                insertPoolItem(cliId, targetPool, src.modelId, targetIndex);
              }
            }
          });
        });
      }

      const PROXY_FIELD_LABELS = {
        http_proxy: "HTTP Proxy",
        https_proxy: "HTTPS Proxy",
        all_proxy: "ALL Proxy",
      };

      function syncGlobalProxyRequiredHint() {
        const el = document.getElementById("gp-required-error");
        if (!el || !state.draftConfig?.proxy) return;
        const missing = Boolean(
          state.draftConfig.proxy.enabled && !hasGlobalProxyUrl(state.draftConfig.proxy),
        );
        el.textContent = missing ? t("globalProxyRequiredError") : "";
        el.style.display = missing ? "" : "none";
      }

      function updateValidationAndFooterWithoutBlur(input, key, value) {
        if (input && key) {
          const label = PROXY_FIELD_LABELS[key];
          const err = label ? validateProxyUrl(value !== undefined ? value : input.value, label) : null;
          input.classList.toggle("invalid", Boolean(err));
          const field = input.closest(".field");
          if (field) {
            let errEl = field.querySelector(".field-error");
            if (err) {
              if (!errEl) {
                errEl = document.createElement("div");
                errEl.className = "field-error";
                field.appendChild(errEl);
              }
              errEl.textContent = err;
            } else if (errEl) {
              errEl.remove();
            }
          }
        }
        syncGlobalProxyRequiredHint();
        syncFooterControls();
      }

      function updateMaxSubagentsValidation(input, maxVal) {
        const invalid = isMaxSubagentsInvalid(maxVal);
        input.classList.toggle("invalid", invalid);
        const errEl = document.getElementById("cli-max-subagents-error");
        if (errEl) {
          errEl.textContent = invalid ? t("maxSubagentsError") : "";
          errEl.style.display = invalid ? "" : "none";
        }
        syncFooterControls();
      }

      function syncFooterControls() {
        const footer = document.querySelector(".sticky-footer");
        if (!footer) return;
        const dirty = isDirty();
        const errors = validateDraftConfig();
        const btnReset = document.getElementById("btn-reset");
        const btnSave = document.getElementById("btn-save");
        if (btnReset) btnReset.disabled = !dirty || state.saving;
        if (btnSave) btnSave.disabled = !dirty || state.saving || errors.length > 0;
        const statusEl = footer.querySelector(".footer-status");
        if (statusEl) {
          statusEl.innerHTML =
            (dirty
              ? '<span class="dot warn"></span><strong style="color:var(--warning)">' + escapeHtml(t("dirtyWarning")) + "</strong>"
              : '<span class="dot on"></span><span style="color:var(--text-secondary)">' + escapeHtml(t("allSaved")) + "</span>") +
            (state.configPath
              ? '<span class="footer-path mono" title="' + escapeHtml(state.configPath) + '">' + escapeHtml(state.configPath) + "</span>"
              : "");
        }
      }

      function render() {
        document.documentElement.lang = state.lang;
        document.title = t("pageTitle", { version: state.version });
        const root = document.getElementById("app");
        if (!root) return;
        if (state.loading) {
          root.innerHTML =
            '<div class="center-screen"><div class="welcome-card"><p style="margin:0;color:var(--text-secondary)">' + escapeHtml(t("loadingState")) + "</p></div></div>";
          return;
        }
        if (state.loadError) {
          root.innerHTML =
            '<div class="center-screen">' +
            '<div class="welcome-card">' +
            '<h2 class="welcome-title" style="margin-top:0">' + escapeHtml(t("connectFailed")) + "</h2>" +
            '<div class="notice error" style="margin:12px 0 18px">' + escapeHtml(state.loadError) + "</div>" +
            '<button type="button" class="btn btn-primary" id="btn-retry-load">' + escapeHtml(t("retryConnect")) + "</button>" +
            "</div>" +
            "</div>";
          bindEvents();
          return;
        }
        if (!state.initialized) {
          lastRenderedTab = null;
          root.innerHTML = renderWelcome();
          bindEvents();
          return;
        }
        const sameTab = lastRenderedTab === state.activeTab;
        const prevSidebarScroll = document.querySelector(".sidebar-scroll")?.scrollTop ?? 0;
        const prevWorkspaceScroll = sameTab
          ? document.querySelector(".workspace-scroll")?.scrollTop ?? 0
          : 0;
        const prevCatalogScroll = sameTab
          ? document.getElementById("catalog-list")?.scrollTop ?? 0
          : 0;
        root.innerHTML = renderWorkspace();
        bindEvents();
        lastRenderedTab = state.activeTab;
        const nextSidebar = document.querySelector(".sidebar-scroll");
        if (nextSidebar && prevSidebarScroll > 0) nextSidebar.scrollTop = prevSidebarScroll;
        if (sameTab) {
          const nextWorkspace = document.querySelector(".workspace-scroll");
          if (nextWorkspace && prevWorkspaceScroll > 0) nextWorkspace.scrollTop = prevWorkspaceScroll;
          const nextCatalog = document.getElementById("catalog-list");
          if (nextCatalog && prevCatalogScroll > 0) nextCatalog.scrollTop = prevCatalogScroll;
        }
      }

      window.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          if (!state.initialized) return;
          e.preventDefault();
          if (state.saving) return;
          const errors = validateDraftConfig();
          if (errors.length) {
            setBanner({ type: "error", text: errors[0] });
            render();
            return;
          }
          if (isDirty()) {
            handleSaveConfig();
          }
        }
      });

      window.addEventListener("beforeunload", (e) => {
        if (state.initialized && isDirty() && !state.saving) {
          e.preventDefault();
          e.returnValue = "";
          return "";
        }
        clearBannerTimer();
        closeEventSource();
      });

      window.addEventListener("pagehide", () => {
        clearBannerTimer();
        closeEventSource();
      });

      connectSse();
      loadInitialState();
    })();
  </script>
</body>
</html>
`;
}
