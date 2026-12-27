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

  // An older app kept agy's conversation id on line 1, and rewrote line 1 for every change it made.
  const oldFile = (store: AgyStore, id = 'a') => {
    const file = store.pathFor('/work/proj', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ ...header(id), title: 'Old' })}\n${JSON.stringify(says('kept'))}\n`);
    return file;
  };
  const olderAppWrites = (file: string, patch: Record<string, unknown>) => {
    const [first, ...rest] = fs.readFileSync(file, 'utf8').split('\n');
    fs.writeFileSync(file, [JSON.stringify({ acpSessionId: null, ...JSON.parse(first), ...patch }), ...rest].join('\n'));
  };
  const reopened = (file: string) => new AgyStore(path.resolve(file, '../../../..'));

  it('a file from an older app is only ever added to, whatever changes, and a later start still reads it right', async () => {
    const store = fresh();
    const file = oldFile(store);
    const original = fs.readFileSync(file, 'utf8');
    expect(await store.readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-1', title: 'Old' });
    await store.append('/work/proj', says('more'));
    await store.updateHeader('/work/proj', 'a', { title: 'New name' });
    await store.updateHeader('/work/proj', 'a', { mode: 'plan' });
    expect(fs.readFileSync(file, 'utf8').startsWith(original)).toBe(true);
    expect(await reopened(file).readHeader('/work/proj', 'a')).toMatchObject({ acpSessionId: 'ACP-1', title: 'New name', mode: 'plan' });
  });

  it('an id on line 1 of a file that came from another device is ignored there, whatever that file says later', async () => {
    const theirs = fresh();
    oldFile(theirs);
    const mine = fresh();
    await mine.recordOlderChats(); // as at start, before anything arrives
    const file = mine.pathFor('/work/proj', 'a');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(theirs.pathFor('/work/proj', 'a'), file);
    expect((await mine.readHeader('/work/proj', 'a'))?.acpSessionId).toBeNull();
    expect((await reopened(file).list())[0]).toMatchObject({ acpSessionId: null });
    await mine.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-MINE' }); // the fresh conversation started here
    olderAppWrites(file, { acpSessionId: 'ACP-THEIRS-NEWER' });
    expect((await reopened(file).readHeader('/work/proj', 'a'))?.acpSessionId).toBe('ACP-MINE');
  });

  it('messages are saved to an older file even when nothing but adding to it works (disk nearly full, rename refused)', async () => {
    const store = fresh();
    oldFile(store);
    const refuse = async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
    const spies = [vi.spyOn(fs.promises, 'writeFile').mockImplementation(refuse), vi.spyOn(fs.promises, 'rename').mockImplementation(refuse)];
    try { await store.append('/work/proj', says('while full')); } finally { spies.forEach((x) => x.mockRestore()); }
    expect(await typesOnDisk(store)).toEqual(['kept', 'while full']);
  });

  it('after an older app has been used again, its choices win: Auto does not come back and a cleared conversation is not resumed', async () => {
    const store = fresh();
    await store.create(header('a'));
    const file = store.pathFor('/work/proj', 'a');
    await store.updateHeader('/work/proj', 'a', { mode: 'auto', title: 'Before' });
    olderAppWrites(file, { mode: 'default', acpSessionId: 'ACP-AFTER-CLEAR' });
    expect(await reopened(file).readHeader('/work/proj', 'a')).toMatchObject({ mode: 'default', acpSessionId: 'ACP-AFTER-CLEAR' });
    // ...and what is chosen after upgrading again wins over that
    const again = reopened(file);
    await again.updateHeader('/work/proj', 'a', { mode: 'plan', acpSessionId: 'ACP-3' });
    expect(await reopened(file).readHeader('/work/proj', 'a')).toMatchObject({ mode: 'plan', acpSessionId: 'ACP-3' });
    // an older app that cleared and had no new conversation yet: none is resumed, and with no mode on line 1 it is Default
    olderAppWrites(file, { mode: undefined, acpSessionId: null });
    const after = await reopened(file).readHeader('/work/proj', 'a');
    expect(after?.acpSessionId).toBeNull();
    expect(after?.mode).toBeUndefined();
    expect((await reopened(file).list())[0]).toMatchObject({ acpSessionId: null });
  });

  it.each([['a new file', false], ['an older file', true]])('a Clear whose conversation id cannot be saved is not undone by a restart (%s)', async (_name, older) => {
    const store = fresh();
    if (older) oldFile(store); else await store.create(header('a'));
    const file = store.pathFor('/work/proj', 'a');
    const real = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (String(to).includes('antigravity-ids')) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); return real(from, to); });
    try { await expect(store.updateHeader('/work/proj', 'a', { acpSessionId: null }, ev('context-clear', {}))).rejects.toThrow('no space left'); }
    finally { spy.mockRestore(); }
    expect((await reopened(file).readHeader('/work/proj', 'a'))?.acpSessionId).toBeNull();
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

  // A second copy of the app shares ~/.youcoded: with nothing rewritten, neither can erase the other's lines.
  it('two copies writing the same chat at once keep every line, older file or new', async () => {
    for (const older of [false, true]) {
      const one = fresh();
      if (older) oldFile(one); else await one.create(header('a'));
      const two = reopened(one.pathFor('/work/proj', 'a'));
      const words = Array.from({ length: 12 }, (_, i) => `m${i}`);
      await Promise.all(words.map((w, i) => (i % 2 ? one : two).append('/work/proj', says(w))).concat(
        one.updateHeader('/work/proj', 'a', { title: 'T' }) as Promise<never>, two.updateHeader('/work/proj', 'a', { mode: 'plan' }) as Promise<never>));
      expect(await typesOnDisk(two)).toEqual(expect.arrayContaining(words));
      expect(await two.readHeader('/work/proj', 'a')).toMatchObject({ title: 'T', mode: 'plan' });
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

describe('which agy conversation a chat reopens', () => {
  const user = (uuid: string) => ({ type: 'user-message', sessionId: 'a', uuid, timestamp: 1, data: { text: uuid } }) as unknown as TranscriptEvent;
  const id = async (s: AgyStore) => (await s.readHeader('/work/proj', 'a'))!.acpSessionId;

  it('this device’s own while every turn was its own, none once another device added one', async () => {
    const home = path.join(tmp, `home-${n++}`); const store = new AgyStore(home);
    await store.create(header('a'));
    await store.append('/work/proj', user('mine'));
    expect(await id(new AgyStore(home))).toBe('ACP-1');   // the app restarted
    // a refused message is not a turn agy missed
    await store.append('/work/proj', user('refused'));
    await store.retract('/work/proj', 'a', 'refused');
    expect(await id(store)).toBe('ACP-1');
    fs.appendFileSync(store.pathFor('/work/proj', 'a'), `${JSON.stringify(user('theirs'))}\n`);   // arrives from another device
    expect(await id(store)).toBeNull();
    // told the whole copy, the new conversation is current again
    await store.updateHeader('/work/proj', 'a', { acpSessionId: 'ACP-2' });
    expect(await id(store)).toBe('ACP-2');
  });

  it('none after another device cleared the chat', async () => {
    const store = fresh();
    await store.create(header('a'));
    await store.append('/work/proj', user('one'));
    fs.appendFileSync(store.pathFor('/work/proj', 'a'), `${JSON.stringify({ type: 'context-clear', sessionId: 'a', uuid: 'c', timestamp: 2, data: {} })}\n`);
    expect(await id(store)).toBeNull();
  });
});
