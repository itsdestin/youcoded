// A full disk during the first copy of the chat history: it is not started when there is no room for a second copy (named once, asked again later), and a store that keeps refusing writes is
// tried again after a wait that doubles, never once a second for ever.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../src/main/report-failure', () => ({ reportFailure: (r: { what: string }) => { reported.push(r.what); } }));
const free = { bytes: 10 ** 12 };
vi.mock('node:fs/promises', async (orig) => ({ ...(await orig<typeof import('node:fs/promises')>()), statfs: async () => ({ bavail: free.bytes, bsize: 1 }) }));
import { cc } from '../../src/main/mesh/store/fixtures';
import { Replicator } from '../../src/main/mesh/replicator/replicator';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld> | null = null;
afterEach(async () => { await W?.stopAll(); W = null; reported.length = 0; free.bytes = 10 ** 12; vi.restoreAllMocks(); });
const sid = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const write = (dir: string, n: number): void => { const d = path.join(dir, '-p'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${sid}.jsonl`), Buffer.concat(Array.from({ length: n }, (_, i) => [cc.user(`q${i}`, { sessionId: sid }), cc.block(`a${i}`, 'end_turn', 'text', { sessionId: sid }), cc.turnDuration()]).flat())); };

describe('the first copy of the history on a disk that is nearly full', () => {
  it('is not started without room for a second copy, is named once, and starts when there is room again', async () => {
    free.bytes = 10;                                                                   // ten bytes free
    W = serviceWorld(['X']);
    const X = await W.boot('X', { setOfOne: true });
    write(X.claudeDir, 20);
    await X.svc.chatFeedPoke();
    expect(await X.svc.chats()).toHaveLength(0);
    expect(reported.filter((w) => w.includes('free disk space'))).toHaveLength(1);
    await X.svc.chatFeedPoke();                                                         // asked again soon: still waiting, not named twice
    expect(await X.svc.chats()).toHaveLength(0); expect(reported.filter((w) => w.includes('free disk space'))).toHaveLength(1);
    free.bytes = 10 ** 12;
    await W.elapse(11 * 60_000, 60_000);                                                // past the wait before the next look
    await X.svc.chatFeedPoke();
    await W.until(async () => (await X.svc.chats()).length === 1, 'the history is copied once there is room', 60_000);
  }, 240_000);

  it('a store that keeps refusing writes is tried again after a wait that doubles', async () => {
    W = serviceWorld(['X']);
    const X = await W.boot('X', { setOfOne: true });
    const append = vi.spyOn(Replicator.prototype, 'appendLocal').mockRejectedValue(new Error('no space left on device'));
    write(X.claudeDir, 5);
    await X.svc.chatFeedPoke();
    const first = append.mock.calls.length; expect(first).toBeGreaterThan(0);
    await W.elapse(600_000, 1_000);                                                     // ten virtual minutes
    // a retry every second would be about 600; a doubling wait is 1+2+4+...: a few dozen at most (other timers poke the feed too)
    expect(append.mock.calls.length - first).toBeLessThan(40);
    expect(append.mock.calls.length - first).toBeGreaterThan(3);
  }, 240_000);
});
