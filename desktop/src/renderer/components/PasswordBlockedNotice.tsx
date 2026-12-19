import { useEffect } from 'react';
import { announcePasswordBlocked } from '../utils/password-blocked-notice';

// Renders nothing. Asks the app once at start-up whether it is blocked from asking for the password (Linux, card #370)
// and raises the heads-up if so. "Once" is the app's side, as with SettingsRepairNotice.
declare const __SHOOT__: boolean;

export default function PasswordBlockedNotice() {
  useEffect(() => {
    if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) return; // the photo build raises it through ToastPractice
    const ask = window.claude?.app?.takePasswordBlocked;
    if (typeof ask !== 'function') return;
    Promise.resolve(ask()).then((blocked) => { if (blocked) announcePasswordBlocked(); }).catch(() => {}); // a failed ask is no notice
  }, []);
  return null;
}
