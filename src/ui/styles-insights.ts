export const UI_STYLES_INSIGHTS = `    /* Insights Dashboard */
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
