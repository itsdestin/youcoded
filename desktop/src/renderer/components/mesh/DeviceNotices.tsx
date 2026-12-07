// "Laptop was added by Phone." / "... removed by ...": the app's own floating notice for a change to the person's devices that this device did not make.
//
// WHY the app's existing "needs you" notice (announce + untilClosed, the same one "We turned off a plugin" and "your settings were reset" use): both are things
// done behind the person's back, which must stay until closed so someone who looks up late still sees them. (Owner, deck 4 Q-13: the current in-app notifications are fine.)
// WHY it asks the engine and acknowledges only AFTER announcing: a notice not yet shown is listed again after a restart; one shown is never listed again. A failed
// acknowledgement means at most one repeat, never a lost notice.
// WHY lazy (loaded by mesh-gate.tsx only when the Mesh is on): people with it off load nothing of this.
import { useEffect } from 'react';
import { announce } from '../../utils/announce';
import type { MeshNotice } from '../../../shared/mesh-devices-types';
import { W } from './mesh-words';

export default function DeviceNotices() {
  useEffect(() => {
    const mesh = window.claude?.mesh;
    if (!mesh?.notices) return undefined;
    let alive = true;
    let busy = false;
    let again = false;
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
            announce(n.kind === 'added' ? W.noticeAdded(n.names, n.by) : n.kind === 'removed-here' ? W.noticeRemovedHere(n.by) : W.noticeRemoved(n.names, n.by), { untilClosed: true });
            await mesh.ackNotices(n.keys);
          }
        } while (again && alive);
      } catch (cause) {
        // Not shown now is not lost: the engine lists it again at the next check (the next change or the next start).
        console.warn("[mesh] couldn't check for device notices:", cause instanceof Error ? cause.message : cause);
      } finally { busy = false; }
    };
    void check();
    const off = mesh.onNoticesChanged?.(() => { void check(); });
    return () => { alive = false; off?.(); };
  }, []);
  return null;
}
