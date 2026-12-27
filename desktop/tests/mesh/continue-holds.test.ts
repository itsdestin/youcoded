import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const SESSION = '6a3f9d20-1b4c-4e8a-b5d7-2c9e0f1a7b44';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const unfinished = (n: number): Buffer[] => [cc.user(`half ${n}`, { sessionId: SESSION }), cc.block(`u${n}`, 'tool_use', 'tool_use', { sessionId: SESSION })];
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);
const cat = (b: Buffer[]): Buffer => Buffer.concat(b);
describe('"Continue here" holds', () => {
  // what broke (review): the old holder, on reconnecting, claimed its longer copy by itself and took the chat back
  it('a press made while offline is still the chat after reconnecting, and the old holder takes no message', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B', { chatInUse: () => false });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'known', 90_000);
    fs.writeFileSync(fileOf(A), cat([...done(1), ...unfinished(2)]));
    await A.svc.chatFeedPoke();
    await W.until(async () => !!(await rowOf(B)), 'held', 30_000);
    const step = async (d: Dev, n: number) => { await d.svc.takeOver(CHAT, { reason: 'host-offline', knowing: false }); const st = d.svc.hostStatus(CHAT) as { file: string }; fs.appendFileSync(st.file, cat(done(n))); await d.svc.chatFeedPoke(); await W.quiet(); };
    await step(B, 3); await step(A, 4);
    B.carrier.setOnline(false);
    await step(B, 5);
    B.carrier.setOnline(true);
    await W.quiet(); await W.elapse(120_000, 1_000);
    for (const d of [A, B]) expect((await rowOf(d))!.hostDeviceName).toBe('B');
    expect(A.svc.sendHeld(CHAT), 'a session still open on A takes no message').toEqual({ why: 'closed' });
    expect(B.svc.sendHeld(CHAT)).toBeNull();
  }, 120_000);
});
