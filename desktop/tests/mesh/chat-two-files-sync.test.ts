// A chat that exists as TWO files on one device (the same chat id in two project folders) reaches the other device whole: no row stays on the first device only.
// Real MeshService x2 over the in-memory relay on a virtual clock (tests/mesh/service-world.ts); synthetic transcripts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const turn = (n: number): Buffer[] => [cc.user(`q ${n}`, { sessionId: ID }), cc.block(`m${n}`, 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()];
const inFolder = (dir: string, folder: string): string => { const d = path.join(dir, folder); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${ID}.jsonl`); };

describe('a chat that exists as two files on one device', () => {
  it('reaches the other device with every row of both files: one chat, the longer copy first, the other kept as a second copy', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet();
    await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
    const shared = turn(1);
    const f1 = inFolder(A.claudeDir, '-folder-one'); const f2 = inFolder(A.claudeDir, '-folder-two');
    fs.writeFileSync(f1, Buffer.concat([...shared, ...turn(2), ...turn(3)]));   // the longer copy
    fs.writeFileSync(f2, Buffer.concat([...shared, ...turn(9)]));               // the other copy: its last three rows exist nowhere else
    const old = new Date(Date.now() - 600_000); fs.utimesSync(f1, old, old);
    await A.svc.chatFeedPoke();
    const id = `claude-code:${ID}`;
    await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === id); return !!r && r.versions.length === 2 && r.versions.every((v) => v.lines > 0); }, 'B holds both copies', 20_000);
    const row = (await B.svc.chats()).find((x) => x.chatId === id)!;
    const onB = await Promise.all(row.versions.map(async (v) => (await B.svc.chatLines(v.version, 0, v.lines)).map((b) => b.toString('utf8')).join('')));
    expect(onB.sort()).toEqual([fs.readFileSync(f1, 'utf8'), fs.readFileSync(f2, 'utf8')].sort());   // every row of both files, each file in its own order
    expect((await B.svc.chats()).filter((x) => x.chatId === id), 'one chat in the list, not two').toHaveLength(1);
  }, 240_000);
});
