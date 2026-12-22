// Fake Antigravity rows for `providers.catalog`, in main/agy/catalog-rows.ts's shape: one row per model
// family, `agy.levels` = its thinking levels, `agy.current` on the default.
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
