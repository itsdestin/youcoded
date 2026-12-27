// Two facts about a request are declared on the request itself (`watched`, `holdWhileMoving`) and applied by one wrapper. The list of what another device
// may call stays separate and readable in mesh/watch/policy.ts; these tests keep the two in step, and prove the computer's own windows pass the wrapper.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const watching = { owns: (id: string) => id === 'watched-1', hostCall: vi.fn(async () => ({ ok: true as const, result: { ok: true } })), nativeControl: vi.fn(async () => ({ ok: true })) };
vi.mock('../../src/main/mesh-remote-chats', async (orig) => ({ ...(await orig<typeof import('../../src/main/mesh-remote-chats')>()), remoteChats: () => watching }));
vi.mock('../../src/main/mesh/watch/app-bridge', async (orig) => ({ ...(await orig<typeof import('../../src/main/mesh/watch/app-bridge')>()), meshHost: () => ({ chatIdForSession: (id: string) => (id === 'moving-1' ? 'chat-1' : null) }) }));
vi.mock('../../src/main/mesh/active', async (orig) => ({ ...(await orig<typeof import('../../src/main/mesh/active')>()), activeMeshUi: () => ({ sendHeld: () => ({ why: 'moving', to: 'Desktop' }) }) }));

import { CHANNEL_TABLE, registerDesktopChannels } from '../../src/main/ipc/channel-table';
import { PEER_CALL_CHANNELS } from '../../src/main/mesh/watch/policy';
import { WATCH_CALLS } from '../../src/shared/mesh-watch-types';

type Entry = { name: string; watched?: unknown };
// Allowed by the mesh ahead of the table that serves them (they belong to the release branch and are marked there when the two meet).
const AHEAD = ['session:limit-resume', 'native:set-effort'].filter((c) => !CHANNEL_TABLE.find((d) => d.name === c)?.peerAllowed);
/** Every way the requests and the allowed list can disagree, as sentences. */
function disagreements(table: Entry[], allowed: readonly string[]): string[] {
  const marked = table.filter((d) => d.watched !== undefined).map((d) => d.name);
  return [
    ...marked.filter((n) => !allowed.includes(n)).map((n) => `${n} is marked watched but is not on the allowed list`),
    ...allowed.filter((n) => !marked.includes(n) && !AHEAD.includes(n)).map((n) => `${n} is on the allowed list but does not say what a watched chat does`),
  ];
}

describe('what a watched chat does, against the allowed list', () => {
  it('the real table and the real list agree', () => {
    expect(disagreements(CHANNEL_TABLE, PEER_CALL_CHANNELS)).toEqual([]);
  });
  it('marked watched but not allowed fails', () => {
    expect(disagreements([...CHANNEL_TABLE, { name: 'test:extra', watched: 'watch-call' }], PEER_CALL_CHANNELS)).toEqual(['test:extra is marked watched but is not on the allowed list']);
  });
  it('allowed but not marked watched fails', () => {
    expect(disagreements(CHANNEL_TABLE, [...PEER_CALL_CHANNELS, 'test:extra'])).toEqual(['test:extra is on the allowed list but does not say what a watched chat does']);
    const unmarked = CHANNEL_TABLE.map((d) => (d.name === 'native:clear' ? { name: d.name } : d));
    expect(disagreements(unmarked, PEER_CALL_CHANNELS)).toEqual(['native:clear is on the allowed list but does not say what a watched chat does']);
  });
  it('the entries the screen asks for itself are exactly the named watch calls', () => {
    const asked = CHANNEL_TABLE.filter((d) => d.watched === 'watch-call').map((d) => d.name).sort();
    // mesh:close-chat is answered by the host port, not by a table entry
    expect(asked).toEqual(WATCH_CALLS.filter((c) => c !== 'mesh:close-chat').sort());
  });
});

describe('the computer\'s own windows go through the wrapper', () => {
  const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
  const host = { compact: vi.fn(async () => ({ ok: true })), interrupt: vi.fn() };
  const runtime = { nativeHost: host, agy: { has: () => false } };
  registerDesktopChannels({ handle: (c, fn) => { handlers.set(c, fn); }, on: (c, fn) => { handlers.set(c, fn); } }, () => runtime as never, () => {});
  const press = async (channel: string, payload: unknown) => handlers.get(channel)!({ sender: { id: 1 } }, payload);
  beforeEach(() => { vi.clearAllMocks(); });

  it('a watched chat is answered by the device running it, and nothing runs here', async () => {
    expect(await press('native:compact', { sessionId: 'watched-1', focus: 'x' })).toEqual({ ok: true });
    expect(watching.hostCall).toHaveBeenCalledWith('watched-1', 'native:compact', { focus: 'x' });
    expect(await press('native:interrupt', { sessionId: 'watched-1' })).toBeUndefined();
    expect(watching.nativeControl).toHaveBeenCalledWith('watched-1', 'stop', {});
    expect(host.compact).not.toHaveBeenCalled();
    expect(host.interrupt).not.toHaveBeenCalled();
  });
  it('a moving chat is held, with the device named', async () => {
    expect(await press('native:compact', { sessionId: 'moving-1' })).toEqual({ ok: false, reason: 'error', detail: 'Moving this chat to Desktop. Try again in a moment.' });
    expect(host.compact).not.toHaveBeenCalled();
  });
  it('any other chat runs as before', async () => {
    expect(await press('native:compact', { sessionId: 'mine' })).toEqual({ ok: true });
    expect(host.compact).toHaveBeenCalledWith('mine', undefined);
    expect(watching.hostCall).not.toHaveBeenCalled();
  });
});
