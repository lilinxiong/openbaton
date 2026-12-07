export const UI_STYLES = `    :root {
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
      :root:not([data-theme="light"]) {
        color-scheme: dark;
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

    :root[data-theme="light"] {
      color-scheme: light;
    }

    :root[data-theme="dark"] {
      color-scheme: dark;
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
      grid-template-columns: 244px minmax(0, 1fr);
      width: 100%;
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
      width: 100%;
      max-width: 980px;
      min-width: 0;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    #insights-view.content-container {
      max-width: none;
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
    .insights-rank-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .insights-rank-row {
      display: grid;
      grid-template-columns: minmax(150px, 230px) minmax(80px, 1fr) auto;
      align-items: center;
      gap: 12px;
      padding: 6px 8px;
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      border: 1px solid var(--border);
    }
    .insights-rank-name {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      font-size: 12px;
      font-weight: 600;
      color: var(--text-primary);
    }
    .insights-rank-name-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .model-brand-icon {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      display: inline-block;
    }
    .insights-rank-track {
      height: 8px;
      border-radius: 999px;
      background: var(--bg-app);
      overflow: hidden;
    }
    .insights-rank-fill {
      height: 100%;
      border-radius: 999px;
      min-width: 3px;
      transition: width 0.2s ease;
    }
    .insights-rank-meta {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 11.5px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .insights-rank-pct {
      font-weight: 650;
      color: var(--text-primary);
      min-width: 34px;
      text-align: right;
    }
    .insights-rank-toggle {
      margin-top: 8px;
      display: flex;
      justify-content: center;
    }
    @media (max-width: 680px) {
      .insights-rank-row {
        grid-template-columns: 1fr auto;
        row-gap: 4px;
      }
      .insights-rank-track {
        grid-column: 1 / -1;
      }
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
      position: relative;
      width: 100%;
      overflow-x: auto;
    }
    .insights-chart-svg {
      width: 100%;
      min-width: 0;
      height: auto;
      display: block;
    }
    .insights-chart-tooltip {
      position: fixed;
      z-index: 999;
      pointer-events: none;
      background: var(--bg-surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      box-shadow: var(--shadow-md);
      padding: 8px 10px;
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--text-primary);
      min-width: 210px;
      max-width: 300px;
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      font-variant-numeric: tabular-nums;
      opacity: 0;
      transform: translateY(2px);
      transition: opacity 0.1s ease, transform 0.1s ease;
    }
    .insights-chart-tooltip.visible {
      opacity: 1;
      transform: translateY(0);
    }
    .insights-chart-tooltip-day {
      font-weight: 600;
      margin-bottom: 4px;
      padding-bottom: 4px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      gap: 10px;
    }
    .insights-chart-tooltip-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      color: var(--text-secondary);
    }
    .insights-chart-tooltip-row strong {
      color: var(--text-primary);
      font-weight: 600;
    }
    .insights-chart-tooltip-models {
      margin: 2px 0 5px 14px;
      padding-left: 8px;
      border-left: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .insights-chart-tooltip-model {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 10.5px;
      color: var(--text-muted);
    }
    .insights-inline-select {
      width: auto;
      padding: 4px 8px;
      font-size: 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--bg-surface);
      color: var(--text-primary);
      cursor: pointer;
    }
    .pref-rows {
      display: flex;
      flex-direction: column;
    }
    .pref-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 12px 0;
      border-top: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .pref-row:first-child {
      border-top: none;
      padding-top: 2px;
    }
    .pref-row-label {
      font-size: 13px;
      font-weight: 500;
      color: var(--text-primary);
    }
    .theme-segmented {
      display: inline-flex;
      align-items: center;
      padding: 3px;
      border-radius: 8px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      gap: 2px;
    }
    .theme-seg-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 11px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--text-secondary);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
    }
    .theme-seg-btn:hover {
      color: var(--text-primary);
    }
    .theme-seg-btn.active {
      background: var(--bg-surface);
      color: var(--text-primary);
      font-weight: 600;
      box-shadow: var(--shadow-sm);
    }
    .theme-seg-icon {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      display: inline-block;
    }
    .insights-pagination {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }
    .insights-pagination-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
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
      flex-wrap: nowrap;
      overflow: hidden;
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
      min-width: 0;
      flex: 0 1 auto;
    }
    .insights-run-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
      font-size: 12px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    @media (max-width: 720px) {
      .insights-run-summary {
        flex-direction: column;
        align-items: flex-start;
        gap: 6px;
      }
      .insights-run-right {
        flex-wrap: wrap;
        white-space: normal;
      }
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
    }`;
