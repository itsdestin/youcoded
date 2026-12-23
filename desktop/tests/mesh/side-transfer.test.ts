// Asking for a chat's side files and getting them: the list, only the new part of a grown file, a cut that continues, and disk room.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FetchClient, FetchHolder } from '../../src/main/mesh/files/fetch';
import { listSide } from '../../src/main/mesh/side-files/list';
import { packBundle, readListing, unpackEach } from '../../src/main/mesh/side-files/bundle';
import { fetchBundle } from '../../src/main/mesh/side-files/transfer';
import { CC_CHAT, CC_ID, PROJECT, claudeChat, home, put } from './side-kit';
import { A_HEX, B_HEX, lane } from './side-lane';
import { tmp } from './helpers';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
function rig(chunkBytes = 256 * 1024) {
  const l = lane(); const h = home(); claudeChat(h); const out = tmp('side-out-'); const into = tmp('side-in-');
  const holder = new FetchHolder({ link: l.link(A_HEX), isMember: () => true, home: h.dir, port: {} as never,
    side: { dir: out, pack: async (b, file, signal) => { await packBundle((await listSide({ chat: b.chat, roots: h.roots, file: null })).list, b.want, file, signal); return null; } } });
  const client = new FetchClient({ link: l.link(B_HEX), askWaitMs: 200, pieceWaitMs: 200, pieceTries: 3, chunkBytes });
  l.ends.set(A_HEX, (f) => holder.onFrame(f)); l.ends.set(B_HEX, (f) => client.onFrame(f));
  const ask = (want?: Parameters<typeof fetchBundle>[0]['want'], o: Partial<Parameters<typeof fetchBundle>[0]> = {}) => fetchBundle({ client, dir: into, from: A_HEX, chat: CC_CHAT, want, ...o });
  return { l, h, holder, out, into, ask };
}
const got = async (file: string): Promise<Record<string, { from: number; bytes: Buffer }>> => {
  const out: Record<string, { from: number; bytes: Buffer }> = {};
  await unpackEach(file, async (e) => { const parts: Buffer[] = []; await e.data(async (b) => { parts.push(Buffer.from(b)); }); out[e.key] = { from: e.from, bytes: Buffer.concat(parts) }; });
  return out;
};

describe('asking for side files', () => {
  it('the list, then only what is missing: the new part of a grown file, all of a changed one, nothing of an identical one', async () => {
    const r = rig();
    const list = await r.ask(); if (!list.ok) throw new Error(list.reason);
    const items = (await readListing(list.file)).items;
    expect(items.map((i) => i.key)).toContain('side/subagents/agent-a1.jsonl');
    const old = Buffer.from('{"a":1}\n');
    put(r.h.projects, `${PROJECT}/${CC_ID}/subagents/agent-a1.jsonl`, Buffer.concat([old, Buffer.from('{"a":2}\n')]));
    const same = fs.readFileSync(path.join(r.h.projects, PROJECT, CC_ID, 'subagents', 'workflows', 'wf_1', 'journal.jsonl'));
    const b = await r.ask([
      { key: 'side/subagents/agent-a1.jsonl', have: old.length, sha: sha(old) },
      { key: 'side/subagents/workflows/wf_1/journal.jsonl', have: same.length, sha: sha(same) },
      { key: 'task/1.json', have: 3, sha: sha(Buffer.from('zzz')) },
      { key: 'side/../../escape', have: 0, sha: '' }, { key: 'side/not-there', have: 0, sha: '' },
    ]); if (!b.ok) throw new Error(b.reason);
    const g = await got(b.file);
    expect(Object.keys(g).sort()).toEqual(['side/subagents/agent-a1.jsonl', 'side/subagents/workflows/wf_1/journal.jsonl', 'task/1.json']);
    expect(g['side/subagents/agent-a1.jsonl']).toEqual({ from: old.length, bytes: Buffer.from('{"a":2}\n') });
    expect(g['side/subagents/workflows/wf_1/journal.jsonl'].bytes.length).toBe(0);
    expect(g['task/1.json'].from).toBe(0);
  }, 60_000);

  it('a cut continues where it stopped instead of starting over', async () => {
    const r = rig();
    const big = Buffer.alloc(4 * 1024 * 1024); for (let i = 0; i < big.length; i += 4) big.writeUInt32LE(i, i);
    put(r.h.projects, `${PROJECT}/${CC_ID}/tool-results/big.txt`, big);
    const want = [{ key: 'side/tool-results/big.txt', have: 0, sha: '' }];
    let pieces = 0; r.l.drop.push((kind) => kind === 'fetch.chunk' && ++pieces > 6);
    const first = await r.ask(want);
    expect(first).toEqual({ ok: false, reason: 'cut' });
    r.l.drop.length = 0; const before = r.l.bytes;
    const again = await r.ask(want); if (!again.ok) throw new Error(again.reason);
    expect(r.l.bytes - before).toBeLessThan(big.length - 1024 * 1024);
    expect((await got(again.file))['side/tool-results/big.txt'].bytes.equals(big)).toBe(true);
  }, 60_000);

  it('a disk without room is refused before anything is downloaded', async () => {
    const r = rig();
    const n = await r.ask([{ key: 'task/1.json', have: 0, sha: '' }], { freeBytes: async () => 1000 });
    expect(n).toEqual({ ok: false, reason: 'no-room' });
    expect(r.l.sent).not.toContain('fetch.get');
    expect(fs.readdirSync(r.into)).toEqual([]);
  }, 60_000);
});
