// The server keeps a stored message until EVERY device has it, and takes at most 2048 device-list messages from one device. So an announcement
// that only repeats an earlier one must not be stored: with one device off, the repeats used up the allowance within a day and real changes were refused.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const ID = '00000000-0000-4000-8000-000000000001';

describe('what is stored for a device that is off', () => {
  it('does not grow while nothing changes, and a real change is still stored and reaches it', async () => {
    W = serviceWorld(['A', 'B', 'C', 'D'], { headsEveryMs: 30_000 });
    const A = await W.boot('A'); const B = await W.boot('B'); await W.boot('C');
    await A.svc.createSet(); for (const n of ['B', 'C']) await W.pair('A', n);
    await W.until(() => ['A', 'B', 'C'].every((n) => W.devs[n].svc.status().activeDevices.length === 3), 'all three', 120_000, 500);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([cc.user('q', { sessionId: ID }), cc.block('m', 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()]));
    await A.svc.chatFeedPoke(); await W.elapse(60_000);
    await W.stop('C'); await W.elapse(120_000);
    const stored = (): number => W.hub.stored.length;
    const before = stored();
    await W.elapse(30 * 60_000);
    expect(stored() - before).toBe(0);

    await W.boot('D'); await W.pair('A', 'D');
    await W.until(() => B.svc.status().activeDevices.length === 4, 'B hears of D', 120_000, 500);
    const C = await W.boot('C');
    await W.until(() => C.svc.status().activeDevices.length === 4, 'C hears of D', 300_000, 1_000);
  }, 900_000);
});
