import { describe, expect, it } from 'vitest';
import { openWatchRetrying, stillPaired, WatchOpens } from '../../src/main/mesh/open-watch';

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
  it('waits while the new device has not read the hand-over yet (it answers not-hosted)', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => (++asks < 6 ? { ok: false as const, reason: 'not-hosted' } : { ok: true as const }), async () => undefined)).toBe(true);
  });
  it('stops at once for a reason waiting cannot change', async () => {
    let asks = 0;
    expect(await openWatchRetrying(async () => { asks++; return { ok: false as const, reason: 'update-needed' }; }, async () => undefined)).toBe(false);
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
    expect(await openWatchRetrying(async () => ({ ok: false as const, reason: 'update-needed' }), async () => undefined, 6, () => false, (s) => none.push(s))).toBe(false);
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
    expect(sent).toEqual([{ w: 3, channel: IPC.SESSION_REPLACED, args: ['old-tab', 'watch-1'] }]);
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
    expect(asks).toBe(19);
  });
});

describe('a new computer whose program takes a while (two-computer run: the old window gave up after 4 s)', () => {
  it('keeps asking, more slowly, lets the hand-over go on meanwhile, and swaps the tab when the program is up', async () => {
    let asks = 0; const pauses: number[] = []; const swaps: string[] = []; const due: Array<() => void> = [];
    const opens = new WatchOpens({
      open: async () => (++asks <= 9 ? { ok: false as const, reason: 'gone' } : { ok: true as const, sessionId: 'w' }),
      swap: (_w, _old, id) => swaps.push(id), runsHere: () => false, finished: () => false, paired: async () => true,
      after: (ms, fn) => { pauses.push(ms); due.push(fn); return { cancel: () => undefined }; }, log: () => undefined,
    });
    let answered: boolean | undefined;
    void opens.open('native:c', 1, 'old').then((ok) => { answered = ok; });
    for (let i = 0; i < 100 && !swaps.length; i++) { await new Promise((r) => setTimeout(r, 0)); due.shift()?.(); }
    expect(answered).toBe(false);   // not held up for the slow program
    expect(swaps).toEqual(['w']);
    expect(pauses).toEqual([800, 800, 800, 800, 1600, 3200, 6400, 10000, 10000]);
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

describe('the new watch tab names the old tab it replaces (no guessing in the window)', () => {
  it('RemoteChats.show announces the tab with replacesTab when it was told which tab ended', async () => {
    const { watchWorld, settle } = await import('./watch-world');
    const { AudienceFills } = await import('../../src/main/audience-fill');
    const { RemoteChats } = await import('../../src/main/mesh-remote-chats');
    const { IPC } = await import('../../src/shared/backend-contract');
    const w = await watchWorld(['host', 'watcher']); const host = w.devs.host; const watcher = w.devs.watcher;
    host.chat.hosted.set('chat-1', 'claim-1');
    const baseOpen = host.chat.open.bind(host.chat);
    host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1' } }; };
    const sent: Array<{ channel: string; args: unknown[] }> = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push({ channel, args }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
    const showing = rc.show(watcher.watching.client.watch(host.hex, 'chat-1'), { replacesTab: 'old-tab' }); await settle(); await showing;
    const created = sent.find((s) => s.channel === IPC.SESSION_CREATED)!;
    expect((created.args[0] as { id: string; replacesTab?: string }).replacesTab).toBe('old-tab');
  });
});

describe('"Open chat" and the automatic open can never make two tabs for one chat', () => {
  it('the second show of the same chat is refused (id-clash) and announces nothing; the first tab stays the only one', async () => {
    const { watchWorld, settle } = await import('./watch-world');
    const { AudienceFills } = await import('../../src/main/audience-fill');
    const { RemoteChats } = await import('../../src/main/mesh-remote-chats');
    const { IPC } = await import('../../src/shared/backend-contract');
    const w = await watchWorld(['host', 'watcher']); const host = w.devs.host; const watcher = w.devs.watcher;
    host.chat.hosted.set('chat-1', 'claim-1');
    const baseOpen = host.chat.open.bind(host.chat);
    host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1' } }; };
    const sent: Array<{ channel: string }> = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel) => { sent.push({ channel }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
    const first = rc.show(watcher.watching.client.watch(host.hex, 'chat-1'), { replacesTab: 'old-tab' }); await settle(); expect((await first).ok).toBe(true);
    const second = rc.show(watcher.watching.client.watch(host.hex, 'chat-1'), {}); await settle();
    const r = await second;
    expect(r.ok).toBe(false); expect(!r.ok && r.reason).toBe('id-clash');
    expect(sent.filter((s) => s.channel === IPC.SESSION_CREATED)).toHaveLength(1);
    expect(rc.owns('host-session-1')).toBe(true);
  });
});

// Two-computer try F: the new device answered the first ask more than 5 s late ("host-offline"), and the open was never tried again.
describe('a device that cannot be reached for a moment is waited for', () => {
  it.each(['host-offline', 'connecting', 'device-offline'])('%s: asked again until it answers, however long (these do not use up the tries)', async (reason) => {
    let asks = 0; const waited: string[] = [];
    expect(await openWatchRetrying(async () => (++asks < 60 ? { ok: false as const, reason } : { ok: true as const }), async (r) => { waited.push(r ?? ''); }, 3)).toBe(true);
    expect(asks).toBe(60);
    expect(waited[0]).toBe(reason);
  });
});

describe('WatchOpens: the pending open of a chat that moved away', () => {
  const rig = () => {
    const sleeps: Array<{ ms: number; fire: () => void }> = [];
    const swaps: unknown[][] = []; const asks: Array<() => boolean> = [];
    const st = { reply: { ok: false, reason: 'host-offline' } as { ok: true; sessionId: string } | { ok: false; reason: string }, runsHere: false, paired: true };
    const w = new WatchOpens({
      paired: async () => st.paired,
      open: async (_chat, _w, _ended, wanted) => { asks.push(wanted); return st.reply; },
      swap: (...a) => { swaps.push(a); }, runsHere: () => st.runsHere, finished: () => false,
      after: (ms, fn) => { sleeps.push({ ms, fire: fn }); return { cancel: () => undefined }; }, log: () => undefined,
    });
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const tick = async () => { sleeps.shift()?.fire(); await settle(); };
    return { w, st, sleeps, swaps, asks, settle, tick };
  };
  it('says it is still trying, not that it failed, and logs the late opening (a connection cut just after a move)', async () => {
    const lines: string[] = []; const sleeps: Array<() => void> = [];
    let reply: { ok: true } | { ok: false; reason: string } = { ok: false, reason: 'device-offline' };
    const w = new WatchOpens({ paired: async () => true, open: async () => reply, swap: () => undefined, runsHere: () => false, finished: () => false, after: (_ms, fn) => { sleeps.push(fn); return { cancel: () => undefined }; }, log: (e) => lines.push(e) });
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    expect(await w.open('c', 3, 'old')).toBe(false);
    expect(w.pending('c')).toBe(true);
    reply = { ok: true }; sleeps.shift()!(); await settle();
    expect(lines).toContain('handover-watch-opened');
    expect(w.pending('c')).toBe(false);
  });
  it('answers the hand-over at once when unreachable, keeps asking more and more slowly, and swaps the tab when it opens', async () => {
    const r = rig();
    expect(await r.w.open('c', 3, 'old')).toBe(false);          // the hand-over is not held up
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) { waits.push(r.sleeps[0].ms); await r.tick(); }
    expect(waits.slice(0, 3)).toEqual([800, 1600, 3200]);
    expect(Math.max(...waits)).toBe(30_000);
    r.st.reply = { ok: true, sessionId: 'watch-1' };
    await r.tick();
    expect(r.swaps).toEqual([[3, 'old', 'watch-1']]);
    expect(r.sleeps).toEqual([]);
  });
  it('the computer it went to is removed: the old tab keeps waiting and follows once another computer runs the chat', async () => {
    const r = rig();
    r.st.paired = false;
    await r.w.open('c', 3, 'old');
    for (let i = 0; i < 60; i++) await r.tick();   // far past the tries a refusal gets
    expect(r.w.pending('c')).toBe(true);
    r.st.paired = true; r.st.reply = { ok: true, sessionId: 'watch-1' };
    await r.tick();
    expect(r.swaps).toEqual([[3, 'old', 'watch-1']]);
  });
  it('the device coming back on ends the wait at once', async () => {
    const r = rig();
    await r.w.open('c', 3, 'old');
    r.st.reply = { ok: true, sessionId: 'watch-1' };
    r.w.wake(); await r.settle();
    expect(r.swaps).toEqual([[3, 'old', 'watch-1']]);
  });
  it('the person closes the old tab: nothing more is asked, and an answer on its way is not wanted', async () => {
    const r = rig();
    await r.w.open('c', 3, 'old');
    r.w.tabClosed('old'); await r.settle();
    expect(r.asks[0]()).toBe(false);
    await r.tick();
    expect(r.asks.length).toBe(1);
    expect(r.swaps).toEqual([]);
  });
  it('the chat is opened another way, or taken back: the pending open stops and the old tab gives way to that tab', async () => {
    const r = rig();
    await r.w.open('c', 3, 'old');
    r.w.shownHere('c', 'other-tab'); await r.settle();
    expect(r.swaps).toEqual([[3, 'old', 'other-tab']]);
    expect(r.asks[0]()).toBe(false);
    await r.tick();
    expect(r.asks.length).toBe(1);
  });
  it('a late event of the ended session itself changes nothing', async () => {
    const r = rig();
    await r.w.open('c', 3, 'old');
    r.w.shownHere('c', 'old');
    expect(r.swaps).toEqual([]);
    expect(r.asks[0]()).toBe(true);
  });
  it('a chat that runs here again is not asked about again', async () => {
    const r = rig();
    await r.w.open('c', 3, 'old');
    r.st.runsHere = true;
    await r.tick();
    expect(r.asks.length).toBe(1);
  });
  it('an open that was refused is asked again at the next hand-over, even with the same old tab id (a native chat keeps its id)', async () => {
    const r = rig();
    r.st.reply = { ok: false, reason: 'update-needed' };
    expect(await r.w.open('c', 3, 'old')).toBe(false);
    await r.settle();
    r.st.reply = { ok: true, sessionId: 'watch-1' };
    expect(await r.w.open('c', 3, 'old')).toBe(true);
    expect(r.asks.length).toBe(2);
  });
  it('a refused open still gives way to a tab of the chat opened another way', async () => {
    const r = rig();
    r.st.reply = { ok: false, reason: 'update-needed' };
    await r.w.open('c', 3, 'old'); await r.settle();
    r.w.shownHere('c', 'other-tab');
    expect(r.swaps).toEqual([[3, 'old', 'other-tab']]);
  });
  it('stops asking once the device that runs the chat is no longer one of the paired devices, and keeps asking while it is only off', async () => {
    const r = rig();
    r.st.reply = { ok: false, reason: 'device-offline' };
    await r.w.open('c', 3, 'old');
    await r.tick(); await r.tick();
    const whileOff = r.asks.length;
    expect(whileOff).toBeGreaterThan(1);
    r.st.paired = false;
    await r.tick(); await r.tick(); await r.tick();
    expect(r.asks.length).toBe(whileOff);
  });
  it('a chat moved away a second time starts a fresh open for its new old tab', async () => {
    const r = rig();
    await r.w.open('c', 3, 'old');
    await r.w.open('c', 3, 'old-2');
    expect(r.asks[0]()).toBe(false);
    r.st.reply = { ok: true, sessionId: 'watch-1' };
    r.w.wake(); await r.settle();
    expect(r.swaps).toEqual([[3, 'old-2', 'watch-1']]);
  });
});

describe('a watch tab replaced by this device\u2019s own session of the chat', () => {
  const run = async (localId: string) => {
    const { AudienceFills } = await import('../../src/main/audience-fill');
    const { RemoteChats } = await import('../../src/main/mesh-remote-chats');
    const { IPC } = await import('../../src/shared/backend-contract');
    const sent: Array<[string, unknown]> = []; const subs: Array<{ onOpen(r: unknown): void }> = [];
    const proxy = { version: 'v1', hostDevice: 'd', state: 'live', subscribe(l: { onOpen(r: unknown): void }) { subs.push(l); return () => undefined; }, close() { /* nothing to let go */ } };
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push([channel, args[0]]); }, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: () => 'native:s1' });
    const shown = rc.show(proxy as never, {});
    for (const l of [...subs]) l.onOpen({ ok: true, hostSessionId: 's1', before: [], after: [], headSeq: 0 });
    await shown; sent.length = 0;
    rc.closeWatchesOf('native:s1', localId);
    return { sent, IPC };
  };
  it('with its own id, the window is told the tab was replaced', async () => {
    const { sent, IPC } = await run('local-2');
    expect(sent.map((x) => x[0])).toEqual([IPC.SESSION_REPLACED]);
  });
  it('with the SAME id (a native chat), the tab stays and only stops being a watched one: an end-of-tab event would remove the local session\u2019s tab', async () => {
    const { sent, IPC } = await run('s1');
    expect(sent.map((x) => x[0])).toEqual([IPC.SESSION_WATCH_STATE]);
    expect(sent[0][1]).toMatchObject({ sessionId: 's1', state: 'closed' });
  });
});

// The person presses "Open chat" on the old tab while the automatic open of the moved chat is still waiting for the other device: both ask for the same watched copy.
describe('"Open chat" pressed while the automatic open is mid-request', () => {
  it.each(['the automatic open asked first', 'the person asked first'] as const)('%s: one tab is announced, the other ask says only "id-clash", and the old tab still gives way', async (order) => {
    const { AudienceFills } = await import('../../src/main/audience-fill');
    const { RemoteChats } = await import('../../src/main/mesh-remote-chats');
    const { IPC } = await import('../../src/shared/backend-contract');
    const created: unknown[] = []; const swaps: unknown[][] = []; const subs: Array<{ onOpen(r: unknown): void }> = []; let closed = 0;
    const proxy = { version: 'v1', hostDevice: 'd', state: 'live', subscribe(l: { onOpen(r: unknown): void }) { subs.push(l); return () => undefined; }, close() { closed++; } };
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { if (channel === IPC.SESSION_CREATED) created.push(args[0]); }, isLocalSession: () => false, defaultWindowId: () => 7 });
    const opens = new WatchOpens({
      paired: async () => true, open: async (_c, w, ended, wanted) => rc.show(proxy as never, { windowId: w ?? undefined, replacesTab: ended, stillWanted: wanted }),
      swap: (...a) => { swaps.push(a); }, runsHere: () => false, finished: () => false, after: () => ({ cancel: () => undefined }), log: () => undefined,
    });
    // devices-ui.ts openChat without `replacesTab`: the person's own ask, which tells the pending open when it succeeded
    const press = async () => { const r = await rc.show(proxy as never, {}); if (r.ok) opens.shownHere('c', r.sessionId); return r; };
    let person!: ReturnType<typeof press>; let auto!: Promise<boolean>;
    if (order === 'the person asked first') { person = press(); auto = opens.open('c', 3, 'old'); } else { auto = opens.open('c', 3, 'old'); await Promise.resolve(); await Promise.resolve(); person = press(); }
    for (let i = 0; i < 20; i++) await Promise.resolve();
    for (const l of [...subs]) l.onOpen({ ok: true, hostSessionId: 's1', before: [], after: [], headSeq: 0 });
    const [mine] = await Promise.all([person, auto]);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(created.length).toBe(1);
    expect(closed).toBe(0);
    // the old tab is replaced exactly once: by the pending open's swap, or (the person's ask lost) by the same swap the automatic one makes
    expect(swaps).toEqual([[3, 'old', 's1']]);
    if (!mine.ok) expect(mine.reason).toBe('id-clash');   // which the window treats as "already open": no message (App.openMovedChat)
  });
});

describe('is the device a moved chat is on still one of the paired devices', () => {
  const rows = [{ chatId: 'on-b', hostDevice: 'b' }, { chatId: 'unsettled', hostDevice: 'pending' }, { chatId: 'nobody', hostDevice: '' }];
  const member = (d: string) => d === 'a';
  it('no for a chat the list shows on a removed device', () => { expect(stillPaired(rows, 'on-b', member)).toBe(false); expect(stillPaired(rows, 'on-b', () => true)).toBe(true); });
  it('not judged while it is unsettled, unnamed or not listed', () => { for (const c of ['unsettled', 'nobody', 'missing']) expect(stillPaired(rows, c, member)).toBe(true); });
});

describe('RemoteChats.show for an open nobody waits for any more', () => {
  const proxy = () => ({
    version: 'v1', hostDevice: 'd', state: 'live', closed: 0, subs: [] as Array<{ onOpen(r: unknown): void }>,
    subscribe(l: { onOpen(r: unknown): void }) { this.subs.push(l); return () => undefined; }, close() { this.closed++; },
    fill() { for (const l of [...this.subs]) l.onOpen({ ok: true, hostSessionId: 's1', before: [], after: [], headSeq: 0 }); },
  });
  const chats = async () => {
    const { AudienceFills } = await import('../../src/main/audience-fill');
    const { RemoteChats } = await import('../../src/main/mesh-remote-chats');
    const sent: string[] = [];
    return { sent, rc: new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel) => { sent.push(channel); }, isLocalSession: () => false, defaultWindowId: () => 7 }) };
  };
  it('announces no tab and lets the watch go', async () => {
    const { rc, sent } = await chats(); const p = proxy();
    const run = rc.show(p as never, { stillWanted: () => false });
    p.fill();
    expect(await run).toEqual({ ok: false, reason: 'not-wanted' });
    expect(sent).toEqual([]); expect(p.closed).toBe(1);
  });
  it('two opens in flight of one watch: one tab, and the second does not close the first one\u2019s watch', async () => {
    const { rc } = await chats(); const p = proxy();
    const a = rc.show(p as never, {}); const b = rc.show(p as never, {});
    p.fill();
    expect((await a).ok).toBe(true);
    expect(await b).toEqual({ ok: false, reason: 'id-clash', sessionId: 's1' });
    expect(p.closed).toBe(0);
  });
});
