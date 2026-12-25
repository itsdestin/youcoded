import type { SessionCreateResult } from '../../shared/types';
import type { TakeoverDialogPhase } from '../components/takeover-dialog-copy';

/** Shared by the main window and buddy: asks permission for handoff and retries a refused
 *  open. The backend owns admission and cleanup. */
export async function runLeaseTakeoverGate(opts: {
  claudeSessionId: string;
  askTakeover: (device: string, phase: TakeoverDialogPhase) => Promise<boolean>;
  onWarn: (message: string) => void;
  open: () => Promise<SessionCreateResult | null | undefined>;
  onHandoff?: (device: string) => Promise<void>;
}): Promise<Extract<SessionCreateResult, { id: string }> | null> {
  const { claudeSessionId, askTakeover, onWarn, open } = opts;
  const sync = window.claude.syncSpaces;
  // Both a holder seen up front and one found on retry need the same handoff and consent.
  const handoff = async (device: string): Promise<boolean> => {
    if (!await askTakeover(device, 'confirm')) return false;
    // The transfer must get its receipt before a writer opens.
    if (opts.onHandoff) { await opts.onHandoff(device); return false; }
    const result = await sync?.leaseTakeover?.(claudeSessionId);
    if (result?.outcome === 'timeout' || result?.outcome === 'undeliverable') {
      const phase = result.outcome === 'undeliverable' ? 'undeliverable' : 'force';
      if (!await askTakeover(device, phase)) return false;
      const forced = await sync?.leaseForce?.(claudeSessionId);
      if (!forced?.ok) onWarn(`Couldn't confirm the handoff from ${device}.`);
    } else if (result?.outcome === 'error') {
      onWarn(`Couldn't confirm the handoff from ${device}.`);
    }
    return true;
  };

  // Only a failed QUERY permits ordinary offline resume; a failed handoff must not fall
  // through to create.
  const q = await sync?.leaseQuery?.(claudeSessionId).catch(() => undefined);
  if (q?.held && !q.self && !await handoff(q.device || 'another device')) return null;

  // Startup failures are not lease failures.
  let retryDenied = false;
  for (;;) {
    const result = await open();
    if (!result) throw new Error('No session returned by session:create');
    if (result.status !== 'lease-denied') return result;
    const device = result.device || 'another device';
    if (retryDenied) {
      if (!await handoff(device)) return null;
      retryDenied = false;
    } else {
      if (!await askTakeover(device, 'claim-denied')) return null;
      retryDenied = true;
    }
  }
}
