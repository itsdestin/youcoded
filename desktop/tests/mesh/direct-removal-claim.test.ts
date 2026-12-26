// A removal this device only believes from what the relay handed it (it can be false: removal-chain.ts) does not close the same-wifi path: the other devices, which know better, stay reachable.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';

vi.mock('../../src/main/mesh/removal-chain', async (orig) => ({ ...(await orig<Record<string, unknown>>()), checkRemovalChain: () => ({ ok: true, by: 'ab'.repeat(16) }) }));

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '2e7b1a90-5c3d-4e6f-8a21-9b0c4d7e3f66';
const CHAT = `claude-code:${SESSION}`;

describe('a removal only claimed through the relay', () => {
  it('leaves the same-wifi path carrying chats, while this device still says it was removed', async () => {
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    B.svc.directDial('127.0.0.1', A.svc.directPort() as number);
    await W.until(() => A.svc.status().directPeers.length === 1 && B.svc.status().directPeers.length === 1, 'connected directly', 5_000);
    A.carrier.setOnline(false); B.carrier.setOnline(false);
    await (B.svc.deviceOwner as unknown as { takeRemovalStatement(st: unknown): Promise<void> }).takeRemovalStatement({ chain: [] });
    expect(B.svc.removedHere()).toBe(true);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([cc.user('a question', { sessionId: SESSION }), cc.block('d1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()])); await A.svc.chatFeedPoke();
    await W.until(async () => ((await B.svc.chats()).find((r) => r.chatId === CHAT)?.versions[0].lines ?? 0) === 3, 'B still receives over the same wifi', 10_000);
    expect(B.svc.status().directPeers.length).toBe(1);
    // and the same after this device restarts, with the claim saved
    await W.stop('B');
    const B2 = await W.boot('B'); B2.carrier.setOnline(false);
    expect(B2.svc.removedHere()).toBe(true);
    B2.svc.directDial('127.0.0.1', A.svc.directPort() as number);
    fs.appendFileSync(file, Buffer.concat([cc.user('another question', { sessionId: SESSION }), cc.block('d2', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()])); await A.svc.chatFeedPoke();
    await W.until(async () => ((await B2.svc.chats()).find((r) => r.chatId === CHAT)?.versions[0].lines ?? 0) === 6, 'B still receives after a restart', 30_000);
  }, 180_000);
});
