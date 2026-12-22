// Workbench fake for Settings → Notifications. `?alerts=unsupported` is a computer with nothing to show an alert
// with; `?alerts=failed` refuses the test.
import type { AlertPrefs, AlertSettings } from '../../../../shared/alert-types';

export function createAlertsMock() {
  const mode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('alerts') : null;
  let prefs: AlertPrefs = { replyFinished: true, waiting: true };
  const settings = (): AlertSettings => ({ ...prefs, supported: mode !== 'unsupported' });
  return {
    get: async () => settings(),
    set: async (patch: Partial<AlertPrefs>) => { prefs = { ...prefs, ...patch }; return settings(); },
    test: async () => (mode === 'failed' ? { ok: false, error: 'Notifications are turned off for this app' } : { ok: true }),
  };
}
