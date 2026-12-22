// WHY: a person removes an old laptop and later adds a new device. Everything done on the laptop must still be there on the new one. The new device used
// to refuse all of it: it only checked a writer's signature against devices that are still in the set.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('a device added after another was removed', () => {
  it('gets the removed device\'s chats, with their lines and name', async () => {
    W = serviceWorld(['A', 'B', 'D']);
    const A = await W.boot('A'); const B = await W.boot('B'); const D = await W.boot('D');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 2), 'both devices know each other', 60_000);
    const chat = '6b1f0c3a-2d4e-4b7a-9c10-8e5f2a7d9b41';
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${chat}.jsonl`), Buffer.concat([cc.user('a question'), cc.block('h1', 'end_turn'), cc.turnDuration()]));
    await A.svc.chatFeedPoke(); await W.elapse(20_000, 2_000); await W.inSync(60_000);
    const id = (await A.svc.chats())[0].chatId;
    await A.svc.renameChat(id, 'Tax plan'); await W.elapse(20_000, 2_000);
    const lines = (await B.svc.chats())[0].lines;
    expect(lines).toBeGreaterThan(0);
    await B.svc.removeDevice(A.svc.status().deviceId); await W.stop('A');
    await W.elapse(30_000, 2_000);
    await W.pair('B', 'D'); await W.elapse(120_000, 2_000);
    const rows = await D.svc.chats();
    expect(rows.map((r) => ({ title: r.title, lines: r.lines }))).toEqual([{ title: 'Tax plan', lines }]);
  }, 280_000);
});
