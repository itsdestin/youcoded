import { useEffect } from 'react';
import { announceDamagedFile } from '../utils/settings-repair-notice';

// Tells the person about each damaged file the app replaced. The app hands every one out once per kind of screen.
// Not in the photo-only build (ToastPractice shows it there).
declare const __SHOOT__: boolean;

export default function SettingsRepairNotice() {
  useEffect(() => {
    if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) return;
    const ask = window.claude?.settings?.takeRepairNotice;
    if (typeof ask !== 'function') return;
    // A failed ask (an older computer) is just no notice.
    const askAll = async () => {
      try { for (let n = await ask(); n && ('backupPath' in n || 'copyPath' in n); n = await ask()) announceDamagedFile(n); } catch { /* benign: see above */ }
    };
    void askAll();
    // Many files are first read long after start-up, when the screen that needs them opens.
    const onFocus = () => { void askAll(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  return null;
}
