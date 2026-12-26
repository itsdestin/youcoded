import { describe, it, expect, afterEach, vi } from 'vitest';
import { SessionRecords } from '../src/main/session-record';
import { openSession, type NativeLive, type OpenDeps } from '../src/main/session-open';
import { reduceAgySide, type AgySideState } from '../src/renderer/state/agy-side-store';
import { type TranscriptPageResult } from '../src/shared/types';
import { findChannel } from '../src/main/ipc/channel-table';
import { bindSessionOps } from '../src/main/ipc/session';
import { AudienceFills } from '../src/main/audience-fill';
import { WindowRegistry } from '../src/main/window-registry';

// session:open (main/session-open.ts): the ONE answer every screen is filled from (one-core R5-2).
describe('opening a session', () => {
  const S = 's1';
  const user = (n: number, text = 'hi') => ({ sessionId: S, type: 'user-message', uuid: `m${n}`, timestamp: n, data: { text } });
  const delta = (n: number, text: string) => ({ sessionId: S, type: 'assistant-text', uuid: `d${n}`, timestamp: n, data: { text, partId: 'text-0' } });
  const ask = (id: string, type = 'PermissionRequest') => ({ type, sessionId: S, payload: { _requestId: id, tool_name: 'Bash' }, timestamp: 1 });
  const closed = (id: string, type = 'PermissionResolved', reason?: string) => ({ type, sessionId: S, payload: { _requestId: id, ...(reason ? { _reason: reason } : {}) }, timestamp: 2 });
  const page = (n = 1): TranscriptPageResult => ({ events: Array.from({ length: n }, (_, i) => ({ sessionId: S, type: 'user-message', uuid: `p${i}`, timestamp: i, data: { text: `old ${i}` } })) as any, cursor: null, hasMore: false });

  function deps(records: SessionRecords, over: Partial<OpenDeps> = {}): OpenDeps {
    return { records, knows: () => true, page: async () => page(), native: () => null, ...over };
  }
  const ok = (r: any) => { expect(r.ok).toBe(true); return r; };

  describe('openSession: a session the computer does not run', () => {
    it('is "gone", and never creates a record for an id it made up', async () => {
      const r = new SessionRecords();
      const reply: any = await openSession(deps(r, { knows: () => false }), { sessionId: 'nope' });
      expect(reply).toMatchObject({ ok: false, gone: true });
      expect(r.has('nope')).toBe(false);
    });
    it('is "gone" for a session that already ended (a late ask cannot revive it)', async () => {
      const r = new SessionRecords();
      r.begin(S); r.drop(S);
      expect(await openSession(deps(r), { sessionId: S })).toMatchObject({ ok: false, gone: true });
    });
    it('refuses a request that names no conversation', async () => {
      expect(await openSession(deps(new SessionRecords()), { sessionId: '' as any })).toMatchObject({ ok: false });
    });
  });

  describe('openSession: a first open (page)', () => {
    it('answers with the record\'s recent past first, the page, then what only memory holds', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'transcript:event', user(1));
      for (let i = 0; i < 50; i++) r.note(S, 'transcript:event', delta(i, 'w '));
      r.note(S, 'hook:event', ask('a1'));
      const reply = ok(await openSession(deps(r), { sessionId: S }));
      expect(reply.resume).toBe('page');
      expect(reply.epoch).toBe(r.epochOf(S));
      expect(reply.headSeq).toBe(52);
      expect(reply.before.map((p: any) => p.payload.uuid)).toEqual(['m1', 'd0']);       // the 50 deltas are ONE entry
      expect((reply.before[1].payload as any).data.text).toBe('w '.repeat(50));
      expect(reply.page.events).toHaveLength(1);
      expect(reply.after.map((p: any) => p.type)).toEqual(['hook:event', 'transcript:event', 'hook:replay-complete']);
      expect(reply.after[2].payload).toEqual({ sessionId: S, pendingRequestIds: ['a1'] });
      expect(reply.facts).toEqual({ working: true });   // sync-fix3: attention was sent and never applied, so it is no longer sent
    });

    it('samples the head BEFORE the page is read, so anything that happens during the read is above it', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'transcript:event', user(1));
      let release!: () => void;
      const slow = new Promise<void>((res) => { release = res; });
      const pending = openSession(deps(r, { page: async () => { await slow; return page(); } }), { sessionId: S });
      r.note(S, 'transcript:event', delta(2, 'during the read'));     // arrives while the page is being read
      release();
      const reply = ok(await pending);
      expect(reply.headSeq).toBe(1);                                  // the event during the read is NOT counted as included
      expect(reply.before.map((p: any) => p.payload.uuid)).toEqual(['m1']);
    });

    it('an Antigravity chat tells a late screen its model, level, mode, context size and commands, each as last said', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const say = (update: Record<string, unknown>) => r.note(S, 'agy:side-update', { sessionId: S, update });
      const config = (level: string) => ({ kind: 'config', family: { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, levels: [], level, mode: 'plan', modes: [] });
      say(config('low')); say({ kind: 'mode', currentModeId: 'default' }); say({ kind: 'commands', commands: [{ name: 'goal' }] });
      say({ kind: 'usage', used: 0, size: 1000 }); say({ kind: 'usage', used: 400 }); say(config('high'));
      say({ kind: 'plan', entries: [] }); say({ kind: 'unknown', updateKind: 'x' });
      const reply = ok(await openSession(deps(r), { sessionId: S }));
      const sides = reply.after.filter((p: any) => p.type === 'agy:side-update').map((p: any) => p.payload);
      expect(sides.every((p: any) => p.sessionId === S)).toBe(true);
      const drawn = sides.reduce((side: AgySideState, p: any) => reduceAgySide(side, p.update), { commands: [], plan: [] });
      expect(drawn).toMatchObject({ modeId: 'plan', config: { family: { name: 'Gemini 4 Neon' }, level: 'high' }, usage: { used: 400, size: 1000 }, commands: [{ name: 'goal' }] });
      expect(sides.map((p: any) => p.update.kind).sort()).toEqual(['commands', 'config', 'mode', 'usage']);
    });

    it('a message Antigravity turned down is not in a late screen\'s answer, and nothing else is lost with it', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'transcript:event', user(1));
      r.note(S, 'transcript:event', delta(2, 'working on it'));
      r.note(S, 'transcript:event', user(3, 'also do this'));
      const before = r.stats().tailBytes;
      r.note(S, 'agy:side-update', { sessionId: S, update: { kind: 'message-undelivered', uuid: 'm3', text: 'also do this' } });
      const reply = ok(await openSession(deps(r), { sessionId: S }));
      expect(reply.before.map((p: any) => p.payload.uuid)).toEqual(['m1', 'd2']);
      expect(JSON.stringify(reply.after)).not.toContain('also do this');
      expect(r.stats().tailBytes).toBeLessThan(before);
      expect(reply.facts).toEqual({ working: true }); // the turn it tried to join still runs
    });

    it('an idle Claude Code session reports false for idleness (it can never be affirmed), a native one reports what its host says', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const cc = ok(await openSession(deps(r), { sessionId: S }));
      expect(cc.after.at(-2).payload.data.sessionIdle).toBe(false);
      const live: NativeLive = { askEvents: () => [], specialistRuns: () => [], shellRuns: () => [], usageProgress: () => null, sessionContext: () => null, idle: () => true , queue: () => [], permissionMode: () => null};
      const nat = ok(await openSession(deps(r, { native: () => live }), { sessionId: S }));
      expect(nat.after.find((p: any) => p.type === 'transcript:event').payload.data.sessionIdle).toBe(true);
    });

    it('a native session\'s asks, helper runs, shell runs, progress and starting context come from its host', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const progress = { sessionId: S, type: 'assistant-thinking', uuid: 'prog', timestamp: 5, data: { usageProgress: {} } };
      const live: NativeLive = {
        askEvents: () => [ask('native-r1') as any], specialistRuns: () => [{ childId: 'c1' } as any], shellRuns: () => [{ shellId: 'sh1' } as any],
        usageProgress: () => progress as any, sessionContext: () => ({ k: 1 }), idle: () => false, queue: () => [], permissionMode: () => null,
      };
      const reply = ok(await openSession(deps(r, { native: () => live }), { sessionId: S }));
      expect(reply.after.map((p: any) => p.type)).toEqual(['hook:event', 'specialists:event', 'native:shell-event', 'transcript:event', 'native:session-context', 'session:live', 'transcript:event', 'hook:replay-complete']);
      expect(reply.after[1].payload).toEqual({ kind: 'run', sessionId: S, run: { childId: 'c1' } });
      expect(reply.after.at(-1).payload.pendingRequestIds).toEqual(['native-r1']);
    });

    it('a conversation the host is not running still gets its saved background commands, and a live one waits for its restore', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const saved = { shellId: 'sh-old', status: 'exited', exitCode: 2, restored: true } as any;
      const notLive = ok(await openSession(deps(r, { persistedShellRuns: async () => [saved] }), { sessionId: S }));
      expect(notLive.after.filter((p: any) => p.type === 'native:shell-event').map((p: any) => p.payload.run.shellId)).toEqual(['sh-old']);
      // A live session's records may still be loading from disk: the answer waits for them.
      const live: NativeLive = { askEvents: () => [], specialistRuns: () => [], shellRuns: () => new Promise((res) => setTimeout(() => res([saved]), 10)), usageProgress: () => null, sessionContext: () => null, idle: () => true, queue: () => [], permissionMode: () => null };
      const reply = ok(await openSession(deps(r, { native: () => live }), { sessionId: S }));
      expect(reply.after.filter((p: any) => p.type === 'native:shell-event')).toHaveLength(1);
    });

    it('never replays a password ask to a phone (its command line); a window gets it', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const live: NativeLive = { askEvents: () => [ask('p1', 'PasswordRequest') as any, ask('a1') as any], specialistRuns: () => [], shellRuns: () => [], usageProgress: () => null, sessionContext: () => null, idle: () => false , queue: () => [], permissionMode: () => null};
      const phone = ok(await openSession(deps(r, { native: () => live }), { sessionId: S }, { remote: true }));
      expect(phone.after.filter((p: any) => p.type === 'hook:event').map((p: any) => p.payload.type)).toEqual(['PermissionRequest']);
      const win = ok(await openSession(deps(r, { native: () => live }), { sessionId: S }));
      expect(win.after.filter((p: any) => p.type === 'hook:event').map((p: any) => p.payload.type)).toEqual(['PasswordRequest', 'PermissionRequest']);
    });

    it('a Claude Code ask raised before anyone connected is replayed from the record (the torn-off window used to lose it)', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'hook:event', ask('cc-1'));
      const reply = ok(await openSession(deps(r), { sessionId: S }));
      expect(reply.after[0]).toMatchObject({ type: 'hook:event', payload: { type: 'PermissionRequest' } });
    });

    it('carries the terminal when asked, cut from the same record', async () => {
      const r = new SessionRecords();
      r.begin(S); r.notePty(S, 'hello');
      const reply = ok(await openSession(deps(r), { sessionId: S, pty: {} }));
      expect(reply.pty).toEqual({ epoch: r.epochOf(S), offset: 0, data: 'hello', reset: false });
      expect(ok(await openSession(deps(r), { sessionId: S })).pty).toBeUndefined();
    });
  });

  describe('openSession: a reconnect (events)', () => {
    const have = (r: SessionRecords) => ({ epoch: r.epochOf(S)!, seq: r.headSeq(S) });

    it('sends exactly the events missed, in order, and no page', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'transcript:event', user(1));
      const h = have(r);
      r.note(S, 'transcript:event', delta(2, 'a')); r.note(S, 'transcript:event', delta(3, 'b'));
      let pageRead = false;
      const reply = ok(await openSession(deps(r, { page: async () => { pageRead = true; return page(); } }), { sessionId: S, have: h }));
      expect(reply.resume).toBe('events');
      expect(pageRead).toBe(false);
      expect(reply.page).toBeNull();
      expect(reply.after.filter((p: any) => p.type === 'transcript:event').map((p: any) => p.payload.uuid)).toEqual(['d2', 'd3']);   // raw, not merged: it continues what the screen holds
    });

    it('sends nothing but the consent list when nothing was missed', async () => {
      const r = new SessionRecords();
      r.begin(S); r.note(S, 'transcript:event', user(1));
      const reply = ok(await openSession(deps(r), { sessionId: S, have: have(r) }));
      expect(reply.after.map((p: any) => p.type)).toEqual(['hook:replay-complete']);
    });

    it('an ask answered while the screen was away is not in the open list, so its card is cleared with a neutral note', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'hook:event', ask('a1'));
      const h = have(r);
      r.note(S, 'hook:event', closed('a1'));
      const reply = ok(await openSession(deps(r), { sessionId: S, have: h }));
      expect(reply.after.at(-1)).toEqual({ type: 'hook:replay-complete', payload: { sessionId: S, pendingRequestIds: [] } });
    });

    it('an ask raised AND answered during the gap is not drawn at all (no card flashed for a dead question)', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const h = have(r);
      r.note(S, 'hook:event', ask('a2')); r.note(S, 'hook:event', closed('a2'));
      const reply = ok(await openSession(deps(r), { sessionId: S, have: h }));
      expect(reply.after.filter((p: any) => p.payload?.type === 'PermissionRequest')).toEqual([]);
    });

    it('a Claude Code ask whose hook closed (its own menu may still wait) is kept: its request is still replayed', async () => {
      const r = new SessionRecords();
      r.begin(S);
      const h = have(r);
      r.note(S, 'hook:event', ask('a3')); r.note(S, 'hook:event', closed('a3', 'PermissionExpired', 'hook-closed'));
      const reply = ok(await openSession(deps(r), { sessionId: S, have: h }));
      expect(reply.after.filter((p: any) => p.payload?.type === 'PermissionRequest')).toHaveLength(1);
    });

    it('falls back to a fresh page when the epoch changed, the gap is older than the ring, or the screen is ahead; Refresh always does', async () => {
      const r = new SessionRecords({ maxEvents: 5 });
      r.begin(S);
      for (let i = 0; i < 3; i++) r.note(S, 'transcript:event', user(i));
      const old = have(r);
      expect(ok(await openSession(deps(r), { sessionId: S, have: { epoch: 'another', seq: 1 } })).resume).toBe('page');          // epoch changed
      expect(ok(await openSession(deps(r), { sessionId: S, have: { epoch: old.epoch, seq: 99 } })).resume).toBe('page');         // ahead of the record
      for (let i = 0; i < 20; i++) r.note(S, 'transcript:event', user(10 + i));
      expect(ok(await openSession(deps(r), { sessionId: S, have: old })).resume).toBe('page');                                    // ring overflowed
      expect(ok(await openSession(deps(r), { sessionId: S, have: have(r), fresh: true })).resume).toBe('page');                   // Refresh
    });
  });

  it('once the terminal ring is trimmed, a fresh replay starts at a line or a code, not in the middle of one, and says where', () => {
    const r = new SessionRecords();
    r.notePty(S, '8;5;196mred tail\n'.padEnd(100_000, 'a'));   // stands for the cut half of "ESC[3..."
    for (let i = 0; i < 41; i++) r.notePty(S, '8;5;196mred tail\n'.padEnd(100_000, 'b'));
    r.notePty(S, '\x1b[1mlast');
    const got = r.ptyFrom(S)!;
    expect(got.data.startsWith('b')).toBe(true);
    expect(got.offset + got.data.length).toBe(r.notePty(S, '!')!.offset);
    const base = got.offset - '8;5;196mred tail\n'.length;
    const going = r.ptyFrom(S, { epoch: r.epochOf(S)!, units: base })!;
    expect(going.offset).toBe(base);
    expect(going.data.startsWith('8;5;196m')).toBe(true);
  });

  describe('openSession: a resumed conversation', () => {
    it('tells the summary it has history when the page it read is not empty (so a phone draws it blue, like the computer)', async () => {
      const r = new SessionRecords();
      r.begin(S);
      expect(r.summary(S)!.hasHistory).toBe(false);
      ok(await openSession(deps(r, { page: async () => page(2) }), { sessionId: S }));
      expect(r.summary(S)!.hasHistory).toBe(true);
    });
    it('leaves an empty conversation empty', async () => {
      const r = new SessionRecords();
      r.begin(S);
      ok(await openSession(deps(r, { page: async () => page(0) }), { sessionId: S }));
      expect(r.summary(S)!.hasHistory).toBe(false);
    });
  });

  // One-core sync-fix3: state that was only ever PUSHED once must also be in the answer a late screen is filled from.
  describe('openSession: a screen that opens late is handed one-shot state (sync-fix3)', () => {
    const kinds = (r: any) => [...r.before, ...r.after].map((p: any) => p.type + (p.payload?.kind ? `:${p.payload.kind}` : ''));

    it('hands over a native local model that is asleep or loading, with its size and progress, so the Reload / loading bar shows', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'native:model-state', { sessionId: S, modelId: 'm1', state: 'loading', sizeBytes: 900, loadedBytes: 300 });
      const reply = ok(await openSession(deps(r), { sessionId: S, fresh: true }));
      const p = [...reply.before, ...reply.after].find((x: any) => x.type === 'native:model-state') as any;
      expect(p?.payload).toEqual({ sessionId: S, state: 'loading', modelId: 'm1', sizeBytes: 900, loadedBytes: 300 });
    });
    it('sends no model state for a session that never had one', async () => {
      const r = new SessionRecords();
      r.begin(S);
      expect(kinds(ok(await openSession(deps(r), { sessionId: S, fresh: true })))).not.toContain('native:model-state');
    });

    it('keeps the "Model switched" and "Conversation cleared" dividers in a page fill, in order with the messages around them', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'transcript:event', user(1));
      r.note(S, 'session:live', { sessionId: S, kind: 'model-switch', id: 'ms1', label: 'Model switched to Opus' });
      r.note(S, 'session:live', { sessionId: S, kind: 'model-switch', id: 'ms2', label: 'Model switched to Sonnet' });
      r.note(S, 'session:live', { sessionId: S, kind: 'model-switch-retract', id: 'ms2' });
      r.note(S, 'transcript:event', user(2));
      r.note(S, 'session:live', { sessionId: S, kind: 'clear', id: 'c1' });
      const reply = ok(await openSession(deps(r), { sessionId: S, fresh: true }));
      expect(reply.before.map((p: any) => p.payload.uuid ?? p.payload.id)).toEqual(['m1', 'ms1', 'ms2', 'ms2', 'm2', 'c1']);
    });
    it('does not put other live kinds (a card, a queue) in the tail: those have their own place in the answer', async () => {
      const r = new SessionRecords();
      r.begin(S);
      r.note(S, 'session:live', { sessionId: S, kind: 'queue', queue: [] });
      r.note(S, 'session:live', { sessionId: S, kind: 'compact-start', id: 'k' });
      expect(r.fillTail(S)).toEqual([]);
    });
    it('a divider drawn the moment the transcript file rotates (a Claude Code /clear) survives, in either order, but older ones do not', async () => {
      const a = new SessionRecords();
      a.begin(S);
      a.note(S, 'transcript:event', user(1));
      a.note(S, 'session:live', { sessionId: S, kind: 'model-switch', id: 'old', label: 'x' });
      a.note(S, 'session:live', { sessionId: S, kind: 'clear', id: 'c1' });
      a.startNewTranscript(S);                       // the hook's divider came first, then the file rotated
      expect(a.fillTail(S).map((t: any) => t.payload.id)).toEqual(['c1']);
      const b = new SessionRecords();
      b.begin(S);
      b.note(S, 'transcript:event', user(1));
      b.startNewTranscript(S);                       // the file rotated first, then the divider
      b.note(S, 'session:live', { sessionId: S, kind: 'clear', id: 'c2' });
      expect(b.fillTail(S).map((t: any) => t.payload.id)).toEqual(['c2']);
    });
  });
});

// The `session:open` table entry (main/ipc/session.ts): who is asking, what is held for them while they are filled, and when it is let go.
describe('open entry', () => {
  const S = 's1';
  afterEach(() => bindSessionOps(null));

  function world(opts: { known?: boolean; page?: () => Promise<any> } = {}) {
    const records = new SessionRecords();
    records.begin(S);
    const fills = new AudienceFills();
    const registry = new WindowRegistry();
    registry.registerWindow(4, 1);
    registry.registerSocket(-1000);
    const nativeHost = { isLive: () => false };
    bindSessionOps({
      sessionManager: { getSession: (id: string) => ((opts.known ?? true) && id === S ? { id } : undefined) },
      nativeHost, windowRegistry: registry,
      transcriptPage: vi.fn(opts.page ?? (async () => ({ events: [], cursor: null, hasMore: false }))),
    } as any);
    const runtime: any = { records, fills, nativeHost };
    const after: Array<() => void> = [];
    const def = findChannel('session:open')!;
    return { records, fills, registry, runtime, after, def, afterReply: (fn: () => void) => { after.push(fn); } };
  }

  it('a window that asks for the list is handed the last status (plan limits); a phone is not, its own hello carries it', async () => {
    const handStatusTo = vi.fn();
    bindSessionOps({ stampProviderTypes: async (rows: unknown[]) => rows, sessionManager: { listSessions: () => [] }, handStatusTo } as any);
    const list = findChannel('session:list')!;
    await list.handler(undefined, { door: 'remote', audienceId: -1000 } as any);
    expect(handStatusTo).not.toHaveBeenCalled();
    await list.handler(undefined, { door: 'desktop', windowId: 4 } as any);
    expect(handStatusTo).toHaveBeenCalledExactlyOnceWith(4);
  });

  describe('session:open for a phone', () => {
    it('subscribes the phone to the session, holds its pushes until the answer is sent, then lets them through', async () => {
      const w = world();
      const ctx: any = { door: 'remote', runtime: w.runtime, audienceId: -1000, broadcast: () => {}, afterReply: w.afterReply };
      const reply: any = await w.def.handler({ sessionId: S }, ctx);
      expect(reply.ok).toBe(true);
      expect(w.registry.getSocketWatchers(S)).toEqual([-1000]);
      expect(w.fills.filling('s-1000', S)).toBe(true);        // still held: the door has not sent the answer yet
      const got: number[] = [];
      w.fills.hold('s-1000', S, () => got.push(1));
      w.after[0]();                                           // the door sent the answer
      expect(w.fills.filling('s-1000', S)).toBe(false);
      expect(got).toEqual([1]);
    });

    it('sends the terminal once: after the terminal-alone answer, the ordinary open leaves it out', async () => {
      // Both answers carried up to 4 M characters of terminal, the second only to be thrown away.
      const w = world();
      w.records.notePty(S, 'screen so far');
      const ctx: any = { door: 'remote', runtime: w.runtime, audienceId: -1000, broadcast: () => {}, afterReply: w.afterReply };
      const early: any = await w.def.handler({ sessionId: S, ptyOnly: true, pty: {} }, ctx);
      expect(early.pty.data).toBe('screen so far');
      const full: any = await w.def.handler({ sessionId: S, pty: {} }, ctx);
      expect(full.ok).toBe(true);
      expect(full.pty).toBeUndefined();
      w.after.forEach((f) => f());
      // An older page that never asks for the terminal alone still gets it with the ordinary open.
      const again: any = await w.def.handler({ sessionId: S, pty: {} }, ctx);
      expect(again.pty.data).toBe('screen so far');
    });

    it('a phone that asks about a session the computer does not run gets "gone" and is not subscribed', async () => {
      const w = world({ known: false });
      const ctx: any = { door: 'remote', runtime: w.runtime, audienceId: -1000, broadcast: () => {}, afterReply: w.afterReply };
      const reply: any = await w.def.handler({ sessionId: S }, ctx);
      expect(reply).toMatchObject({ ok: false, gone: true });
      w.after[0]?.();
      expect(w.fills.filling('s-1000', S)).toBe(false);
    });

    it('never replays a password ask to a phone (door says remote)', async () => {
      const w = world();
      w.runtime.nativeHost = { isLive: () => true, pendingAskEventsFor: () => [{ type: 'PasswordRequest', sessionId: S, payload: { _requestId: 'p' }, timestamp: 1 }], specialistRunsFor: () => [], shellRunsFor: () => [], shellRunsForAsync: async () => [], currentUsageProgressFor: () => null, sessionContextFor: () => null, isIdle: () => false, queuedMessagesFor: () => [], getPermissionMode: () => 'ask' };
      const phone: any = await w.def.handler({ sessionId: S }, { door: 'remote', runtime: w.runtime, audienceId: -1000, broadcast: () => {}, afterReply: w.afterReply } as any);
      expect(phone.after.some((p: any) => p.payload?.type === 'PasswordRequest')).toBe(false);
    });
  });

  describe('session:open for a computer window', () => {
    it('holds under the window\'s own key and does not subscribe it (a window receives by ownership)', async () => {
      const w = world();
      const ctx: any = { door: 'desktop', runtime: w.runtime, windowId: 4, broadcast: () => {}, afterReply: w.afterReply };
      await w.def.handler({ sessionId: S }, ctx);
      expect(w.fills.filling('w4', S)).toBe(true);
      expect(w.registry.getSubscribers(S).size).toBe(0);
      w.after[0]();
      expect(w.fills.filling('w4', S)).toBe(false);
    });

    it('a failed page read lets the held pushes go at once and rethrows (a window is never left holding)', async () => {
      const w = world({ page: async () => { throw new Error('disk'); } });
      const ctx: any = { door: 'desktop', runtime: w.runtime, windowId: 4, broadcast: () => {}, afterReply: w.afterReply };
      await expect(w.def.handler({ sessionId: S }, ctx)).rejects.toThrow('disk');
      expect(w.fills.filling('w4', S)).toBe(false);
    });

    it('is served to both doors: a table entry that is not computer-only', () => {
      const def = findChannel('session:open')!;
      expect(def.desktopOnly).toBeFalsy();
      expect(def.remoteAllowed).not.toBe(false);
    });
  });
});
