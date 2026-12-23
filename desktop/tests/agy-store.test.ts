// AgyStore: the append-only lane for Antigravity chats (temp dirs, no agy involved).
import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgyStore, type AgySessionHeader } from '../src/main/agy/store';
import { ignoredInText } from '../src/main/agy/lane-file';
import { readTranscriptPage } from '../src/main/transcript-page';
import { extractNativeUserTurns } from '../src/main/chatsearch-index/index-core';
import type { TranscriptEvent } from '../src/shared/types';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-'));
// WHY retries: a late write can raise ENOTEMPTY into a passing test (test-suite-hygiene).
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
let n = 0;
const fresh = () => new AgyStore(path.join(tmp, `home-${n++}`));
const header = (id: string, cwd = '/work/proj'): AgySessionHeader => ({ v: 1, provider: 'antigravity', sessionId: id, acpSessionId: 'ACP-1', cwd, createdAt: 1000 });
let uuidCounter = 0;
const ev = (type: string, data: Record<string, unknown>, sessionId = 'a') =>
  ({ type, sessionId, uuid: `u${uuidCounter++}`, timestamp: 1, data }) as unknown as TranscriptEvent;

describe('AgyStore', () => {
  it('lives in its own lane beside, not inside, the native sessions folder', () => {
    const p = fresh().pathFor('/work/proj', 'a');
    expect(p).toContain(`${path.sep}.youcoded${path.sep}antigravity-sessions${path.sep}`);
    expect(p).not.toContain(`${path.sep}.youcoded${path.sep}sessions${path.sep}`);
  });

  it('writes the header first, then events in order, and reads them back identically', async () => {
    const store = fresh();
    await store.create(header('a'));
    const events = [ev('user-message', { text: 'hi' }), ev('tool-use', { toolUseId: 't', toolName: 'x', toolInput: {} }), ev('turn-complete', {})];
    for (const e of events) await store.append('/work/proj', e);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ provider: 'antigravity', sessionId: 'a', acpSessionId: 'ACP-1' });
    expect(await store.readEvents('/work/proj', 'a')).toEqual(events);
  });

  it('a settings change can carry one event line, added in the same write', async () => {
    const store = fresh();
    await store.create(header('a'));
    const [one, clear] = [ev('user-message', { text: 'one' }), ev('context-clear', {})];
    await store.append('/work/proj', one);
    expect(await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' }, clear)).toBe(true);
    expect(await store.readEvents('/work/proj', 'a')).toEqual([one, clear]);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-2' });
    expect(await store.updateHeader('/work/proj', 'gone', { acpSessionId: 'X' }, clear)).toBe(false);
  });

  const typesOnDisk = async (store: AgyStore) => (await store.readEvents('/work/proj', 'a')).map((e) => (e.data as { text?: string }).text ?? e.type);
  const failReplace = (times: number) => {
    const spy = vi.spyOn(fs.promises, 'appendFile');
    for (let i = 0; i < times; i++) spy.mockRejectedValueOnce(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));
    return spy;
  };
  const says = (text: string) => ev('user-message', { text });

  it('a Clear that could not be saved is saved with the next event, above it', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', says('old'));
    const spy = failReplace(1);
    await expect(store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' }, ev('context-clear', {}))).rejects.toThrow('no space left');
    await store.append('/work/proj', says('new'));
    spy.mockRestore();
    expect(await typesOnDisk(store)).toEqual(['old', 'context-clear', 'new']);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-2' });
  });

  it('keeps every message while that goes on failing, and the line still lands where the Clear was, once', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', says('old'));
    const spy = failReplace(5); // each message also retries the owed line once by itself
    await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' }, ev('context-clear', {})).catch(() => undefined);
    // Refused to the caller (it logs), but kept: they are waiting behind the Clear.
    await expect(store.append('/work/proj', says('one'))).rejects.toThrow('no space left');
    await expect(store.append('/work/proj', says('two'))).rejects.toThrow('no space left');
    await store.updateHeader('/work/proj', 'a', { title: 'T' });
    await store.append('/work/proj', says('three'));
    spy.mockRestore();
    expect(await typesOnDisk(store)).toEqual(['old', 'context-clear', 'one', 'two', 'three']);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-2', title: 'T' });
  });

  it('closing the chat also tries again, when nothing was said after that Clear', async () => {
    const store = fresh();
    await store.create(header('a'));
    const spy = failReplace(1);
    await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' }, ev('context-clear', {})).catch(() => undefined);
    await store.flush('/work/proj', 'a');
    spy.mockRestore();
    expect(await typesOnDisk(new AgyStore(path.join(tmp, `home-${n - 1}`)))).toEqual(['context-clear']);
  });

  it('a streamed reply still being merged, or a torn last line, stays above and apart from that line', async () => {
    const store = fresh();
    await store.create(header('a'));
    fs.appendFileSync(store.pathFor('/work/proj', 'a'), '{"torn');
    const clear = ev('context-clear', {});
    await store.append('/work/proj', ev('assistant-text', { text: 'half', partId: 'p' }));
    await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' }, clear);
    expect((await store.readEvents('/work/proj', 'a')).map((e) => e.type)).toEqual(['assistant-text', 'context-clear']);
  });

  it('retract removes exactly one event line by uuid and keeps the rest in order', async () => {
    const store = fresh();
    await store.create(header('a'));
    const [one, two, three] = [ev('user-message', { text: 'one' }), ev('user-message', { text: 'two' }), ev('turn-complete', {})];
    for (const e of [one, two, three]) await store.append('/work/proj', e);
    expect(await store.retract('/work/proj', 'a', two.uuid)).toBe(true);
    expect(await store.retract('/work/proj', 'a', 'no-such-uuid')).toBe(false);
    expect(await store.readEvents('/work/proj', 'a')).toEqual([one, three]);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ sessionId: 'a' });
  });

  it.skipIf(process.platform === 'win32')('keeps the lane private to its owner (folders 700, files 600)', async () => {
    const store = fresh();
    await store.create(header('a'));
    const file = store.pathFor('/work/proj', 'a');
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    expect(fs.statSync(path.dirname(file)).mode & 0o077).toBe(0);
  });

  // These files sync between devices, where a changed line 1 would count as a whole new copy of the chat.
  it('only ever adds to the file: names, settings, a Clear and a withdrawn message are new lines', async () => {
    const store = fresh();
    await store.create(header('a'));
    const file = store.pathFor('/work/proj', 'a');
    const one = says('one');
    let before = fs.readFileSync(file, 'utf8');
    const grew = () => { const now = fs.readFileSync(file, 'utf8'); expect(now.startsWith(before)).toBe(true); const added = now.slice(before.length); before = now; return added; };
    await store.append('/work/proj', one); grew();
    await store.updateHeader('/work/proj', 'a', { title: 'Named', model: 'm', effort: 'high', mode: 'plan' });
    expect(grew()).toContain('"agy-set"');
    await store.updateHeader('/work/proj', 'a', { mode: 'plan' });
    expect(grew()).toBe('');
    await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' }, ev('context-clear', {})); grew();
    await store.retract('/work/proj', 'a', one.uuid);
    expect(grew()).toContain('"agy-ignore"');
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ title: 'Named', model: 'm', effort: 'high', mode: 'plan', acpSessionId: 'ACP-2' });
    expect((await store.readEvents('/work/proj', 'a')).map((e) => e.type)).toEqual(['context-clear']);
    expect((await store.list())[0]).toMatchObject({ title: 'Named', acpSessionId: 'ACP-2' });
    expect(before).not.toContain('ACP-');
    // the history pager and search leave the withdrawn message out too, even from a page that ends before the line saying so
    const all = await readTranscriptPage({ jsonlPath: file, sessionId: 'a', endOffset: null, format: 'native' });
    expect(all.events.map((e) => e.type)).toEqual(['context-clear']);
    const older = await readTranscriptPage({ jsonlPath: file, sessionId: 'a', endOffset: before.indexOf('{"type":"agy-ignore"'), format: 'native' });
    expect(older.events.map((e) => e.type)).toEqual(['context-clear']);
    expect(extractNativeUserTurns(before, 'a', 1, true, ignoredInText(before)).turns).toEqual([]);
  });

  const oldFile = (store: AgyStore, id = 'a') => {
    const file = store.pathFor('/work/proj', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ ...header(id), title: 'Old' })}\n${JSON.stringify(says('kept'))}\n`);
    return file;
  };

  it('opens a file from before this change as it was, and moves agy’s id out of it without losing anything', async () => {
    const store = fresh();
    const file = oldFile(store);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-1', title: 'Old' });
    expect(fs.readFileSync(file, 'utf8')).toContain('ACP-1'); // reading changes nothing
    expect(await store.convertAll()).toEqual({ failed: 0 });
    expect(fs.readFileSync(file, 'utf8')).not.toContain('acpSessionId');
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-1', title: 'Old', cwd: '/work/proj' });
    expect(await typesOnDisk(store)).toEqual(['kept']);
    const once = fs.readFileSync(file, 'utf8');
    await store.convertAll();
    expect(fs.readFileSync(file, 'utf8')).toBe(once);
  });

  it('a conversion that stops before the new file is in place leaves the old one whole, and the next one finishes', async () => {
    const store = fresh();
    const file = oldFile(store);
    const before = fs.readFileSync(file, 'utf8');
    const real = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (String(to) === file) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); return real(from, to); });
    expect(await store.convertAll()).toEqual({ failed: 1 });
    spy.mockRestore();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['a.jsonl']);
    expect(await store.convertAll()).toEqual({ failed: 0 });
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-1' });
  });

  it('merges streamed text of one part into one line, in screen order', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', ev('assistant-text', { text: 'Hel', partId: 'p' }));
    await store.append('/work/proj', ev('assistant-text', { text: 'lo', partId: 'p' }));
    await store.append('/work/proj', ev('turn-complete', {}));
    const read = await store.readEvents('/work/proj', 'a');
    expect(read.map((e) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    expect((read[0].data as { text: string }).text).toBe('Hello');
  });

  it('never writes display-only events', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', ev('session-error', { error: 'x' }));
    await store.append('/work/proj', ev('assistant-thinking', {}));
    expect(await store.readEvents('/work/proj', 'a')).toEqual([]);
  });

  it('survives a torn last line and the next append starts on a fresh line', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', ev('user-message', { text: 'one' }));
    fs.appendFileSync(store.pathFor('/work/proj', 'a'), '{"type":"assistant-text","sessionId":"a","data":{"te');
    expect((await store.readEvents('/work/proj', 'a')).map((e) => e.type)).toEqual(['user-message']);
    await store.append('/work/proj', ev('user-message', { text: 'two' }));
    const read = await store.readEvents('/work/proj', 'a');
    expect(read.map((e) => (e.data as { text: string }).text)).toEqual(['one', 'two']);
  });

  it('updates the header atomically and keeps every event line', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', ev('user-message', { text: 'keep me' }));
    expect(await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2', title: 'T' })).toBe(true);
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-2', title: 'T', cwd: '/work/proj' });
    expect(await store.readEvents('/work/proj', 'a')).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(store.pathFor('/work/proj', 'a'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(await store.updateHeader('/work/proj', 'missing', { title: 'x' })).toBe(false);
  });

  it('lists chats newest first, and ignores torn or foreign files', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.create(header('b', '/other/proj'));
    const dir = path.dirname(store.pathFor('/work/proj', 'a'));
    fs.writeFileSync(path.join(dir, 'junk.jsonl'), '{"v":1,"provi');
    fs.writeFileSync(path.join(dir, 'native.jsonl'), JSON.stringify({ v: 1, sessionId: 'native', harnessId: 'h', cwd: '/x' }) + '\n');
    fs.utimesSync(store.pathFor('/work/proj', 'a'), new Date(1000), new Date(1000));
    expect((await store.list()).map((e) => e.sessionId)).toEqual(['b', 'a']);
    expect((await store.locate('a'))?.cwd).toBe('/work/proj');
    expect(await store.locate('junk')).toBeNull();
  });

  it('finding one chat by id opens only that chat’s file, never every saved chat (a Claude Code history page asks here first)', async () => {
    const store = fresh();
    for (const id of ['a', 'b', 'c', 'd']) await store.create(header(id, id === 'd' ? '/other/proj' : '/work/proj'));
    const open = vi.spyOn(fs.promises, 'open');
    try {
      expect((await store.locate('d'))?.cwd).toBe('/other/proj');
      // One try per project folder, and the only file that exists and was opened is d's.
      expect(open.mock.calls.map((c) => path.basename(String(c[0])))).toEqual(['d.jsonl', 'd.jsonl']);
      expect(open.mock.calls.filter((c) => fs.existsSync(String(c[0]))).map((c) => String(c[0]))).toEqual([store.pathFor('/other/proj', 'd')]);
      open.mockClear();
      expect(await store.locate('claude-chat-id')).toBeNull();
      expect(open.mock.calls.filter((c) => fs.existsSync(String(c[0])))).toEqual([]); // nothing that exists was opened
      expect(await store.locate('../a')).toBeNull();
    } finally { open.mockRestore(); }
  });

  it('a full disk is reported to the caller, and leaves no unhandled rejection behind', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', ev('assistant-text', { partId: 'p1', text: 'half a reply' }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    const write = vi.spyOn(fs.promises, 'appendFile').mockRejectedValue(full);
    try {
      // The open part's flush and this event's own write both fail.
      await expect(store.append('/work/proj', ev('turn-complete', {}))).rejects.toMatchObject({ code: 'ENOSPC' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally { write.mockRestore(); process.off('unhandledRejection', onUnhandled); }
  });

  it('a header change or a retract keeps a line another copy of the app appended meanwhile', async () => {
    for (const change of ['header', 'retract'] as const) {
      const store = fresh();
      await store.create(header('a'));
      const mine = ev('user-message', { text: 'mine' });
      await store.append('/work/proj', mine);
      const file = store.pathFor('/work/proj', 'a');
      const realRead = fs.promises.readFile;
      // The other copy appends right after this copy read the file, before it renames its rewrite over it.
      const read = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async (...args: Parameters<typeof fs.promises.readFile>) => {
        const raw = await realRead(...args);
        fs.appendFileSync(file, JSON.stringify(ev('user-message', { text: 'from the other copy' })) + '\n');
        return raw;
      });
      try {
        if (change === 'header') expect(await store.updateHeader('/work/proj', 'a', { title: 'T' })).toBe(true);
        else expect(await store.retract('/work/proj', 'a', mine.uuid)).toBe(true);
      } finally { read.mockRestore(); }
      const texts = (await store.readEvents('/work/proj', 'a')).map((e) => (e.data as { text?: string }).text);
      expect(texts).toEqual(change === 'header' ? ['mine', 'from the other copy'] : ['from the other copy']);
    }
  });

  it('an existing chat keeps its header when create is called again', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-9' });
    await store.create(header('a'));
    expect((await store.readHeader('/work/proj', 'a'))?.acpSessionId).toBe('ACP-9');
  });
});
