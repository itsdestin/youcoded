// `mesh:state-changed` comes from one place: the whole state, at most about once a second in a burst, only when it differs.
// Run: npx vitest run tests/mesh/state-push.test.ts   (from desktop/)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteServer } from '../../src/main/remote-server';
import type { MeshState } from '../../src/shared/mesh-devices-types';

let state: MeshState; let pairing = false;
const sent: MeshState[] = [];

async function start() {
  vi.resetModules();
  const active = await import('../../src/main/mesh/active');
  const push = await import('../../src/main/mesh/state-push');
  active.setActiveMeshUi({ state: async () => structuredClone(state) } as never);
  active.setMeshPushSink((_channel, payload) => { sent.push(payload as MeshState); });
  return { push, stop: push.watchMeshState(() => pairing) };
}
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); sent.length = 0; pairing = false; state = { on: true, inSet: true, relay: 'ready', devices: [] }; });
afterEach(() => { vi.useRealTimers(); });

describe('the pushed state', () => {
  it('a burst of changes is told at once and then once, with the last state', async () => {
    const { push, stop } = await start();
    push.meshStateChanged(); await after(0);
    for (const relay of ['a', 'b', 'c']) { state = { ...state, relay }; push.meshStateChanged(); await after(100); }
    await after(1000);
    expect(sent.map((s) => s.relay)).toEqual(['ready', 'c']);
    stop();
  });

  it('a change with no event is found by the slow look, and an unchanged state is not sent again', async () => {
    const { stop } = await start();
    await after(5_000);
    await after(20_000);
    expect(sent).toHaveLength(1);
    state = { ...state, relay: 'connecting' };
    await after(5_000);
    expect(sent).toHaveLength(2);
    stop();
  });

  it('a pairing is followed closely', async () => {
    const { stop } = await start();
    pairing = true;
    await after(1_000);
    state = { ...state, relay: 'x' };
    await after(1_000);
    expect(sent.map((s) => s.relay)).toEqual(['ready', 'x']);
    stop();
  });

  it('a time that only grows is not a change every look', async () => {
    const row = { id: 'd', name: 'D', platform: 'linux', isThis: false, online: false, unreachableMs: 120_000 };
    state = { ...state, devices: [row as never] };
    const { push, stop } = await start();
    push.meshStateChanged(); await after(0);
    state = { ...state, devices: [{ ...row, unreachableMs: 125_000 } as never] };
    push.meshStateChanged(); await after(2_000);
    expect(sent).toHaveLength(1);
    stop();
  });
});

describe('a backend with no windows', () => {
  it('tells its own screen and never a visiting browser (the state lists the devices)', () => {
    const got: string[] = [];
    const client = (name: string, owner: boolean) => ({ owner, ws: { readyState: 1, send: () => got.push(name) } });
    RemoteServer.prototype.tellOwnPage.call({ clients: new Set([client('own', true), client('visitor', false)]) } as never, { type: 'mesh:state-changed', payload: {} });
    expect(got).toEqual(['own']);
  });
});
