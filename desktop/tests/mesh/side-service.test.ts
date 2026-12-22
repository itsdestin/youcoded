// The whole path on two real services: a chat written on A with helpers' files beside it; B takes them after the reply, keeps up, and the move's step is there to call.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const CHAT = `claude-code:${ID}`;

describe('side files between two real services', () => {
  it('B takes what is beside a chat A wrote, and says what is missing while A is off', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const dir = path.join(A.claudeDir, '-synthetic-project'); const side = path.join(dir, ID, 'subagents');
    fs.mkdirSync(side, { recursive: true });
    fs.writeFileSync(path.join(side, 'agent-a1.jsonl'), '{"a":1}\n');
    // (A's own clock in this world is virtual and the chat must count as recent, so the lines are written "now")
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([cc.user('q', { sessionId: ID, timestamp: new Date().toISOString() }), cc.block('m', 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === CHAT && r.lines === 3), 'B holds the chat', 10_000);
    const there = path.join(B.claudeDir, '-synthetic-project', ID, 'subagents', 'agent-a1.jsonl');
    let swept = false; void B.svc.sideSweep().then(() => { swept = true; }); await W.until(() => swept, 'the background pass finished', 600_000);
    expect(fs.existsSync(there), 'kept in the Mesh\'s own folder, not yet in Claude\'s').toBe(false);
    expect(await B.svc.sideStatus(CHAT)).toMatchObject({ state: 'here' });
    expect(await B.svc.keepsOldChats()).toBe(false);
    const step = B.svc.fetchSideFiles(CHAT, A.svc.status().deviceId);
    let result: Awaited<typeof step> | null = null; void step.then((r) => { result = r; });
    await W.until(() => result !== null, 'the move step answered', 60_000);
    expect(result).toMatchObject({ ok: true });
    expect(fs.readFileSync(there, 'utf8')).toBe('{"a":1}\n');
    await W.stop('A');
    const off = B.svc.fetchSideFiles(CHAT, A.svc.status().deviceId);
    let answer: Awaited<typeof off> | null = null; void off.then((r) => { answer = r; });
    await W.until(() => answer !== null, 'the step gave up', 600_000);
    expect(answer).toMatchObject({ ok: false });
    expect(await B.svc.sideStatus(CHAT)).toMatchObject({ state: 'missing', fromName: 'A' });
  }, 180_000);
});
