// A computer that just started knows only what it knew when it stopped. Before an existing chat's program starts, it takes in what the
// relay holds about who runs chats; it waits for that answer, and goes on only when there can be none (MeshService.catchUpBeforeStart).
// Run: npx vitest run tests/mesh/start-catch-up.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { MeshChats } from '../../src/main/mesh/service-chats';
import { cc, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMoveHost(null); await W?.stopAll(); });

const SESSION = '3b0d5a11-9d0e-4f6c-8a43-5a2f0c9d1e77';
const CHAT = `claude-code:${SESSION}`;

/** The chat ran on A; A was closed, and B continued it. Returns A started again, its connection still being made. */
async function movedWhileAway() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([
    cc.user('q1', { sessionId: SESSION, cwd: os.tmpdir(), parentUuid: null, timestamp: '2026-12-13T13:50:31.000Z' }),
    nl({ type: 'assistant', uuid: 'r1', sessionId: SESSION, message: { id: 'm1', model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'a1' }] } }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === CHAT && r.hostDeviceName === 'A'), 'B lists it as A\'s', 60_000);
  await W.stop('A');
  await W.during(B.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true }), 'B continues the chat', 60_000);
  await W.elapse(10_000, 1_000);
  const again = await W.boot('A', {}, false);
  return { A: again, hexB: B.svc.status().deviceId };
}

describe('before an existing chat starts on a computer that just started', () => {
  it('waits for the connection and reads that the chat went elsewhere', async () => {
    const { A, hexB } = await movedWhileAway();
    expect(await A.svc.runsElsewhere(CHAT)).toBeNull();   // the old news a resume would have acted on
    let done = false; const waited = A.svc.catchUpBeforeStart(CHAT).then(() => { done = true; });
    await W.elapse(1_000, 500);
    expect(done).toBe(false);
    A.carrier.dialing = false; A.carrier.setOnline(true);
    await W.during(waited, 'the catch-up', 60_000);
    expect(await A.svc.runsElsewhere(CHAT)).toBe(hexB);
  }, 120_000);

  // the app's resume (ipc-handlers.ts): ask the start gate, start the program unless the chat is named as elsewhere. B's program is already up.
  for (const [gate, expected] of [['with the gate', ['B']], ['without it', ['B', 'A']]] as const) {
    it(`a chat opened on A in the first moment, ${gate}: programs on ${expected.join(' and ')}`, async () => {
      if (gate === 'without it') vi.spyOn(MeshChats.prototype, 'catchUpBeforeStart').mockResolvedValue();
      const { A } = await movedWhileAway();
      const programs = ['B'];
      const opened = (async () => { if (!(await new MeshDevicesUi(A.svc).startGate('claude-code', SESSION))) programs.push('A'); })();
      await W.elapse(1_000, 500);                          // the relay is connected a moment after the app starts
      A.carrier.dialing = false; A.carrier.setOnline(true);
      await W.during(opened, 'the open', 60_000);
      expect(programs).toEqual(expected);
    }, 120_000);
  }

  // a connection that is up but slow or dead (a phone's after sleep): every fetch silent, or only the later ones. The connection's own time limit
  // (15 s a request) is what says an answer cannot be had; until it does, or the answer comes, the start waits.
  for (const [what, hangs] of [['nothing answers', () => true], ['the relay answers, then the backlog never finishes', (g: string) => g.startsWith('ctl.')]] as const) {
    it(`connected and ${what}: waits for the answer, and goes on when the connection says there will be none`, async () => {
      const { A } = await movedWhileAway();
      const real = A.carrier.fetchAfter.bind(A.carrier); const held: Array<() => void> = [];
      let silent = true;
      vi.spyOn(A.carrier, 'fetchAfter').mockImplementation((g, seq, max) => (silent && hangs(g) ? new Promise((_, no) => { held.push(() => no(new Error('timeout'))); }) : real(g, seq, max)));
      let done = false; const waited = A.svc.catchUpBeforeStart(CHAT).then(() => { done = true; });
      A.carrier.dialing = false; A.carrier.setOnline(true);
      await W.elapse(60_000, 5_000);
      expect(done).toBe(false);
      silent = false;
      for (let i = 0; i < 6 && !done; i++) { for (const fail of held.splice(0)) fail(); await W.elapse(2_000, 500); }
      expect(done).toBe(true);
      await waited;
    }, 180_000);
  }

  it('a laptop that slept through two moves: the chat opened on waking, and the one left open, run only on the desktop', async () => {
    W = serviceWorld(['A', 'B']);
    let woke = () => {};
    const A = await W.boot('A', { networkEvents: (cb: () => void) => { woke = cb; return () => {}; } }); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    const shut = SESSION; const open = '3b0d5a11-9d0e-4f6c-8a43-5a2f0c9d1e78';
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    for (const id of [shut, open]) fs.writeFileSync(path.join(dir, `${id}.jsonl`), Buffer.concat([
      cc.user('q1', { sessionId: id, cwd: os.tmpdir(), parentUuid: null, timestamp: '2026-12-13T13:50:31.000Z' }),
      nl({ type: 'assistant', uuid: `r-${id}`, sessionId: id, message: { id: `m-${id}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'a1' }] } }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).filter((r) => r.hostDeviceName === 'A').length === 2, 'B lists both', 60_000);
    const programs = new Set([`A ${open}`]);

    A.carrier.sleep();
    await W.elapse(60_000, 5_000);
    for (const id of [shut, open]) { await W.during(B.svc.takeOver(`claude-code:${id}`, { reason: 'host-offline', knowing: true }), 'B continues', 60_000); programs.add(`B ${id}`); }
    await W.elapse(10_000, 1_000);
    bindMoveHost({ hasSession: (c: string) => programs.has(`A ${c.split(':')[1]}`), endSession: async (c: string) => { programs.delete(`A ${c.split(':')[1]}`); return { windowId: null }; },
      replyRunning: () => false, messageWaiting: () => false, providerOf: () => null } as never);

    // the lid opens; the person opens the closed chat before anything else has noticed
    let secondProgram = false;                          // (kept apart: a program started here is wrong even if it is ended a moment later)
    const opened = (async () => { if (!(await new MeshDevicesUi(A.svc).startGate('claude-code', shut))) secondProgram = true; })();
    await W.elapse(1_000, 500);
    woke();                                            // the system's wake event, late
    A.carrier.dialing = false; A.carrier.setOnline(true);
    await W.during(opened, 'the open', 60_000);
    await W.until(() => !programs.has(`A ${open}`), 'the chat left open is ended here', 30_000, 500);
    expect(secondProgram).toBe(false);
    expect([...programs].sort()).toEqual([`B ${shut}`, `B ${open}`].sort());
  }, 180_000);

  it('a connection not signed in within ten seconds counts as offline', async () => {
    const { A } = await movedWhileAway();                  // (A is still dialling)
    let done = false; const waited = A.svc.catchUpBeforeStart(CHAT).then(() => { done = true; });
    await W.elapse(9_000, 500);
    expect(done).toBe(false);
    await W.elapse(2_000, 100);
    expect(done).toBe(true);
    await waited;
  }, 120_000);

  it('signed in and then silent: the start goes on once the reads ahead of it have timed out, however often another is asked for', async () => {
    const { A } = await movedWhileAway();
    vi.spyOn(A.carrier, 'fetchAfter').mockImplementation(() => new Promise((_, no) => { W.clock.setTimeout(() => no(new Error('timeout')), 15_000); }));
    A.carrier.dialing = false; A.carrier.setOnline(true);
    let done = false; const waited = A.svc.catchUpBeforeStart(CHAT).then(() => { done = true; });
    for (let i = 0; i < 180 && !done; i++) await W.elapse(1_000, 500);
    expect(done).toBe(true);
    await waited;
  }, 120_000);

  it('does not wait at all with no connection', async () => {
    const { A } = await movedWhileAway();
    A.carrier.dialing = false;
    await A.svc.catchUpBeforeStart(CHAT);                  // (no virtual time passes here: a wait would hang)
  }, 120_000);
});
