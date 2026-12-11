// The independent review of the super-host path (docs/active/reviews/2026-12-05-mesh-superhost-path-review.md), ported into the product suite. One describe per finding.
// F1 a relay that rewrites an offer's group must not make a keeper "acknowledge" frames it threw away.  F2/F3 one refused frame for an ordinary device must not jam the sender's other frames
// or blame the super-host.  F4 device-list frames are always held by the relay.  F5 the holding switch is decided from the relay's presence list only.  F6 a project bundle the carrier lost is asked for again.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const SESSION = '3d8a1f66-2b5c-4e90-a7d4-1c6e9b0f5a22';
const CHAT = `claude-code:${SESSION}`;
const OFFER = 'yc.offer';
const exchange = (id: string, n: number): Buffer[] => [cc.user(`review question ${n}`, { sessionId: id }), cc.block(`r${n}a`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
const chatFile = (d: Dev, id: string): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${id}.jsonl`); };
const bytesOn = async (d: Dev, chat: string): Promise<Buffer> => {
  const row = (await d.svc.chats()).find((r) => r.chatId === chat);
  if (!row || !row.versions[0] || row.versions[0].lines === 0) return Buffer.alloc(0);
  return Buffer.concat(await d.svc.chatLines(row.versions[0].version, 0, row.versions[0].lines));
};
const linesOn = async (d: Dev, chat: string): Promise<number> => (await d.svc.chats()).find((r) => r.chatId === chat)?.versions[0]?.lines ?? 0;
/** Frames the relay holds outside the device-list group (which it always holds, F4): chats, control log, files. */
const heldBeyondRoster = (): number => [...W.hub.groups].filter(([g]) => g !== 'roster').reduce((n, [, l]) => n + l.length, 0);
const nl = (b: Buffer): number => b.toString().split('\n').length - 1;

async function boot(names: string[], o: Parameters<typeof serviceWorld>[1], pairFrom = 'A') {
  W = serviceWorld(names, o);
  const devs: Record<string, Dev> = {};
  for (const n of names) devs[n] = await W.boot(n);
  await devs[pairFrom].svc.createSet();
  for (const n of names) if (n !== pairFrom) await W.pair(pairFrom, n);
  const need = names.length * 2 - 1;
  await W.until(() => names.every((n) => devs[n].svc.status().rosterCount >= need), 'everyone knows everyone', 180_000);
  if (o?.keepers?.length) await W.until(() => names.every((n) => devs[n].svc.status().keepers.length === o.keepers!.length), 'marker everywhere', 30_000);
  return devs;
}

describe('F1: a relay that rewrites the group inside an offer', () => {
  it('the keeper refuses, the sender keeps the frames and says it is waiting for the super-host, and once the rewriting stops everything arrives', async () => {
    const { A, S } = await boot(['A', 'S'], { keeperPath: true, keepers: ['S'] });
    await W.until(() => W.hub.holdingOn === false, 'automation turned holding off', 60_000, 500);
    const held0 = heldBeyondRoster();
    const orig = A.carrier.pass.bind(A.carrier); let on = true; let rewritten = 0;
    A.carrier.pass = (g: string, to: string, f: Uint8Array) => {
      if (on && g === OFFER && f[0] === 1) {
        const glen = f[9]; const wire = Buffer.from(f.subarray(10 + glen)); const ng = Buffer.from('roster'); rewritten++;
        return orig(g, to, Buffer.concat([Buffer.from([1]), Buffer.from(f.subarray(1, 9)), Buffer.from([ng.length]), ng, wire]));
      }
      return orig(g, to, f);
    };
    const file = chatFile(A, SESSION);
    fs.writeFileSync(file, Buffer.concat([...exchange(SESSION, 1), ...exchange(SESSION, 2)]));
    await A.svc.chatFeedPoke();
    await W.until(() => A.svc.status().waitingForSuperHost, 'A says it is waiting', 120_000, 1000);
    expect(rewritten).toBeGreaterThan(0);
    expect(await linesOn(S, CHAT)).toBe(0);
    expect(heldBeyondRoster()).toBe(held0);                          // nothing about the chat was handed to the relay behind the attacker's back
    on = false;
    await W.until(async () => (await bytesOn(S, CHAT)).equals(fs.readFileSync(file)), 'the frames A kept arrive', 120_000, 1000);
    await W.until(() => !A.svc.status().waitingForSuperHost, 'the waiting state clears', 60_000, 500);
  }, 600_000);
});

describe('F2 and F3: one refused frame for an ordinary device does not jam the sender', () => {
  it('B restarts and asks A while the keeper is up and holding is off; A\'s new lines still reach the keeper, nothing is blamed on the super-host, and nothing is dropped', async () => {
    const d = await boot(['A', 'S', 'B'], { keeperPath: true, keepers: ['S'] }); const { A, S } = d; let B = d.B;
    const file = chatFile(A, SESSION);
    fs.writeFileSync(file, Buffer.concat(exchange(SESSION, 1))); await A.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(S, CHAT)).equals(fs.readFileSync(file)) && (await bytesOn(B, CHAT)).equals(fs.readFileSync(file)), 'all hold the first exchange', 120_000, 500);
    await W.until(() => W.hub.holdingOn === false, 'holding off', 60_000, 500);
    await W.stop('B'); fs.appendFileSync(file, Buffer.concat(exchange(SESSION, 2))); await A.svc.chatFeedPoke();
    await W.until(async () => (await linesOn(S, CHAT)) === 6, 'S holds the second', 60_000, 500);
    B = await W.boot('B');
    await W.elapse(60_000, 2_000);
    fs.appendFileSync(file, Buffer.concat(exchange(SESSION, 3))); await A.svc.chatFeedPoke();
    await W.until(async () => (await linesOn(S, CHAT)) === nl(fs.readFileSync(file)), 'S holds the third while a frame for B may be waiting', 120_000, 1000);
    expect(A.svc.status().waitingForSuperHost).toBe(false);          // the super-host is up: it is not to blame
    await W.until(async () => (await bytesOn(B, CHAT)).equals(fs.readFileSync(file)), 'B is caught up (through the keeper)', 180_000, 1000);
  }, 600_000);
  it('a note for B alone waits, named "B", while a note for the keeper goes through; it is delivered once holding is back on', async () => {
    const { A, S, B } = await boot(['A', 'S', 'B'], { keeperPath: true, keepers: ['S'] });
    await W.until(() => W.hub.holdingOn === false, 'holding off', 60_000, 500);
    await W.stop('B');
    const toB = A.svc.sendNote('for B only', B.svc.status().deviceId); void toB.catch(() => undefined /* benign: the test ends the service while it may still wait */);
    await A.svc.sendNote('for the keeper', S.svc.status().deviceId);
    await W.until(() => S.svc.inbox.some((i) => i.text === 'for the keeper'), 'the keeper got its note although B\'s frame waits ahead of it', 60_000, 500);
    expect(A.svc.status().waitingFor).toEqual(['B']);
    expect(A.svc.status().waitingForSuperHost).toBe(false);
    const B2 = await W.boot('B');
    W.hub.holdingOn = true;                                          // the relay takes frames again
    await W.until(() => B2.svc.inbox.some((i) => i.text === 'for B only'), 'B gets the note once it can', 120_000, 1000);
    expect(A.svc.status().waitingFor).toEqual([]);
  }, 300_000);
});

describe('F4: device-list frames are always held by the relay', () => {
  it('a removal made while B slept reaches B from the relay even though the remover and the keeper are both gone', async () => {
    const d = await boot(['A', 'S', 'B', 'X'], { keeperPath: true, keepers: ['S'] }); const { A, S, X } = d;
    await W.until(() => W.hub.holdingOn === false, 'holding off', 60_000, 500);
    const xHex = X.svc.status().deviceId;
    await W.stop('B');
    await A.svc.removeDevice(xHex);
    await W.until(() => (S.svc.status().removedDevices as string[]).length > 0, 'S knows', 120_000, 500);
    await W.stop('S'); await W.stop('A');
    const B = await W.boot('B');
    await W.until(() => (B.svc.status().removedDevices as string[]).includes(xHex), 'B learns the removal from the relay', 180_000, 1000);
  }, 600_000);
});

describe('F5: the holding switch follows the relay presence list only', () => {
  it('a keeper seen only over a same-wifi link does not make devices flip the switch in opposite directions', async () => {
    const d = await boot(['A', 'S', 'B'], { keeperPath: true, keepers: ['S'], direct: true }); const { A, S, B } = d;
    A.svc.directDial('127.0.0.1', S.svc.directPort() as number);
    await W.until(() => A.svc.status().directPeers.length > 0, 'A is connected to S directly', 10_000);
    await W.until(() => W.hub.holdingOn === false, 'holding off', 60_000, 500);
    const flips: Array<{ by: string; on: boolean }> = [];
    for (const [n, dev] of [['A', A], ['B', B]] as const) { const o = dev.carrier.setHolding.bind(dev.carrier); dev.carrier.setHolding = async (on: boolean) => { flips.push({ by: n, on }); return o(on); }; }
    S.carrier.setOnline(false);                                      // the relay loses S; A still has the wifi link
    await W.elapse(300_000, 2_000);
    expect(W.hub.holdingOn).toBe(true);                              // everyone agrees: no keeper on the relay, so the relay holds
    expect(flips.filter((f) => !f.on).length).toBe(0);               // nobody flipped it back off
    expect(flips.length).toBeLessThanOrEqual(2);                     // at most each device turning it on once
  }, 600_000);
});

describe('F6: an update that was announced but never arrived is asked for again', () => {
  it('the pieces are lost on the way, the sender says where it is (a hello), the receiver asks after a while and the sender sends again', async () => {
    const d = await boot(['A', 'B'], { files: true }); const { A, B } = d;
    const spaceOf = (n: string) => { const root = path.join(tmp(`files-${n}-`), 'work'); fs.mkdirSync(root, { recursive: true }); return { id: 'project:p1', kind: 'project' as const, root }; };
    const sa = spaceOf('A'); const sb = spaceOf('B');
    const pa = await A.svc.registerProject(sa, 'p1'); const pb = await B.svc.registerProject(sb, 'p1');
    const round = async (): Promise<void> => { await pa.pump(); await pb.pump(); };
    // WHY by size: live frames are sealed, so a test cannot read their kind; a piece of a bundle is the only big one (a tip, an answer and a hello are a few hundred bytes)
    let lost = 0; let dropping = true;
    W.hub.members.get('A')!.passFilter = (_g: string, _to: string, frame: Buffer) => { if (dropping && frame.length > 5000) { lost++; return 'drop'; } return 'deliver'; };
    const data = randomBytes(300_000);                 // big enough that its pieces are the only large frames
    fs.writeFileSync(path.join(sa.root, 'notes.txt'), data);
    for (let i = 0; i < 4; i++) { await round(); await W.elapse(2_000, 1_000); }
    expect(lost).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(sb.root, 'notes.txt'))).toBe(false);
    await pa.hello();                                                       // as when A reconnects: it tells B where it is, and B holds no such update
    // B waits (30 s) and asks; the sender hears the ask. The pieces still cannot get through for the whole of that wait.
    await W.until(async () => { await round(); return W.logs.some((l) => l.includes('asked to send again')); }, 'the receiver asks for the update again', 300_000, 2_000);
    dropping = false;
    await W.until(async () => { await round(); return fs.existsSync(path.join(sb.root, 'notes.txt')); }, 'the file reaches B', 300_000, 2_000);
    expect(fs.readFileSync(path.join(sb.root, 'notes.txt')).equals(data)).toBe(true);
  }, 600_000);
});
