// The on-disk record of every conversation: the real store on a real temp folder (writes, reads, notes/flags/titles,
// removal, path safety), the healer that folds sync-engine conflict copies back in, and the pure merge/parse rules.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createConversationStore, type ConversationStore } from '../src/main/conversations/conversation-store';
import {
  parseRecord, mergeRecords, foldConflictCopies, isConflictCopyName, extractConflictBase,
} from '../src/main/conversations/store-core';
import { rec, recJson, flag, stage, noHealingLeftovers } from './helpers/conversation-records';

const EPOCH = '1970-01-01T00:00:00.000Z';
const T10 = '2026-07-03T10:00:00.000Z';
const COPY = 'sess-1 (from Laptop, 2026-07-03).json';
const DONE = { complete: flag(true, '2026-07-03T13:00:00.000Z') };

let tmp: string;
let dir: string;
let store: ConversationStore;
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const has = (name: string) => fs.existsSync(path.join(dir, name));
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-conv-'));
  dir = path.join(tmp, 'claude');
  store = createConversationStore(tmp);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

// Pause the first attempt to take the canonical's lock, so a second actor can run while a heal is mid-flight.
function holdAtLock(match: (p: string) => boolean) {
  const mkdir = fs.promises.mkdir;
  let entered!: () => void; let release!: () => void;
  const reached = new Promise<void>((r) => { entered = r; });
  const barrier = new Promise<void>((r) => { release = r; });
  let paused = false;
  vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
    if (!paused && match(String(args[0]))) { paused = true; entered(); await barrier; }
    return mkdir(...args);
  });
  return { reached, release };
}

describe('saving and reading a conversation record', () => {
  it('a first save creates the folder and file, and what is returned is what landed on disk', async () => {
    const written = await store.upsert({ id: 'sess-1', provider: 'claude', title: 'First', lastActive: T10, device: 'Laptop' });
    expect(read('sess-1.json')).toEqual(written);
    expect(written).toMatchObject({ schema: 1, id: 'sess-1', title: 'First', lastActive: T10, createdAt: T10, noteUpdatedAt: T10, note: '' });
    expect(store.root()).toBe(tmp);
  });

  it('a later turn updates activity but keeps flags and the existing title', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ title: 'Old title', flags: { pinned: flag(true, '2026-07-03T09:00:00.000Z') } }));
    const merged = await store.upsert({ id: 'sess-1', provider: 'claude', lastActive: '2026-07-03T12:00:00.000Z', device: 'Phone' });
    expect(merged).toMatchObject({ lastActive: '2026-07-03T12:00:00.000Z', device: 'Phone', title: 'Old title' });
    expect(merged.flags.pinned).toEqual(flag(true, '2026-07-03T09:00:00.000Z'));
  });

  it('a save without a time lands its details but never counts as fresh activity, and "Untitled" never replaces a name', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ title: 'Old', projectName: 'old', originalPath: '/old', transcriptRef: 'old-ref' }));
    const rec1 = await store.upsert({ id: 'sess-1', provider: 'claude', projectName: 'new', originalPath: '/new', title: 'New', transcriptRef: 'new-ref' });
    expect(rec1).toMatchObject({ projectName: 'new', originalPath: '/new', title: 'New', transcriptRef: 'new-ref', lastActive: T10, device: 'Laptop' });
    expect((await store.upsert({ id: 'sess-1', provider: 'claude', title: 'Untitled' })).title).toBe('New');
  });

  it.each(['native', 'claude'])('the last-used model updates without activity in the %s lane and survives reopening', async (provider) => {
    const modelA = { modelId: 'model-a', providerType: 'openrouter', providerLabel: 'Cloud' };
    const modelB = { ...modelA, modelId: 'model-b' };
    const before = await store.upsert({ id: 'm', provider, lastActive: T10, device: 'Laptop', lastUsedModel: modelA });
    const updated = await store.upsert({ id: 'm', provider, lastUsedModel: modelB });
    expect(updated).toEqual({ ...before, lastUsedModel: modelB });
    const reopened = createConversationStore(tmp);
    expect(await reopened.get(provider, 'm')).toEqual(updated);
    expect(await reopened.upsert({ id: 'm', provider })).toEqual(updated); // omitting the model keeps it
  });

  it('flags, titles and notes can be set before the first turn and never fake activity', async () => {
    const before = Date.now();
    stage(tmp, 'claude', 's9.json', recJson({ id: 's9', lastActive: EPOCH, flags: { pinned: flag(true, T10) } }));
    await store.setFlag('claude', 's9', 'complete', true);
    const flagged = (await store.get('claude', 's9'))!;
    expect(flagged.lastActive).toBe(EPOCH);
    expect(Date.parse(flagged.flags.complete.updatedAt)).toBeGreaterThanOrEqual(before);
    expect(flagged.flags.pinned.value).toBe(true); // other flags survive
    await store.setFlag('claude', 's6', 'complete', true);
    expect(await store.get('claude', 's6')).toMatchObject({ title: '', lastActive: EPOCH }); // seeded from nothing
    await store.setTitle('claude', 's8', '');
    expect(has('s8.json')).toBe(false); // an empty name seeds nothing
    await store.setTitle('claude', 's8', 'Fresh name');
    expect(await store.get('claude', 's8')).toMatchObject({ title: 'Fresh name', lastActive: EPOCH });
    await store.setNote('claude', 's7', 'remember');
    expect((await store.get('claude', 's7'))!.note).toBe('remember');
    await store.setNote('claude', 's7', ''); // clearing a note is a real value
    expect(await store.get('claude', 's7')).toMatchObject({ note: '', lastActive: EPOCH });
  });

  it('flag, title and note edits on an existing record leave its activity alone', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ title: 'Old name', device: 'Laptop', note: 'n', noteUpdatedAt: '2026-07-01T00:00:00.000Z' }));
    await store.setFlag('claude', 'sess-1', 'archived', true);
    await store.setTitle('claude', 'sess-1', 'New name');
    await store.setNote('claude', 'sess-1', 'changed');
    const r = (await store.get('claude', 'sess-1'))!;
    expect(r).toMatchObject({ title: 'New name', note: 'changed', lastActive: T10, device: 'Laptop' });
    expect(r.flags.archived.value).toBe(true);
    expect(Date.parse(r.noteUpdatedAt)).toBeGreaterThan(Date.parse('2026-07-01T00:00:00.000Z'));
  });

  it('two saves at the same moment both land', async () => {
    await Promise.all([
      store.upsert({ id: 'sess-1', provider: 'claude', title: 'Titled', lastActive: T10 }),
      store.upsert({ id: 'sess-1', provider: 'claude', device: 'DeviceB', lastActive: '2026-07-03T11:00:00.000Z' }),
    ]);
    expect(await store.get('claude', 'sess-1')).toMatchObject({ title: 'Titled', device: 'DeviceB' });
  });

  it('reads degrade softly: missing, corrupt (left in place) and unknown folders', async () => {
    expect(await store.get('claude', 'nope')).toBeNull();
    stage(tmp, 'claude', 'sess-1.json', 'this is not json {{{');
    stage(tmp, 'claude', 'a.json', recJson({ id: 'a' }));
    stage(tmp, 'claude', 'b.json', recJson({ id: 'b' }));
    expect(await store.get('claude', 'sess-1')).toBeNull();
    expect(has('sess-1.json')).toBe(true); // a read never deletes
    expect((await store.list('claude')).map((r) => r.id).sort()).toEqual(['a', 'b']);
    expect(await store.list('gemini')).toEqual([]);
  });

  it('a record whose provider differs from its folder is never served', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ provider: 'native' }));
    await store.upsert({ id: 'sess-1', provider: 'claude', title: 'Mine' });
    expect(await store.get('claude', 'sess-1')).toMatchObject({ provider: 'claude', title: 'Mine' });
  });
});

describe('removing a record', () => {
  it('deletes the record and its conflict copies so a read cannot bring it back, and spares neighbours', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson());
    stage(tmp, 'claude', COPY, recJson());
    stage(tmp, 'claude', 'sess-1 (from Desktop, 2026-07-04).json', recJson());
    stage(tmp, 'claude', 'sess-1 (from Phone, 2026-07-04).json.healing-77-old', recJson());
    stage(tmp, 'claude', 'sess-2.json', recJson({ id: 'sess-2' }));
    stage(tmp, 'claude', 'sess-2 (from Laptop, 2026-07-03).json', recJson({ id: 'sess-2' }));
    expect(await store.remove('claude', 'sess-1')).toBe(true);
    expect(await store.get('claude', 'sess-1')).toBeNull();
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('sess-1'))).toEqual([]);
    expect(await store.get('claude', 'sess-2')).not.toBeNull();
  });

  it('reports false for unknown ids and refuses unsafe names', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson());
    expect(await store.remove('claude', 'nope')).toBe(false);
    expect(await store.remove('claude', '../../etc/passwd')).toBe(false);
    expect(await store.remove('..', 'sess-1')).toBe(false);
    expect(await store.remove('gemini', 'sess-1')).toBe(false);
    expect(has('sess-1.json')).toBe(true);
  });

  it('a removal that lands while a heal waits for the lock is not undone by it', async () => {
    stage(tmp, 'claude', COPY, recJson());
    const hold = holdAtLock((p) => p.endsWith('sess-1.json.lock'));
    const healing = store.get('claude', 'sess-1');
    await hold.reached;
    try { expect(await store.remove('claude', 'sess-1')).toBe(true); } finally { hold.release(); await healing; }
    expect(await store.get('claude', 'sess-1')).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('path safety', () => {
  let base: string;
  let s: ConversationStore;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-trav-'));
    const root = path.join(base, 'nested', 'store');
    fs.mkdirSync(root, { recursive: true });
    s = createConversationStore(root);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it('writes with an escaping or device-style name throw and write nothing outside the store', async () => {
    const bad = [s.setFlag('claude', '../../escape', 'c', true), s.setTitle('claude', '..', 'Evil'), s.setNote('claude', '../x', 'n'),
      s.upsert({ id: '../../escape', provider: 'claude', lastActive: T10 }), s.upsert({ id: 'ok', provider: '..\\..', lastActive: T10 }),
      s.setFlag('claude', 'con', 'c', true), s.setFlag('claude', 'NUL', 'c', true), s.setFlag('claude', 'com1', 'c', true),
      s.setFlag('con', 'sess-1', 'c', true), s.setFlag('claude', 'a/b', 'c', true), s.setFlag('claude', 'a b', 'c', true)];
    for (const p of bad) await expect(p).rejects.toThrow(/invalid/i);
    expect(fs.existsSync(path.join(base, 'escape.json'))).toBe(false);
    expect(fs.existsSync(path.join(base, 'nested', 'escape.json'))).toBe(false);
  });

  it('reads with escaping names find nothing even when real records sit where they point', async () => {
    fs.writeFileSync(path.join(base, 'nested', 'secret.json'), recJson({ id: 'secret' }));
    fs.mkdirSync(path.join(base, 'nested', 'outside'));
    fs.writeFileSync(path.join(base, 'nested', 'outside', 'x.json'), recJson({ id: 'x' }));
    expect(await s.get('claude', '../secret')).toBeNull();
    expect(await s.get('..', 'secret')).toBeNull();
    expect(await s.get('claude', '.')).toBeNull();
    expect(await s.list('../outside')).toEqual([]);
    expect(await s.list('..')).toEqual([]);
  });
});

describe('healing sync conflict copies', () => {
  it('folds a copy into the record (newest activity and each newest flag win) and removes the copy', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ lastActive: '2026-07-03T12:00:00.000Z' }));
    stage(tmp, 'claude', COPY, recJson({ lastActive: '2026-07-03T08:00:00.000Z', flags: DONE }));
    const folded = (await store.get('claude', 'sess-1'))!;
    expect(folded).toMatchObject({ lastActive: '2026-07-03T12:00:00.000Z', flags: DONE });
    expect(read('sess-1.json').flags).toEqual(DONE); // persisted, not just returned
    expect(has(COPY)).toBe(false);
    expect(noHealingLeftovers(dir)).toBe(true);
  });

  it('rebuilds the record from copies when no original exists', async () => {
    stage(tmp, 'claude', 'sess-2 (from Laptop, 2026-07-03).json', recJson({ id: 'sess-2', title: 'Only copy', flags: DONE }));
    expect(await store.get('claude', 'sess-2')).toMatchObject({ title: 'Only copy', flags: DONE });
    expect(fs.readdirSync(dir)).toEqual(['sess-2.json']);
  });

  it('list heals too, and a device label containing the quarantine marker is still recognised', async () => {
    stage(tmp, 'claude', 'sess-1 (from Laptop.healing-backup, 2026-07-03).json', recJson());
    stage(tmp, 'claude', 'sess-1 (from A.healing-backup, 2026-07-03).json.healing-123-old-nonce', recJson());
    expect((await store.list('claude')).map((r) => r.title)).toEqual(['Hello']);
    expect(fs.readdirSync(dir)).toEqual(['sess-1.json']);
  });

  it('adopts a quarantine file left by a crashed healer', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson());
    stage(tmp, 'claude', COPY + '.healing-424242', recJson({ flags: DONE }));
    expect((await store.get('claude', 'sess-1'))!.flags).toEqual(DONE);
    expect(noHealingLeftovers(dir)).toBe(true);
  });

  it('leaves non-record copies, other providers, foreign ids and corrupt copies alone while still folding good ones', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson());
    stage(tmp, 'claude', 'notes (from Laptop, 2026-07-03).txt', 'notes');
    stage(tmp, 'gemini', COPY, recJson({ provider: 'gemini', flags: DONE }));
    stage(tmp, 'claude', 'sess-1 (from C, 2026-07-03).json', recJson({ id: 'other-id', flags: DONE }));
    stage(tmp, 'claude', 'sess-1 (from A, 2026-07-03).json', 'corrupt garbage {{{');
    stage(tmp, 'claude', 'sess-1 (from B, 2026-07-03).json', recJson({ flags: { pinned: flag(true, '2026-07-03T13:00:00.000Z') } }));
    const r = (await store.get('claude', 'sess-1'))!;
    expect(r.flags).toEqual({ pinned: flag(true, '2026-07-03T13:00:00.000Z') });
    expect(fs.readFileSync(path.join(dir, 'sess-1 (from A, 2026-07-03).json'), 'utf8')).toBe('corrupt garbage {{{');
    for (const kept of ['notes (from Laptop, 2026-07-03).txt', 'sess-1 (from C, 2026-07-03).json']) expect(has(kept)).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'gemini', COPY))).toBe(true);
    expect(has('sess-1 (from B, 2026-07-03).json')).toBe(false);
    expect(noHealingLeftovers(dir)).toBe(true);
  });

  it.each(['{{{', '', '{}', recJson({ id: 'other' }), recJson({ provider: 'native' })])(
    'an unreadable original %j is set aside, healing proceeds and later writes land', async (bytes) => {
      stage(tmp, 'claude', 'sess-1.json', bytes);
      stage(tmp, 'claude', 'sess-1 (from A, 2026-07-03).json', recJson({ flags: DONE }));
      expect((await store.get('claude', 'sess-1'))!.flags).toEqual(DONE);
      const damaged = fs.readdirSync(dir).filter((n) => n.startsWith('sess-1.json.damaged-'));
      expect(damaged.map((n) => fs.readFileSync(path.join(dir, n), 'utf8'))).toEqual(bytes.trim() ? [bytes] : []);
      await store.upsert({ id: 'sess-1', provider: 'claude', title: 'New title' });
      expect((await store.get('claude', 'sess-1'))!.title).toBe('New title');
      expect((await store.list('claude')).map((r) => r.id)).toEqual(['sess-1']); // kept bytes are never a record
      expect(fs.readdirSync(dir).filter((n) => n.includes('.damaged-'))).toEqual(damaged);
    });

  it('a save over an unreadable original keeps its bytes', async () => {
    stage(tmp, 'claude', 'sess-1.json', '{"id":"sess-1", truncated');
    await store.upsert({ id: 'sess-1', provider: 'claude', title: 'Fresh' });
    const damaged = fs.readdirSync(dir).filter((n) => n.includes('.damaged-'));
    expect(damaged).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, damaged[0]), 'utf8')).toBe('{"id":"sess-1", truncated');
  });

  it.each(['{{{', '{}', recJson({ id: 'other' }), recJson({ provider: 'native' })])(
    'invalid copies and old claims %j are left untouched and seed nothing', async (bytes) => {
      const original = 'sess-1 (from A, 2026-07-03).json';
      const oldClaim = original + `.healing-${process.pid}`;
      stage(tmp, 'claude', original, bytes);
      stage(tmp, 'claude', oldClaim, bytes);
      expect(await store.get('claude', 'sess-1')).toBeNull();
      expect(await store.list('claude')).toEqual([]);
      expect(fs.readdirSync(dir).sort()).toEqual([original, oldClaim].sort());
    });

  it.each(['original', 'claim'])('a transient %s read failure loses nothing and heals on retry', async (phase) => {
    const name = 'sess-1 (from A, 2026-07-03).json';
    stage(tmp, 'claude', name, recJson());
    const hit = (f: unknown) => (phase === 'claim' ? String(f).includes('.healing-') : String(f).endsWith(name));
    const fail = () => Object.assign(new Error('injected read failure'), { code: 'EIO' });
    const readSync = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((f, ...a) => { if (hit(f)) throw fail(); return readSync(f, ...a); });
    const readAsync = fs.promises.readFile;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (f, ...a) => { if (hit(f)) throw fail(); return readAsync(f, ...a); });
    expect(await store.get('claude', 'sess-1')).toBeNull();
    vi.restoreAllMocks();
    const names = fs.readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, names[0]), 'utf8')).toBe(recJson());
    expect((await store.get('claude', 'sess-1'))?.title).toBe('Hello');
  });

  it.each(['{{{', '{}', recJson({ id: 'other' }), recJson({ provider: 'native' })])(
    'bytes swapped in after the claim are revalidated; only the valid claim is cleaned, after the fold is saved: %j', async (bytes) => {
      const name = 'sess-1 (from A, 2026-07-03).json';
      const oldClaim = name + `.healing-${process.pid}`;
      stage(tmp, 'claude', oldClaim, 'retained evidence');
      stage(tmp, 'claude', name, recJson());
      stage(tmp, 'claude', 'sess-1 (from B, 2026-07-03).json', recJson());
      const rename = fs.renameSync;
      const claimed: string[] = [];
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === path.join(dir, name)) fs.writeFileSync(from, bytes);
        claimed.push(String(to));
        rename(from, to);
      });
      const unlink = fs.unlinkSync;
      const cleaned: string[] = [];
      vi.spyOn(fs, 'unlinkSync').mockImplementation((f) => {
        expect(read('sess-1.json').title).toBe('Hello'); // fold persisted before any claim is deleted
        cleaned.push(String(f));
        unlink(f);
      });
      await store.get('claude', 'sess-1');
      expect(new Set(claimed).size).toBe(2);
      for (const f of claimed) expect(f).toMatch(/\.healing-\d+-[0-9a-f-]{36}$/);
      expect(cleaned).toEqual([claimed.find((f) => f.includes('(from B,'))]);
      expect(fs.readFileSync(claimed.find((f) => f.includes('(from A,'))!, 'utf8')).toBe(bytes);
      expect(fs.readFileSync(path.join(dir, oldClaim), 'utf8')).toBe('retained evidence');
    });

  it.each(['read', 'rename', 'unlink'])('claims are kept after a %s failure on the record and healed on retry', async (fault) => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ title: 'Before' }));
    stage(tmp, 'claude', 'sess-1 (from A, 2026-07-03).json', recJson({ title: 'After', lastActive: '2026-07-04T00:00:00Z' }));
    const target = path.join(dir, 'sess-1.json');
    const before = fs.readFileSync(target, 'utf8');
    if (fault === 'read') {
      const readAsync = fs.promises.readFile;
      let failed = false;
      vi.spyOn(fs.promises, 'readFile').mockImplementation(async (f, ...a) => {
        if (!failed && String(f) === target) { failed = true; throw Object.assign(new Error('injected'), { code: 'EIO' }); }
        return readAsync(f, ...a);
      });
    }
    if (fault === 'rename') vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('injected'));
    if (fault === 'unlink') vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('injected'); });
    await store.get('claude', 'sess-1');
    expect(noHealingLeftovers(dir)).toBe(false);
    if (fault !== 'unlink') expect(fs.readFileSync(target, 'utf8')).toBe(before);
    vi.restoreAllMocks();
    expect((await store.get('claude', 'sess-1'))?.title).toBe('After');
    expect(noHealingLeftovers(dir)).toBe(true);
  });

  it('a second healer reclaims an already-read claim without deleting a recreated copy', async () => {
    const name = 'sess-1 (from A, 2026-07-03).json';
    stage(tmp, 'claude', name, recJson({ flags: { pinned: flag(true, '2026-07-03T00:00:00Z') } }));
    const hold = holdAtLock((p) => p.endsWith('.lock'));
    const first = store.get('claude', 'sess-1');
    await hold.reached;
    try {
      stage(tmp, 'claude', name, recJson({ flags: { complete: flag(true, '2026-07-03T00:00:00Z') } }));
      const second = await createConversationStore(tmp).get('claude', 'sess-1');
      expect(Object.keys(second!.flags).sort()).toEqual(['complete', 'pinned']);
      stage(tmp, 'claude', name, 'new unincorporated evidence');
    } finally { hold.release(); await first; }
    expect(Object.keys(read('sess-1.json').flags).sort()).toEqual(['complete', 'pinned']);
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('new unincorporated evidence');
    expect(noHealingLeftovers(dir)).toBe(true);
  });

  it('a copy that vanishes mid-heal does not break the read', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ title: 'Canonical' }));
    stage(tmp, 'claude', COPY, recJson());
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    expect((await store.get('claude', 'sess-1'))?.title).toBe('Canonical');
  });

  it('reads still serve the record when another process holds its lock', async () => {
    stage(tmp, 'claude', 'sess-1.json', recJson({ title: 'Survivor' }));
    stage(tmp, 'claude', COPY, recJson());
    fs.mkdirSync(path.join(dir, 'sess-1.json.lock'));
    expect((await store.get('claude', 'sess-1'))?.title).toBe('Survivor');
    expect((await store.list('claude')).map((r) => r.id)).toEqual(['sess-1']);
  }, 20_000);

  it('many reads in a row list the folder once; a copy dropped in later is healed once the listing is stale', async () => {
    stage(tmp, 'claude', 'a.json', recJson({ id: 'a', title: 'A' }));
    stage(tmp, 'claude', 'b.json', recJson({ id: 'b', title: 'B' }));
    const readdir = vi.spyOn(fs.promises, 'readdir');
    for (let i = 0; i < 20; i++) await store.get('claude', i % 2 ? 'a' : 'b');
    expect(readdir).toHaveBeenCalledTimes(1);
    stage(tmp, 'claude', 'a (from B, 2026-07-03).json', recJson({ id: 'a', title: 'Newer', lastActive: '2026-07-05T00:00:00.000Z' }));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1500);
    expect((await store.get('claude', 'a'))?.title).toBe('Newer');
  });
});

describe('reading and merging record data', () => {
  it('parses a valid record, and rejects broken or wrong-version ones as null', () => {
    const source = rec();
    expect(parseRecord(JSON.stringify(source))).toEqual(source);
    for (const text of ['{ not json', '', 'null', '42', '  ', '[1,2,3']) expect(parseRecord(text)).toBeNull();
    for (const over of [{ schema: 2 }, { id: undefined }, { id: '' }, { provider: undefined }, { provider: '' },
      { lastActive: undefined }, { lastActive: 'not-a-date' }]) {
      expect(parseRecord(JSON.stringify({ ...rec(), ...over }))).toBeNull();
    }
  });

  it('repairs soft damage: bad flags dropped, bad dates replaced, absent note defaults', () => {
    const parsed = parseRecord(JSON.stringify({
      ...rec(), createdAt: 'not-a-date', note: undefined, noteUpdatedAt: undefined,
      flags: { good: flag(true, '2026-07-01T00:00:00.000Z'), s: 'yes', e: {}, bv: { value: 'yes', updatedAt: 'x' }, bu: { value: true, updatedAt: 42 } },
    }))!;
    expect(parsed.flags).toEqual({ good: flag(true, '2026-07-01T00:00:00.000Z') });
    expect(parsed).toMatchObject({ createdAt: rec().lastActive, note: '', noteUpdatedAt: rec().lastActive }); // a bad birth date must not win every earliest-claim merge
    expect(parseRecord(JSON.stringify({ ...rec(), flags: [1, 2] }))!.flags).toEqual({});
    expect(parseRecord(JSON.stringify({ ...rec(), createdAt: undefined }))!.createdAt).toBe(rec().lastActive);
  });

  it('keeps a well-formed last-used model, drops malformed or placeholder ones without losing the record', () => {
    const good = { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' };
    expect(parseRecord(JSON.stringify(rec({ lastUsedModel: good })))?.lastUsedModel).toEqual(good);
    for (const bad of [{ ...good, modelId: '' }, { ...good, modelId: '<synthetic>' }, { ...good, providerType: '' }, { ...good, providerLabel: undefined }, 'not-an-object']) {
      const parsed = parseRecord(JSON.stringify({ ...rec(), lastUsedModel: bad }));
      expect(parsed?.id).toBe('sess-1');
      expect(parsed && 'lastUsedModel' in parsed).toBe(false);
    }
    expect('lastUsedModel' in parseRecord(JSON.stringify(rec()))!).toBe(false);
  });

  it('merging: newer side wins activity, earliest birth kept, each flag and the note merge on their own clocks', () => {
    const base = rec({ lastActive: '2026-07-03T10:00:00.000Z', device: 'Laptop', createdAt: '2026-07-01T00:00:00.000Z',
      flags: { pinned: flag(true, '2026-07-02T00:00:00.000Z'), a: flag(true, '2026-07-01T00:00:00.000Z') }, note: 'old', noteUpdatedAt: '2026-07-13T01:00:00.000Z' });
    const incoming = rec({ lastActive: '2026-07-04T10:00:00.000Z', device: 'Desktop', createdAt: '2026-07-05T00:00:00.000Z',
      flags: { pinned: flag(false, '2026-07-06T00:00:00.000Z'), b: flag(true, '2026-07-02T00:00:00.000Z') }, note: 'new', noteUpdatedAt: '2026-07-13T05:00:00.000Z' });
    const m = mergeRecords(base, incoming);
    expect(m).toMatchObject({ lastActive: incoming.lastActive, device: 'Desktop', createdAt: base.createdAt, note: 'new' });
    expect(m.flags).toEqual({ pinned: flag(false, '2026-07-06T00:00:00.000Z'), a: base.flags.a, b: incoming.flags.b });
    // An older record's newer flag and newer note still land even though its activity loses.
    const older = rec({ lastActive: '2026-07-02T00:00:00.000Z', device: 'Phone', flags: { pinned: flag(true, '2026-07-09T00:00:00.000Z') }, note: 'newest note', noteUpdatedAt: '2026-07-20T00:00:00.000Z' });
    expect(mergeRecords(base, older)).toMatchObject({ device: 'Laptop', note: 'newest note' });
    expect(mergeRecords(base, older).flags.pinned).toEqual(older.flags.pinned);
  });

  it.each([
    ['a real title beats an empty one on a newer side', 'Real', '', 'Real'],
    ["a real title beats 'Untitled' on a newer side", 'Real', 'Untitled', 'Real'],
    ["a newer real title beats an older 'Untitled'", 'Untitled', 'Real', 'Real'],
    ['two real titles: the newest wins', 'Older', 'Newer', 'Newer'],
  ])('title: %s', (_n, olderTitle, newerTitle, expected) => {
    const older = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: olderTitle });
    const newer = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: newerTitle });
    expect(mergeRecords(older, newer).title).toBe(expected);
    expect(mergeRecords(newer, older).title).toBe(expected);
  });

  it('two placeholder titles stay placeholders; the model travels with activity but never disappears', () => {
    const a = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'Untitled', lastUsedModel: { modelId: 'a', providerType: 'o', providerLabel: 'O' } });
    const b = rec({ lastActive: '2026-07-09T00:00:00.000Z', title: '' });
    expect(['', 'Untitled']).toContain(mergeRecords(a, b).title);
    expect(mergeRecords(a, b).lastUsedModel?.modelId).toBe('a');
    const b2 = rec({ lastActive: '2026-07-09T00:00:00.000Z', lastUsedModel: { modelId: 'b', providerType: 'o', providerLabel: 'O' } });
    expect(mergeRecords(a, b2).lastUsedModel?.modelId).toBe('b');
  });

  it('exact ties resolve by content, the same in either order, so devices converge', () => {
    const same = '2026-07-05T12:00:00.000Z';
    const x = rec({ lastActive: same, device: 'Laptop', title: 'Title from laptop', flags: { pinned: flag(true, same) }, createdAt: '2026-07-01T00:00:00Z' });
    const y = rec({ lastActive: same, device: 'Desktop', title: 'Title from desktop', flags: { pinned: flag(false, same) }, createdAt: '2026-07-01T00:00:00.000Z' });
    const xy = mergeRecords(x, y);
    expect(xy).toEqual(mergeRecords(y, x));
    expect(xy).toMatchObject({ device: 'Laptop', title: 'Title from laptop' }); // concrete winner pinned so a comparator change is caught
    expect(xy.flags.pinned).toEqual(flag(true, same));
    expect(xy.createdAt).toBe('2026-07-01T00:00:00.000Z'); // equal instants, the smaller spelling
  });

  it('recognises conflict-copy names (even with ")" in the device) and recovers the original name', () => {
    for (const n of ['abc123 (from Laptop, 2026-07-03).json', 'abc123 (from Laptop, Jul 3).json', 'abc123 (from foo)bar, 2026-07-03).json']) {
      expect(isConflictCopyName(n)).toBe(true);
      expect(extractConflictBase(n)).toBe('abc123.json');
    }
    expect(isConflictCopyName('abc123.json')).toBe(false);
    expect(extractConflictBase('abc123.json')).toBeNull();
  });

  it('folding copies matches pairwise merging, ignores order, and is a no-op without copies', () => {
    const canonical = rec({ lastActive: '2026-07-03T00:00:00.000Z', title: 'Canonical', flags: { pinned: flag(true, '2026-07-03T00:00:00.000Z') } });
    const c1 = rec({ lastActive: '2026-07-05T00:00:00.000Z', device: 'Desktop', title: 'Copy One', flags: { archived: flag(true, '2026-07-05T00:00:00.000Z') } });
    const c2 = rec({ lastActive: '2026-07-04T00:00:00.000Z', device: 'Phone', title: 'Copy Two', createdAt: '2026-06-01T00:00:00.000Z', note: 'n2', noteUpdatedAt: '2026-08-01T00:00:00.000Z', flags: { pinned: flag(false, '2026-07-06T00:00:00.000Z') } });
    const fwd = foldConflictCopies(canonical, [c1, c2]);
    expect(fwd).toEqual(foldConflictCopies(canonical, [c2, c1]));
    expect(fwd).toEqual(mergeRecords(mergeRecords(canonical, c1), c2));
    expect(fwd).toMatchObject({ lastActive: c1.lastActive, device: 'Desktop', createdAt: c2.createdAt, note: 'n2', noteUpdatedAt: c2.noteUpdatedAt });
    expect(fwd.flags).toEqual({ pinned: flag(false, '2026-07-06T00:00:00.000Z'), archived: flag(true, '2026-07-05T00:00:00.000Z') });
    expect(foldConflictCopies(canonical, [])).toEqual(canonical);
  });

  // A real saved model must survive healing when the newest copy has none, and the pick must not depend on listing order.
  it('folding keeps the latest-active real model in any order, even when the newest copy has none', () => {
    const model = (id: string) => ({ modelId: id, providerType: 'openrouter', providerLabel: 'OpenRouter' });
    const canonical = rec({ lastActive: '2026-07-01T00:00:00.000Z', lastUsedModel: undefined });
    const a = rec({ lastActive: '2026-07-02T00:00:00.000Z', lastUsedModel: model('x') });
    const b = rec({ lastActive: '2026-07-03T00:00:00.000Z', lastUsedModel: model('y') });
    const c = rec({ lastActive: '2026-07-04T00:00:00.000Z', lastUsedModel: undefined });
    for (const order of [[a, b, c], [c, a, b], [b, c, a], [c, b, a]]) {
      expect(foldConflictCopies(canonical, order).lastUsedModel?.modelId).toBe('y');
    }
  });

  it('folding heals to the newest REAL title in any order, and picks activity from the original inputs on a three-way tie', () => {
    const canon = rec({ lastActive: '2026-07-05T00:00:00.000Z', title: '' });
    const b = rec({ lastActive: '2026-07-01T00:00:00.000Z', title: 'M-title' });
    const c = rec({ lastActive: '2026-07-03T00:00:00.000Z', title: 'Q-title' });
    expect(foldConflictCopies(canon, [b, c]).title).toBe('Q-title');
    expect(foldConflictCopies(canon, [c, b]).title).toBe('Q-title');
    const same = '2026-07-05T12:00:00.000Z';
    const tc = rec({ lastActive: same, title: 'Untitled', device: 'C-dev' });
    const alpha = rec({ lastActive: same, title: 'Alpha', device: 'B-dev' });
    const delta = rec({ lastActive: same, title: 'Delta', device: 'A-dev' });
    const fwd = foldConflictCopies(tc, [alpha, delta]);
    expect(fwd).toEqual(foldConflictCopies(tc, [delta, alpha]));
    expect(fwd).toMatchObject({ device: 'C-dev', title: 'Delta' });
  });
});
