import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { findChannel } from '../../src/main/ipc/channel-table';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindSessionOps } from '../../src/main/ipc/session';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const SESSION = '6a3f9d20-1b4c-4e8a-b5d7-2c9e0f1a7b44';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);
/** A line typed into the chat's terminal, through the app's own entry and its hold: did it reach the program? */
const typed = (d: Dev): boolean => {
  const sendInput = vi.fn(() => true);
  bindSessionOps({ sessionManager: { sendInput, isControlReady: () => false }, liveFacts: undefined } as never);
  bindMeshHost({ chatIdForSession: () => CHAT, sessionIdForChat: () => 's1' } as never);
  setActiveMeshUi(d.svc as never);
  try { findChannel('session:input')!.handler({ sessionId: 's1', text: 'hello\r' } as never, {} as never); } finally { bindSessionOps(null); bindMeshHost(null); setActiveMeshUi(null); }
  return sendInput.mock.calls.length === 1;
};
/** A typed message is accepted and a start is not gated: what a device with no Mesh does. */
const free = async (d: Dev, what: string): Promise<void> => {
  expect(typed(d), `${what}: a typed message`).toBe(true);
  expect(d.svc.sendHeld(CHAT), `${what}: send`).toBeNull();
  expect(await d.svc.mustContinue(CHAT), `${what}: start gate`).toBe(false);
  expect(await d.svc.runsElsewhere(CHAT), `${what}: runs elsewhere`).toBeNull();
};
/** A has the chat; B took it over, so A may not simply send. */
async function movedToB() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B', { chatInUse: () => false });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'known', 90_000);
  fs.writeFileSync(fileOf(A), Buffer.concat(done(1)));
  await A.svc.chatFeedPoke();
  await W.until(async () => !!(await rowOf(B)), 'held', 30_000);
  await B.svc.takeOver(CHAT, { reason: 'host-offline', knowing: false });
  await W.until(() => A.svc.sendHeld(CHAT) !== null, 'A is told', 60_000);
  expect(typed(A), 'held back before the removal').toBe(false);
  return { A, B };
}

describe('a device that is out of the Mesh uses its own chats as if it had none', () => {
  it('removed while the chat is open, and after a restart', async () => {
    const { A, B } = await movedToB();
    await B.svc.removeDevice(A.svc.status().deviceId);
    await W.until(() => A.svc.removedHere(), 'A knows', 90_000);
    await W.quiet(); await W.elapse(30_000, 1_000);
    await free(A, 'just removed');
    await W.stop('A');
    const A2 = await W.boot('A'); await W.quiet(); await W.elapse(30_000, 1_000);
    await free(A2, 'after a restart');
  }, 120_000);

  it('removed while not running, then after another restart', async () => {
    const { A, B } = await movedToB();
    await W.stop('A');
    await B.svc.removeDevice(A.svc.status().deviceId);
    const A2 = await W.boot('A');
    await W.until(() => A2.svc.removedHere(), 'A knows', 90_000); await W.quiet(); await W.elapse(30_000, 1_000);
    await free(A2, 'removed while closed');
    await W.stop('A');
    const A3 = await W.boot('A'); await W.quiet(); await W.elapse(30_000, 1_000);
    await free(A3, 'after a restart');
  }, 120_000);

  it('left by itself, and after a restart', async () => {
    const { A, B } = await movedToB();
    await B.svc.removeDevice(A.svc.status().deviceId);
    await W.until(() => A.svc.removedHere(), 'A knows', 90_000);
    await A.svc.forgetRemovedSet(); await W.quiet();
    await free(A, 'left');
    await W.stop('A');
    const A2 = await W.boot('A'); await W.quiet(); await W.elapse(30_000, 1_000);
    await free(A2, 'left, after a restart');
  }, 120_000);
});

describe('first pairing with an old chat both devices already had', () => {
  for (const [name, mine, theirs] of [['identical', 2, 2], ['B holds less', 2, 1], ['B holds more', 1, 2]] as const) {
    it(`${name}: a chat open on both devices is not muted while the copies are compared; then exactly one asks "Continue here?"`, async () => {
      W = serviceWorld(['A', 'B']);
      const A = await W.boot('A', { chatInUse: () => true }); const B = await W.boot('B', { chatInUse: () => true });
      const all = [...done(1), ...done(2)];
      fs.writeFileSync(fileOf(A), Buffer.concat(all.slice(0, mine * 3)));
      fs.writeFileSync(fileOf(B), Buffer.concat(all.slice(0, theirs * 3)));
      await A.svc.createSet(); await B.svc.createSet();
      const early: string[] = []; let muted: string[] = [];
      const look = async () => {
        muted = [];
        for (const d of [A, B]) {
          const h = d.svc.sendHeld(CHAT);
          if (h === null) continue;
          muted.push(`${d.name}:${h.why}`);
          const dec = await (d.svc as unknown as { hostChange: { decision(c: string): Promise<{ main: string; versions: Record<string, { host: unknown }> }> } }).hostChange.decision(CHAT);
          if (typeof dec.versions[dec.main]?.host !== 'string') early.push(d.name);
        }
        expect(muted.length, 'both muted').toBeLessThan(2);
      };
      await W.pair('A', 'B');
      await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'known', 90_000);
      await A.svc.chatFeedPoke(); await B.svc.chatFeedPoke();
      for (let i = 0; i < 200; i++) { await W.elapse(500, 500); await look(); }
      expect(early, 'muted before it was settled').toEqual([]);
      expect(muted).toEqual([expect.stringMatching(/^[AB]:closed$/)]);
    }, 180_000);
  }
});
