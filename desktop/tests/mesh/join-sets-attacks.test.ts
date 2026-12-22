// Joining two sets, through REAL services over the stand-in relay: retiring the joining device later, two joins crossing, and a kill before the move was prepared.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { JoinRefused } from '../../src/main/mesh/join-sets';
import { JoinWorld, sleep, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

const S1 = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const S3 = '5e5e5e5e-1111-4222-8333-444455556666';
const S4 = '6f6f6f6f-2222-4333-8444-555566667777';
const exchange = (n: number, sessionId: string) => [cc.user(`question ${n}`, { sessionId }), cc.block(`m${n}a`, 'tool_use', 'tool_use', { sessionId }), cc.toolResult(), cc.block(`m${n}b`, 'end_turn', 'text', { sessionId }), cc.turnDuration()];
const chatPath = (claudeDir: string, id: string): string => { const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };
async function rowsOf(w: JoinWorld, n: string): Promise<Record<string, { versions: Array<{ version: string; lines: number }> }>> {
  const out: Record<string, { versions: Array<{ version: string; lines: number }> }> = {};
  for (const r of await w.get(n).chats()) out[r.chatId] = { versions: r.versions.map((v) => ({ version: v.version, lines: v.lines })) };
  return out;
}
const copy = async (w: JoinWorld, n: string, chat: string): Promise<Buffer | null> => {
  const r = (await w.get(n).chats()).find((x) => x.chatId === chat);
  if (!r || r.versions.length !== 1 || r.versions[0].lines === 0) return null;
  return Buffer.concat(await w.get(n).chatLines(r.versions[0].version, 0, r.versions[0].lines));
};

describe('t3: retiring the joining laptop later hides nobody else\'s chats', () => {
  it('B joins A\'s set with companion C (which holds a chat from the old set); A removes B and restarts: C\'s chat still lists with its version, and a chat C starts afterwards still reaches A', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('B', 'C'); await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    fs.writeFileSync(chatPath(W.devs.get('A')!.claudeDir, S1), Buffer.concat(exchange(1, S1)));
    fs.writeFileSync(chatPath(W.devs.get('C')!.claudeDir, S3), Buffer.concat(exchange(1, S3)));
    await W.get('A').chatFeedPoke(); await W.get('C').chatFeedPoke();
    await W.pair('A', 'B');
    await W.settle(['A', 'B', 'C'], 60_000);
    const holds = async (n: string, chat: string): Promise<number> => ((await W.get(n).chats()).find((c) => c.chatId === `claude-code:${chat}`)?.versions.filter((v) => v.lines > 0).length) ?? 0;
    await until(async () => (await holds('A', S3)) === 1, 'A holds C\'s chat', 60_000);
    await W.get('A').removeDevice(W.deviceId('B'));
    await sleep(2000);
    await W.stop('A'); await W.boot('A'); await W.ready('A');
    // WHY a wait on the state itself: after the restart the chat list is rebuilt from disk, which takes longer on a busy machine than any fixed sleep
    await until(async () => (await holds('A', S3)) === 1, 'A holds C\'s chat again after the restart', 60_000);
    expect(await holds('A', S3)).toBe(1); // C was never removed: its chat is still there, with its version
    expect(W.get('A').status().activeDevices).toContain(W.deviceId('C'));
    fs.writeFileSync(chatPath(W.devs.get('C')!.claudeDir, S4), Buffer.concat(exchange(1, S4)));
    await W.get('C').chatFeedPoke();
    await until(async () => (await holds('A', S4)) === 1, 'a chat C starts after B was removed still reaches A', 60_000);
  }, 240_000);
});

describe('t10: crossing joins', () => {
  it('two devices that each opened an invitation for the other cannot both start joining: each says so by name, nothing is added anywhere, and closing one invitation lets the join go through', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B');
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay(); await W.ready('A'); await W.ready('B');
    const setA = await W.setIdOf('A'); const setB = await W.setIdOf('B');
    const A = W.get('A'); const B = W.get('B');
    const [ia, ib] = await Promise.all([A.openPairingViaRelay(), B.openPairingViaRelay()]);
    const r = await Promise.allSettled([B.joinWithCode(ia.code), A.joinWithCode(ib.code)]);
    for (const x of r) { expect(x.status).toBe('rejected'); expect(((x as PromiseRejectedResult).reason as JoinRefused).why).toBe('hosting-invite'); }
    expect(A.status().rosterCount).toBe(1); expect(B.status().rosterCount).toBe(1); // nothing was added on either side
    expect(await W.setIdOf('A')).toBe(setA); expect(await W.setIdOf('B')).toBe(setB);
    // the person closes B's invitation and joins A instead
    B.closeInvite();
    await W.pair('A', 'B');
    await W.settle(['A', 'B']);
    expect(await W.setIdOf('B')).toBe(setA);
  }, 120_000);
  it('a device that is joining does not take in a join at the same time', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay(); await W.get('C').createSet(); await W.get('C').openRelay(); await W.ready('A'); await W.ready('B'); await W.ready('C');
    const { code } = await W.get('A').openPairingViaRelay();
    await W.get('B').joinWithCode(code);
    await expect(W.get('B').openPairingViaRelay()).rejects.toBeInstanceOf(JoinRefused);
  }, 60_000);
});

describe('r07: a kill before the switch was prepared', () => {
  it('the host shows the joiner as "has not joined yet" (pending), not as a joined device, and the join can be done again', async () => {
    W = await new JoinWorld().init();
    let hit = false;
    const crash = (s: string): void => { if (!hit && s === 'feed-base') { hit = true; throw new Error('injected kill'); } };
    await W.boot('A'); await W.makeSet('A');
    await W.boot('B', { joinCrash: crash as never }); await W.boot('C'); await W.makeSet('B', 'C');
    const aSet = await W.setIdOf('A');
    await W.pair('A', 'B', { waitDone: false }).catch(() => undefined);
    await until(() => hit, 'kill', 40_000);
    await W.stop('B'); await W.boot('B', { joinCrash: undefined as never }); await W.ready('B');
    const b = W.deviceId('B');
    expect(W.get('A').status().pendingDevices).toContain(b);
    expect(await W.setIdOf('B')).not.toBe(aSet);
    await W.pair('A', 'B');
    await until(async () => (await W.setIdOf('C')) === aSet, 'the second try goes through', 60_000);
    expect(W.get('A').status().pendingDevices).not.toContain(b);
  }, 200_000);
});
