// A chat moved to a device is resumed into a NEW file there, and the mesh follows that file. After the app restarts it must still follow it: going back to the file the chat was first placed in dropped every turn since the
// move out of the main chat at the next move. Real services (move-rig.ts). Run: nice -n 15 npx vitest run tests/mesh/restart-keeps-the-newest-file.test.ts   (from desktop/)
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { CHAT, files, rig, stopRig, world } from './move-rig';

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
  it('a chat started here again (another device opens it) resumes the newest file, not the one the move placed', async () => {
    const { A, B, say, move, resumed } = await rig();
    await move(B);
    await say('apples');
    await world().stop('B');
    B.svc = (await world().boot('B')).svc;
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    await world().elapse(30_000, 1_000);
    const started: string[] = [];
    bindMoveHost({ hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, canStart: async () => null, endSession: async () => ({ windowId: null }),
      startSession: async (a) => { started.push(a.sessionId); return true; } });
    let done = false; const run = B.svc.startChatHere(CHAT).finally(() => { done = true; });
    await world().until(() => done, 'the start answers', 60_000, 500); await run;
    const file = files(B.claudeDir).find((f) => path.basename(f) === `${started[0]}.jsonl`)!;
    expect(fs.readFileSync(file, 'utf8'), 'the file it was started on has the latest turn').toContain('"m-apples"');
    expect(resumed()).toContain('"m-apples"');
  }, 120_000);
});
