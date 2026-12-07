export const UI_STYLES_WORKSPACE = `    /* Capacity row */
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
    }`;
