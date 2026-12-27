// A background failure is left out of the log only when the service has been stopped for good AND the failure is the kind a stop causes (a store or link closed under it). A live restart, which also marks
// the service "stopped" for a moment, and any other kind of failure after a stop, are still reported.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as reportModule from '../../src/main/report-failure';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });

describe('background failures around a stop', () => {
  it('are reported during a live restart; after a real stop only the closed-under-it kind is left out', async () => {
    const spy = vi.spyOn(reportModule, 'reportFailure');
    W = serviceWorld(['A']);
    const A = await W.boot('A'); await A.svc.createSet();
    const bg = (what: string, e: Error): void => { (A.svc as unknown as { bg(w: string, p: Promise<unknown>): void }).bg(what, Promise.reject(e)); };
    const named = (what: string): boolean => spy.mock.calls.some(([r]) => (r as { what: string }).what === what);
    // while a restart has the service marked "stopped" a failure must still be reported
    const priv = A.svc as unknown as { restartLive(): Promise<void> };
    const restarting = priv.restartLive();
    bg('failure during restart', new Error('store is closed'));
    await restarting;
    await vi.waitFor(() => expect(named('failure during restart')).toBe(true));
    await W.stop('A');
    bg('closed after stop', new Error('store is closed'));
    bg('other after stop', new Error('disk is full'));
    await vi.waitFor(() => expect(named('other after stop')).toBe(true));
    expect(named('closed after stop')).toBe(false);
  }, 120_000);
});
