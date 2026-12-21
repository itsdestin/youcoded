import { describe, expect, it } from 'vitest';
import { openWatchRetrying } from '../../src/main/mesh/open-watch';

describe('showing a moved chat again on the device that runs it now', () => {
  it('waits for a copy that is not listed yet, and opens it when it is', async () => {
    let asks = 0;
    const ok = await openWatchRetrying(async () => (++asks < 4 ? { ok: false as const, reason: 'copy-not-here-yet' } : { ok: true as const }), async () => undefined);
    expect(ok).toBe(true); expect(asks).toBe(4);
  });
  it('keeps asking for about half a minute by default: a copy listed 20 asks (16 s) late still opens (run 11: five seconds ended in an empty window)', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => (++asks < 21 ? { ok: false as const, reason: 'copy-not-here-yet' } : { ok: true as const }), async () => undefined)).toBe(true);
    expect(asks).toBe(21);
  });
  it('stops at once for a reason waiting cannot change', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'device-offline' }; }, async () => undefined)).toBe(false);
    expect(asks).toBe(1);
  });
  it('gives up after its tries when the copy never comes', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'copy-not-here-yet' }; }, async () => undefined, 3)).toBe(false);
    expect(asks).toBe(3);
  });
  it('stops asking once the service has finished', async () => {
    let asks = 0; let finished = false;
    const ok = await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'copy-not-here-yet' }; }, async () => { finished = true; }, 6, () => finished);
    expect(ok).toBe(false); expect(asks).toBe(1);
  });
});

describe('openWatchRetrying names the new tab', () => {
  it('tells the id of the tab that opened, once, and nothing when it never opens', async () => {
    const told: string[] = []; let asks = 0;
    expect(await openWatchRetrying(async () => (++asks < 3 ? { ok: false as const, reason: 'copy-not-here-yet' } : { ok: true as const, sessionId: 'watch-1' }), async () => undefined, 6, () => false, (s) => told.push(s))).toBe(true);
    expect(told).toEqual(['watch-1']);
    const none: string[] = [];
    expect(await openWatchRetrying(async () => ({ ok: false as const, reason: 'device-offline' }), async () => undefined, 6, () => false, (s) => none.push(s))).toBe(false);
    expect(none).toEqual([]);
  });
});

describe('the end-of-tab event of the old tab names the new tab', () => {
  it('endedInto sends the window its own handed-over push naming the old and the new tab', async () => {
    const { AudienceFills } = await import('../../src/main/audience-fill');
    const { RemoteChats } = await import('../../src/main/mesh-remote-chats');
    const { IPC } = await import('../../src/shared/backend-contract');
    const sent: Array<{ w: number; channel: string; args: unknown[] }> = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (w, channel, args) => { sent.push({ w, channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
    rc.endedInto(3, 'old-tab', 'watch-1');
    expect(sent).toEqual([{ w: 3, channel: IPC.SESSION_HANDED_OVER, args: ['old-tab', 'watch-1'] }]);
  });
});

describe('rig M4: the open refused as "gone" right after a hand-over', () => {
  it('waits for the new device to start its session: gone twice, then it opens', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => (++asks < 3 ? { ok: false as const, reason: 'gone' } : { ok: true as const, sessionId: 'w' }), async () => undefined)).toBe(true);
    expect(asks).toBe(3);
  });
  it('but a chat that is really gone is believed after a bounded wait (never forever)', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'gone' }; }, async () => undefined)).toBe(false);
    expect(asks).toBe(16);
  });
});

describe('retries are visible in the log (rig: "no log line when the open retries")', () => {
  it('says the reason and the attempt number each time it asks again, and nothing for the open that works first time', async () => {
    const seen: Array<[string, number]> = []; let asks = 0;
    expect(await openWatchRetrying(async () => (++asks < 3 ? { ok: false as const, reason: 'gone' } : { ok: true as const }), async () => undefined, 6, () => false, undefined, (r, n) => seen.push([r, n]))).toBe(true);
    expect(seen).toEqual([['gone', 1], ['gone', 2]]);
    const none: Array<[string, number]> = [];
    await openWatchRetrying(async () => ({ ok: true as const }), async () => undefined, 6, () => false, undefined, (r, n) => none.push([r, n]));
    expect(none).toEqual([]);
  });
});
