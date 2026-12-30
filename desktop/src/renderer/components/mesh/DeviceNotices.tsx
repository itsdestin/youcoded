// "Laptop was added by Phone." / "... removed by ...": the app's own floating notice for a change to the person's devices that this device did not make.
//
// WHY the app's existing "needs you" notice (announce + untilClosed, the same one "We turned off a plugin" and "your settings were reset" use): both are things
// done behind the person's back, which must stay until closed so someone who looks up late still sees them. (Owner, deck 4 Q-13: the current in-app notifications are fine.)
// WHY it asks the engine and acknowledges only AFTER announcing: a notice not yet shown is listed again after a restart; one shown is never listed again. A failed
// acknowledgement means at most one repeat, never a lost notice.
// WHY lazy (loaded by mesh-gate.tsx only when the Mesh is on): people with it off load nothing of this.
import { useEffect, useRef, useState } from 'react';
import { Button, Callout, CARD_LEVEL_2, Dialog, OneJobCard, OneJobText } from '../ui';
import { deviceNoun } from '../../platform';
import { announce } from '../../utils/announce';
import { holdNeedsYouKey, showNeedsYou, closeNeedsYou } from '../../state/floating-notices';
import type { MeshNotice } from '../../../shared/mesh-devices-types';
import { W, clockWords, pairedWords } from './mesh-words';
import { RepairAsk } from './RepairAsk';
import { followMeshState } from './mesh-state';
import { useScreenOpen } from '../../shoot-mode';
import { DirectAsk } from './DirectAsk';

/** A device that followed a join (nobody touched it) says so in a window with the names (mesh deck round 3, Q-14). */
function PairedWindow({ names, onDone }: { names: string[]; onDone: () => void }) {
  return (
    <Dialog open onClose={onDone} size="prompt" title={pairedWords.title} screen="settings/devices-paired">
      <OneJobCard actions={<Button onClick={onDone}>{W.done}</Button>}>
        <OneJobText><p>{pairedWords.lead(deviceNoun())}</p></OneJobText>
        <ul className={`${CARD_LEVEL_2} rounded-lg px-3 py-1.5`}>{names.map((n, i) => <li key={`${i}:${n}`} className="py-1 text-xs text-fg">{n}</li>)}</ul>
      </OneJobCard>
    </Dialog>
  );
}

const CLOCK_NOTICE = 'mesh-clock';

/** The clock box at the top of Devices. While it is on screen the floating notice with the same sentence waits unseen (design-2 S-6 has both). */
export function ClockBox({ skew }: { skew: Parameters<typeof clockWords.line>[0] }) {
  useEffect(() => holdNeedsYouKey(CLOCK_NOTICE), []);
  return <Callout tone="warning" title={clockWords.title}>{clockWords.line(skew)} {skew.own ? clockWords.fixOwn : clockWords.fix}</Callout>;
}

export default function DeviceNotices() {
  const [paired, setPaired] = useState<MeshNotice | null>(null);
  // photo-only build: the window opens by itself from the notice, so the opener has nothing to do
  useScreenOpen('settings/devices-paired', () => undefined);
  // WHY acknowledged when the window is closed, not when it opens: an app closed with it still up shows it again
  const pairedDone = useRef<() => void>(() => undefined);
  pairedDone.current = () => {
    const keys = paired?.keys ?? [];
    setPaired(null);
    void window.claude.mesh?.ackNotices(keys).catch((cause) => console.warn("[mesh] couldn't record that the paired window was seen:", cause instanceof Error ? cause.message : cause));
  };
  useEffect(() => {
    const mesh = window.claude?.mesh;
    if (!mesh?.notices) return undefined;
    let alive = true;
    let busy = false;
    let again = false;
    // The floating notice "This device was removed from your devices ...", while it is on screen. WHY kept: it must close ITSELF once this device has joined a set again; left up it kept
    // saying the device was removed after the person had paired it again.
    let removedNotice = 0;
    const check = async (): Promise<void> => {
      // WHY one pass at a time: a push that arrives while one is being shown asks for one more pass afterwards, so nothing is shown twice.
      if (busy) { again = true; return; }
      busy = true;
      try {
        do {
          again = false;
          const list: MeshNotice[] = await mesh.notices();
          for (const n of list) {
            if (!alive) return;
            if (n.kind === 'followed') { setPaired(n); continue; }
            // The same floating notice `announce(..., { untilClosed: true })` draws (FloatingNotices.routeNotice), made here so its id is known.
            if (n.kind === 'removed-here') removedNotice = showNeedsYou({ message: W.noticeRemovedHere(n.by) });
            else announce(n.kind === 'added' ? W.noticeAdded(n.names, n.by) : W.noticeRemoved(n.names, n.by), { untilClosed: true });
            await mesh.ackNotices(n.keys);
          }
          // WHY its own guard (review fix): this runs on every poke (a device added or removed), and a host with no `state` call, or one whose answer fails, must neither throw nor stop the
          // notices above from being shown; the notice simply stays until the next poke can tell.
          if (removedNotice) {
            let inSet = false;
            try { inSet = !!(await mesh.state?.())?.inSet; } catch (cause) { console.warn("[mesh] couldn't tell whether this device is in a set:", cause instanceof Error ? cause.message : cause); }
            if (inSet) { closeNeedsYou(removedNotice); removedNotice = 0; }
          }
        } while (again && alive);
      } catch (cause) {
        // Not shown now is not lost: the engine lists it again at the next check (the next change or the next start).
        console.warn("[mesh] couldn't check for device notices:", cause instanceof Error ? cause.message : cause);
      } finally { busy = false; }
    };
    // design-2 S-6: the clock notice, the floating one that stays until closed. Shown ONCE per episode (a closed notice does not come back every poke) and closed by itself when the engine stops reporting the gap.
    let clockNotice = 0; let clockShown = false;
    const checkClock = (skew: { peerName: string | null; seconds: number } | undefined): void => {
      if (!alive) return;
      if (skew && !clockShown) { clockShown = true; clockNotice = showNeedsYou({ key: CLOCK_NOTICE, message: `${clockWords.line(skew)} ${clockWords.fix}` }); }
      else if (!skew && clockShown) { clockShown = false; if (clockNotice) { closeNeedsYou(clockNotice); clockNotice = 0; } }
    };
    const offState = followMeshState((s) => checkClock(s?.clockSkew), (cause) => console.warn("[mesh] couldn't read the clock check:", cause instanceof Error ? cause.message : cause));
    void check();
    const off = mesh.onNoticesChanged?.(() => { void check(); });
    return () => { alive = false; off?.(); offState(); };
  }, []);
  // design-2 S-2: the once-per-start window for a phone that must be paired again (draws nothing otherwise)
  return <><RepairAsk /><DirectAsk />{paired && <PairedWindow names={paired.names} onDone={() => pairedDone.current()} />}</>;
}
