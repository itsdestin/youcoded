// Another device asks for a chat this device is running (main/conversations/takeover.ts). This device must stop its writer, put the
// final turn where the other device will pull it, tell its own screens the chat moved, tear the session down and only then give up the
// lease. ORDER is the whole point: mirror before release, stop before release. Collaborators are fakes that log into one list; the two
// "real native" cases drive a real NativeSessionHost over an on-disk store.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { createHolderTakeover } from '../src/main/conversations/takeover';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

const ESC = '\x1b';
const FROM = { deviceId: 'dev-b', device: 'Laptop-B' };
const SNAP = '88e7c065-15db-43d5-8576-00d13b145c8a';

/** Every fake logs a label into `order`, so a test asserts WHICH steps ran and in WHAT order. */
function makeDeps(opts: { live?: string[]; providers?: Record<string, string>; map?: Record<string, string>; flushRejects?: boolean } = {}) {
  const order: string[] = [];
  const live = new Set(opts.live ?? []);
  const providers = new Map(Object.entries(opts.providers ?? {}));
  const sessionIdMap = new Map(Object.entries(opts.map ?? {}));
  return {
    order, sessionIdMap,
    getProvider: (id: string) => providers.get(id),
    // WHY every dep is present: an absent dep throws into a best-effort catch and the test goes green on a teardown that never ran.
    quiesceNative: vi.fn(async (id: string) => { order.push(`quiesce:${id}`); }),
    sessionManager: {
      getSession: (id: string) => (live.has(id) ? { id } : undefined),
      // A native session has no PTY, so ESC does nothing there: the handoff has to branch on the holder's kind.
      sendInput: vi.fn((id: string, t: string) => { if (providers.get(id) === 'native') return false; order.push(`interrupt:${id}:${t === ESC ? 'ESC' : t}`); return true; }),
      destroySession: vi.fn((id: string) => { order.push(`destroy:${id}`); return true; }),
    } as any,
    leaseClient: { release: vi.fn(async (sid: string) => { order.push(`release:${sid}`); }) } as any,
    flushSessionToSpace: vi.fn(async (cid: string) => { order.push(`flush:${cid}`); if (opts.flushRejects) throw new Error('flush blew up'); }),
    pushMoved: vi.fn((did: string, device?: string) => { order.push(`push:${did}:${device ?? ''}`); }),
    destroyNative: vi.fn(async (did: string) => { order.push(`destroyNative:${did}`); }),
    // A takeover means the conversation moved, so it stops being "open here" (an ordinary destroy must not untrack).
    untrackWelcomeBack: vi.fn((did: string) => { order.push(`untrack:${did}`); }),
    endQuiesceNative: vi.fn(),
  };
}
type D = ReturnType<typeof makeDeps>;
const take = (d: D, id: string, from: typeof FROM | undefined = FROM) => createHolderTakeover(d as any)(id, from);
/** One holder's whole expected handoff, in order. */
const handoff = (did: string, cid: string, how: 'ESC' | 'native', device = 'Laptop-B') => [
  how === 'ESC' ? `interrupt:${did}:ESC` : `quiesce:${did}`, `flush:${cid}`, `push:${did}:${device}`, `destroyNative:${did}`, `destroy:${did}`, `untrack:${did}`, `release:${cid}`,
];

describe('handing a chat to another device', () => {
  it.each([
    ['a Claude Code chat: ESC to its terminal', { live: ['d1'], map: { d1: 'c1', other: 'c-other' } }, handoff('d1', 'c1', 'ESC')],
    ['a native chat: quiesced, never sent a terminal ESC', { live: ['n1'], providers: { n1: 'native' }, map: { n1: 'c1' } }, handoff('n1', 'c1', 'native')],
  ])('%s, then flush, tell screens, tear down, release', async (_n, setup, expected) => {
    const d = makeDeps(setup as any);
    await take(d, 'c1');
    expect(d.order).toEqual(expected);
    expect(d.sessionManager.sendInput).toHaveBeenCalledTimes(expected[0].startsWith('interrupt') ? 1 : 0); // and the stray other mapping was not touched
  });

  it('stops every holder of one chat before its single flush, and tears each down natively before the session record', async () => {
    // WHY: a create + resume pair leaves two live ids on one chat; handling only the first left a silent second writer.
    const d = makeDeps({ live: ['nat', 'cc', 'cc2'], providers: { nat: 'native' }, map: { nat: 'c1', cc: 'c1', cc2: 'c1' } });
    d.destroyNative.mockImplementation(async (id: string) => { await new Promise((r) => setImmediate(r)); d.order.push(`destroyNative:${id}`); }); // really async (one event-loop turn, no timer): an un-awaited call would reorder
    await take(d, 'c1');
    const at = (s: string) => d.order.indexOf(s);
    expect(d.sessionManager.sendInput).not.toHaveBeenCalledWith('nat', ESC);
    for (const stop of ['quiesce:nat', 'interrupt:cc:ESC', 'interrupt:cc2:ESC']) expect(at(stop)).toBeGreaterThanOrEqual(0), expect(at(stop)).toBeLessThan(at('flush:c1'));
    for (const id of ['nat', 'cc', 'cc2']) {
      expect(d.pushMoved).toHaveBeenCalledWith(id, 'Laptop-B');
      expect(at(`push:${id}:Laptop-B`)).toBeLessThan(at(`destroy:${id}`)); // told while the session still exists, so the banner can attach
      expect(at(`destroyNative:${id}`)).toBeGreaterThanOrEqual(0);
      expect(at(`destroy:${id}`)).toBeGreaterThan(at(`destroyNative:${id}`));
      expect(at('release:c1')).toBeGreaterThan(at(`destroy:${id}`)); // stop the writer BEFORE giving the lease up
    }
    expect(at('release:c1')).toBeGreaterThan(at('flush:c1'));      // MIRROR before release
    expect(d.flushSessionToSpace).toHaveBeenCalledTimes(1);          // keyed on the chat, not per holder
    expect(d.leaseClient.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nobody holds it here', { live: [] }, 'c-ghost'],
    ['a stale mapping to a session no longer live', { live: [], map: { dead: 'c-ghost' } }, 'c-ghost'],
  ])('only releases the lease when %s (nothing to stop, flush, announce or untrack)', async (_n, setup, cid) => {
    const d = makeDeps(setup as any);
    await take(d, cid, undefined);
    expect(d.order).toEqual([`release:${cid}`]);
  });

  it('refuses to hand the lease away under an Antigravity holder — no Escape byte stands in for its stop', async () => {
    const deps = makeDeps({ live: ['agy-1'], providers: { 'agy-1': 'antigravity' }, map: { 'agy-1': 'claude-agy' } });
    await take(deps, 'claude-agy');
    expect(deps.sessionManager.sendInput).not.toHaveBeenCalled();
    expect(deps.leaseClient.release).not.toHaveBeenCalled();
    expect(deps.sessionManager.destroySession).not.toHaveBeenCalled();
  });

  // Each step is its own try/catch: a failure in the wrong place stops before the lease is given away; in a harmless place it carries on.
  const OK = ['interrupt:d1:ESC', 'flush:c1', 'push:d1', 'destroyNative:d1', 'destroy:d1', 'untrack:d1'];
  it.each([
    ['the flush fails', { flushRejects: true }, () => ({}), ['interrupt:d1:ESC', 'flush:c1'], false],
    ['the native stop fails', { providers: { d1: 'native' } }, () => ({ quiesceNative: vi.fn(async () => { throw new Error('quiesce blew up'); }) }), [], false],
    ['telling the screens throws', {}, (d: D) => ({ pushMoved: vi.fn((id: string) => { d.order.push(`push:${id}`); throw new Error('ws send failed'); }) }), [...OK, 'release:c1'], true],
    ['the harness teardown fails', {}, () => ({ destroyNative: vi.fn(async () => { throw new Error('harness teardown blew up'); }) }), ['interrupt:d1:ESC', 'flush:c1', 'push:d1:X'], false],
    ['releasing the lease fails', {}, (d: D) => ({ leaseClient: { release: vi.fn(async () => { d.order.push('release:c1'); throw new Error('release failed'); }) } }), [...OK.map((o) => (o === 'push:d1' ? 'push:d1:X' : o)), 'release:c1'], true],
  ] as const)('never throws when %s, and gives the lease away only once the writer is gone', async (_n, setup: any, patch: any, expected, lastStepRan) => {
    const d = makeDeps({ live: ['d1'], map: { d1: 'c1' }, ...setup });
    Object.assign(d, patch(d));
    await expect(take(d, 'c1', { deviceId: 'x', device: 'X' })).resolves.toBeUndefined();
    expect(d.order).toEqual(expected);
    expect(d.leaseClient.release).toHaveBeenCalledTimes(lastStepRan ? 1 : 0);
  });

  it('keeps the native chat sending when the handoff stops before the lease is released, but not after', async () => {
    // WHY: a quiesced native session refuses sends until destroyed; one the handoff failed to move is still this device's and must get them back.
    const stuck = makeDeps({ live: ['nat'], providers: { nat: 'native' }, map: { nat: 'c1' } });
    stuck.destroyNative.mockImplementation(async () => { throw new Error('destroy failed'); });
    await take(stuck, 'c1');
    expect(stuck.leaseClient.release).not.toHaveBeenCalled();
    expect(stuck.endQuiesceNative).toHaveBeenCalledWith('nat');

    // The indexOf guard: a Claude Code holder that fails first must not cost the (later) native holder its sends.
    const mixed = makeDeps({ live: ['cc-first', 'nat-second'], providers: { 'nat-second': 'native' }, map: { 'cc-first': 'c1', 'nat-second': 'c1' } });
    mixed.sessionManager.destroySession = vi.fn((id: string) => id !== 'cc-first');
    await take(mixed, 'c1');
    expect(mixed.leaseClient.release).not.toHaveBeenCalled();
    expect(mixed.endQuiesceNative).toHaveBeenCalledWith('nat-second');

    const early = makeDeps({ live: ['nat'], providers: { nat: 'native' }, map: { nat: 'c1' } }); // an escape between quiesce and release
    const log = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { if (String(m).includes('flushing to space')) throw new Error('boom'); });
    try { await take(early, 'c1'); } finally { log.mockRestore(); }
    expect(early.leaseClient.release).not.toHaveBeenCalled();
    expect(early.endQuiesceNative).toHaveBeenCalledWith('nat');

    const done = makeDeps({ live: ['nat'], providers: { nat: 'native' }, map: { nat: 'c1' } }); // after a release it is not ours to reopen
    await take(done, 'c1');
    expect(done.endQuiesceNative).not.toHaveBeenCalled();
  });
});

describe('a real native chat mid-turn is handed over', () => {
  // A slow trickling stream so a turn is in flight when the takeover lands (the window quiesce() must close).
  const CHUNKS = [
    { type: 'stream-start', warnings: [] }, { type: 'text-start', id: 'p1' }, { type: 'text-delta', id: 'p1', delta: 'Working' }, { type: 'text-end', id: 'p1' },
    { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } } },
  ];
  const slow = () => new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: CHUNKS as any, initialDelayInMs: 15, chunkDelayInMs: 15 }) }) }) as any;
  async function rig(nativeId: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-holder-'));
    const store = new SessionStore(new NativeHome(root));
    const host = new NativeSessionHost(store, async () => slow(), async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null);
    await host.create({ sessionId: nativeId, cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    const d = makeDeps({ live: [nativeId], providers: { [nativeId]: 'native' }, map: { [nativeId]: nativeId } });
    d.quiesceNative.mockImplementation((id: string) => host.quiesce(id));
    d.destroyNative.mockImplementation((id: string) => host.destroy(id));
    d.endQuiesceNative.mockImplementation((id: string) => host.endQuiesce(id));
    return { root, store, host, d, types: () => store.readEvents(nativeId, root).map((e) => e.type), cleanup: async () => { await host.destroyAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } };
  }

  it('settles the interrupted turn before the flush, never runs the queued message, and appends nothing after', async () => {
    const r = await rig('nat-real');
    const appends: string[] = [];
    const realAppend = r.store.append.bind(r.store);
    vi.spyOn(r.store, 'append').mockImplementation(async (cwd, event) => { appends.push(event.type); return realAppend(cwd, event); });
    const midStream = new Promise<void>((res) => { r.host.on('transcript-event', (e) => { if (e.type === 'assistant-text') res(); }); });
    r.host.send('nat-real', 'first');
    r.host.send('nat-real', 'queued-survivor');
    await midStream;
    let atFlush: string[] = [];
    r.d.flushSessionToSpace.mockImplementation(async () => { atFlush = r.types(); });
    await take(r.d, 'nat-real');
    // WHY at flush time: the space must receive the final bytes, so the turn is already interrupted and on disk before the flush runs.
    expect(atFlush).toContain('user-message');
    expect(atFlush).toContain('user-interrupt');
    expect(atFlush).not.toContain('turn-complete');
    const after = appends.length;
    // settle: no stray stream chunk may append once the handoff is over.
    await new Promise((res) => setTimeout(res, 120));
    expect(appends).toHaveLength(after);
    expect(r.store.readEvents('nat-real', r.root).filter((e) => e.type === 'user-message' && e.data.text === 'queued-survivor')).toHaveLength(0);
    await r.cleanup();
  });

  it('refuses a send made during the flush or the release, so no turn runs here after the handoff began', async () => {
    const r = await rig('nat-flush');
    let duringFlush: unknown, duringRelease: unknown;
    r.d.flushSessionToSpace.mockImplementation(async () => { duringFlush = r.host.send('nat-flush', 'mid-flush'); });
    r.d.leaseClient.release.mockImplementation(async () => { duringRelease = r.host.send('nat-flush', 'mid-release'); });
    await take(r.d, 'nat-flush');
    expect(duringFlush).toEqual({ status: 'failed', reason: 'not-live' });
    expect(duringRelease).toEqual({ status: 'failed', reason: 'not-live' });
    expect(r.types()).not.toContain('user-message');
    expect(r.d.endQuiesceNative).not.toHaveBeenCalled(); // destroyed, nothing to lift
    await r.cleanup();
  });
});

describe('handing over with a verified receipt for the other device', () => {
  /** Verified-receipt deps: a pinned source snapshot and a captured writer; `writer` overrides what the watcher reports. */
  const pinned = (d: D, extra: Record<string, unknown> = {}, writer: Record<string, unknown> = {}) => ({
    ...d, senderDeviceId: 'sender', pinSnapshot: () => ({ active: () => true, release: vi.fn() }), protectUnsafe: vi.fn(),
    captureWriter: () => ({ provider: 'claude', sessionId: 'c1', transcriptPath: '/tmp/c1.jsonl', projectCwd: '/tmp', persisted: () => true, current: () => true, ...writer }),
    ...extra,
  }) as any;
  const REQ = { deviceId: 'requester', device: 'Other' };

  it('holds the source pinned until the terminal is proven stopped, then publishes once, before releasing the lease', async () => {
    const d = makeDeps({ live: ['cc'], map: { cc: 'c1' } });
    let exit!: (r: { status: 'stopped' | 'unknown' }) => void;
    const stop = new Promise<{ status: 'stopped' | 'unknown' }>((res) => { exit = res; });
    let pin = true; let ended = false;
    const publish = vi.fn(async (_c, _w, stopped: () => boolean, current: () => boolean) => {
      expect(stopped()).toBe(true); expect(current()).toBe(true); expect(pin).toBe(true); // evidence is only valid while pinned and proven
      d.order.push('publish'); return { status: 'published' as const, receipt: {} as any };
    });
    const deps = pinned(d, {
      pinSnapshot: () => ({ active: () => pin, release: () => { pin = false; } }),
      captureWriter: () => ({ provider: 'claude', sessionId: 'c1', transcriptPath: '/tmp/c1.jsonl', projectCwd: '/tmp', persisted: () => ended, current: () => true }),
      publishSnapshot: publish, syncPublished: vi.fn(async () => {}),
      sessionManager: { ...d.sessionManager, getSession: (id: string) => ended ? undefined : d.sessionManager.getSession(id),
        stopSessionForHandoff: vi.fn(async () => { const r = await stop; ended = true; return r; }) },
    });
    const transfer = createHolderTakeover(deps)('c1', REQ, SNAP);
    await vi.waitFor(() => expect(deps.sessionManager.stopSessionForHandoff).toHaveBeenCalled());
    expect(publish).not.toHaveBeenCalled(); expect(d.leaseClient.release).not.toHaveBeenCalled();
    exit({ status: 'stopped' }); await transfer;
    expect(publish).toHaveBeenCalledTimes(1);
    expect(pin).toBe(false);
    expect(d.order.indexOf('publish')).toBeLessThan(d.order.indexOf('release:c1'));
    expect(d.untrackWelcomeBack).toHaveBeenCalledWith('cc'); // a handed-off Claude Code chat is not re-offered as "open here"
  });

  it.each(['rotate', 'competitor'])('refuses a receipt when the writer %s while stopping', async (change) => {
    const d = makeDeps({ live: ['cc'], map: { cc: 'c1' } });
    let stop!: () => void;
    const held = new Promise<void>((res) => { stop = res; });
    let rotated = false;
    const publish = vi.fn();
    const deps = pinned(d, {
      publishSnapshot: publish,
      captureWriter: () => ({ provider: 'claude', sessionId: 'c1', transcriptPath: '/tmp/c1.jsonl', projectCwd: '/tmp', persisted: () => true, current: () => change === 'competitor' || !rotated }),
      sessionManager: { ...d.sessionManager,
        getSession: (id: string) => (id === 'cc' && rotated ? undefined : id === 'new' && change === 'competitor' && rotated ? { id: 'new' } : d.sessionManager.getSession(id)),
        stopSessionForHandoff: async () => { await held; return { status: 'stopped' as const }; } },
    });
    const task = createHolderTakeover(deps)('c1', REQ, SNAP);
    await vi.waitFor(() => expect(d.pushMoved).toHaveBeenCalled());
    if (change === 'competitor') d.sessionIdMap.set('new', 'c1'); else d.sessionIdMap.delete('cc');
    rotated = true; stop(); await task;
    expect(publish).not.toHaveBeenCalled();
    expect(deps.protectUnsafe).toHaveBeenCalledWith('c1');
  });

  it('keeps authority, protects the chat and sends no receipt when the exit is unproven; a failing sync is not a failed stop', async () => {
    const unknown = makeDeps({ live: ['cc'], map: { cc: 'c1' } });
    const publish = vi.fn();
    const deps = pinned(unknown, { publishSnapshot: publish, sessionManager: { ...unknown.sessionManager, stopSessionForHandoff: async () => ({ status: 'unknown' as const }) } }, { persisted: () => false });
    await createHolderTakeover(deps)('c1', REQ, SNAP);
    expect(deps.protectUnsafe).toHaveBeenCalledWith('c1');
    expect(publish).not.toHaveBeenCalled();
    expect(unknown.leaseClient.release).not.toHaveBeenCalled();
    expect(unknown.untrackWelcomeBack).toHaveBeenCalledWith('cc'); // giving up the writer is untracked proven or not

    const n = makeDeps({ live: ['native'], providers: { native: 'native' }, map: { native: 'c1' } });
    let stopped = false;
    const sync = vi.fn(async () => { throw new Error('offline'); });
    const pub = vi.fn(async () => ({ status: 'published' as const, receipt: {} as any }));
    await createHolderTakeover(pinned(n, { destroyNative: async () => { stopped = true; }, publishSnapshot: pub, syncPublished: sync,
      sessionManager: { ...n.sessionManager, getSession: () => (stopped ? undefined : { id: 'native' }) } }, { provider: 'native', persisted: () => stopped }))('c1', REQ, SNAP);
    expect(pub).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(n.leaseClient.release).toHaveBeenCalledWith('c1');
    expect(n.endQuiesceNative).not.toHaveBeenCalled(); // a completed handoff lifts no refusal
    expect(n.untrackWelcomeBack).toHaveBeenCalledWith('native');
  });

  it('a native writer that could not be destroyed keeps the lease, is protected and gets its sends back; a repeated request with no live writer mints no receipt', async () => {
    const d = makeDeps({ live: ['nat'], providers: { nat: 'native' }, map: { nat: 'c1' } });
    const deps = pinned(d, { destroyNative: async () => { throw new Error('destroy failed'); } }, { provider: 'native', persisted: () => false });
    await createHolderTakeover(deps)('c1', REQ);
    expect(d.quiesceNative).toHaveBeenCalledWith('nat');
    expect(deps.protectUnsafe).toHaveBeenCalledWith('c1');
    expect(d.leaseClient.release).not.toHaveBeenCalled();
    expect(d.endQuiesceNative).toHaveBeenCalledWith('nat');

    const gone = makeDeps({ live: [] });
    const publish = vi.fn();
    await createHolderTakeover({ ...gone, senderDeviceId: 'sender', publishSnapshot: publish, pinSnapshot: vi.fn(), captureWriter: vi.fn() } as any)('c1', REQ, SNAP);
    expect(publish).not.toHaveBeenCalled();
    expect(gone.leaseClient.release).toHaveBeenCalledWith('c1');
  });
});
