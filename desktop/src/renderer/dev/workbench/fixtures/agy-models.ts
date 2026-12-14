// Fake Antigravity model rows for the workbench's `providers.catalog` (same shape main/agy/catalog-rows.ts sends: one row per model FAMILY,
// agy's own ids and display names in agy's own order, `agy.levels` = that family's thinking levels in agy's words, `agy.current` on its default).
const lv = (...v: string[]) => v.map((value) => ({ value, name: value === 'xhigh' ? 'Extra' : value[0].toUpperCase() + value.slice(1) }));
const row = (id: string, label: string, levels: Array<{ value: string; name: string }>, current = false) =>
  ({ id, providerId: 'antigravity', label, agy: { status: 'ready', levels, ...(current ? { current: true, defaultLevel: 'high' } : {}) } });

export const WORKBENCH_AGY_ROWS = [
  row('gemini-4-neon', 'Gemini 4 Neon', lv('low', 'medium', 'high', 'xhigh'), true),
  row('gemini-4-carbon', 'Gemini 4 Carbon', lv('low', 'medium', 'high')),
  row('gemini-4-hydrogen', 'Gemini 4 Hydrogen', lv('low', 'medium', 'high', 'xhigh')),
  row('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', []),
  row('gemini-pro-orchestrator', 'Orchestrator (Carbon)', []),
  row('gemini-pro-orchestrator-argon', 'Orchestrator (Argon)', []),
  row('claude-opus-5-5', 'Claude Opus 5.5', lv('low', 'medium', 'high')),
  row('claude-sonnet-5-5', 'Claude Sonnet 5.5', lv('low', 'medium', 'high')),
];
