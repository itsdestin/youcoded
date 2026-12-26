// A moved chat opens as soon as it belongs to the other computer and its tab is there: the move does not wait for the assistant to report started.
// A second move made meanwhile waits for the start to end. A start that fails afterwards is told to everyone watching, from the chat's own state.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindMoveHost, moveHost } from '../../src/main/mesh/move-bridge';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { moveAsAsked } from './service-world';
import { CHAT, rig, stopRig, world } from './move-rig';
import { settle, watchWorld } from './watch-world';

vi.setConfig({ testTimeout: 120_000 });
afterEach(async () => { bindMeshHost(null); bindMoveHost(null); await stopRig(); });

/** The program on the arriving computer has its tab but has not reported started until `up()`. */
function slowStart(): { up: () => void; asked: () => number } {
  const app = moveHost()!; const real = app.startSession.bind(app);
  let up!: () => void; const gate = new Promise<void>((r) => { up = r; }); let asked = 0;
  bindMoveHost({ ...app, startSession: async (a) => { asked++; const ok = await real(a); await gate; return ok; } });
  return { up, asked: () => asked };
}

describe('a move while the arriving assistant is still starting', () => {
  it('is answered as soon as the tab exists, and a move back waits for the start to end', async () => {
    const r = await rig(); const W = world();
    await r.say('one');
    const gate = slowStart();
    await r.move(r.B);
    expect(gate.asked()).toBe(1);
    await W.inSync(60_000);
    let back: unknown;
    const second = moveAsAsked(W, r.B, r.A.svc.status().deviceId, CHAT, 'back', 'the move back finishes').then((x) => { back = x; return x; });
    for (let i = 0; i < 40; i++) { await W.clock.advance(500); }
    expect(back).toBeUndefined();
    expect(r.runsOn()).toBe(r.B);
    gate.up();
    await second;
    expect(back).toMatchObject({ ok: true });
  });
});

describe('a start that fails after the move was answered', () => {
  it('reaches a device already watching, one that looks later, and is gone once a start works', async () => {
    const w = await watchWorld(['host', 'phone', 'late']);
    const { host, phone, late } = w.devs;
    host.chat.hosted.set('v1', 'claim'); host.chat.running.set('v1', null);
    let why: string | undefined;
    (host.chat as { didNotStart?: (v: string) => string | undefined }).didNotStart = () => why;
    const seen = phone.watching.client.watch(host.hex, 'v1'); await settle();
    expect(seen.state).toBe('gone');
    expect(seen.didNotStart).toBeUndefined();
    why = 'The program exited with code 1.';
    host.watching.router.notStarted('v1'); await settle();
    expect(seen.didNotStart).toBe(why);
    const after = late.watching.client.watch(host.hex, 'v1'); await settle();
    expect(after.didNotStart).toBe(why);
    why = undefined;
    host.chat.running.set('v1', { sessionId: 's', instance: 'i' });
    await w.clock.advance(1500); await settle();
    expect(seen.state).toBe('live');
    expect(seen.didNotStart).toBeUndefined();
  });
});
