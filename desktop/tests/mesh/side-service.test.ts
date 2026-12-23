// The whole path on two real services: a chat written on A with helpers' files beside it; B takes them after the reply, keeps up, and the move's step is there to call.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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
    expect(await B.svc.keepsOldChatsInFull()).toBe(false);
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

  it('the chat\'s own device gets its files back after a clean-up, and a device that continues it while that one is off says what it lacks, then has it', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const dir = path.join(A.claudeDir, '-synthetic-project'); const mine = path.join(dir, ID, 'tool-results', 'r.txt');
    fs.mkdirSync(path.dirname(mine), { recursive: true }); fs.writeFileSync(mine, 'long result');
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([cc.user('q', { sessionId: ID, cwd: os.tmpdir(), timestamp: '2020-01-01T00:00:00.000Z' }), cc.block('m', 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === CHAT && r.lines === 3), 'B holds the chat', 10_000);
    const run = async <T>(p: Promise<T>): Promise<T> => { let out: { v: T } | null = null; void p.then((v) => { out = { v }; }); await W.until(() => out !== null, 'the step ended', 600_000); return out!.v; };
    // an old chat: only a computer told to keep old chats copies it. A is; B is not, so B takes nothing by itself
    await run(A.svc.setKeepOldChats(true)); await run(A.svc.sideSweep());
    fs.rmSync(path.join(dir, ID), { recursive: true });
    await run(A.svc.restoreBeforeStart(CHAT, 60_000));
    expect(fs.readFileSync(mine, 'utf8'), 'the chat\'s own device has it back').toBe('long result');
    await run(B.svc.sideSweep());
    const copies = (): string[] => fs.readdirSync(B.claudeDir).filter((d) => fs.existsSync(path.join(B.claudeDir, d, ID, 'tool-results', 'r.txt')));
    expect(copies(), 'B has taken nothing').toEqual([]);
    // A goes off and B continues the chat
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await run(B.svc.restoreBeforeStart(CHAT, 60_000));
    await run(B.svc.sideSweep());
    expect(await B.svc.sideStatus(CHAT)).toMatchObject({ state: 'missing', fromName: 'A' });
    A.carrier.setOnline(true);
    await W.elapse(30_000, 1_000);
    await run(B.svc.sideSweep()); await run(B.svc.sideSweep());
    await W.until(() => copies().length > 0, 'B has the file', 600_000);
    expect(fs.readFileSync(path.join(B.claudeDir, copies()[0], ID, 'tool-results', 'r.txt'), 'utf8')).toBe('long result');
  }, 240_000);
});
