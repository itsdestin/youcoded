// The inventory tool: every class it must tell apart, with synthetic chat folders (design phase 7 acceptance instrument).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChatStore } from '../../src/main/mesh/store/store';
import { compareInventories, meshViewFromStore, summarizeComparison, summarizeInventory, takeInventory, type Inventory, type MeshView } from '../../src/main/mesh/switchover/inventory';
import { bookkeepingLine, ccChat, homeIn, nativeChat, putCc, putMirror, putNative, putRecord, snapshot, write } from './switchover-kit';
import { tmp } from './helpers';

const inv = (name: string, h: ReturnType<typeof homeIn>, mesh?: MeshView): Promise<Inventory> => takeInventory({ device: name, ...h.folders, mesh });
const chatsOf = (i: Inventory): string[] => i.chats.map((c) => c.chatId);

describe('one device: every source, fingerprints, no text', () => {
  it('lists original files, today\'s sync copy and records, native chats too, each once, with the numbers the store would report', async () => {
    const h = homeIn(tmp('inv-'));
    const a = ccChat('a', 2); putCc(h, 'chat-a', a); putMirror(h, 'chat-a', a); putRecord(h, 'chat-a');
    putMirror(h, 'chat-b', ccChat('b', 1)); putRecord(h, 'chat-b');       // original gone (Claude Code cleaned it up): only today's sync copy
    putRecord(h, 'chat-c');                                               // a record with no transcript anywhere
    putNative(h, 'nat-1', nativeChat());
    const i = await inv('Laptop', h);
    expect(chatsOf(i)).toEqual(['claude-code:chat-a', 'claude-code:chat-b', 'claude-code:chat-c', 'native:nat-1']);
    const [ca, cb, cc2, cn] = i.chats;
    expect(ca.files).toHaveLength(1); expect(ca.mirror).toHaveLength(1); expect(ca.record).toBe(true);
    expect(ca.files[0].lines).toBe(a.length);
    expect(ca.files[0].hash).toBe(ca.mirror[0].hash);                      // the same bytes in both places fingerprint the same
    expect(ca.files[0].convLines).toBe(a.filter((l) => /"type":"(user|assistant)"/.test(l.toString())).length);
    expect(cb.files).toHaveLength(0); expect(cb.mirror).toHaveLength(1);
    expect(cc2.files.length + cc2.mirror.length).toBe(0); expect(cc2.record).toBe(true);
    expect(cn.runtime).toBe('native'); expect(cn.files[0].lines).toBe(nativeChat().length);
    expect(summarizeInventory(i)).toContain('4 chats known');
  });

  it('the fingerprint of a file equals what the Mesh store reports for the same lines (so "file and store agree" is plain equality)', async () => {
    const lines = ccChat('s', 3);
    const h = homeIn(tmp('inv-')); putCc(h, 'chat-s', lines);
    const root = tmp('inv-store-'); const store = await ChatStore.open(root);
    try {
      const v = Buffer.from('aa01', 'hex');
      await store.registerVersion(v, { chatId: 'claude-code:chat-s', runtime: 'claude-code' });
      expect(await store.append(v, 0, 0, lines)).toBe('ok');
      const i = await inv('Laptop', h, meshViewFromStore(store));
      const e = i.chats[0];
      expect(e.mesh!.versions).toHaveLength(1);
      expect(e.mesh!.versions[0]).toMatchObject({ lines: lines.length, hash: e.files[0].hash, convHash: e.files[0].convHash, convLines: e.files[0].convLines, stored: 'here' });
    } finally { await store.close(); }
  });

  it('is read only, takes folders only as absolute paths, and never puts chat text or an absolute path in its output', async () => {
    const h = homeIn(tmp('inv-')); putCc(h, 'chat-a', ccChat('SECRET-WORDS', 2)); putMirror(h, 'chat-a', ccChat('SECRET-WORDS', 2));
    const before = snapshot(h.home);
    const i = await inv('Laptop', h);
    expect(snapshot(h.home)).toBe(before);
    const json = JSON.stringify(i) + summarizeInventory(i);
    expect(json).not.toContain('SECRET-WORDS'); expect(json).not.toContain(h.home);
    await expect(takeInventory({ device: 'x', claudeProjectsDir: '.claude/projects' })).rejects.toThrow(/absolute/);
  });

  it('an unfinished last line is reported, not counted; a link is never followed; a chat id in two folders is listed twice', async () => {
    const h = homeIn(tmp('inv-')); const lines = ccChat('t', 1);
    const f = putCc(h, 'chat-t', lines); fs.appendFileSync(f, '{"type":"user","half');
    const outside = path.join(h.home, 'elsewhere.jsonl'); write(outside, ccChat('x', 1));
    fs.symlinkSync(outside, path.join(path.dirname(f), 'link-chat.jsonl'));
    putCc(h, 'chat-t', lines, '-other-folder');
    const i = await inv('Laptop', h);
    expect(chatsOf(i)).toEqual(['claude-code:chat-t']);
    expect(i.chats[0].files).toHaveLength(2);
    expect(i.chats[0].files.map((c) => c.lines)).toEqual([lines.length, lines.length]);
    expect(i.chats[0].files.find((c) => c.torn > 0)).toBeTruthy();
  });
});

describe('comparing devices: each class', () => {
  const dev = async (name: string, fill: (h: ReturnType<typeof homeIn>) => void, mesh?: MeshView): Promise<Inventory> => { const h = homeIn(tmp(`inv-${name}-`)); fill(h); return inv(name, h, mesh); };

  it('good, missing, duplicate, diverged (same length and different length) are told apart on the files lens', async () => {
    const both = ccChat('both', 2); const shortC = ccChat('len', 1); const longC = ccChat('len', 2);
    const A = await dev('A', (h) => { putCc(h, 'good', both); putCc(h, 'only-a', ccChat('oa', 1)); putCc(h, 'dup', both); putCc(h, 'dup', both, '-second-folder'); putCc(h, 'len', shortC); putCc(h, 'same-len', ccChat('x', 1)); });
    const B = await dev('B', (h) => { putCc(h, 'good', both); putCc(h, 'dup', both); putCc(h, 'len', longC); putCc(h, 'same-len', ccChat('y', 1)); });
    const c = compareInventories([A, B]);
    expect(c.lens).toBe('files');
    expect(c.good).toEqual(['claude-code:good']);
    expect(c.missing).toEqual([{ chatId: 'claude-code:only-a', missingFrom: ['B'] }]);
    expect(c.duplicate).toEqual([{ chatId: 'claude-code:dup', device: 'A', copies: 2 }]);
    expect(c.diverged.map((d) => [d.chatId, d.sameLength])).toEqual([['claude-code:len', false], ['claude-code:same-len', true]]);
    expect(c.ok).toBe(false);
    const text = summarizeComparison(c);
    expect(text).toContain('Not yet'); expect(text).toContain('only-a');
  });

  it('a clean set of devices is ok, and the summary says so', async () => {
    const x = ccChat('x', 2); const nat = nativeChat();   // built once: the fixture lines carry fresh ids each call
    const devs = await Promise.all(['A', 'B', 'C'].map((n) => dev(n, (h) => { putCc(h, 'x', x); putNative(h, 'n', nat); })));
    const c = compareInventories(devs);
    expect(c.ok).toBe(true); expect(c.good).toHaveLength(2);
    expect(summarizeComparison(c)).toContain('Every one of 2 chats is on all 3 devices');
  });

  it('bookkeeping-only differences are "different" on the strict chain and "the same" on the conversation chain (design 4.3 step 5)', async () => {
    const base = ccChat('bk', 2);
    const A = await dev('A', (h) => putCc(h, 'bk', base));
    const B = await dev('B', (h) => putCc(h, 'bk', [...base, bookkeepingLine()]));
    expect(compareInventories([A, B], { basis: 'raw' }).diverged).toHaveLength(1);
    expect(compareInventories([A, B], { basis: 'conversation' }).ok).toBe(true);
  });

  it('Mesh lens: a chat once on every device is good; identical twice is a duplicate; two different contents are "second versions"; a deleted chat is not held; a let-go chat still counts as held', async () => {
    const v = (version: string, lines: number, hash: string, extra: Partial<{ stored: 'here' | 'evicted' }> = {}) => ({ version, lines, convLines: lines, hash, convHash: hash, stored: 'here' as const, ...extra });
    const view = (chats: Array<{ chatId: string; versions: ReturnType<typeof v>[]; deleted?: boolean }>): MeshView => ({ chats: async () => chats.map((c) => ({ ...c, deleted: !!c.deleted })) });
    const empty = homeIn(tmp('inv-'));
    const A = await inv('A', empty, view([{ chatId: 'claude-code:ok', versions: [v('a1', 5, 'h1')] }, { chatId: 'claude-code:dup', versions: [v('a2', 5, 'h2'), v('a3', 5, 'h2')] }, { chatId: 'claude-code:two', versions: [v('a4', 5, 'h3'), v('a5', 7, 'h4')] }, { chatId: 'claude-code:gone', versions: [v('a6', 1, 'h5')], deleted: true }, { chatId: 'claude-code:evict', versions: [v('a7', 9, 'h6', { stored: 'evicted' })] }]));
    const B = await inv('B', empty, view([{ chatId: 'claude-code:ok', versions: [v('b1', 5, 'h1')] }, { chatId: 'claude-code:dup', versions: [v('b2', 5, 'h2')] }, { chatId: 'claude-code:two', versions: [v('b4', 5, 'h3')] }, { chatId: 'claude-code:evict', versions: [v('b7', 9, 'h6')] }]));
    const c = compareInventories([A, B]);
    expect(c.lens).toBe('mesh');
    expect(c.good).toEqual(['claude-code:evict', 'claude-code:ok']);
    expect(c.duplicate).toEqual([{ chatId: 'claude-code:dup', device: 'A', copies: 2 }]);
    expect(c.secondVersions).toEqual([{ chatId: 'claude-code:two', device: 'A', versions: 2 }]);
    expect(c.missing).toEqual([]);                        // 'gone' is deleted on A and absent on B: held nowhere, so not a verdict
  });

  it('a copy that cannot be read is named, never silently good', async () => {
    const A = await dev('A', (h) => putCc(h, 'x', ccChat('x', 1)));
    const B = await dev('B', (h) => { putCc(h, 'x', ccChat('x', 1)); });
    B.chats[0].files[0] = { ...B.chats[0].files[0], unreadable: 'unreadable:EACCES', lines: 0, hash: '', convHash: '' };
    const c = compareInventories([A, B]);
    expect(c.unreadable).toEqual([{ chatId: 'claude-code:x', device: 'B' }]); expect(c.ok).toBe(false);
  });

  it('refuses two devices with one label (the comparison would mix them up)', async () => {
    const A = await dev('A', () => undefined);
    expect(() => compareInventories([A, A])).toThrow(/same label/);
  });
});

describe('the command wrapper', () => {
  it('writes an inventory per device, compares them, exits non-zero when not every chat is on every device, and never overwrites evidence', async () => {
    const { runInventoryCli } = await import('../../src/main/mesh/switchover/inventory-cli');
    const x = ccChat('x', 1);
    const A = homeIn(tmp('cli-a-')); putCc(A, 'x', x); putCc(A, 'only-a', ccChat('oa', 1));
    const B = homeIn(tmp('cli-b-')); putCc(B, 'x', x);
    const outDir = tmp('cli-out-'); const say: string[] = []; const io = { out: (s: string) => { say.push(s); } };
    expect(await runInventoryCli(['inventory', '--device', 'A', '--home', A.home, '--out', path.join(outDir, 'a.json')], io)).toBe(0);
    expect(await runInventoryCli(['inventory', '--device', 'B', '--home', B.home, '--out', path.join(outDir, 'b.json')], io)).toBe(0);
    expect(await runInventoryCli(['inventory', '--device', 'B', '--home', B.home, '--out', path.join(outDir, 'b.json')], io)).toBe(2);   // evidence is not overwritten
    expect(await runInventoryCli(['inventory', '--device', 'B', '--out', path.join(outDir, 'c.json')], io)).toBe(2);                     // no folder given: never guessed
    expect(await runInventoryCli(['compare', path.join(outDir, 'a.json'), path.join(outDir, 'b.json')], io)).toBe(1);
    expect(say.join('\n')).toContain('Not yet');
    await expect(runInventoryCli(['compare', path.join(outDir, 'b.json'), path.join(outDir, 'b.json')], io)).rejects.toThrow(/same label/);
  });
});
