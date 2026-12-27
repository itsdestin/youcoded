// A frame a device kept to try again can be pushed out, or expire, after it was acknowledged: the server no longer has it. Here EVERYTHING
// stored for a device that was off is destroyed before it returns, so only what the devices repeat to each other can bring it back.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const id = (i: number): string => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const chat = (i: number): string => `claude-code:${id(i)}`;
const file = (claudeDir: string, i: number): string => { const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id(i)}.jsonl`); };
const turn = (i: number, n: number): Buffer => Buffer.concat([cc.user(`question ${n}`, { sessionId: id(i) }), cc.block(`m${i}-${n}`, 'end_turn', 'text', { sessionId: id(i) }), cc.turnDuration()]);

describe('what was stored for a device that was off is all lost', () => {
  it('chat lines, a new chat, a rename, a device added and a removal (with its new key) still reach it', async () => {
    W = serviceWorld(['A', 'B', 'C', 'D', 'E'], { headsEveryMs: 30_000 });
    const A = await W.boot('A'); await W.boot('B'); await W.boot('C'); await W.boot('D');
    await A.svc.createSet();
    for (const n of ['B', 'C', 'D']) await W.pair('A', n);
    await W.until(() => ['A', 'B', 'C', 'D'].every((n) => W.devs[n].svc.status().activeDevices.length === 4), 'all four', 120_000, 500);
    fs.writeFileSync(file(A.claudeDir, 1), turn(1, 0)); await A.svc.chatFeedPoke();
    const rowOn = async (d: string, i: number) => (await W.devs[d].svc.chats()).find((r) => r.chatId === chat(i));
    await W.until(async () => ((await rowOn('D', 1))?.versions[0]?.lines ?? 0) > 0, 'D has the first chat', 60_000, 500);
    await W.stop('D');

    await W.boot('E'); await W.pair('A', 'E');                                             // device list
    await W.during(A.svc.removeDevice(W.devs.C.svc.status().deviceId), 'remove C');        // a new key
    await W.stop('C');
    fs.appendFileSync(file(A.claudeDir, 1), turn(1, 1));                                    // chat lines
    fs.writeFileSync(file(A.claudeDir, 2), turn(2, 0));                                     // a chat D has never heard of
    await A.svc.chatFeedPoke(); await W.elapse(30_000);
    await A.svc.renameChat(chat(1), 'Renamed while D was off');                             // chat control
    await W.elapse(60_000);
    let destroyed = 0;
    for (const frames of W.hub.groups.values()) for (const f of frames) { f.bytes = Buffer.from('gone'); destroyed++; }
    expect(destroyed).toBeGreaterThan(0);

    const D = await W.boot('D');
    const names = (): string[] => D.svc.status().activeDevices;
    await W.until(() => names().length === 4 && names().includes(W.devs.E.svc.status().deviceId) && !names().includes(W.devs.C.svc.status().deviceId), 'D knows E joined and C left', 300_000, 1_000);
    const want = (await rowOn('A', 1))!.versions[0].lines;
    await W.until(async () => { const one = await rowOn('D', 1); const two = await rowOn('D', 2); return one?.versions[0]?.lines === want && one.title === 'Renamed while D was off' && (two?.versions[0]?.lines ?? 0) > 0; }, 'D has the new lines, the new chat and the name', 300_000, 1_000);
    // sealed after the removal, so D reads it only with the new key: and a frame stored from now on opens
    fs.appendFileSync(file(A.claudeDir, 1), turn(1, 2)); await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOn('D', 1))?.versions[0]?.lines === want + 3, 'D follows on', 120_000, 1_000);
  }, 900_000);
});
