import React from 'react';
import { Select } from '../../components/ui/Select';
import { Toggle } from '../../components/ui/Toggle';
import { getLatency, setLatency } from './mock-shim';
import { SCENARIO_IDS } from './scenarios';

const LATENCIES = [
  { value: '0', label: 'instant' },
  { value: '150', label: '150ms' },
  { value: '2000', label: '2s (slow)' },
];

const VIEWS = [
  { value: 'app', label: 'app' },
  { value: 'tools', label: 'tool gallery' },
  { value: 'compare', label: 'comparisons' },
];




export interface WorkbenchToolbarProps {
  narrow: boolean;
  onNarrow: (v: boolean) => void;
  view: string;
  onView: (v: string) => void;
}

/** Workbench chrome, built from the app's own `components/ui` primitives.
 * 
 * No theme picker: Settings → Appearance is the real one, and this toolbar sits outside App's provider
 * tree. A second ThemeProvider would write the same `<html>` attributes and storage key. */
export function WorkbenchToolbar({ narrow, onNarrow, view, onView }: WorkbenchToolbarProps) {
  const scenario = new URLSearchParams(location.search).get('scenario') ?? 'default';
  const stalled = new URLSearchParams(location.search).get('stalled') === '1';
  const [latency, setLatencyState] = React.useState(String(getLatency()));

  const reloadWith = (key: string, value: string) => {
    const u = new URL(location.href);
    u.searchParams.set(key, value);
    location.assign(u.toString());
  };

  return (
    <div className="shrink-0 flex items-center gap-3 px-3 py-1.5 bg-panel border-b border-edge">
      <span className="text-3xs font-medium text-fg-muted tracking-wider uppercase">
        Workbench
      </span>

      <label className="flex items-center gap-1.5 text-3xs text-fg-muted">
        View
        <Select
          size="sm"
          aria-label="View"
          value={view}
          options={VIEWS}
          onChange={onView}
        />
      </label>

      {/* Scenario reseeds the store, so it reloads: most surfaces have already read their data. */}
      <label className="flex items-center gap-1.5 text-3xs text-fg-muted">
        Scenario
        <Select
          size="sm"
          aria-label="Scenario"
          value={scenario}
          options={SCENARIO_IDS.map((s) => ({ value: s, label: s }))}
          onChange={(next) => reloadWith('scenario', next)}
        />
      </label>

      {/* Fake IPC latency, so loading states get seen. Applies at once: the shim reads it per call. */}
      <label className="flex items-center gap-1.5 text-3xs text-fg-muted">
        Latency
        <Select
          size="sm"
          aria-label="Latency"
          value={latency}
          options={LATENCIES}
          onChange={(next) => { setLatency(Number(next)); setLatencyState(next); }}
        />
      </label>

      {/* Parks the native fixture's turn on the "Provider may have stalled" card. A toggle, so the card is not
          over every scenario; reloads because the timeline is seeded once. */}
      <label className="flex items-center gap-1.5 text-3xs text-fg-muted">
        Stalled turn
        <Toggle
          checked={stalled}
          onChange={(v) => reloadWith('stalled', v ? '1' : '0')}
          aria-label="Stalled turn"
        />
      </label>

      <span className="text-3xs text-fg-muted">
        Themes: Settings → Appearance
      </span>

      <label className="ml-auto flex items-center gap-1.5 text-3xs text-fg-muted">
        Narrow (640px)
        <Toggle checked={narrow} onChange={onNarrow} aria-label="Narrow viewport" />
      </label>
    </div>
  );
}
