// "Delete this version" on an Antigravity chat: our record of the deleted version goes from every device, the chat's own stays.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const ID = '3d2b1a09-8c7e-4f6a-9b5d-1e2f3a4b5c6d';
const CHAT = `antigravity:${ID}`;
const MARK = 'ZEBRAMARKER';
let n = 0;
const line = (type: string, data: object): Buffer => nl({ type, uuid: `g-${n++}`, sessionId: ID, timestamp: 1000 + n, data });
const head = nl({ v: 1, provider: 'antigravity', sessionId: ID, cwd: '/synthetic/project', createdAt: 1 });
const turn = (text: string): Buffer[] => [line('user-message', { text }), line('assistant-text', { text: `re ${text}` }), line('turn-complete', {})];

const record = (dev: string): string => { const d = path.join(W.devs[dev].agyDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${ID}.jsonl`); };
const marked = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter((f) => fs.readFileSync(f).includes(MARK));

describe('delete this version, Antigravity chat', () => {
  it('removes our record of the deleted version and leaves the chat’s', async () => {
    W = serviceWorld(['A', 'B']);
    for (const d of ['A', 'B']) await W.boot(d, { fileQuietMs: 0 });
    await W.devs.A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => ['A', 'B'].every((d) => W.devs[d].svc.status().rosterCount >= 3), 'both', 60_000);
    const A = W.devs.A; const B = W.devs.B;
    const row = async (d: string) => (await W.devs[d].svc.chats()).find((r) => r.chatId === CHAT);
    const shared = [head, ...turn('shared question')];
    const main = Buffer.concat([...shared, ...turn('main two'), ...turn('main three'), ...turn('main four')]);
    fs.writeFileSync(record('A'), main);
    await A.svc.chatFeedPoke();
    await W.until(async () => !!(await row('B')), 'B knows the chat', 60_000);
    fs.writeFileSync(record('B'), Buffer.concat([...shared, ...turn(`${MARK} secret`)]));
    await B.svc.chatFeedPoke();
    await W.until(async () => (await row('A'))?.versions.length === 2, 'two versions', 120_000, 500);
    await W.until(() => marked(W.dirs.A).length > 0, 'A holds it', 120_000, 500);
    const r = (await row('A'))!;
    expect(await A.svc.deleteVersion(CHAT, r.versions.find((v) => v.version !== r.mainVersion)!.version)).toEqual({ ok: true });
    await W.until(() => ['A', 'B'].every((d) => marked(W.dirs[d]).length === 0), 'gone', 180_000, 500);
    await W.elapse(60_000);
    expect(fs.readFileSync(record('A')).equals(main)).toBe(true);
    for (const d of ['A', 'B']) {
      expect(marked(W.dirs[d]), d).toEqual([]);
      expect((await row(d))!.versions.length, d).toBe(1);
      // the losing device's record is gone or has become the chat's own, never the deleted one
      if (fs.existsSync(record(d))) expect(fs.readFileSync(record(d)).equals(main), d).toBe(true);
    }
  }, 600_000);
});
