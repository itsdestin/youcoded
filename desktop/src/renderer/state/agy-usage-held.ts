// agy-usage-held.ts — the Antigravity plan's limits this window last heard (every model group), for screens that open later.
// WHY a tiny store and not each screen's own status:data listener: main sends status:data only when it CHANGES (status-push-gate.ts), so a
// screen that subscribes later (Settings → Cloud providers) would hear nothing until the numbers move, and show none. App hears every push
// from launch and notes them here; the Antigravity card reads them at once. Same shape as agy-notice.ts.
import type { AgyUsage } from '../../shared/agy-usage';

let held: AgyUsage | null = null;
const listeners = new Set<() => void>();

export const subscribeAgyUsageHeld = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getAgyUsageHeld = (): AgyUsage | null => held;

/** The latest numbers: status:data's `agyUsage` (null = none, e.g. signed out), or a fresher reading a screen asked main for. */
export function noteAgyUsage(usage: AgyUsage | null | undefined): void {
  const next = Array.isArray(usage) && usage.length ? usage : null;
  if (JSON.stringify(next) === JSON.stringify(held)) return;
  held = next;
  for (const l of [...listeners]) l();
}

/** Tests only. */
export function resetAgyUsageHeldForTests(): void { held = null; listeners.clear(); }
