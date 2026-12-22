// A chat moved to a device is resumed into a NEW file there, and the mesh follows that file. After the app restarts it must still follow it: going back to the file the chat was first placed in dropped every turn since the
// move out of the main chat at the next move. Real services (move-rig.ts). Run: nice -n 15 npx vitest run tests/mesh/restart-keeps-the-newest-file.test.ts   (from desktop/)
import { afterEach, describe, expect, it } from 'vitest';
import { CHAT, rig, stopRig, world } from './move-rig';

afterEach(stopRig);

describe('after the app restarts on the device a chat was moved to', () => {
  it('the next move still takes every turn written since the first move', async () => {
    const { A, B, say, move, resumed } = await rig();
    await move(B);
    await say('apples');
    await world().stop('B');
    B.svc = (await world().boot('B')).svc;
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    await world().elapse(30_000, 1_000);
    await say('pears');
    await move(A);
    for (const turn of ['tides', 'apples', 'pears']) expect(resumed(), `the chat A resumes has the ${turn} turn`).toContain(`"m-${turn}"`);
    const row = (await A.svc.chats()).find((r) => r.chatId === CHAT)!;
    const main = row.versions.find((v) => v.version === row.mainVersion)!;
    const text = Buffer.concat(await A.svc.chatLines(main.version, 0, main.lines)).toString('utf8');
    for (const turn of ['apples', 'pears']) expect(text, `the main chat has the ${turn} turn`).toContain(`"m-${turn}"`);
  }, 120_000);
});
