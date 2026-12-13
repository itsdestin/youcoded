import { describe, it, expect } from 'vitest';
import { ReplyAwake, COMPUTER_MAX_HOLD_MS, type AwakeBlocker } from './awake';

function rig(maxHoldMs: number | null) {
  const log: string[] = []; let next = 0; let t = 1_000; let running = false; let throws = false;
  const blocker: AwakeBlocker = { start: () => { log.push('start'); return ++next; }, stop: (id) => { log.push(`stop${id}`); } };
  const a = new ReplyAwake({ anyReplyRunning: () => { if (throws) throw new Error('x'); return running; }, blocker, now: () => t, maxHoldMs });
  return { a, log, set: (r: boolean) => { running = r; }, tick: (ms: number) => { t += ms; }, fail: (f: boolean) => { throws = f; } };
}

describe('ReplyAwake', () => {
  it('holds while a reply runs and lets go when it ends', () => {
    const r = rig(COMPUTER_MAX_HOLD_MS);
    r.a.check(); expect(r.log).toEqual([]);
    r.set(true); r.a.check(); r.a.check(); expect(r.log).toEqual(['start']); expect(r.a.holding).toBe(true);
    r.set(false); r.a.check(); expect(r.log).toEqual(['start', 'stop1']); expect(r.a.holding).toBe(false);
  });
  it('takes the hold again for the next reply', () => {
    const r = rig(null);
    r.set(true); r.a.check(); r.set(false); r.a.check(); r.set(true); r.a.check();
    expect(r.log).toEqual(['start', 'stop1', 'start']);
  });
  it('computer: lets go after 2 hours and does not retake it within the same reply', () => {
    const r = rig(COMPUTER_MAX_HOLD_MS);
    r.set(true); r.a.check(); r.tick(COMPUTER_MAX_HOLD_MS - 1); r.a.check(); expect(r.a.holding).toBe(true);
    r.tick(1); r.a.check(); expect(r.a.holding).toBe(false);
    r.tick(5_000); r.a.check(); expect(r.log).toEqual(['start', 'stop1']);
    r.set(false); r.a.check(); r.set(true); r.a.check(); expect(r.log).toEqual(['start', 'stop1', 'start']);
  });
  it('phone: no limit of its own (the phone app has its ceiling)', () => {
    const r = rig(null);
    r.set(true); r.a.check(); r.tick(10 * COMPUTER_MAX_HOLD_MS); r.a.check(); expect(r.a.holding).toBe(true);
  });
  it('a failing look counts as no reply and does not throw', () => {
    const r = rig(null);
    r.set(true); r.a.check(); r.fail(true); expect(() => r.a.check()).not.toThrow(); expect(r.a.holding).toBe(false);
  });
  it('release is harmless twice', () => {
    const r = rig(null); r.set(true); r.a.check(); r.a.release(); r.a.release(); expect(r.log).toEqual(['start', 'stop1']);
  });
});
