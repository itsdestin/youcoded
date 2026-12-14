// Fake Antigravity model rows for the workbench's `providers.catalog` (same shape main/agy/catalog-rows.ts sends: agy's own
// ids and display names, in agy's own order, `agy.current` on its default).
const row = (id: string, label: string, current = false) => ({ id, providerId: 'antigravity', label, agy: { status: 'ready', ...(current ? { current: true } : {}) } });

export const WORKBENCH_AGY_ROWS = [
  row('gemini-4-neon-high', 'Gemini 4 Neon (High)', true),
  row('gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'),
  row('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'),
  row('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'),
  row('claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'),
];
