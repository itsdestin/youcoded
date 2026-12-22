import { useEffect } from 'react';
import { announceSettingsRepaired } from '../utils/settings-repair-notice';

// Toasts once if the app had to replace a damaged Claude Code settings file (the app hands the fact out once).
// Not in the photo-only build (ToastPractice shows it there).
declare const __SHOOT__: boolean;

export default function SettingsRepairNotice() {
  useEffect(() => {
    if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) return;
    const ask = window.claude?.settings?.takeRepairNotice;
    if (typeof ask !== 'function') return;
    // A failed ask (older host, phone) is just no notice.
    Promise.resolve(ask()).then((n: { backupPath?: string } | null) => {
      if (n?.backupPath) announceSettingsRepaired(n.backupPath);
    }).catch(() => {});
  }, []);
  return null;
}
