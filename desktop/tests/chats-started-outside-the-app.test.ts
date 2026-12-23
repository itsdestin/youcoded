// Chats run outside the app (bare `claude` in a terminal) never fire the live path, so the catch-up scan walks ~/.claude/projects and
// records what it finds (main/conversations/reconciler.ts). Real temp folders and the real record store, no fs mocking: the point is
// real transcript reads and a real read-modify-write on disk.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reconcile } from '../src/main/conversations/reconciler';
import { ccProjectSlug } from '../src/main/slug-encoding';
import { createConversationStore, type ConversationStore } from '../src/main/conversations/conversation-store';

const sid = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const [A, B, C, D, E, F, G] = [1, 2, 3, 4, 5, 6, 7].map(sid);
const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';

let tmp: string, projectsDir: string, topicsDir: string, store: ConversationStore;
let mirrored: Array<{ p: string; key: string; sid: string }>;
const mirror = (p: string, key: string, id: string) => { mirrored.push({ p, key, sid: id }); };
const scan = (extra: Record<string, unknown> = {}, s: ConversationStore = store) => reconcile({ projectsDir, topicsDir, store: s, device: 'Dev1', mirror, ...extra } as any);

/** A realistic transcript (meta line, a user prompt, a long reply: over the 500-byte floor) in <projects>/<slug>/<id>.jsonl. */
function transcript(slug: string, id: string, o: { prompt?: string; last?: string } = {}): string {
  const dir = path.join(projectsDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file,
    line({ type: 'user', isMeta: true, uuid: 'm1', timestamp: '2026-06-01T10:00:00Z', message: { content: 'meta noise' } }) +
    line({ type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-06-01T10:00:01Z', message: { content: o.prompt ?? 'fix the reconciler please' } }) +
    line({ type: 'assistant', uuid: 'a1', timestamp: o.last ?? '2026-06-01T10:05:00Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done. '.repeat(40) }] } }));
  return file;
}
const raw = (slug: string, id: string, body: string) => { fs.mkdirSync(path.join(projectsDir, slug), { recursive: true }); fs.writeFileSync(path.join(projectsDir, slug, `${id}.jsonl`), body); };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-reconcile-'));
  projectsDir = path.join(tmp, '.claude', 'projects');
  topicsDir = path.join(tmp, '.claude', 'topics');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(topicsDir, { recursive: true });
  store = createConversationStore(path.join(tmp, 'conversations'));
  mirrored = [];
});
afterEach(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } });

// Windows file symlinks need Developer Mode; skip where the OS forbids them.
const canSymlink = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-symlink-probe-'));
  try { fs.writeFileSync(path.join(probe, 'target'), 'x'); fs.symlinkSync('target', path.join(probe, 'link'), 'file'); return true; } catch { return false; }
  finally { try { fs.rmSync(probe, { recursive: true, force: true }); } catch { /* best-effort */ } }
})();

describe('finding chats the app never saw', () => {
  it('records each real session once, with the right project, title and last-active time, and skips what is not a chat', async () => {
    const hyphenated = path.join('C:', 'Users', 'desti', 'youcoded-dev');
    const caseDrift = path.join('C:', 'Users', 'Desti', 'MyApp-Client');
    const aFile = transcript('C--proj-alpha', A, { last: '2026-06-10T12:00:00Z' });
    fs.utimesSync(aFile, new Date('2020-01-01'), new Date('2020-01-01')); // WHY: mtimes lie after any sync; last-active must come from the content
    fs.writeFileSync(path.join(topicsDir, `topic-${A}`), 'Reconciler Work');
    transcript('C--proj-beta', B, { prompt: 'derive my title' });
    raw('C--proj-gamma', C, line({ type: 'user', isMeta: true, uuid: 'm1', timestamp: '2026-06-01T10:05:00Z', message: { content: 'z'.repeat(600) } })); // no prompt to title from
    transcript(ccProjectSlug(hyphenated), D);
    transcript(ccProjectSlug(caseDrift).toLowerCase(), E);   // Windows paths differ in case from CC's on-disk slug
    transcript('C--Users-someone-else-secret-proj', F);      // a folder this device does not know
    transcript('C--Users-desti', G);                          // a genuine home-folder session (a real file, not a link)
    // Everything below must leave no record: a bad name, a tiny file, a corrupt one (no readable time).
    transcript('C--proj-alpha', 'not-a-valid-uuid');
    raw('C--proj-tiny', sid(8), 'tiny');
    raw('C--proj-corrupt', sid(9), 'not json at all '.repeat(50) + '\n');

    const n = await scan({ knownFolders: [hyphenated, caseDrift] });
    expect(n).toBe(7);
    const rec = async (id: string) => (await store.get('claude', id))!;
    expect(await store.list('claude')).toHaveLength(7);
    expect((await rec(A))).toMatchObject({ projectName: 'alpha', device: 'Dev1', title: 'Reconciler Work', lastActive: '2026-06-10T12:00:00.000Z', transcriptRef: `claude/transcripts/alpha/${A}.jsonl` });
    expect((await rec(B)).title).toBe('derive my title');
    expect((await rec(C)).title).toBe('');
    // The exact folder name when this device knows the folder, not the lossy last-segment guess ('dev') that would orphan its transcript.
    expect(await rec(D)).toMatchObject({ projectName: 'youcoded-dev', transcriptRef: `claude/transcripts/youcoded-dev/${D}.jsonl` });
    expect((await rec(E)).projectName).toBe('MyApp-Client');
    expect((await rec(F)).projectName).toBe('proj');
    expect((await rec(G)).projectName).toBe('desti');
    expect(mirrored.find((m) => m.sid === D)).toMatchObject({ key: 'youcoded-dev', p: path.join(projectsDir, ccProjectSlug(hyphenated), `${D}.jsonl`) });
    expect(mirrored.map((m) => m.sid).sort()).toEqual([A, B, C, D, E, F, G].sort()); // each scanned once, and nothing skipped was mirrored
  });

  it.skipIf(!canSymlink)('skips the legacy link that points a chat at the home folder, and records the real file in its own folder', async () => {
    // WHY: following those links tagged every linked chat with the home folder's name and bucketed all transcripts together.
    const real = transcript('C--Users-desti-youcoded-dev', A);
    fs.mkdirSync(path.join(projectsDir, 'C--Users-desti'), { recursive: true });
    fs.symlinkSync(path.join('..', 'C--Users-desti-youcoded-dev', `${A}.jsonl`), path.join(projectsDir, 'C--Users-desti', `${A}.jsonl`), 'file');
    expect(await scan()).toBe(1);
    expect(await store.get('claude', A)).toMatchObject({ projectName: 'dev', transcriptRef: `claude/transcripts/dev/${A}.jsonl` });
    expect(mirrored).toEqual([{ p: real, key: 'dev', sid: A }]);
  });

  it('brings a stale record up to date and leaves a fresher one alone, and a later pass re-reads only what grew', async () => {
    await store.upsert({ id: A, provider: 'claude', projectName: 'alpha', device: 'OldDevice', lastActive: '2026-06-01T00:00:00.000Z', title: 'Existing' });
    await store.upsert({ id: B, provider: 'claude', projectName: 'beta', device: 'OldDevice', lastActive: '2026-07-10T00:00:00.000Z', title: 'Fresher' });
    const aFile = transcript('C--proj-alpha', A, { last: '2026-06-20T12:00:00Z' });
    transcript('C--proj-beta', B, { last: '2026-06-01T12:00:00Z' });
    expect(await scan()).toBe(1); // only the stale one is written
    expect(await store.get('claude', A)).toMatchObject({ lastActive: '2026-06-20T12:00:00.000Z', device: 'Dev1', title: 'Existing' }); // the real title survives
    expect(await store.get('claude', B)).toMatchObject({ device: 'OldDevice', lastActive: '2026-07-10T00:00:00.000Z' });
    expect(mirrored.map((m) => m.sid).sort()).toEqual([A, B].sort()); // the fresh one is still mirrored: cheap and idempotent

    const before = await store.list('claude');
    mirrored = [];
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      expect(await scan()).toBe(0);
      expect(openSpy.mock.calls.filter(([p]) => String(p).startsWith(projectsDir))).toEqual([]); // unchanged transcripts are not tail-read again
    } finally { openSpy.mockRestore(); }
    expect(await store.list('claude')).toEqual(before);
    expect(mirrored.map((m) => m.sid).sort()).toEqual([A, B].sort());

    fs.appendFileSync(aFile, line({ type: 'assistant', uuid: 'a2', timestamp: '2026-06-25T09:00:00Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'more' }] } }));
    expect(await scan()).toBe(1);
    expect((await store.get('claude', A))!.lastActive).toBe('2026-06-25T09:00:00.000Z');
  });

  it('carries on past a file whose record cannot be written or whose mirror throws, and never blocks the main thread with synchronous file calls', async () => {
    transcript('C--proj-alpha', A);
    transcript('C--proj-beta', B);
    const failing: ConversationStore = { ...store, upsert: async (input) => { if (input.id === A) throw new Error('boom (simulated lock timeout)'); return store.upsert(input); } };
    expect(await scan({}, failing)).toBe(1);
    expect(await store.get('claude', A)).toBeNull();
    expect(await store.get('claude', B)).not.toBeNull();

    let calls = 0;
    expect(await scan({ mirror: () => { calls++; throw new Error('mirror boom'); } })).toBe(1); // A lands now; B was already recorded
    expect(calls).toBe(2);
    expect(await store.get('claude', A)).not.toBeNull();

    // WHY: the scan runs at startup and every 30 minutes over every transcript ever written; a synchronous call freezes every window.
    const known = path.join(tmp, 'alpha'); fs.mkdirSync(known);
    fs.writeFileSync(path.join(topicsDir, `topic-${C}`), 'A topic'); transcript('C--proj-gamma', C);
    const spies = (['readdirSync', 'lstatSync', 'statSync', 'readFileSync', 'realpathSync', 'existsSync', 'openSync', 'readSync'] as const).map((m) => vi.spyOn(fs, m));
    const nativeSpy = vi.spyOn(fs.realpathSync, 'native');
    try {
      expect(await scan({ knownFolders: [known] })).toBe(1);
      // The store's own reads are out of scope; only the scan's transcript, topic and folder reads count.
      const own = (a: unknown[]) => typeof a[0] === 'string' && (a[0].startsWith(projectsDir) || a[0].startsWith(topicsDir) || a[0] === known);
      for (const spy of spies) expect(spy.mock.calls.filter(own)).toEqual([]);
      expect(nativeSpy).not.toHaveBeenCalled();
    } finally { for (const s of spies) s.mockRestore(); nativeSpy.mockRestore(); }
    expect((await store.get('claude', C))!.title).toBe('A topic');
  });
});
