// Which listed plugins cannot run on this computer. Only the integrations list says which systems a plugin
// works on, so a listing is matched to it by the plugin it installs.
import { useEffect, useState } from 'react';
import { useCurrentPlatform } from '../../platform';
import { platformDisplayName } from '../../../shared/platform-display';
import type { IntegrationEntry, SkillEntry } from '../../../shared/types';

// One read for the whole app: every card asks.
let shared: Promise<IntegrationEntry[]> | null = null;
function integrations(): Promise<IntegrationEntry[]> {
  shared ??= Promise.resolve(window.claude?.integrations?.list?.() ?? [])
    .then((rows) => (Array.isArray(rows) ? rows as IntegrationEntry[] : []))
    // benign: not known, so nothing is held back; the next screen asks again
    .catch(() => { shared = null; return [] as IntegrationEntry[]; });
  return shared;
}

/** "macOS" when this entry (or the bundle it belongs to) does not run here; null when it does or nobody says. */
export function useUnsupportedOn(entry: SkillEntry | null): string | null {
  const platform = useCurrentPlatform();
  const [rows, setRows] = useState<IntegrationEntry[]>([]);
  useEffect(() => {
    let live = true;
    void integrations().then((r) => { if (live && r.length) setRows(r); });
    return () => { live = false; };
  }, []);
  if (!entry || !platform) return null;
  const ids = [entry.id, entry.catalog?.partOf?.id];
  const found = rows.find((i) => i.setup?.pluginId && ids.includes(i.setup.pluginId) && i.platforms?.length);
  return found && !found.platforms!.includes(platform as never) ? platformDisplayName(found.platforms![0]) : null;
}
