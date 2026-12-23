/** @jsxImportSource preact */

export function renderAdapterIcon(adapterId: string) {
  const id = adapterId.toLowerCase();
  if (id === "agy" || id.includes("antigravity") || id.includes("gemini")) {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
        <path
          d="M8 1.5C8.55 5.1 10.9 7.45 14.5 8C10.9 8.55 8.55 10.9 8 14.5C7.45 10.9 5.1 8.55 1.5 8C5.1 7.45 7.45 5.1 8 1.5Z"
          stroke="currentColor"
          stroke-width="1.35"
          stroke-linejoin="round"
          opacity="0.9"
        />
      </svg>
    );
  }
  if (id === "codex" || id.includes("openai")) {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
        <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.9" opacity="0.88" />
        <path d="M8 9.5L11 12L8 14.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" opacity="0.9" />
        <path d="M13 14.5H16.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" opacity="0.9" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="2" y="2.75" width="12" height="10.5" rx="2" stroke="currentColor" stroke-width="1.3" opacity="0.85" />
      <path d="M5 6.4L7.1 8L5 9.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M8.5 9.8H11" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

export function InsightsNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor" opacity="0.65" />
      <rect x="6.5" y="5" width="3" height="9" rx="1" fill="currentColor" opacity="0.85" />
      <rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor" />
    </svg>
  );
}

export function MrNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx="4" cy="4" r="1.75" stroke="currentColor" stroke-width="1.3" />
      <circle cx="4" cy="12" r="1.75" stroke="currentColor" stroke-width="1.3" />
      <circle cx="12" cy="12" r="1.75" stroke="currentColor" stroke-width="1.3" />
      <path d="M4 5.8V10.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
      <path d="M7.5 4H10C11.1 4 12 4.9 12 6V10.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

export function SettingsNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path
        d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
        opacity="0.88"
      />
      <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.9" opacity="0.9" />
    </svg>
  );
}

export function ProvidersNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="2" y="2.5" width="12" height="4" rx="1.2" stroke="currentColor" stroke-width="1.3" opacity="0.88" />
      <rect x="2" y="9.5" width="12" height="4" rx="1.2" stroke="currentColor" stroke-width="1.3" opacity="0.88" />
      <circle cx="4.5" cy="4.5" r="0.8" fill="currentColor" />
      <circle cx="4.5" cy="11.5" r="0.8" fill="currentColor" />
    </svg>
  );
}

export function PluginsNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path
        d="M6.2 2.5C6.2 1.95 6.65 1.5 7.2 1.5C7.75 1.5 8.2 1.95 8.2 2.5V3.5H11C11.83 3.5 12.5 4.17 12.5 5V7.8H13.5C14.05 7.8 14.5 8.25 14.5 8.8C14.5 9.35 14.05 9.8 13.5 9.8H12.5V12.5C12.5 13.33 11.83 14 11 14H8.2V13C8.2 12.45 7.75 12 7.2 12C6.65 12 6.2 12.45 6.2 13V14H3.5C2.67 14 2 13.33 2 12.5V9.8H3C3.55 9.8 4 9.35 4 8.8C4 8.25 3.55 7.8 3 7.8H2V5C2 4.17 2.67 3.5 3.5 3.5H6.2V2.5Z"
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linejoin="round"
        opacity="0.88"
      />
    </svg>
  );
}

export function AboutNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.35" opacity="0.85" />
      <path d="M8 7.2V11.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      <circle cx="8" cy="4.9" r="0.9" fill="currentColor" />
    </svg>
  );
}

export function TraceNavIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M2 3V13M5 4H13M7 8H14M5 12H10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  );
}
