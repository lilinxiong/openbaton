/** @jsxImportSource preact */

export function ModelBrandIcon({ modelId, color }: { modelId: string; color: string }) {
  const lower = String(modelId || "").toLowerCase();
  if (lower.includes("gemini") || lower.includes("gemma")) {
    return (
      <svg class="model-brand-icon" style={{ color }} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 1.2c.4 3.4 1.9 5.3 6.8 6.8-4.9 1.5-6.4 3.4-6.8 6.8-.4-3.4-1.9-5.3-6.8-6.8C6.1 6.5 7.6 4.6 8 1.2z" />
      </svg>
    );
  }
  if (lower.includes("gpt") || lower.includes("codex") || /(^|[^a-z])o[134]([-_.]|$)/.test(lower)) {
    return (
      <svg
        class="model-brand-icon"
        style={{ color }}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M8 2.2a2.7 2.7 0 0 1 2.5 1.7l2.2 1.3a2.7 2.7 0 0 1 1 3.7l-1.3 2.2a2.7 2.7 0 0 1-3.7 1L6.5 13.4a2.7 2.7 0 0 1-3.7-1l-1.3-2.2a2.7 2.7 0 0 1 1-3.7l1.3-2.2a2.7 2.7 0 0 1 3.7-1Z" />
        <circle cx="8" cy="8" r="1.9" />
      </svg>
    );
  }
  if (lower.includes("claude")) {
    return (
      <svg
        class="model-brand-icon"
        style={{ color }}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" />
      </svg>
    );
  }
  return <span class="insights-legend-dot" style={{ background: color || "var(--text-muted)" }} />;
}
