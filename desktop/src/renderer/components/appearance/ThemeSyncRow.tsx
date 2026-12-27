// The one choice about whether the theme is the same on all a person's devices. Off until they turn it on.
import { useEffect, useState } from 'react';
import { SettingRow, Toggle } from '../ui';
import { useMeshPaired } from '../mesh/use-mesh-paired';

export const THEME_SYNC_TITLE = 'Sync theme across devices?';

export function ThemeSyncRow() {
  const paired = useMeshPaired();
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    const take = (p: unknown) => { const v = (p as { themeSync?: unknown } | null)?.themeSync; if (live && typeof v === 'boolean') setOn(v); };
    const appearance = window.claude?.appearance as { get?(): Promise<unknown>; onSync?(cb: (p: unknown) => void): () => void } | undefined;
    void appearance?.get?.().then(take, (cause) => console.warn('[theme-sync] could not read the setting', cause));
    const off = appearance?.onSync?.(take);
    return () => { live = false; off?.(); };
  }, []);
  if (!paired) return null;
  const change = (next: boolean) => { setOn(next); void window.claude.appearance?.set({ themeSync: next }); };
  return <SettingRow variant="item" title={THEME_SYNC_TITLE} control={<Toggle checked={on} onChange={change} aria-label={THEME_SYNC_TITLE} />} />;
}
