import { useEffect } from 'react';
import { useSkills } from '../state/skill-context';
import { announcePluginTurnedOff } from '../utils/plugin-off-notice';

// Toasts once per newly turned-off plugin ("once" survives relaunch). Not in the photo-only build, whose practice
// list always has one.
declare const __SHOOT__: boolean;
const KEY = 'youcoded-plugin-off-notified';

export default function PluginTurnedOffNotice() {
  const { installed } = useSkills();
  useEffect(() => {
    if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) return;
    const off = installed.filter((s) => s.blocked).map((s) => s.pluginName ?? s.id);
    if (off.length === 0) return;
    let seen: string[] = [];
    try { seen = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { /* private window: say it again rather than never */ }
    const fresh = off.filter((id) => !seen.includes(id));
    if (fresh.length === 0) return;
    announcePluginTurnedOff();
    try { localStorage.setItem(KEY, JSON.stringify([...new Set([...seen, ...off])])); } catch { /* ignore */ }
  }, [installed]);
  return null;
}
