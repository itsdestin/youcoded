// The service that keeps a person's list of conversations (conversations/service.ts): the scans that run at
// start-up, the live record of what each chat is doing, copying finished chats between this device and the
// shared space, the guards that stop a copy from ever overwriting a chat that is open, and who owns a name.
// Every collaborator is faked except (in the last group) the real name + conversation stores on a temp dir.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ccProjectSlug, nativeStoreSlug } from '../src/main/slug-encoding';

const h = vi.hoisted(() => ({
  store: {
    upsert: vi.fn(async (_p: any) => ({ id: 'x' })),
    get: vi.fn(async (_provider: string, _id: string): Promise<any> => null),
    list: vi.fn(async (_provider: string): Promise<any[]> => []),
    setFlag: vi.fn(async (..._a: any[]) => {}),
    setTitle: vi.fn(async () => {}),
    setNote: vi.fn(async (..._a: any[]) => {}),
    root: vi.fn(() => ''),
  },
  // Default scan NEVER finishes: that is how "start does not wait for it" is proved.
  reconcile: vi.fn((_opts: any) => new Promise<number>(() => {})),
  mirrorIn: vi.fn(async (_o: any) => ({ copied: true })),
  materializeOut: vi.fn(async (_o: any) => ({ copied: true })),
  syncSpacesSyncNow: vi.fn(async (_spaceId?: string) => ({ ok: true })),
  syncSpacesSyncNowAwaited: vi.fn(async (_spaceId?: string, _timeoutMs?: number) => {}),
  syncListeners: new Set<(e: any) => void>(),
  managedRoots: null as any,
  savedFolders: [] as Array<{ path: string }>,
  heldForks: new Set<string>(),
  useRealStore: false,
}));

vi.mock('../src/main/conversations/conversation-store', async () => {
  const actual = await vi.importActual<any>('../src/main/conversations/conversation-store');
  return {
    createConversationStore: (root: string) => {
      if (h.useRealStore) return actual.createConversationStore(root);
      h.store.root = vi.fn(() => root);
      return h.store;
    },
  };
});
vi.mock('../src/main/conversations/transcript-mirror', () => ({
  mirrorIn: (o: any) => h.mirrorIn(o),
  materializeOut: (o: any) => h.materializeOut(o),
}));
vi.mock('../src/main/conversations/reconciler', () => ({ reconcile: (o: any) => h.reconcile(o) }));
vi.mock('../src/main/conversations/slug-repair-state', () => ({ heldForkIds: () => new Set(h.heldForks) }));
vi.mock('../src/main/sync-spaces/service', () => ({
  onSyncSpacesEvent: (fn: (e: any) => void) => { h.syncListeners.add(fn); return () => h.syncListeners.delete(fn); },
  syncSpacesSyncNow: (spaceId?: string) => h.syncSpacesSyncNow(spaceId),
  syncSpacesSyncNowAwaited: (spaceId?: string, timeoutMs?: number) => h.syncSpacesSyncNowAwaited(spaceId, timeoutMs),
  getManagedRoots: () => h.managedRoots,
}));
vi.mock('../src/main/saved-folders', () => ({ readFolders: () => h.savedFolders }));

type Svc = typeof import('../src/main/conversations/service');
let tmpRoot = '';
let live: Svc | undefined;

const fireSync = (e: any) => { for (const fn of h.syncListeners) fn(e); };
const fireSynced = () => fireSync({ type: 'synced', spaceId: 'personal', updated: true, pushed: false });
const ev = (over: Partial<any>): any => ({ type: 'user-message', sessionId: 's', uuid: 'u', timestamp: 1_700_000_000_000, data: {}, ...over });
const startOpts = (extra?: Record<string, unknown>) => ({
  conversationsRoot: path.join(tmpRoot, 'Conversations'),
  projectsDir: path.join(tmpRoot, 'projects'),
  topicsDir: path.join(tmpRoot, 'topics'),
  device: 'test-device',
  ...extra,
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function freshService(opts: any = startOpts()): Promise<Svc> {
  vi.resetModules();
  const svc = await import('../src/main/conversations/service');
  live = svc;
  await svc.startConversationStore(opts);
  return svc;
}
/** Same, under fake timers (debounce, quiescence and periodic-tick cases). */
async function fakeService(opts: any = startOpts()): Promise<Svc> {
  vi.useFakeTimers();
  return freshService(opts);
}
/** A store record whose project folder exists on disk; the ref defaults to the provider's own lane. */
function mkRec(name: string, o: { id?: string; provider?: string; ref?: string; mkdir?: boolean } = {}) {
  const originalPath = path.join(tmpRoot, name);
  if (o.mkdir !== false) fs.mkdirSync(originalPath, { recursive: true });
  const id = o.id ?? name;
  const provider = o.provider ?? 'claude';
  return { id, provider, projectName: name, originalPath, transcriptRef: o.ref ?? `${provider}/transcripts/${name}/${id}.jsonl` };
}
const listOnly = (provider: string, recs: any[]) =>
  h.store.list.mockImplementation(async (p: string) => (p === provider ? recs : []));
const copiedTo = () => h.materializeOut.mock.calls.map((c) => path.basename(c[0].localJsonlPath));

beforeEach(() => {
  vi.useRealTimers();
  h.syncListeners.clear();
  h.store.upsert.mockReset().mockResolvedValue({ id: 'x' } as any);
  h.store.get.mockReset().mockResolvedValue(null as any);
  h.store.list.mockReset().mockResolvedValue([]);
  h.store.setFlag.mockReset().mockResolvedValue(undefined as any);
  h.store.setTitle.mockReset().mockResolvedValue(undefined as any);
  h.store.setNote.mockReset().mockResolvedValue(undefined as any);
  h.reconcile.mockReset().mockImplementation(() => new Promise<number>(() => {}));
  h.mirrorIn.mockReset().mockResolvedValue({ copied: true } as any);
  h.materializeOut.mockReset().mockResolvedValue({ copied: true } as any);
  h.syncSpacesSyncNow.mockReset().mockResolvedValue({ ok: true } as any);
  h.syncSpacesSyncNowAwaited.mockReset().mockResolvedValue(undefined as any);
  h.savedFolders = [];
  h.heldForks = new Set();
  h.useRealStore = false;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-list-'));
  h.managedRoots = { personalRoot: path.join(tmpRoot, 'Personal'), listProjects: () => [] };
  // Hermetic: keeps anything that reads the repair-state file off the developer's real home.
  process.env.YOUCODED_SLUG_REPAIR_STATE = path.join(tmpRoot, 'slug-repair-state.json');
});
afterEach(() => {
  live?.stopConversationStore();
  live = undefined;
  vi.useRealTimers();
  delete process.env.YOUCODED_SLUG_REPAIR_STATE;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort */ }
});

describe('starting, pausing and stopping the scans', () => {
  it('start does not wait for the first scan, tells it where to look, and copies its transcripts one at a time', async () => {
    h.managedRoots = { personalRoot: path.join(tmpRoot, 'Personal'), listProjects: () => [{ name: 'youcoded-dev', path: '/w/youcoded-dev' }] };
    h.savedFolders = [{ path: '/w/notes' }];
    let failFirst!: (err: Error) => void;
    h.mirrorIn.mockImplementationOnce(() => new Promise((_ok, reject) => { failFirst = reject; }));
    h.heldForks = new Set(['held-sess']);
    await freshService(); // resolves although the scan never settles
    const opts = h.reconcile.mock.calls[0][0];
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect([opts.projectsDir, opts.topicsDir, opts.device]).toEqual([startOpts().projectsDir, startOpts().topicsDir, 'test-device']);
    // WHY: without the known folders a hyphenated project name gets truncated.
    expect(opts.knownFolders).toEqual(['/w/youcoded-dev', '/w/notes']);

    // A chat held back by the slug repair is not pushed out (the first copy seen below is the free one).
    opts.mirror(path.join(tmpRoot, 'projects', 'h', 'held-sess.jsonl'), 'h', 'held-sess');
    // WHY: big copies in parallel fill the 4 file threads and queue live chat reads behind them.
    opts.mirror(path.join(tmpRoot, 'projects', 'a', 'sess-1.jsonl'), 'a', 'sess-1');
    opts.mirror(path.join(tmpRoot, 'projects', 'b', 'sess-2.jsonl'), 'b', 'sess-2');
    await vi.waitFor(() => expect(h.mirrorIn).toHaveBeenCalledTimes(1));
    // settle: an overlapping copy would have started within a microtask
    await tick(50);
    expect(h.mirrorIn).toHaveBeenCalledTimes(1);
    failFirst(new Error('EBUSY')); // a failed copy must not stop the queue
    await vi.waitFor(() => expect(h.mirrorIn).toHaveBeenCalledTimes(2));
    expect(h.mirrorIn.mock.calls[1][0].localJsonlPath).toContain('sess-2.jsonl');
    expect(h.mirrorIn.mock.calls.map((c) => path.basename(c[0].localJsonlPath))).not.toContain('held-sess.jsonl');
  });

  it('a second start leaves one subscription and one timer, and stop silences everything', async () => {
    const svc = await fakeService();
    await svc.startConversationStore(startOpts());
    h.store.list.mockClear();
    fireSynced();
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledTimes(2));
    expect(h.store.list.mock.calls.map(([p]) => p).sort()).toEqual(['claude', 'native']);
    // settle: a leaked first subscription would add two more list calls
    await vi.advanceTimersByTimeAsync(50);
    expect(h.store.list).toHaveBeenCalledTimes(2); // one per provider bucket, not four
    h.reconcile.mockClear();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(h.reconcile).toHaveBeenCalledTimes(1);

    svc.noteSessionStarted('c', path.join(tmpRoot, 'p'), 'claude');
    svc.noteTranscriptEvent('c', ev({ type: 'assistant-text' }), 'claude'); // arms a debounce
    svc.stopConversationStore();
    h.store.list.mockClear(); h.reconcile.mockClear();
    fireSynced();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.store.list).not.toHaveBeenCalled();
    expect(h.store.upsert).not.toHaveBeenCalled();
  });

  it('with no place to keep conversations the store stays off; ending a session then is harmless', async () => {
    h.managedRoots = null;
    vi.resetModules();
    const svc = await import('../src/main/conversations/service');
    live = svc;
    expect(() => svc.noteSessionEnded('no-store')).not.toThrow();
    await svc.startConversationStore();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.materializeOut).not.toHaveBeenCalled();
  });

  // WHY: the one-time slug repair must not race the scans; every trigger while paused becomes one later run.
  it('a start made paused defers both scans until resume, which runs each exactly once', async () => {
    h.reconcile.mockReset().mockResolvedValue(0 as any);
    const svc = await freshService(startOpts({ pauseSweeps: true }));
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.store.list).not.toHaveBeenCalledWith('native');
    svc.resumeSweeps();
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledWith('native'));
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect(h.store.list.mock.calls.filter((c) => c[0] === 'native')).toHaveLength(1);
  });

  it('triggers during a pause collapse into one run; resuming with nothing waiting does nothing and unpauses', async () => {
    h.reconcile.mockReset().mockResolvedValue(0 as any);
    const svc = await fakeService();
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledWith('native'));
    h.reconcile.mockClear(); h.store.list.mockClear();
    svc.pauseSweeps();
    fireSynced(); fireSynced();
    await vi.advanceTimersByTimeAsync(60 * 60_000); // two periodic ticks too
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.store.list).not.toHaveBeenCalledWith('native');
    svc.resumeSweeps();
    await vi.waitFor(() => expect(h.reconcile).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledWith('native'));
    expect(h.store.list.mock.calls.filter((c) => c[0] === 'native')).toHaveLength(1);

    h.reconcile.mockClear(); h.store.list.mockClear();
    svc.resumeSweeps(); // nothing pending
    await vi.advanceTimersByTimeAsync(10);
    expect(h.reconcile).not.toHaveBeenCalled();
    fireSynced(); // the gate is open again, so this runs at once
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledWith('native'));
  });
});

describe('a restart forgets work that was waiting on the old pause', () => {
  // WHY: a pending request left over from the old run would make the next resume fire scans nobody asked for.
  it('after stop and start, resuming with nothing new waiting runs no scan', async () => {
    h.reconcile.mockReset().mockResolvedValue(0 as any);
    const svc = await freshService();
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledWith('native'));
    svc.pauseSweeps();
    fireSynced(); // leaves a scan pending
    svc.stopConversationStore();
    await svc.startConversationStore(startOpts());
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalledWith('native'));
    h.reconcile.mockClear(); h.store.list.mockClear();
    svc.pauseSweeps();
    svc.resumeSweeps();
    // settle: no leftover request may run
    await tick(30);
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.store.list).not.toHaveBeenCalled();
  });
});

describe('recording what a chat is doing', () => {
  const ref = { modelId: 'qwen-3', providerType: 'local-engine', providerLabel: 'Local models' };

  it.each(['claude', 'native'] as const)('%s: a finished turn records the chat once, with its model, copies it and nudges the sync', async (provider) => {
    const svc = await fakeService();
    const id = `${provider}-1`;
    const cwd = path.join(tmpRoot, 'proj');
    svc.noteSessionStarted(id, cwd, provider);
    // A model noted before any record exists must NOT make a record of its own (a blank "phantom" row)...
    svc.noteModelUsed(id, ref);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.upsert).not.toHaveBeenCalled();
    // ...it rides along on the next real activity write instead. Chatty events wait, a finished turn writes now
    // and cancels the waiting write so it cannot fire an older copy later.
    svc.noteTranscriptEvent(id, ev({ type: 'assistant-text' }), provider);
    svc.noteTranscriptEvent(id, ev({ type: 'turn-complete' }), provider);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.upsert).toHaveBeenCalledTimes(1);
    expect(h.store.upsert.mock.calls[0][0]).toMatchObject({
      id, provider, projectName: 'proj', originalPath: cwd, device: 'test-device',
      lastActive: new Date(1_700_000_000_000).toISOString(),
      transcriptRef: `${provider}/transcripts/proj/${id}.jsonl`, lastUsedModel: ref,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.store.upsert).toHaveBeenCalledTimes(1);
    expect(h.mirrorIn.mock.calls[0][0].localJsonlPath).toContain(`${id}.jsonl`);
    // The nudge is chained after the copy, so it lands a hop later.
    await vi.waitFor(() => expect(h.syncSpacesSyncNow).toHaveBeenCalledWith('personal'));
  });

  it('bursts of chatty events become one write after the quiet window; the model is saved at once only when a record exists', async () => {
    const svc = await fakeService();
    svc.noteSessionStarted('c', path.join(tmpRoot, 'd'), 'claude');
    svc.noteTranscriptEvent('c', ev({ type: 'assistant-text', uuid: 'a1' }), 'claude');
    svc.noteTranscriptEvent('c', ev({ type: 'assistant-text', uuid: 'a2' }), 'claude');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.store.upsert).toHaveBeenCalledTimes(1);

    h.store.upsert.mockClear();
    h.store.get.mockResolvedValue({ id: 'c', provider: 'claude' } as any);
    svc.noteModelUsed('c', ref);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.upsert).toHaveBeenCalledWith({ id: 'c', provider: 'claude', lastUsedModel: ref });

    h.store.upsert.mockClear(); h.store.get.mockClear();
    svc.noteModelUsed('never-announced', ref); // nowhere safe to keep it
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.get).not.toHaveBeenCalled();
    expect(h.store.upsert).not.toHaveBeenCalled();
  });

  it('a chat the app never announced is recorded without a project, and a failing store write is swallowed', async () => {
    const svc = await freshService();
    svc.noteTranscriptEvent('unknown', ev({ type: 'turn-complete' }), 'claude');
    await vi.waitFor(() => expect(h.store.upsert).toHaveBeenCalledTimes(1));
    const arg = h.store.upsert.mock.calls[0][0];
    expect([arg.id, arg.originalPath, arg.projectName]).toEqual(['unknown', undefined, undefined]);

    h.store.upsert.mockRejectedValue(new Error('lock timeout'));
    svc.noteSessionStarted('r', path.join(tmpRoot, 'r'), 'claude');
    svc.noteTranscriptEvent('r', ev({ type: 'turn-complete' }), 'claude');
    await vi.waitFor(() => expect(h.syncSpacesSyncNow).toHaveBeenCalledWith('personal')); // push still happens
  });
});

describe('copying chats in from the shared space', () => {
  // WHY: a copy over a chat that is open (or whose peer copy is held, or whose ref is hostile) loses turns or
  // writes outside the space; each bad record is skipped while a good neighbour in the same sweep still copies.
  it('a sync copies only chats that belong here: not unresolvable, held, wrong-lane, escaping, or on another space', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.heldForks = new Set(['held']);
    await freshService();
    const wrongLane = mkRec('p1', { id: 'wrong-lane', provider: 'native', ref: 'claude/transcripts/p/r.jsonl' });
    const escaping = mkRec('p2', { id: 'escaping', ref: '../../outside/z.jsonl' });
    h.store.list.mockImplementation(async (p: string) => p === 'claude'
      ? [mkRec('ghost', { mkdir: false }), mkRec('held-proj', { id: 'held' }), escaping, mkRec('good-claude', { id: 'good-c' })]
      : [wrongLane, mkRec('good-native', { id: 'good-n', provider: 'native' })]);
    fireSync({ type: 'synced', spaceId: 'project:alpha', updated: true, pushed: false });
    fireSync({ type: 'synced', spaceId: 'personal', updated: false, pushed: true });
    // settle: neither of those events may start a sweep
    await tick(30);
    expect(h.materializeOut).not.toHaveBeenCalled();
    fireSynced();
    await vi.waitFor(() => expect(h.materializeOut).toHaveBeenCalledTimes(2));
    expect(copiedTo().sort()).toEqual(['good-c.jsonl', 'good-n.jsonl']);
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'wrong-lane');
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'escaping');
    warn.mockRestore();
  });

  it('start-up catches up on chats that already landed while the app was closed', async () => {
    listOnlyBeforeStart(mkRec('startup-proj'));
    await freshService();
    await vi.waitFor(() => expect(copiedTo()).toEqual(['startup-proj.jsonl']));
  });

  // WHY: on POSIX the rename succeeds and the open chat keeps writing to the unlinked file: frozen chat, lost turns.
  it.each(['claude', 'native'] as const)('%s: an open chat or a chat being handed over is never overwritten, and copies resume once released', async (provider) => {
    const open = mkRec(`${provider}-open`, { provider });
    const idle = mkRec(`${provider}-idle`, { provider });
    const svc = await freshService();
    listOnly(provider, [open, idle]);
    svc.noteSessionStarted(open.id, open.originalPath, provider);
    fireSynced();
    await vi.waitFor(() => expect(h.materializeOut).toHaveBeenCalledTimes(1));
    expect(copiedTo()).toEqual([`${idle.id}.jsonl`]);
    // The "may I still commit" check reads live state: a chat that opens mid-copy cancels the commit.
    const shouldCommit = h.materializeOut.mock.calls[0][0].shouldCommit;
    expect(shouldCommit()).toBe(true);
    svc.noteSessionStarted(idle.id, idle.originalPath, provider);
    expect(shouldCommit()).toBe(false);

    // Handoff pin: even after the chat ends, neither the exit copy nor a sweep touches it until released.
    h.materializeOut.mockClear(); h.store.get.mockClear(); h.store.list.mockClear();
    h.store.get.mockResolvedValue(open);
    const pin = svc.pinHandoffDestination(open.id)!;
    expect(svc.pinHandoffDestination(open.id)).toBeNull(); // one owner at a time
    svc.noteSessionEnded(open.id); // (the idle chat stays open, so only `open` is in play)
    fireSynced();
    await vi.waitFor(() => expect(h.store.list).toHaveBeenCalled());
    // settle: nothing may have been copied while pinned / still open
    await tick(30);
    expect(h.materializeOut).not.toHaveBeenCalled();
    expect(h.store.get).not.toHaveBeenCalledWith(expect.anything(), open.id);
    pin.release();
    expect(pin.active()).toBe(false);
    fireSynced();
    await vi.waitFor(() => expect(copiedTo()).toContain(`${open.id}.jsonl`));
  });
});

describe('copying one chat in right after it ends', () => {
  it('finds a chat that exists only as a native record', async () => {
    const svc = await freshService();
    const rec = mkRec('nat-proj', { provider: 'native', id: 'nat-1' });
    h.store.get.mockImplementation(async (p: string, id: string) => (p === 'native' && id === rec.id ? rec : null) as any);
    await svc.materializeOne(rec.id, rec.originalPath);
    expect(h.store.get).toHaveBeenCalledWith('claude', rec.id);
    expect(copiedTo()).toEqual(['nat-1.jsonl']);
  });

  // WHY: refuse-on-escape is the security stance for refs that arrive from synced peers.
  it.each([
    ['sibling-prefix escape that passes the lane check', 'claude', 'claude/../../Conversations-evil/e.jsonl'],
    ['escaping the space root', 'claude', '../../outside/x.jsonl'],
    ['an absolute path', 'claude', path.resolve(os.tmpdir(), 'outside', 'y.jsonl')],
    ['the wrong lane', 'native', 'claude/transcripts/p/e.jsonl'],
  ])('refuses a ref that is %s', async (_d, provider, ref) => {
    const svc = await freshService();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rec = mkRec('escape-proj', { id: 'escaping-1', provider, ref });
    h.store.get.mockResolvedValue(rec as any);
    await svc.materializeOne(rec.id, rec.originalPath);
    expect(h.materializeOut).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.anything(), rec.id);
    warn.mockRestore();
  });

  it('skips a held chat before any waiting, and the containment check accepts only paths inside the root', async () => {
    const svc = await freshService();
    h.heldForks = new Set(['held']);
    h.store.get.mockResolvedValue(mkRec('held-proj', { id: 'held' }) as any);
    await svc.materializeOne('held', path.join(tmpRoot, 'held-proj'));
    expect(h.materializeOut).not.toHaveBeenCalled();

    const root = path.join(tmpRoot, 'x', 'space');
    const inside = (ref: string) => svc.containedTranscriptPath(root, ref);
    expect(inside('claude/transcripts/a/b.jsonl')).toBe(path.resolve(root, 'claude/transcripts/a/b.jsonl'));
    expect([inside('../../outside/x.jsonl'), inside(path.resolve(tmpRoot, 'outside', 'y.jsonl')), inside('')]).toEqual([null, null, null]);
    // A sibling folder sharing the root's name prefix is outside; a real subfolder of that name is inside.
    expect(inside(path.join('..', 'space-evil', 't.jsonl'))).toBeNull();
    expect(inside(path.join('space-evil', 't.jsonl'))).not.toBeNull();
  });

  // WHY: exit fires before Claude Code has finished writing; renaming over a file still growing loses turns.
  describe('waiting for the chat file to go quiet', () => {
    it('waits until the size stops changing, then copies only the chat that ended', async () => {
      const svc = await fakeService();
      const recA = mkRec('quiesce-a', { id: 'aaaa1111' });
      const recB = mkRec('quiesce-b', { id: 'bbbb2222' });
      h.store.get.mockImplementation(async (_p: string, id: string) => (id === recA.id ? recA : recB) as any);
      h.store.list.mockImplementation(async (p: string) => (p === 'claude' ? [recA, recB] : []) as any); // a full sweep would copy both
      const localPath = path.join(startOpts().projectsDir, ccProjectSlug(recA.originalPath), `${recA.id}.jsonl`);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, 'aaaa');
      svc.noteSessionStarted(recA.id, recA.originalPath, 'claude');
      svc.noteSessionEnded(recA.id);
      await vi.advanceTimersByTimeAsync(0);
      fs.writeFileSync(localPath, 'aaaabbbbcccc'); // grows mid-wait
      await vi.advanceTimersByTimeAsync(750);
      expect(h.materializeOut).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(750); // stable now
      expect(h.materializeOut).toHaveBeenCalledTimes(1);
      expect(h.materializeOut.mock.calls[0][0].localJsonlPath).toBe(localPath);
    });

    it('gives up if the file never settles, and drops out if the chat is reopened meanwhile', async () => {
      const svc = await fakeService();
      const rec = mkRec('grow-forever', { id: '11111111' });
      h.store.get.mockResolvedValue(rec as any);
      let size = 100;
      const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => ({ size: (size += 100) } as any));
      svc.noteSessionStarted(rec.id, rec.originalPath, 'claude');
      svc.noteSessionEnded(rec.id);
      for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(750); // far past the 6s cap
      expect(h.materializeOut).not.toHaveBeenCalled();
      stat.mockRestore();

      const re = mkRec('reopen', { id: '22222222' });
      h.store.get.mockResolvedValue(re as any);
      svc.noteSessionStarted(re.id, re.originalPath, 'claude');
      svc.noteSessionEnded(re.id);
      await vi.advanceTimersByTimeAsync(0);
      svc.noteSessionStarted(re.id, re.originalPath, 'claude'); // resumed during the wait
      await vi.advanceTimersByTimeAsync(750);
      expect(h.materializeOut).not.toHaveBeenCalled();
    });
  });
});

describe('pushing a chat out to the shared space', () => {
  // WHY: the holder of a handoff must push the FINAL turn before releasing, and it waits on the real push.
  it.each([
    ['claude', (dir: string, id: string) => path.join(startOpts().projectsDir, ccProjectSlug(dir), `${id}.jsonl`), undefined],
    ['native', (dir: string, id: string, home: string) => path.join(home, '.youcoded', 'sessions', nativeStoreSlug(dir), `${id}.jsonl`), 'native-home'],
  ])('%s: waits for the file to settle, mirrors it into its own lane and waits for the personal sync', async (provider, pathFor, homeName) => {
    const nativeHomeRoot = homeName ? path.join(tmpRoot, homeName) : undefined;
    const svc = await fakeService(startOpts(nativeHomeRoot ? { nativeHomeRoot } : {}));
    const dir = path.join(tmpRoot, `flush-${provider}`);
    const id = `flush-${provider}-1`;
    const localPath = pathFor(dir, id, nativeHomeRoot!);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, 'the-final-turn');
    svc.noteSessionStarted(id, dir, provider as any);
    const p = svc.flushSessionToSpace(id);
    await vi.advanceTimersByTimeAsync(1500);
    await p;
    expect(h.mirrorIn).toHaveBeenCalledTimes(1);
    const arg = h.mirrorIn.mock.calls[0][0];
    expect(arg.localJsonlPath).toBe(localPath);
    expect(arg.spaceTranscriptPath).toContain(`${provider}${path.sep}transcripts`);
    expect(h.syncSpacesSyncNowAwaited).toHaveBeenCalledWith('personal', expect.any(Number));
  });

  it('a missing local file still syncs without throwing; an unknown chat does nothing', async () => {
    const svc = await fakeService();
    h.mirrorIn.mockResolvedValueOnce({ copied: false });
    svc.noteSessionStarted('missing', path.join(tmpRoot, 'm'), 'native');
    const p = svc.flushSessionToSpace('missing');
    await vi.advanceTimersByTimeAsync(1500);
    await expect(p).resolves.toBeUndefined();
    expect(h.syncSpacesSyncNowAwaited).toHaveBeenCalledTimes(1);

    h.mirrorIn.mockClear(); h.syncSpacesSyncNowAwaited.mockClear();
    await svc.flushSessionToSpace('never-announced');
    expect(h.mirrorIn).not.toHaveBeenCalled();
    expect(h.syncSpacesSyncNowAwaited).not.toHaveBeenCalled();
  });
});

describe('tags, flags, notes and titles', () => {
  // WHY: a synced native row whose transcript is not on this device must not seed a blank claude record.
  it.each([
    ['the chat is known native', true, null, 'native'],
    ['only the store knows it is native', false, { id: 'f', provider: 'native' }, 'native'],
    ['nothing says native', false, null, 'claude'],
  ])('a flag is written to the right lane when %s', async (_d, knownNative, stored, lane) => {
    const svc = await freshService();
    h.store.get.mockResolvedValue(stored as any);
    expect(await svc.noteFlagChanged('f', 'complete', true, knownNative)).toEqual({ ok: true });
    expect(h.store.setFlag).toHaveBeenCalledWith(lane, 'f', 'complete', true);
    expect(h.store.setFlag).toHaveBeenCalledTimes(1);
  });

  it('a title is written straight through', async () => {
    const svc = await freshService();
    await svc.noteTitleChanged('t', 'A name', 'claude');
    expect(h.store.setTitle).toHaveBeenCalledWith('claude', 't', 'A name');
  });

  // WHY: IPC handlers go live before the store; a write in that window used to vanish while answering ok.
  it('writes made before the store is up are kept in order and answered honestly', async () => {
    vi.resetModules();
    const svc = await import('../src/main/conversations/service');
    live = svc;
    const p1 = svc.noteFlagChanged('id1', 'complete', true, false);
    const p2 = svc.noteSessionNote('id1', 'note-2', false);
    await svc.startConversationStore(startOpts());
    expect([await p1, await p2]).toEqual([{ ok: true }, { ok: true }]);
    expect(h.store.setFlag.mock.invocationCallOrder[0]).toBeLessThan(h.store.setNote.mock.invocationCallOrder[0]);

    // A failing store write answers not-ok, never ok.
    h.store.setFlag.mockRejectedValue(new Error('lock timeout'));
    expect(await svc.noteFlagChanged('id1', 'complete', true, false)).toEqual({ ok: false, error: 'lock timeout' });

    // Stopping a RUNNING store re-buffers new writes until the next start.
    h.store.setFlag.mockResolvedValue(undefined as any);
    svc.stopConversationStore();
    let settled = false;
    const p3 = svc.noteFlagChanged('id2', 'complete', true, false).then((r) => { settled = true; return r; });
    // settle: the write must stay buffered
    await tick(10);
    expect(settled).toBe(false);
    await svc.startConversationStore(startOpts());
    expect(await p3).toEqual({ ok: true });
  });

  it('writes buffered while the store never comes up are answered not-ok', async () => {
    vi.resetModules();
    const svc = await import('../src/main/conversations/service');
    const p = svc.noteFlagChanged('id1', 'complete', true, false);
    h.managedRoots = null;
    await svc.startConversationStore();
    expect(await p).toEqual({ ok: false });
  });
});

describe('chats of the other providers', () => {
  it('an Antigravity turn writes its record but copies nothing to the shared space, at turn end or on a flush', async () => {
    const svc = await freshService();
    svc.noteSessionStarted('agy-1', path.join(tmpRoot, 'proj-agy'), 'antigravity');
    svc.noteTranscriptEvent('agy-1', ev({ type: 'turn-complete' }), 'antigravity');
    await vi.waitFor(() => expect(h.store.upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'agy-1', provider: 'antigravity' })));
    await svc.flushSessionToSpace('agy-1');
    expect(h.mirrorIn).not.toHaveBeenCalled();
    expect(h.syncSpacesSyncNowAwaited).not.toHaveBeenCalled();
  });

  it('accepts the four known providers and refuses everything else', async () => {
    const svc = await freshService();
    for (const p of ['claude', 'native', 'shell', 'antigravity']) expect(svc.asSessionProvider(p)).toBe(p);
    for (const p of ['__test__', '', 'Claude', 'agy']) expect(() => svc.asSessionProvider(p)).toThrow(/Unsupported conversation provider/);
  });

  it('claude, native and antigravity each have their own transcript folder, and shell is refused instead of defaulting', async () => {
    const home = path.join(tmpRoot, 'yc-home');
    const svc = await freshService(startOpts({ nativeHomeRoot: home }));
    const cwd = path.join(tmpRoot, 'proj');
    expect(svc.localJsonlPath(cwd, 'abc', 'claude')).toContain(path.join(tmpRoot, 'projects'));
    expect(svc.localJsonlPath(cwd, 'abc', 'native')).toContain(home); // under the native home, not Claude's projects folder
    expect(svc.localJsonlPath(cwd, 'abc', 'native')).not.toContain(path.join(tmpRoot, 'projects'));
    expect(svc.localJsonlPath(cwd, 'abc', 'antigravity')).toContain(path.join(home, '.youcoded', 'antigravity-sessions'));
    expect(svc.localJsonlPath(cwd, 'abc', 'antigravity')).not.toContain(path.join(home, '.youcoded', 'sessions'));
    expect(() => svc.localJsonlPath(cwd, 'abc', 'shell')).toThrow(/do not have transcript/);
  });

  it('a record whose provider this build does not know is skipped without touching the transcript', async () => {
    const svc = await freshService();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rec = mkRec('odd-proj', { id: 'odd-1', provider: '__test__' });
    h.store.get.mockResolvedValue(rec as any);
    await svc.materializeOne(rec.id, rec.originalPath);
    expect(h.materializeOut).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unsupported provider'), 'odd-1');
    warn.mockRestore();
  });

  it('a metadata write for a stored Antigravity record lands in its own bucket, never a phantom claude one', async () => {
    const svc = await freshService();
    h.store.get.mockImplementation(async (provider: string) => (provider === 'antigravity' ? ({ id: 'agy-rec', provider: 'antigravity' } as any) : null));
    await svc.noteFlagChanged('agy-rec', 'complete', true, false);
    expect(h.store.setFlag).toHaveBeenCalledWith('antigravity', 'agy-rec', 'complete', true);
    expect(h.store.setFlag).not.toHaveBeenCalledWith('claude', 'agy-rec', 'complete', true);
  });
});

describe('who owns a conversation name (real stores on disk)', () => {
  const realOpts = () => startOpts({
    conversationsRoot: path.join(tmpRoot, 'Personal', 'Conversations'),
    namesRoot: path.join(tmpRoot, 'Personal', 'ConversationNames'),
  });
  const storedTitle = async (svc: Svc, id: string) => (await svc.getConversationStore()?.get('claude', id))?.title;

  it('a name you save is never replaced by a generated one, and the file layout keeps older clients safe', async () => {
    h.useRealStore = true;
    const svc = await freshService(realOpts());
    await svc.noteAutomaticTitle('c1', 'Fix chat scroll', 'claude');
    expect(await storedTitle(svc, 'c1')).toBe('Fix chat scroll');
    expect(await svc.resolveSessionName('claude', 'c1', 'Untitled')).toEqual({ name: 'Fix chat scroll', manual: false });

    expect(await svc.setManualSessionName('claude', 'c1', 'Biology revision')).toEqual({ ok: true, name: 'Biology revision' });
    await svc.noteAutomaticTitle('c1', 'Something else entirely', 'claude');
    await svc.noteAutomaticTitle('c1', 'And another', 'claude');
    // Both the ownership record and the title older clients read; the first generated name is remembered.
    expect(await svc.resolveSessionName('claude', 'c1', 'Untitled')).toEqual({ name: 'Biology revision', manual: true });
    expect(await storedTitle(svc, 'c1')).toBe('Biology revision');
    expect(await svc.getNamingRecord('claude', 'c1')).toMatchObject({ manual: 'Biology revision', auto: 'Fix chat scroll' });

    // Ownership is per conversation and per lane.
    expect([await svc.isSessionNameOwned('claude', 'c2'), await svc.isSessionNameOwned('native', 'c1')]).toEqual([false, false]);
    // WHY: older clients rewrite Personal/Conversations through a fixed field list, so ownership lives beside it.
    expect(fs.existsSync(path.join(tmpRoot, 'Personal', 'ConversationNames', 'claude', 'c1.json'))).toBe(true);
    expect(fs.readdirSync(path.join(tmpRoot, 'Personal', 'Conversations', 'claude'))).toEqual(['c1.json']);
  });

  it('saving the same text still takes ownership; a blank save is refused and changes nothing', async () => {
    h.useRealStore = true;
    const svc = await freshService(realOpts());
    await svc.noteAutomaticTitle('c1', 'Fix chat scroll', 'claude');
    await svc.setManualSessionName('claude', 'c1', 'Fix chat scroll');
    await svc.noteAutomaticTitle('c1', 'Renamed by the model', 'claude');
    expect(await storedTitle(svc, 'c1')).toBe('Fix chat scroll');

    await svc.setManualSessionName('claude', 'c2', 'Mine');
    const blank = await svc.setManualSessionName('claude', 'c2', '   ');
    expect(blank.ok).toBe(false);
    expect(await svc.isSessionNameOwned('claude', 'c2')).toBe(true);
  });

  it('says why a name or note could not be written', async () => {
    h.useRealStore = true;
    const svc = await freshService(realOpts());
    // A plain file where each store needs its provider folder.
    for (const dir of ['ConversationNames', 'Conversations']) {
      fs.rmSync(path.join(tmpRoot, 'Personal', dir, 'claude'), { recursive: true, force: true });
      fs.mkdirSync(path.join(tmpRoot, 'Personal', dir), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'Personal', dir, 'claude'), '');
    }
    const named = await svc.setManualSessionName('claude', 'c1', 'Mine');
    expect(named).toMatchObject({ ok: false, error: expect.stringMatching(/ENOTDIR|EEXIST|ENOENT|not a directory/) });
    const noted = await svc.noteSessionNote('c1', 'n', false);
    expect(noted).toMatchObject({ ok: false, error: expect.stringMatching(/ENOTDIR|EEXIST|ENOENT|not a directory/) });
  });

  it('ownership survives a restart', async () => {
    h.useRealStore = true;
    const first = await freshService(realOpts());
    await first.setManualSessionName('claude', 'c1', 'Biology revision');
    const again = await freshService(realOpts());
    expect(await again.isSessionNameOwned('claude', 'c1')).toBe(true);
    await again.noteAutomaticTitle('c1', 'Should not land', 'claude');
    expect(await storedTitle(again, 'c1')).toBe('Biology revision');
  });
});

/** Seeds the claude bucket BEFORE start, so the start-up sweep sees it. */
function listOnlyBeforeStart(...recs: any[]) { listOnly('claude', recs); }
