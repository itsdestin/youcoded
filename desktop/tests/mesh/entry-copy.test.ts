// Which stored copy an entry means, and whether one copy holds another (entry-copy.ts), over a store made of plain arrays.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ParsedEntry } from '../../src/main/mesh/control/fold';
import { containedIn, copyFor, type StoredCopy } from '../../src/main/mesh/entry-copy';

const line = (s: string): Buffer => Buffer.from(`${JSON.stringify({ type: 'user', uuid: `u-${s}`, message: { role: 'user', content: s } })}\n`);
const chain = (ls: Buffer[]): string => createHash('sha256').update(Buffer.concat(ls)).digest('hex');
const data = new Map<string, Buffer[]>();
const store = {
  head: async (l: Buffer) => ({ lines: data.get(l.toString('hex'))!.length }),
  hashAt: async (l: Buffer, _s: number, n: number) => (n <= data.get(l.toString('hex'))!.length ? chain(data.get(l.toString('hex'))!.slice(0, n)) : null),
  read: async (l: Buffer, _s: number, a: number, b: number) => data.get(l.toString('hex'))!.slice(a, b),
} as never;
let next = 0;
function copy(words: string[], o: { writer?: string; token?: string | null; generation?: number } = {}): StoredCopy {
  const id = (++next).toString(16).padStart(4, '0'); const ls = words.map(line); data.set(id, ls);
  return { id, writer: o.writer ?? 'host', token: o.token ?? null, generation: o.generation ?? 0, local: Buffer.from(id, 'hex'), lines: ls.length, hash: chain(ls) };
}
const takeoverOf = (c: StoredCopy): Map<string, ParsedEntry> => new Map([['t', { body: { kind: 'takeover', to: 'host', parent: [], atLines: c.lines, atHash: c.hash } } as never]]);
const words = (p: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${p}${i}`);

describe('the copy an entry names', () => {
  it('a longer rewrite made before the line was written does not stand in for it', async () => {
    const child = copy([...words('a', 3), 'last'], { token: 'host:t' });
    const old = copy(words('old', 9), { generation: 1 });
    expect((await copyFor(store, 'c', 't', takeoverOf(child), [child, old]))?.id).toBe(child.id);
  });
  it.each([['claude-code', 'assistant'], ['native', 'assistant-text'], ['antigravity', 'user-message']])('the longer, later copy is chosen for a %s chat by its own row types', async (kind, type) => {
    const row = Buffer.from(`${JSON.stringify({ type, uuid: 'said-1', data: { text: 'last' } })}\n`);
    const child = copy(['q'], { token: 'host:t' }); data.get(child.local.toString('hex'))!.push(row);
    const named = { ...child, lines: 2, hash: chain(data.get(child.local.toString('hex'))!) };
    const later = copy(['q edited'], { generation: 1 }); data.get(later.local.toString('hex'))!.push(row, line('more'));
    expect((await copyFor(store, `${kind}:c`, 't', takeoverOf(named), [named, { ...later, lines: 3 }]))?.id).toBe(later.id);
  });
  it('a longer rewrite made from a file that had the line does', async () => {
    const child = copy(['q', 'a', 'last'], { token: 'host:t' });
    const later = copy(['q edited', 'a', 'last', 'more'], { generation: 1 });
    expect((await copyFor(store, 'c', 't', takeoverOf(child), [child, later]))?.id).toBe(later.id);
  });
  it.each(['{"type":"mode","mode":"normal"}', '{"type":"custom-title","customTitle":"t"}', '{"type":"agent-name","agentName":"n"}'])('a bookkeeping row at the end of the line does not let an older rewrite in: %s', async (row) => {
    const child = copy(['q', 'last'], { token: 'host:t' });
    const mode = Buffer.from(`${row}\n`);
    data.get(child.local.toString('hex'))!.push(mode);
    const named = { ...child, lines: 3, hash: chain(data.get(child.local.toString('hex'))!) };
    const old = copy(words('old', 9), { generation: 1 });
    data.get(old.local.toString('hex'))![4] = mode;
    expect((await copyFor(store, 'c', 't', takeoverOf(named), [named, old]))?.id).toBe(named.id);
  });
  it('the next rewrite of the device\'s own file is later, whatever it kept', async () => {
    const one = copy(['q', 'a'], { generation: 1 });
    const two = copy(words('new', 5), { generation: 2 });
    expect((await copyFor(store, 'c', 't', takeoverOf(one), [one, two]))?.id).toBe(two.id);
  });
});

describe('one copy holding another', () => {
  it('"no" from a copy still arriving is asked again when more of it is here', async () => {
    const whole = copy(words('w', 4));
    // the same conversation with one bookkeeping line in front, so the raw bytes differ
    const other = copy([]); const all = [Buffer.from('{"type":"mode"}\n'), ...data.get(whole.local.toString('hex'))!];
    const at = (n: number): StoredCopy => { data.set(other.id, all.slice(0, n)); return { ...other, lines: n, hash: chain(all.slice(0, n)) }; };
    expect(await containedIn(store, 'c', whole, at(2))).toBe(false);
    expect(await containedIn(store, 'c', whole, at(5))).toBe(true);
  });
});
