// A chat moved while a newly paired device is still taking its first copy of old chats: the move finishes with every line, and no chat ever reads "copied" on A before B holds its lines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { moveAsAsked, serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMoveHost(null); await W?.stopAll(); });

const N = 60;
const sid = (i: number): string => `7d1e2b71-8d3a-4f5b-a610-7c2d9e1f${String(i).padStart(4, '0')}`;
const chat = (i: number): string => `claude-code:${sid(i)}`;

describe('a move during the first copy', () => {
  it('finishes with every line, and no chat reads copied before the other device holds it', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet();
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < N; i++) fs.writeFileSync(path.join(dir, `${sid(i)}.jsonl`), Buffer.concat([cc.user(`note ${i}`, { sessionId: sid(i), cwd: os.tmpdir() }), nl({ type: 'assistant', uuid: `r-${i}`, sessionId: sid(i), message: { id: `m-${i}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: `reply ${i}` }] } })]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await A.svc.chats()).length === N, 'A holds its chats', 120_000);
    await W.elapse(15 * 60_000, 30_000);                                   // they are old chats by now
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null, instanceOf: () => null } as never);
    bindMoveHost({ hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => ({ windowId: null }), canStart: async () => null, startSession: async () => true });
    await W.pair('A', 'B');
    const held = async (): Promise<Map<string, number>> => new Map((await B.svc.chats()).map((r) => [r.chatId, r.lines]));
    const early: string[] = []; let looked = 0;
    const look = async (): Promise<void> => {
      const mine = await A.svc.chats(); const theirs = await held(); looked++;
      for (const r of mine) if (r.lines > 0 && r.waiting === 0 && (theirs.get(r.chatId) ?? 0) < r.lines && r.hostDeviceName === 'A') early.push(r.chatId);
    };
    await W.until(async () => (await held()).size > 0, 'B has started', 60_000);
    const before = [...(await held()).values()].filter((n) => n === 2).length;
    expect(before).toBeLessThan(N);                                        // the move really happens during the copy
    // a chat B does not have yet (which ones it has by now depends on how fast the copy runs)
    const moved = await held().then((h) => Array.from({ length: N }, (_, i) => chat(N - 1 - i)).find((c) => !h.get(c))!);
    expect(moved).toBeDefined();
    const r = await moveAsAsked(W, A, B.svc.status().deviceId, moved, 'press-1', 'the move finishes');
    expect(r).toMatchObject({ ok: true });
    await W.until(async () => { await look(); return (await B.svc.chats()).find((x) => x.chatId === moved)?.hostDeviceName === 'B'; }, 'the chat runs on B', 120_000);
    expect((await held()).get(moved)).toBe(2);
    await W.until(async () => { await look(); return (await A.svc.chats()).every((x) => x.waiting === 0) && [...(await held()).values()].filter((n) => n === 2).length === N; }, 'everything copied and confirmed', 600_000);
    expect(looked).toBeGreaterThan(1);
    expect(early).toEqual([]);
  }, 300_000);
});
