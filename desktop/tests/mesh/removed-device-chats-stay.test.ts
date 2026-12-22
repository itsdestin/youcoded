// Removing a device (a lost laptop) must not empty the chats it ran: the other devices keep the copies they were given, also after the app restarts. A restart used to drop every saved copy written by a removed device, so
// the chat was still listed with nothing in it. Real services on a virtual clock. Run: nice -n 15 npx vitest run tests/mesh/removed-device-chats-stay.test.ts   (from desktop/)
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('the chats a removed device was running', () => {
  it('are still there, with their lines, after the app restarts', async () => {
    W = serviceWorld(['A', 'B', 'C']);
    const A = await W.boot('A'); let B = await W.boot('B'); const C = await W.boot('C');
    await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
    await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'all know all', 60_000);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '6b1f0c3a-2d4e-4b7a-9c10-8e5f2a7d9b41.jsonl'), Buffer.concat([cc.user('a question'), cc.block('h1', 'end_turn'), cc.turnDuration()]));
    await A.svc.chatFeedPoke(); await W.elapse(20_000, 2_000); await W.inSync(60_000);
    const lines = async (): Promise<number[]> => (await B.svc.chats()).flatMap((r) => r.versions.map((v) => v.lines));
    expect(await lines()).toEqual([3]);
    await B.svc.removeDevice(A.svc.status().deviceId); await W.stop('A');
    await W.elapse(30_000, 2_000);
    await W.stop('B'); B = await W.boot('B');
    await W.elapse(30_000, 2_000);
    expect(await lines()).toEqual([3]);
  }, 120_000);
});
