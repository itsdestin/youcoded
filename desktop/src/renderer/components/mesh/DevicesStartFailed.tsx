// DevicesStartFailed.tsx — the Devices row when the feature is switched on but could not start (`mesh:state` answers { on: true, startFailed: true }).
// WHY a row and a popup, and nothing else: this is the only place the person could look for their devices, so it is the only place that says so. Everything else (device labels, the chip, pairing) behaves as "off" (mesh-gate.tsx).
// Only a missing password safe is named (`startFailedReason`). Otherwise the cause is NOT known: no invented cause, Report bug and Diagnose, no Try again (nothing in the app can start the Mesh again before the next launch).
import { useEffect, useState } from 'react';
import { Dialog, ErrorState, SettingRow } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useScreenOpen } from '../../shoot-mode';
import { W } from './mesh-words';

const icon = (
  <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="5" width="13" height="10" rx="1.5" /><path d="M6 19h5M8.5 15v4" /><rect x="17" y="9" width="5" height="10" rx="1.2" />
  </svg>
);

export default function DevicesStartFailed({ startOpen = false }: { startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [report, setReport] = useState(false);
  const [noSafe, setNoSafe] = useState(false);
  const [detail, setDetail] = useState<string>();
  useEffect(() => {
    void window.claude.mesh?.state().then((s) => { setNoSafe(s?.startFailedReason === 'no-secret-store'); setDetail(s?.startFailedDetail); }, () => { /* benign: the general words stay */ });
  }, []);
  useScreenOpen('settings/devices', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  return (
    <>
      <SettingRow icon={icon} title={W.rowTitle} description={W.rowStartFailed} onClick={() => setOpen(true)} />
      <Dialog screen="settings/devices" open={open} onClose={() => setOpen(false)} title={W.rowTitle} size="panel">
        <ErrorState title={W.startFailedTitle} explainer={noSafe ? W.noSafeExplainer : W.startFailedExplainer} onReportBug={() => setReport(true)} onDiagnose={() => setReport(true)} />
      </Dialog>
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Devices', ...(detail ? { error: detail } : {}) }} />
    </>
  );
}
